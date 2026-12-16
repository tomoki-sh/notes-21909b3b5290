/* =========================================================================
   旅程プランナーの計算部品（画面を持たない）
   ★このファイルは公開される＝解錠しなくても読める。地名・店名・施設ID・日付を書かない。
     名前・営業時間・移動時間・質問文はすべて model（暗号化された DATA.planner）から引く。
   ・ブラウザでは window.PlanEngine、Node（tools/test_planner.js）では require で使う（crypto.js と同じ形）
   ・DOM に触らない・保存しない。回答と設定から毎回計算する（保存するのは入力だけ。0-1）
   ・時刻は「その日の0時からの分」の整数で持つ。曜日は Date.UTC で求める（toISOString は使わない）
   ★日の中の時刻は「上限寄り」の1本だけで組む。訪問時刻を移動の上限で組めば、ラストオーダー・閉店・
     予約の到着期限は上限寄りの側で検査され、通常計画はそれより早く着くだけになる。
     だから通常計画の時刻表は別に持たず、宿着と帰着だけ「通常計画／上限寄り／上限寄り＋予備」を出す。
   ★経路（訪問の並び）は seq と呼ぶ。テストがソース全体を数えている語と重ならないようにするため。
   ========================================================================= */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.PlanEngine = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MAX_VISITS = 5;          // 1日に入れる施設の上限
  const MAX_CANDIDATES = 3;      // 画面に並べる案の数
  const SMALL_SLACK = 10;        // 上限寄りの帰着が上限まで何分以内なら「余裕が小さい」と出すか
  const MAX_PAIR_TRIALS = 21;    // 成立する案が無いとき、必須を2つ下げる組み合わせを試す上限（必須7つまでなら全組）
  const LEVELS = [
    { value: "must", label: "必ず行きたい" },
    { value: "want", label: "時間があれば" },
    { value: "none", label: "今回はなし" }
  ];
  const PICK_LABELS = { either: "どちらでもよい", both: "両方", none: "今回はなし" };
  const POINT_IDS = ["origin", "pickup", "lodging"];

  /* ---------- 時刻 ---------- */
  function toMin(t) {
    if (t == null || t === "") return null;
    if (typeof t === "number") return t;
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(t).trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  }
  // 行に入れる形（09:05）。既存の予定行と同じ書き方
  function hhmm(min) {
    if (min == null) return "";
    return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
  }
  // 文の中に入れる形（9:05）
  function clock(min) {
    if (min == null) return "";
    return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}`;
  }
  const floor15 = m => Math.floor(m / 15) * 15;
  const ceil5 = m => Math.ceil(m / 5) * 5;
  function weekdayOf(key) {
    const [y, mo, d] = String(key).split("-").map(Number);
    return new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  }

  /* =========================================================================
     normalize：データを計算しやすい形にし、データの不整合を一覧にする
     opts.days … [{ key, label }]（旅行日。DATA.tripDays）
     opts.nameOf … ref → 表示名（地点カードの名前）。無ければ short を使う
     ========================================================================= */
  function normalize(planner, opts) {
    opts = opts || {};
    const P = planner || {};
    const issues = [];
    const nameOf = typeof opts.nameOf === "function" ? opts.nameOf : () => "";
    const days = (opts.days || []).map((d, i, arr) => ({
      key: d.key, label: d.label || d.key, index: i,
      first: i === 0, last: i === arr.length - 1, weekday: weekdayOf(d.key)
    }));

    const points = {};
    for (const id of POINT_IDS) {
      const p = (P.points || {})[id];
      if (!p) continue;
      const ref = typeof p === "string" ? p : p.ref;
      const short = (typeof p === "object" && p.short) || nameOf(ref) || id;
      points[id] = { id, ref, short, name: nameOf(ref) || short };
    }
    if (!points.origin) issues.push("points.origin（出発と帰着の地点）がありません");

    const L = P.limits || {};
    const limits = {
      checkIn: toMin(L.lodgingCheckIn),
      lodgingArrival: (L.lodgingArrival || []).map(toMin).filter(v => v != null),
      homeTarget: (L.homeTarget || []).map(toMin).filter(v => v != null),
      homeDeadline: toMin(L.homeDeadline),
      reserve: Number(L.reserve || 0),
      dwell: Number(L.dwell || 0)
    };
    if (!limits.lodgingArrival.length) issues.push("limits.lodgingArrival が空です");
    if (limits.homeDeadline == null) issues.push("limits.homeDeadline がありません");

    const D = P.depart || {};
    const lodgingDeparts = (D.lodging || []).map(o => ({ id: o.id, label: o.label || o.id, at: toMin(o.at) }));
    /* 初日の始まり（firstFrom）：迎えの地点があれば、ふつうはそこから。depart.firstDayFrom: "origin" なら、
       同行者も出発地から一緒に乗るので迎えの地点に寄らず、送りの地点としてだけ使う（最終日は今までどおり経由する）。
       ★設定のキー pickupDepart は「初日に firstFrom を出る時刻」。保存済みの回答と互換のため名前は変えない */
    const firstFrom = points.pickup && D.firstDayFrom !== "origin" ? "pickup" : "origin";
    const first = (firstFrom === "origin" && D.origin) || D.pickup || {};
    const depart = {
      firstFrom,
      pickupDefault: toMin(first.default),
      pickupEarlier: toMin(first.earlier),
      pickupExamples: (first.examples || []).map(toMin).filter(v => v != null),
      lodging: lodgingDeparts,
      lodgingById: Object.fromEntries(lodgingDeparts.map(o => [o.id, o])),
      lodgingDefault: D.lodgingDefault || (lodgingDeparts[0] || {}).id
    };
    if (depart.pickupDefault == null) issues.push("初日の出発時刻（depart.pickup.default か depart.origin.default）がありません");

    const sources = {};
    for (const s of P.sources || []) {
      if (sources[s.id]) issues.push(`出典 ${s.id} が重複しています`);
      sources[s.id] = s;
    }
    const checkSources = (ids, where) => (ids || []).forEach(id => { if (!sources[id]) issues.push(`${where} の出典 ${id} が出典一覧にありません`); });

    const fac = {};
    const facilities = (P.facilities || []).map(f => {
      const h = f.hours || {};
      const modes = (f.modes || []).map(m => ({
        id: m.id, label: m.label || m.id, total: Number(m.total),
        reservable: !!m.reservable, advance: Number(m.advance || 0), lead: Number(m.lead || 0), needs: m.needs || "",
        meal: !!m.meal   // 食事として数える滞在（昼食の施設は role で食事。食事の間隔 mealGap の相手になる）
      }));
      if (f.mealGap != null && !(Number(f.mealGap) >= 0)) issues.push(`施設 ${f.id} の mealGap（食事の前後の間隔・分）が数ではありません`);
      const out = {
        id: f.id, ref: f.ref, short: f.short || nameOf(f.ref) || f.id, name: nameOf(f.ref) || f.short || f.id,
        role: f.role || "place", lunchRequired: !!f.lunchRequired, outdoor: !!f.outdoor, indoorAlt: !!f.indoorAlt,
        mealGap: Number(f.mealGap) || 0,
        preferDay: f.preferDay === "first" || f.preferDay === "last" ? f.preferDay : "",   // できればこの日に（順位の決め手に使うだけで、ほかの日の案も残る）
        hours: {
          allDay: !!h.allDay, open: toMin(h.open), close: toMin(h.close),
          lastOrder: toMin(h.lastOrder), lastEntry: toMin(h.lastEntry),
          closedWeekdays: Array.isArray(h.closedWeekdays) ? h.closedWeekdays.slice() : [],
          irregular: !!h.irregular, note: h.note || "", sourceIds: h.sourceIds || [], checkedOn: h.checkedOn || "",
          dateOverrides: h.dateOverrides || {}
        },
        modes, modeById: Object.fromEntries(modes.map(m => [m.id, m]))
      };
      if (fac[out.id]) issues.push(`施設 ${out.id} が重複しています`);
      if (POINT_IDS.includes(out.id)) issues.push(`施設の id に地点の名前 ${out.id} は使えません`);
      fac[out.id] = out;
      if (!modes.length) issues.push(`施設 ${out.id} に滞在の仕方（modes）がありません`);
      modes.forEach(m => { if (!(m.total > 0)) issues.push(`施設 ${out.id} の ${m.id} に滞在時間がありません`); });
      if (new Set(modes.map(m => m.id)).size !== modes.length) issues.push(`施設 ${out.id} の modes の id が重複しています`);
      if (!out.hours.allDay && (out.hours.open == null || out.hours.close == null)) issues.push(`施設 ${out.id} の営業時間（open / close）がありません`);
      checkSources(out.hours.sourceIds, `施設 ${out.id}`);
      if (!out.hours.checkedOn) issues.push(`施設 ${out.id} に確認日（checkedOn）がありません`);
      for (const [dk, ov] of Object.entries(out.hours.dateOverrides)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dk)) issues.push(`施設 ${out.id} の日付の上書き ${dk} が日付の形ではありません`);
        if (!["open", "closed", "check"].includes(ov.state)) issues.push(`施設 ${out.id} の ${dk} の state が不正です`);
        if (!(ov.sourceIds || []).length || !ov.checkedOn) issues.push(`施設 ${out.id} の ${dk} の上書きに出典と確認日がありません`);
        checkSources(ov.sourceIds, `施設 ${out.id} の ${dk}`);
        (ov.closedModes || []).forEach(mid => { if (!out.modeById[mid]) issues.push(`施設 ${out.id} の ${dk} が存在しない滞在の仕方 ${mid} を指しています`); });
      }
      return out;
    });

    const nodes = new Set([...Object.keys(points), ...facilities.map(f => f.id)]);
    const edges = new Map();
    for (const e of P.edges || []) {
      const key = `${e.from}>${e.to}`;
      if (!nodes.has(e.from) || !nodes.has(e.to)) issues.push(`区間 ${key} の端が実在しません`);
      if (edges.has(key)) issues.push(`区間 ${key} が重複しています`);
      const low = Number(e.low), plan = Number(e.plan), high = Number(e.high);
      if (!(low > 0 && low <= plan && plan <= high)) issues.push(`区間 ${key} の下限・計画値・上限の順が不正です`);
      if (!["source", "planning_estimate"].includes(e.status)) issues.push(`区間 ${key} の status が不正です`);
      if (!e.basis || !e.checkedOn) issues.push(`区間 ${key} に根拠（basis）と取得日（checkedOn）がありません`);
      edges.set(key, { from: e.from, to: e.to, low, plan, high, basis: e.basis || "", status: e.status, checkedOn: e.checkedOn || "" });
    }

    const questions = (P.questions || []).map(q => {
      const ids = q.kind === "pick" ? (q.options || []) : (q.items || []);
      ids.forEach(id => { if (!fac[id]) issues.push(`質問 ${q.id} の選択肢 ${id} が施設にありません`); });
      if (q.kind === "pick") (q.allow || []).forEach(a => { if (!["either", "both", "none"].includes(a)) issues.push(`質問 ${q.id} の allow ${a} が不正です`); });
      return Object.assign({}, q, { ids });
    });
    const governed = new Set(questions.flatMap(q => q.ids));
    facilities.forEach(f => {
      if (!governed.has(f.id) && !f.lunchRequired) issues.push(`施設 ${f.id} はどの質問にも入っていないので、候補に出ません`);
    });
    const followups = (P.followups || []).map(fu => {
      if (fu.kind === "mode") {
        if (!fac[fu.facility]) issues.push(`追加質問 ${fu.id} の施設 ${fu.facility} がありません`);
        else (fu.modes || []).forEach(m => { if (!fac[fu.facility].modeById[m]) issues.push(`追加質問 ${fu.id} の ${m} が施設の滞在の仕方にありません`); });
      }
      if (fu.kind === "takeout" && !questions.some(q => q.id === fu.question)) issues.push(`追加質問 ${fu.id} の質問 ${fu.question} がありません`);
      return Object.assign({}, fu);
    });

    const model = {
      schemaVersion: P.schemaVersion, dataVersion: P.dataVersion || "",
      days, dayByKey: Object.fromEntries(days.map(d => [d.key, d])),
      points, limits, depart, facilities, fac, edges, questions, followups, sources,
      lodgingRows: P.lodgingRows || {}, issues
    };
    model.edge = (from, to) => edges.get(`${from}>${to}`) || null;
    model.nodeName = id => (points[id] || fac[id] || {}).short || id;
    return model;
  }

  /* =========================================================================
     dayStatus：その日の営業の判定（日付の上書き → 定休日 → 不定休 → 通常営業 の順）
     ★日付の上書き（公式告知）は曜日の規則より優先する
     ========================================================================= */
  function dayStatus(model, id, dayKey) {
    const f = model.fac[id];
    if (!f) return null;
    const h = f.hours;
    const ov = h.dateOverrides[dayKey];
    const hours = o => ({
      allDay: h.allDay,
      open: o && o.open ? toMin(o.open) : h.open, close: o && o.close ? toMin(o.close) : h.close,
      lastOrder: o && o.lastOrder ? toMin(o.lastOrder) : h.lastOrder,
      lastEntry: o && o.lastEntry ? toMin(o.lastEntry) : h.lastEntry
    });
    const base = { sourceIds: h.sourceIds, checkedOn: h.checkedOn, note: "", closedModes: [] };
    if (ov) {
      const common = Object.assign({}, base, hours(ov), {
        basis: "date", evidence: ov.evidence || "date_confirmed", note: ov.note || "",
        sourceIds: ov.sourceIds || h.sourceIds, checkedOn: ov.checkedOn || h.checkedOn
      });
      if (ov.state === "closed") return Object.assign(common, { state: "closed", label: "休み（公式告知で確認）" });
      if (ov.state === "open") return Object.assign(common, { state: "open", label: "公式告知で確認" });
      return Object.assign(common, { state: "check", label: "当日の営業を確認", closedModes: ov.closedModes || [] });
    }
    if (!h.allDay && h.closedWeekdays.includes(weekdayOf(dayKey))) {
      return Object.assign({}, base, hours(), { state: "closed", basis: "weekday", label: "休み（定休日）" });
    }
    if (h.irregular) return Object.assign({}, base, hours(), { state: "check", basis: "irregular", label: "当日の営業を確認", note: "不定休" });
    return Object.assign({}, base, hours(), { state: "open", basis: "regular", label: h.allDay ? "時間の定めなし" : "通常営業では候補", note: h.note });
  }

  /* =========================================================================
     回答と設定の読み取り（未回答は計算の上でだけ「どちらでも」「時間があれば」として扱う）
     ========================================================================= */
  function readSettings(model, settings) {
    settings = settings || {};
    const s = {};
    const pick = toMin(settings.pickupDepart);
    s.pickupDepart = pick != null ? pick : model.depart.pickupDefault;
    s.morningAnswered = !!model.depart.lodgingById[settings.morning];
    s.morning = s.morningAnswered ? settings.morning : model.depart.lodgingDefault;
    const la = toMin(settings.lodgingArrival);
    s.lodgingArrivalAnswered = la != null && model.limits.lodgingArrival.includes(la);
    s.lodgingArrival = s.lodgingArrivalAnswered ? la : model.limits.lodgingArrival[0];
    const ht = toMin(settings.homeTarget);
    s.homeTarget = ht != null && model.limits.homeTarget.includes(ht) ? ht : model.limits.homeTarget[0];
    s.weather = ["rain", "wind"].includes(settings.weather) ? settings.weather : "normal";
    s.shortVisitAnswered = settings.shortVisit === "yes" || settings.shortVisit === "no";
    s.shortVisit = settings.shortVisit === "yes";
    return s;
  }
  const levelKey = (qid, fid) => `${qid}.${fid}`;

  function interpret(model, prefs) {
    prefs = prefs || {};
    const answers = prefs.answers || {}, followups = prefs.followups || {};
    const s = readSettings(model, prefs.settings);
    const rainKeep = prefs.rainKeep || {};
    const excluded = new Map();    // 施設 → 理由（"answer" / "weather" / "skip" / "pick"）
    const required = new Set();
    const caps = [];
    const wishes = [];
    const unanswered = [];
    const weatherNotes = [];
    const pickAnswers = {};
    const levelAnswers = {};
    const bad = s.weather !== "normal";

    for (const q of model.questions) {
      if (q.kind === "pick") {
        const raw = answers[q.id];
        const validRaw = raw && (q.ids.includes(raw) || (q.allow || []).includes(raw)) ? raw : undefined;
        if (!validRaw) unanswered.push(q.id);
        const eff = validRaw || "either";
        pickAnswers[q.id] = { raw: validRaw, eff };
        if (eff === "none") { q.ids.forEach(id => excluded.set(id, "answer")); continue; }
        if (q.ids.includes(eff)) {
          q.ids.filter(id => id !== eff).forEach(id => excluded.set(id, "pick"));
          wishes.push({ key: q.id, kind: "pick", qid: q.id, q, ids: [eff], need: 1, eff, raw: validRaw, main: true });
        } else if (eff === "both") {
          caps.push({ ids: q.ids.slice(), max: q.lunch ? 1 : q.ids.length });
          wishes.push({ key: q.id, kind: "pick", qid: q.id, q, ids: q.ids.slice(), need: q.lunch ? 1 : q.ids.length, eff, raw: validRaw, main: true });
        } else {
          caps.push({ ids: q.ids.slice(), max: 1 });
          wishes.push({ key: q.id, kind: "pick", qid: q.id, q, ids: q.ids.slice(), need: 1, eff, raw: validRaw, main: true });
        }
      } else if (q.kind === "levels") {
        for (const id of q.ids) {
          const f = model.fac[id];
          const k = levelKey(q.id, id);
          const raw = ["must", "want", "none"].includes(answers[k]) ? answers[k] : undefined;
          let eff = raw;
          if (!raw) {
            if (q.unanswered === "skip") eff = bad && f.indoorAlt ? "want" : "skip";
            else { eff = "want"; unanswered.push(k); }
            if (eff === "want" && q.unanswered === "skip") weatherNotes.push({ kind: "added", id, text: `${f.short}を屋内の代わりとして候補に入れました（天候の想定）` });
          }
          levelAnswers[k] = { raw, eff, qid: q.id, id };
          if (eff === "none") { excluded.set(id, "answer"); continue; }
          if (eff === "skip") { excluded.set(id, "skip"); continue; }
          if (bad && f.outdoor) {
            if (eff === "want") {
              excluded.set(id, "weather");
              weatherNotes.push({ kind: "excluded", id, text: `${f.short}は屋外なので、天候の想定に合わせて外しました（予報ではありません）` });
              continue;
            }
            if (eff === "must" && !rainKeep[id]) {
              weatherNotes.push({ kind: "confirmMust", id, text: `${f.short}は「必ず行きたい」のままです。天候の想定では屋外の訪問を見直します。変更するか、雨でも行く希望として残すか選んでください` });
            }
          }
          if (eff === "must") required.add(id);
          wishes.push({ key: k, kind: "level", qid: q.id, q, ids: [id], need: 1, eff, raw, main: !!q.no });
        }
      }
    }
    // どの質問にも入っていない施設は、昼食の必須店のほかは候補に出さない
    const governed = new Set(model.questions.flatMap(q => q.ids));
    model.facilities.forEach(f => {
      if (f.lunchRequired) required.add(f.id);
      else if (!governed.has(f.id) && !excluded.has(f.id)) excluded.set(f.id, "skip");
    });

    // 滞在の仕方：追加質問で選んだもの。未定なら標準（needs の無い最初のもの）で組み、別の仕方を並べて出す
    const modeChoice = {}, undecidedModes = [];
    for (const fu of model.followups) {
      if (fu.kind !== "mode") continue;
      const v = followups[fu.id];
      if (v && (fu.modes || []).includes(v)) modeChoice[fu.facility] = v;
      else undecidedModes.push(fu);
    }
    const allowNeeds = new Set();
    if (s.shortVisit) allowNeeds.add("shortVisit");
    let takeoutQuestion = null;
    for (const fu of model.followups) {
      if (fu.kind !== "takeout") continue;
      const a = pickAnswers[fu.question];
      if (a && a.raw === "both" && followups[fu.id] === "takeout") { allowNeeds.add("takeout"); takeoutQuestion = fu.question; }
    }

    // 予約メモ：その施設を、その日に、その時刻で始める固定の条件
    const bookings = {}, conflicts = [];
    for (const [id, b] of Object.entries(prefs.bookings || {})) {
      const f = model.fac[id];
      const t = toMin(b && b.t);
      if (!f || !b || !model.dayByKey[b.day] || t == null) continue;
      if (excluded.has(id)) { conflicts.push({ kind: "bookingExcluded", id, day: b.day, t, text: `${f.short}に予約メモ（${model.dayByKey[b.day].label} ${clock(t)}）がありますが、回答で外しています。メモは消していません` }); continue; }
      const st = dayStatus(model, id, b.day);
      if (st.state === "closed") { conflicts.push({ kind: "bookingClosed", id, day: b.day, t, text: `${f.short}の予約メモ（${model.dayByKey[b.day].label} ${clock(t)}）の日は、営業データでは休みです。予約の内容を確かめてください` }); continue; }
      // ★営業時間の外の予約メモも、黙って別の時刻にずらさない。固定の条件のまま、食い違いとして出す
      const m = (modeChoice[id] && f.modeById[modeChoice[id]]) || f.modes.find(x => x.reservable) || f.modes[0];
      const lastStart = st.lastOrder != null ? st.lastOrder : st.lastEntry;
      if (!st.allDay && (t - m.lead < st.open || (lastStart != null && t > lastStart) || t - m.lead + m.total > st.close)) {
        conflicts.push({ kind: "bookingOutside", id, day: b.day, t, text: `${f.short}の予約メモ（${model.dayByKey[b.day].label} ${clock(t)}）は、営業データの時間（${clock(st.open)}〜${clock(st.close)}${lastStart != null ? `・最終 ${clock(lastStart)}` : ""}）の外です。予約の内容を確かめてください` });
      }
      bookings[id] = { day: b.day, t };
      required.add(id);
    }
    return { s, prefs, excluded, required, caps, wishes, unanswered, weatherNotes, pickAnswers, levelAnswers,
      modeChoice, undecidedModes, allowNeeds, takeoutQuestion, bookings, conflicts, rainKeep };
  }

  /* =========================================================================
     1日ぶんの時刻（§6-2）
     ========================================================================= */
  function modesFor(model, P, f) {
    if (P.modeChoice[f.id]) return [f.modeById[P.modeChoice[f.id]]];
    const std = f.modes.find(m => !m.needs);
    const extra = f.modes.filter(m => m.needs && P.allowNeeds.has(m.needs));
    return (std ? [std] : []).concat(extra);
  }

  /* 食事の間隔：mealGap（分）を持つ施設は、同じ日のほかの食事（昼食の施設と、meal の滞在）との間を
     前後とも mealGap 以上あける。足りない並びは不成立にする（待って合わせることはしない。間に立ち寄りを
     挟んで自然にあく並びだけが残る）。meals はその日の食事の状態：直前の食事の終わり（lastEnd）と、
     前の mealGap の施設が決めた「次の食事はこの時刻から」（until）。宿の朝夕食は数えない */
  const NO_MEALS = { lastEnd: null, lastId: null, until: -Infinity, by: null, gap: 0 };
  const isMeal = (f, m) => f.role === "lunch" || !!m.meal;
  function nextMeals(meals, f, m, r) {
    if (!isMeal(f, m)) return meals;
    const until = f.mealGap ? r.end + f.mealGap : -Infinity;
    return until > meals.until ? { lastEnd: r.end, lastId: f.id, until, by: f.id, gap: f.mealGap }
      : Object.assign({}, meals, { lastEnd: r.end, lastId: f.id });
  }
  function mealGapFault(meals, f, m, start) {
    if (!meals || !isMeal(f, m)) return null;
    // rule＝間隔を求めた施設、other＝間が足りなかった相手の食事
    if (start < meals.until) return { code: "mealGap", rule: meals.by, other: meals.by, need: meals.gap, gap: start - meals.until + meals.gap };
    if (f.mealGap && meals.lastEnd != null && start - meals.lastEnd < f.mealGap) return { code: "mealGap", rule: f.id, other: meals.lastId, need: f.mealGap, gap: start - meals.lastEnd };
    return null;
  }

  // 1つの訪問を置く。上限寄りの到着から開始・終了を決め、休業・L.O.・閉店・予約の期限・食事の間隔を検査する
  function placeVisit(model, P, day, prev, cur, f, m, meals) {
    const e = model.edge(prev, f.id);
    if (!e) return { ok: false, code: "missingEdge", from: prev, to: f.id };
    const st = dayStatus(model, f.id, day.key);
    if (st.state === "closed") return { ok: false, code: "closed" };
    if (st.closedModes.includes(m.id)) return { ok: false, code: "modeClosed" };
    const arrive = cur + e.high;
    const b = P.bookings[f.id];
    let start, waitKind = "";
    if (b && b.day === day.key) {
      const frame = b.t - m.lead;
      const deadline = frame - m.advance;
      if (arrive > deadline) return { ok: false, code: "bookingLate", arrive, deadline };
      start = frame;
      if (start > arrive) waitKind = "booking";
    } else if (f.role === "lunch" && m.reservable) {
      const ready = ceil5(arrive + m.advance);
      start = st.allDay ? ready : Math.max(st.open, ready);
      if (start > arrive) waitKind = !st.allDay && st.open > ready ? "open" : "ready";
    } else {
      start = st.allDay ? arrive : Math.max(st.open, arrive);
      if (start > arrive) waitKind = "open";
    }
    const end = start + m.total;
    const fault = mealGapFault(meals, f, m, start);
    if (fault) return Object.assign({ ok: false }, fault);
    if (!st.allDay) {
      if (start < st.open) return { ok: false, code: "beforeOpen" };
      const lastStart = st.lastOrder != null ? st.lastOrder : st.lastEntry;
      if (lastStart != null && start > lastStart) return { ok: false, code: "lastOrder" };
      if (st.close != null && end > st.close) return { ok: false, code: "close" };
    }
    return { ok: true, id: f.id, mode: m.id, arrive, start, end, wait: start - arrive, waitKind, edge: e, status: st };
  }

  // 日の始まり：初日は迎えの地点（または出発地）から、2日目以降は宿から
  function dayStartOf(model, P, day) {
    if (day.first) return { node: model.depart.firstFrom, at: P.s.pickupDepart };
    const opt = model.depart.lodgingById[P.s.morning] || model.depart.lodging[0];
    return { node: "lodging", at: opt ? opt.at : null };
  }

  // 日の終わり：最終日は送りの地点を経て出発地へ、それ以外は宿へ
  function closeDay(model, P, day, prev, end) {
    const L = model.limits;
    if (day.last) {
      const viaPickup = !!model.points.pickup;
      const e1 = model.edge(prev, viaPickup ? "pickup" : "origin");
      if (!e1) return { ok: false, code: "missingEdge", from: prev, to: viaPickup ? "pickup" : "origin" };
      let pickupPlan = null, pickupHigh = null, homePlan, homeHigh, travel = e1.plan, legs = [e1];
      if (viaPickup) {
        const e2 = model.edge("pickup", "origin");
        if (!e2) return { ok: false, code: "missingEdge", from: "pickup", to: "origin" };
        pickupPlan = end + e1.plan; pickupHigh = end + e1.high;
        homePlan = pickupPlan + L.dwell + e2.plan; homeHigh = pickupHigh + L.dwell + e2.high;
        travel += e2.plan; legs.push(e2);
      } else { homePlan = end + e1.plan; homeHigh = end + e1.high; }
      const judge = homeHigh + L.reserve;
      return { ok: judge <= L.homeDeadline, code: judge <= L.homeDeadline ? "" : "late", kind: "home",
        pickupPlan, pickupHigh, homePlan, homeHigh, judge, limit: L.homeDeadline, slack: L.homeDeadline - judge, travel, legs };
    }
    const e = model.edge(prev, "lodging");
    if (!e) return { ok: false, code: "missingEdge", from: prev, to: "lodging" };
    const arrPlan = end + e.plan, arrHigh = end + e.high, judge = arrHigh + L.reserve;
    const limit = P.s.lodgingArrival;
    return { ok: judge <= limit, code: judge <= limit ? "" : "late", kind: "lodging", arrPlan, arrHigh, judge, limit,
      slack: limit - judge, checkInWait: L.checkIn != null ? Math.max(0, L.checkIn - arrHigh) : 0, travel: e.plan, legs: [e] };
  }

  // 並びを与えて1日ぶんの時刻を出す（テストで資料の並びの時刻を確かめる入口でもある）
  function scheduleSeq(model, P, day, seq) {
    const start = dayStartOf(model, P, day);
    const res = { day: day.key, ok: true, reasons: [], visits: [], depart: { node: start.node, base: start.at, at: start.at, postponed: false } };
    if (start.at == null) { res.ok = false; res.reasons.push({ code: "noDepart" }); return res; }
    let prev = start.node, cur = start.at, travel = 0, meals = NO_MEALS;
    for (let i = 0; i < seq.length; i++) {
      const v = seq[i];
      const f = model.fac[v.id];
      const m = f && (f.modeById[v.mode] || modesFor(model, P, f)[0]);
      if (!f || !m) { res.ok = false; res.reasons.push({ code: "unknown", id: v.id }); return res; }
      const r = placeVisit(model, P, day, prev, cur, f, m, meals);
      if (!r.ok) { res.ok = false; res.reasons.push(Object.assign({ id: f.id, mode: m.id }, r)); return res; }
      if (i === 0 && r.start > r.arrive) {
        // ★最初の訪問が開店（予約）待ちになるときだけ、出発を遅らせる。勝手に早めることはしない
        const later = Math.max(cur, floor15(r.start - m.advance - r.edge.high));
        if (later > cur) { res.depart.at = later; res.depart.postponed = true; r.arrive = later + r.edge.high; r.wait = r.start - r.arrive; }
      }
      travel += r.edge.plan;
      res.visits.push(r);
      prev = f.id; cur = r.end; meals = nextMeals(meals, f, m, r);
    }
    const end = closeDay(model, P, day, prev, cur);
    res.end = end;
    if (!end.ok) { res.ok = false; res.reasons.push(end.code === "missingEdge" ? end : { code: "late", judge: end.judge, limit: end.limit }); }
    else travel += end.travel;
    if (day.first) {
      const viaPickup = model.depart.firstFrom === "pickup";
      const e0 = viaPickup ? model.edge("origin", "pickup") : null;
      if (viaPickup && !e0) { res.ok = false; res.reasons.push({ code: "missingEdge", from: "origin", to: "pickup" }); }
      else if (e0) {
        res.originDepart = floor15(res.depart.at - model.limits.dwell - e0.high);
        res.pickupArrive = res.originDepart + e0.high;
        res.pickupArrivePlan = res.originDepart + e0.plan;
        travel += e0.plan;
      }
    }
    res.travel = travel;
    return res;
  }

  /* =========================================================================
     全探索（§6-3）：日ごとに、開いている施設をたどる並びを深さ優先で列挙する。
     同じ日・同じ「施設と滞在の仕方の組」は、日の終わりが最も早い並びだけを残す
     （順番だけ違う案が並ぶのを防ぎ、数も抑える）。不成立になった枝は先へ進めない。
     ★ここでは回答による除外をしない（除外は組み合わせの段で絞る）。だから回答を変えても
       この結果は使い回せる（設定を変えたときだけ作り直す）。
     ========================================================================= */
  const enumCache = typeof WeakMap === "function" ? new WeakMap() : null;
  function enumKey(P) {
    return JSON.stringify([P.s.pickupDepart, P.s.morning, P.s.lodgingArrival, [...P.allowNeeds].sort(),
      Object.entries(P.modeChoice).sort(), Object.entries(P.bookings).sort()]);
  }
  function enumerateDays(model, P) {
    let cache = null;
    if (enumCache) { cache = enumCache.get(model); if (!cache) { cache = new Map(); enumCache.set(model, cache); } }
    const key = enumKey(P);
    if (cache && cache.has(key)) return cache.get(key);
    const out = model.days.map(day => enumerateDay(model, P, day));
    if (cache) { if (cache.size > 24) cache.clear(); cache.set(key, out); }
    return out;
  }
  function enumerateDay(model, P, day) {
    const best = new Map();
    const missing = new Map();          // 足りなかった区間（from>to → 回数）
    const placed = new Set();           // 1回でも置けた施設
    const failTime = new Set(), failEdge = new Set();
    const failMeal = new Map();         // 食事の間隔で置けなかった施設 → 間隔を求めた施設と分
    const needLunch = model.facilities.some(f => f.role === "lunch");
    const start = dayStartOf(model, P, day);
    const cands = model.facilities.filter(f => {
      const b = P.bookings[f.id];
      if (b && b.day !== day.key) return false;   // 予約メモの施設は、その日にだけ置く
      return dayStatus(model, f.id, day.key).state !== "closed";
    }).map(f => ({ f, modes: modesFor(model, P, f) }));
    let steps = 0, truncated = false;
    const seq = [];
    function finish(prev, cur) {
      const end = closeDay(model, P, day, prev, cur);
      if (!end.ok) { if (end.code === "missingEdge") missing.set(`${end.from}>${end.to}`, (missing.get(`${end.from}>${end.to}`) || 0) + 1); return; }
      const k = seq.map(v => `${v.id}.${v.mode}`).sort().join(",");
      const old = best.get(k);
      if (old && (old.endJudge < end.judge || (old.endJudge === end.judge && old.sig <= sigOf(seq)))) return;
      const sched = scheduleSeq(model, P, day, seq);
      if (!sched.ok) return;
      best.set(k, { day: day.key, seq: seq.slice(), sched, endJudge: end.judge, sig: sigOf(seq), ids: seq.map(v => v.id) });
    }
    function rec(prev, cur, lunchUsed, used, meals) {
      if (++steps > 200000) { truncated = true; return; }   // 念のための歯止め（実データでは数万手で終わる）
      if (!needLunch || lunchUsed) finish(prev, cur);
      if (seq.length >= MAX_VISITS) return;
      for (const { f, modes } of cands) {
        if (used.has(f.id)) continue;
        if (f.role === "lunch" && lunchUsed) continue;
        for (const m of modes) {
          const r = placeVisit(model, P, day, prev, cur, f, m, meals);
          if (!r.ok) {
            if (r.code === "missingEdge") { missing.set(`${r.from}>${r.to}`, (missing.get(`${r.from}>${r.to}`) || 0) + 1); failEdge.add(f.id); }
            else if (r.code === "mealGap") { if (!failMeal.has(f.id)) failMeal.set(f.id, { rule: r.rule, need: r.need }); }
            else failTime.add(f.id);
            continue;
          }
          placed.add(f.id);
          seq.push({ id: f.id, mode: m.id });
          used.add(f.id);
          rec(f.id, r.end, lunchUsed || f.role === "lunch", used, nextMeals(meals, f, m, r));
          used.delete(f.id);
          seq.pop();
        }
      }
    }
    if (start.at != null) rec(start.node, start.at, false, new Set(), NO_MEALS);
    return { day: day.key, options: [...best.values()], missing, placed, failTime, failEdge, failMeal, steps, truncated };
  }
  function sigOf(seq) { return seq.map(v => `${v.id}.${v.mode}`).join(">"); }
  function signature(plan) {
    if (!plan) return "";
    return plan.days.map(d => `${d.day}:${sigOf(d.seq)}`).join("|");
  }

  /* =========================================================================
     組み合わせ（日をまたぐ条件）と順位
     ========================================================================= */
  function buildPool(model, P) {
    const days = enumerateDays(model, P);
    // 回答で外した施設を含む日の案を先に落とす（組み合わせの数を減らす）
    const perDay = days.map(d => d.options.filter(o => o.ids.every(id => !P.excluded.has(id))));
    return { days, combos: combine(model, P, perDay) };
  }
  // 日ごとの案を組み合わせ、日をまたぐ条件（必須・1店まで・同じ施設を2日に入れない・持ち帰りは片方だけ）を満たすものを返す
  function combine(model, P, perDay) {
    const combos = [];
    const pickCount = (ids, set) => ids.reduce((n, id) => n + (set.has(id) ? 1 : 0), 0);
    function rec(i, chosen, used) {
      if (i === perDay.length) {
        for (const id of P.required) if (!used.has(id)) return;
        for (const c of P.caps) if (pickCount(c.ids, used) > c.max) return;
        const takeouts = chosen.reduce((n, o) => n + o.seq.filter(v => (model.fac[v.id].modeById[v.mode] || {}).needs === "takeout").length, 0);
        if (takeouts > 1) return;   // 持ち帰りは片方の店だけ
        combos.push(chosen.slice());
        return;
      }
      for (const o of perDay[i]) {
        if (o.ids.some(id => used.has(id))) continue;   // 同じ施設を2日に入れない
        o.ids.forEach(id => used.add(id));
        chosen.push(o);
        rec(i + 1, chosen, used);
        chosen.pop();
        o.ids.forEach(id => used.delete(id));
      }
    }
    rec(0, [], new Set());
    return combos;
  }
  /* 選んだ案の記録（署名）を、その並びのまま組み直す。条件を満たさなければ null。
     ★列挙は「同じ顔ぶれなら終わりの早い並び」だけを残す。昼食を遅めにするなど本人が並びを決めた案は列挙に出ないので、
       ここで生かさないと「選んだ案は作れません」になり、古い案を反映するボタンが出てしまう */
  function planFromSignature(model, P, sig) {
    const parts = String(sig || "").split("|").map(x => x.match(/^(\d{4}-\d{2}-\d{2}):(.*)$/));
    if (parts.length !== model.days.length || parts.some((m, i) => !m || m[1] !== model.days[i].key)) return null;
    const needLunch = model.facilities.some(f => f.role === "lunch");
    const perDay = parts.map((part, i) => {
      const day = model.days[i];
      const seq = part[2] ? part[2].split(">").map(v => { const k = v.lastIndexOf("."); return { id: v.slice(0, k), mode: v.slice(k + 1) }; }) : [];
      const ids = seq.map(v => v.id), b = id => P.bookings[id];
      if (new Set(ids).size !== ids.length || seq.length > MAX_VISITS) return [];
      if (seq.some(v => !model.fac[v.id] || P.excluded.has(v.id) || (b(v.id) && b(v.id).day !== day.key) ||
        !modesFor(model, P, model.fac[v.id]).some(m => m && m.id === v.mode))) return [];
      if (needLunch && ids.filter(id => model.fac[id].role === "lunch").length !== 1) return [];
      const sched = scheduleSeq(model, P, day, seq);
      return sched.ok ? [{ day: day.key, seq, sched, endJudge: sched.end.judge, sig: sigOf(seq), ids }] : [];
    });
    const combo = combine(model, P, perDay)[0];
    return combo ? scorePlan(model, P, combo) : null;
  }

  function lunchPlacement(model, plan) {
    return plan.days.map(d => (d.seq.find(v => model.fac[v.id].role === "lunch") || {}).id || "-").join("|");
  }
  function scorePlan(model, P, combo) {
    const ids = new Set(combo.flatMap(o => o.ids));
    const days = combo.map(o => ({ day: o.day, label: model.dayByKey[o.day].label, seq: o.seq, sched: o.sched }));
    const plan = { days, ids: [...ids] };
    let mainFull = 0, mainPartial = 0, wants = [];
    const satisfaction = {};
    for (const w of P.wishes) {
      const n = w.ids.filter(id => ids.has(id)).length;
      const state = n >= w.need ? "full" : n > 0 ? "partial" : "unmet";
      satisfaction[w.key] = state;
      if (w.kind === "pick") { if (state === "full") mainFull++; else if (state === "partial") mainPartial++; }
      else if (w.eff === "want" && state === "full") wants.push(w.ids[0]);
    }
    const shortened = [];
    days.forEach(d => d.seq.forEach(v => { const m = model.fac[v.id].modeById[v.mode]; if (m && m.needs) shortened.push({ id: v.id, mode: v.mode, day: d.day }); }));
    const last = days[days.length - 1].sched.end;
    const lodging = days.filter(d => d.sched.end.kind === "lodging").map(d => Object.assign({ day: d.day }, d.sched.end));
    const travel = days.reduce((n, d) => n + d.sched.travel, 0);
    const conditions = [];
    days.forEach(d => d.sched.visits.forEach(v => {
      if (v.status.state === "check") conditions.push({ id: v.id, day: d.day, kind: "business", text: `${model.fac[v.id].short}：${v.status.label}${v.status.note ? `（${v.status.note}）` : ""}` });
      const m = model.fac[v.id].modeById[v.mode];
      if (m.reservable && !(P.bookings[v.id] && P.bookings[v.id].day === d.day)) conditions.push({ id: v.id, day: d.day, kind: "booking", text: `${model.fac[v.id].short}：予約はまだ確認していません` });
    }));
    Object.assign(plan, {
      signature: signature({ days }), lunch: lunchPlacement(model, { days }),
      pickSet: P.wishes.filter(w => w.kind === "pick").flatMap(w => w.ids.filter(id => ids.has(id))).sort().join(","),
      satisfaction, mainFull, mainPartial, wants, shortened, conditions, travel, lodging,
      home: last.kind === "home" ? last : null,
      slack: last.slack, smallSlack: last.kind === "home" && last.slack <= SMALL_SLACK,
      overTarget: last.kind === "home" && last.homePlan > P.s.homeTarget,
      visitCount: days.reduce((n, d) => n + d.seq.length, 0),
      dayMiss: days.reduce((n, d) => n + d.seq.filter(v => {
        const want = model.fac[v.id].preferDay, day = model.dayByKey[d.day];
        return (want === "first" && !day.first) || (want === "last" && !day.last);
      }).length, 0)
    });
    plan.lodgingArrSum = lodging.reduce((n, l) => n + l.arrHigh, 0);
    return plan;
  }
  // 順位（上から比べる）：質問1〜3の充足 → 追加の希望の数 → 短縮が少ない → 「できればこの日に」を守る → 帰りの余裕 → 宿に早く着く → 総移動 → 並び
  function compare(a, b) {
    return (b.mainFull - a.mainFull) || (b.mainPartial - a.mainPartial) || (b.wants.length - a.wants.length) ||
      (a.shortened.length - b.shortened.length) || (a.dayMiss - b.dayMiss) || (b.slack - a.slack) || (a.lodgingArrSum - b.lodgingArrSum) ||
      (a.travel - b.travel) || (a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0);
  }
  function core(model, prefs) {
    const P = interpret(model, prefs);
    const pool = buildPool(model, P);
    const ranked = pool.combos.map(c => scorePlan(model, P, c)).sort(compare);
    return { P, pool, ranked };
  }

  // 最大3案。1位のあとは「昼食の配置」か「質問1〜3で採った店の組」が違う最上位を取る
  function pickCandidates(model, P, ranked) {
    if (!ranked.length) return [];
    const out = [ranked[0]];
    const lunchQ = P.wishes.find(w => w.kind === "pick" && w.q.lunch && w.eff === "both");
    if (lunchQ) {
      // 「両方気になる」：それぞれの店の案を必ず並べる
      for (const id of lunchQ.ids) {
        if (out.some(p => p.ids.includes(id))) continue;
        const alt = ranked.find(p => p.ids.includes(id));
        if (alt && out.length < MAX_CANDIDATES) out.push(alt);
      }
    }
    for (const p of ranked) {
      if (out.length >= MAX_CANDIDATES) break;
      if (out.includes(p)) continue;
      if (out.every(o => o.lunch !== p.lunch || o.pickSet !== p.pickSet)) out.push(p);
    }
    if (out.length < MAX_CANDIDATES) {
      const calm = ranked.filter(p => !out.includes(p)).sort((a, b) => (a.visitCount - b.visitCount) || (b.slack - a.slack) || compare(a, b))[0];
      if (calm) out.push(calm);
    }
    return out;
  }

  /* =========================================================================
     入らなかった希望の理由（§6-3）
     両日とも休み → 昼食の枠が埋まっている → 他の希望と両立しない → 時間に収まらない → 移動見積りが未整備
     ========================================================================= */
  function namesJoin(model, ids) { return ids.map(id => model.fac[id].short).join("と"); }
  function explainUnmet(model, P, pool, ranked, best) {
    const out = [];
    if (!best) return out;
    const has = new Set(best.ids);
    for (const w of P.wishes) {
      const state = best.satisfaction[w.key];
      if (state === "full") continue;
      if (w.kind === "level" && w.eff !== "want" && w.eff !== "must") continue;
      for (const id of w.ids) {
        if (has.has(id)) continue;
        const f = model.fac[id];
        const item = { key: w.key, qid: w.qid, id, name: f.short, provisional: !w.raw, wish: w.eff };
        const modes = modesFor(model, P, f);
        const openDays = model.days.filter(d => dayStatus(model, id, d.key).state !== "closed");
        const usableDays = openDays.filter(d => modes.some(m => !dayStatus(model, id, d.key).closedModes.includes(m.id)));
        if (!openDays.length) { item.reason = "closedAll"; item.text = `${f.short}は旅行の両日とも休みです`; }
        else if (!usableDays.length) { item.reason = "modeClosed"; item.text = `${f.short}の${modes.map(m => m.label).join("・")}は、両日とも受け付けていません`; }
        else if (f.role === "lunch" && best.days.every(d => d.seq.some(v => model.fac[v.id].role === "lunch" && v.id !== id))) {
          const others = best.days.map(d => d.seq.find(v => model.fac[v.id].role === "lunch")).filter(Boolean).map(v => v.id);
          item.reason = "lunchSlot";
          item.text = `昼食は${best.days.length}回で、${namesJoin(model, others)}に使っているため入りません`;
          const alt = ranked.find(p => p.ids.includes(id));
          if (alt) item.alternative = alt.signature;
        } else {
          const alt = ranked.find(p => p.ids.includes(id));
          if (alt) {
            const lost = best.ids.filter(x => !alt.ids.includes(x) && P.wishes.some(v => v.ids.includes(x) && (best.satisfaction[v.key] === "full" || best.satisfaction[v.key] === "partial")));
            item.reason = "conflict";
            item.priority = lost;
            item.text = lost.length
              ? `${namesJoin(model, lost)}を優先したため入りません（${f.short}を優先すれば入ります）`
              : `ほかの希望との兼ね合いで入りません（${f.short}を優先すれば入ります）`;
            item.alternative = alt.signature;
          } else {
            const onDay = pool.days.some(d => d.options.some(o => o.ids.includes(id)));
            const edgeOnly = !onDay && pool.days.every(d => !d.placed.has(id)) && pool.days.some(d => d.failEdge.has(id));
            const meal = !onDay && pool.days.map(d => d.failMeal && d.failMeal.get(id)).find(Boolean);
            if (edgeOnly) { item.reason = "missingEdge"; item.text = `${f.short}を入れる組み合わせの移動見積りがまだありません`; }
            else if (onDay) { item.reason = "conflictHard"; item.text = `${f.short}は「必ず行きたい」場所や予約メモと同じ旅程に入りません`; }
            else if (meal && model.fac[meal.rule]) {
              item.reason = "mealGap";
              item.text = `${model.fac[meal.rule].short}の前後は食事の間を${meal.need}分あけるので、${f.short}は時間に収まりません`;
            }
            else { item.reason = "time"; item.text = `いまの設定では、${f.short}は時間に収まりません`; }
          }
        }
        out.push(item);
      }
    }
    return out;
  }

  /* =========================================================================
     緩和案：設定を1つだけ変えて探し直し、「これを選べば入る希望」を出す。
     ★設定を勝手に変えた案は出さない（ボタンで本人が選ぶ）。
     ========================================================================= */
  function fullSet(plan) {
    if (!plan) return new Set();
    return new Set(Object.entries(plan.satisfaction).filter(([, v]) => v === "full").map(([k]) => k));
  }
  function relaxationTrials(model, prefs, P) {
    const s = prefs.settings || {};
    const trials = [];
    const set = (patch) => Object.assign({}, prefs, { settings: Object.assign({}, s, patch) });
    const nextArrival = model.limits.lodgingArrival.find(v => v > P.s.lodgingArrival);
    if (nextArrival != null) trials.push({ kind: "lodgingArrival", setting: "lodgingArrival", value: hhmm(nextArrival), label: `初日の宿を${clock(nextArrival)}まで許す`, prefs: set({ lodgingArrival: hhmm(nextArrival) }) });
    const early = model.depart.lodging.slice().sort((a, b) => a.at - b.at)[0];
    if (early && early.id !== P.s.morning) trials.push({ kind: "morning", setting: "morning", value: early.id, label: `2日目の朝を「${early.label}」（${clock(early.at)}発）にする`, prefs: set({ morning: early.id }) });
    if (!P.s.shortVisit && model.facilities.some(f => f.modes.some(m => m.needs === "shortVisit"))) trials.push({ kind: "shortVisit", setting: "shortVisit", value: "yes", label: "短い訪問を許す", prefs: set({ shortVisit: "yes" }) });
    for (const fu of model.followups) {
      if (fu.kind !== "takeout") continue;
      const a = P.pickAnswers[fu.question];
      if (a && a.raw === "both" && !P.allowNeeds.has("takeout")) {
        trials.push({ kind: "takeout", followup: fu.id, value: "takeout", label: "片方の店は持ち帰りでもよいことにする",
          prefs: Object.assign({}, prefs, { followups: Object.assign({}, prefs.followups || {}, { [fu.id]: "takeout" }) }) });
      }
    }
    if (model.depart.pickupEarlier != null && P.s.pickupDepart > model.depart.pickupEarlier) {
      trials.push({ kind: "pickupDepart", setting: "pickupDepart", value: hhmm(model.depart.pickupEarlier), label: `${model.depart.firstFrom === "pickup" ? "迎えの出発" : "初日の出発"}を${clock(model.depart.pickupEarlier)}に早める`, prefs: set({ pickupDepart: hhmm(model.depart.pickupEarlier) }) });
    }
    for (const q of model.questions) {
      if (q.kind !== "pick") continue;
      const a = P.pickAnswers[q.id];
      if (a && a.raw && q.ids.includes(a.raw) && (q.allow || []).includes("either")) {
        trials.push({ kind: "widen", question: q.id, value: "either", label: `質問${q.no || ""}を「${(q.choiceLabels || {}).either || PICK_LABELS.either}」に広げる`,
          prefs: Object.assign({}, prefs, { answers: Object.assign({}, prefs.answers || {}, { [q.id]: "either" }) }) });
      }
    }
    return trials;
  }
  // ★「入る」＝変えた設定での1位に入る希望。「入れられる」＝1位ではないが、その希望を入れた案が作れる
  //   （ほかの希望と入れ替えになる）。どちらも本人がボタンで選んだときだけ設定を変える
  function suggestRelaxations(model, prefs, P, best) {
    if (best && P.wishes.every(w => best.satisfaction[w.key] === "full")) return [];
    const before = fullSet(best);
    const missing = best ? [...new Set(P.wishes.filter(w => best.satisfaction[w.key] !== "full").flatMap(w => w.ids.filter(id => !best.ids.includes(id))))] : [];
    const out = [];
    for (const t of relaxationTrials(model, prefs, P)) {
      const r = core(model, t.prefs);
      const nb = r.ranked[0];
      if (!nb) continue;
      const gains = [...fullSet(nb)].filter(k => !before.has(k));
      const gainIds = [...new Set(gains.flatMap(k => {
        const w = P.wishes.find(x => x.key === k); return w ? w.ids.filter(id => nb.ids.includes(id)) : [];
      }))];
      const possible = missing.filter(id => !gainIds.includes(id) && r.ranked.some(p => p.ids.includes(id)));
      if (!best || gainIds.length || possible.length) {
        const text = !best ? `${t.label}と、成立する案が見つかります`
          : gainIds.length ? `${t.label}と、${namesJoin(model, gainIds)}が入ります${possible.length ? `（${namesJoin(model, possible)}を入れる案も作れます）` : ""}`
          : `${t.label}と、${namesJoin(model, possible)}を入れる案も作れます（ほかの希望と入れ替え）`;
        out.push({ kind: t.kind, setting: t.setting, followup: t.followup, question: t.question, value: t.value, label: t.label,
          gains: gainIds, possible, text, signature: nb.signature });
      }
    }
    return out;
  }
  // 成立する案が無いとき：「必ず行きたい」を「時間があれば」に下げると成立するものを探す（1つ→2つまで）
  // ★入る見込みの少ない必須（その日の案にほとんど出てこないもの）から先に試す。上限で打ち切っても、
  //   効く組み合わせを先に見つけられるようにするため
  function lowerMustTrials(model, prefs, P, pool) {
    const optCount = id => pool.days.reduce((n, d) => n + d.options.filter(o => o.ids.includes(id)).length, 0);
    const musts = P.wishes.filter(w => w.kind === "level" && w.eff === "must")
      .map(w => ({ key: w.key, n: optCount(w.ids[0]) })).sort((a, b) => a.n - b.n || (a.key < b.key ? -1 : 1)).map(x => x.key);
    const out = [];
    const tryKeys = keys => {
      const answers = Object.assign({}, prefs.answers || {});
      keys.forEach(k => { answers[k] = "want"; });
      const r = core(model, Object.assign({}, prefs, { answers }));
      return r.ranked[0] || null;
    };
    for (const k of musts) {
      const nb = tryKeys([k]);
      if (nb) out.push({ kind: "lowerMust", keys: [k], ids: [P.levelAnswers[k].id], label: `${model.fac[P.levelAnswers[k].id].short}を「時間があれば」に下げる`, signature: nb.signature });
    }
    if (!out.length) {
      let n = 0;
      for (let i = 0; i < musts.length && n < MAX_PAIR_TRIALS; i++) {
        for (let j = i + 1; j < musts.length && n < MAX_PAIR_TRIALS; j++, n++) {
          const nb = tryKeys([musts[i], musts[j]]);
          const ids = [P.levelAnswers[musts[i]].id, P.levelAnswers[musts[j]].id];
          if (nb) out.push({ kind: "lowerMust", keys: [musts[i], musts[j]], ids, label: `${namesJoin(model, ids)}を「時間があれば」に下げる`, signature: nb.signature });
        }
      }
    }
    return out;
  }

  // 追加質問を出すかどうか（出す条件はデータの種類で決まる。一度答えたら出したまま）
  function followupsShown(model, P, relaxations) {
    const shown = [];
    for (const fu of model.followups) {
      if (fu.kind === "mode") {
        const lv = Object.values(P.levelAnswers).find(a => a.id === fu.facility);
        if (lv && lv.eff !== "none" && lv.eff !== "skip") shown.push(fu.id);
      } else if (fu.kind === "takeout") {
        const a = P.pickAnswers[fu.question];
        if (a && a.raw === "both") shown.push(fu.id);
      } else if (fu.kind === "setting") {
        const answered = fu.setting === "shortVisit" ? P.s.shortVisitAnswered : fu.setting === "morning" ? P.s.morningAnswered : fu.setting === "lodgingArrival" ? P.s.lodgingArrivalAnswered : false;
        if (answered || relaxations.some(r => r.setting === fu.setting)) shown.push(fu.id);
      }
    }
    return shown;
  }

  /* =========================================================================
     generate：回答と設定から候補（最大3案）・理由・緩和案・確認事項を出す
     ========================================================================= */
  function generate(model, prefs) {
    prefs = prefs || {};
    const { P, pool, ranked } = core(model, prefs);
    const best = ranked[0] || null;
    const candidates = pickCandidates(model, P, ranked);
    const unmet = explainUnmet(model, P, pool, ranked, best);
    const relaxations = suggestRelaxations(model, prefs, P, best);
    const lowerings = best ? [] : lowerMustTrials(model, prefs, P, pool);
    const missingEdges = [];
    const seen = new Set();
    pool.days.forEach(d => d.missing.forEach((n, k) => {
      if (seen.has(k)) return; seen.add(k);
      const [from, to] = k.split(">");
      if ([from, to].some(id => model.fac[id] && P.excluded.has(id))) return;
      missingEdges.push({ from, to });
    }));
    // 雨・強風で「必ず」の屋外を残したままなら、下げた場合の案を別枠で出す
    let weatherAlternative = null;
    const confirm = P.weatherNotes.filter(n => n.kind === "confirmMust");
    if (confirm.length) {
      const answers = Object.assign({}, prefs.answers || {});
      Object.values(P.levelAnswers).filter(a => confirm.some(c => c.id === a.id)).forEach(a => { answers[levelKey(a.qid, a.id)] = "want"; });
      const r = core(model, Object.assign({}, prefs, { answers }));
      if (r.ranked[0]) weatherAlternative = { lowered: confirm.map(c => c.id), plan: r.ranked[0] };
    }
    // 滞在の仕方が未定の施設：ほかの仕方にした場合の宿着・帰着を並べる
    const modeAlternatives = [];
    if (best) {
      for (const fu of P.undecidedModes) {
        const d = best.days.find(x => x.seq.some(v => v.id === fu.facility));
        if (!d) continue;
        for (const mid of fu.modes || []) {
          const cur = d.seq.find(v => v.id === fu.facility);
          if (cur.mode === mid) continue;
          const seq = d.seq.map(v => v.id === fu.facility ? { id: v.id, mode: mid } : v);
          const r = scheduleSeq(model, P, model.dayByKey[d.day], seq);
          const m = model.fac[fu.facility].modeById[mid];
          modeAlternatives.push({ followup: fu.id, id: fu.facility, mode: mid, label: m.label, day: d.day, ok: r.ok, end: r.end || null, reasons: r.reasons });
        }
      }
    }
    const noPlan = [];
    if (!best) {
      pool.days.forEach(d => {
        const day = model.dayByKey[d.day];
        const usable = d.options.filter(o => o.ids.every(id => !P.excluded.has(id)));
        if (usable.length) return;
        const lunchOpen = model.facilities.some(f => f.role === "lunch" && !P.excluded.has(f.id) && dayStatus(model, f.id, d.day).state !== "closed");
        // その日に試した並びで足りなかった区間（回答で外した施設は除く）。原因が見積りの不足なら、そう書く
        const gaps = [...d.missing.keys()].map(k => k.split(">")).filter(([a, b]) => ![a, b].some(id => model.fac[id] && P.excluded.has(id)));
        const gapText = gaps.length ? `。移動見積りが未整備の区間があります（${gaps.slice(0, 3).map(([a, b]) => `${model.nodeName(a)}→${model.nodeName(b)}`).join("、")}${gaps.length > 3 ? ` ほか${gaps.length - 3}区間` : ""}）` : "";
        noPlan.push({ day: d.day, reason: lunchOpen ? "dayNoFit" : "dayNoLunch",
          text: lunchOpen ? `${day.label}は、いまの設定では時間に収まる組み合わせがありません${gapText}` : `${day.label}に置ける昼食の店がありません（選んだ店がその日は休み）` });
      });
      // 「必ず行きたい」のうち、どの日の案にも出てこないもの（それだけで成立しない）
      P.wishes.filter(w => w.kind === "level" && w.eff === "must").forEach(w => {
        const id = w.ids[0];
        if (pool.days.some(d => d.options.some(o => o.ids.includes(id)))) return;
        const edgeOnly = pool.days.every(d => !d.placed.has(id)) && pool.days.some(d => d.failEdge.has(id));
        const closed = model.days.every(d => dayStatus(model, id, d.key).state === "closed");
        noPlan.push({ id, reason: closed ? "closedAll" : edgeOnly ? "missingEdge" : "time",
          text: closed ? `${model.fac[id].short}は旅行の両日とも休みです` : edgeOnly ? `${model.fac[id].short}を入れる組み合わせの移動見積りがまだありません` : `${model.fac[id].short}は、いまの設定ではどの日にも収まりません` });
      });
      if (!noPlan.length) noPlan.push({ reason: "combination", text: "「必ず行きたい」場所・選んだ店・予約メモをすべて入れた組み合わせがありません" });
    }
    const truncated = pool.days.some(d => d.truncated);
    // 入らなかった希望を「優先すれば入る」案（3案に入っていなくても開いて読めるように渡す）
    const alternatives = {};
    unmet.forEach(u => { if (u.alternative && !alternatives[u.alternative]) alternatives[u.alternative] = ranked.find(p => p.signature === u.alternative) || null; });
    const chosenSig = prefs.chosen || "";
    const chosen = chosenSig ? (ranked.find(p => p.signature === chosenSig) || planFromSignature(model, P, chosenSig)) : null;
    const provisional = P.unanswered.length > 0;
    const conditionCount = best ? best.conditions.length : 0;
    const status = !best ? "none" : provisional ? "provisional" : conditionCount ? "conditional" : "ok";
    return {
      status, provisional, unanswered: P.unanswered, best, candidates, ranked: ranked.length,
      chosen, chosenMissing: !!chosenSig && !chosen, alternatives,
      unmet, relaxations, lowerings, noPlan, truncated, missingEdges, weatherNotes: P.weatherNotes, weatherAlternative,
      conflicts: P.conflicts, followupsShown: followupsShown(model, P, relaxations), modeAlternatives,
      pickAnswers: P.pickAnswers, levelAnswers: P.levelAnswers, settings: P.s, excluded: [...P.excluded.keys()]
    };
  }

  /* daySchedule：並びを与えて1日ぶんの時刻と成否を出す（資料の並びの時刻をテストで確かめる入口） */
  function daySchedule(model, prefs, dayKey, seq) {
    const P = interpret(model, prefs || {});
    const day = model.dayByKey[dayKey];
    if (!day) return null;
    return scheduleSeq(model, P, day, (seq || []).map(v => typeof v === "string" ? { id: v } : v));
  }

  /* returnEstimate：最後の訪問先を depart に出たときの、送りの地点と帰着（通常計画／上限寄り＋予備） */
  function returnEstimate(model, fromId, depart) {
    const last = model.days[model.days.length - 1];
    const P = interpret(model, {});
    return closeDay(model, P, Object.assign({}, last, { last: true }), fromId, toMin(depart));
  }

  /* =========================================================================
     toRows：案を本命プランと同じ形の行にする（初期の本命プラン・反映・予備プランの3か所で使う）
     ★出発・到着のような「点」の行は end を持たず、訪問と移動の行は end を持つ。
       ref・end が無いときはキーごと省く（end: "" は終了時刻ありと扱われ、null はデータベースが落とす）
     ========================================================================= */
  function rangeText(e) {
    const est = e.status === "planning_estimate" ? "・計画用推定" : "";
    return e.low === e.high ? `${e.high}分${est}` : `${e.low}〜${e.high}分${est}`;
  }
  function visitText(model, P, v, dayKey) {
    const f = model.fac[v.id], m = f.modeById[v.mode];
    const marks = [];
    if (m.needs) marks.push("通常の滞在ではありません");
    if (v.status.state === "check") marks.push("当日の営業を確認");
    const b = P.bookings[v.id];
    if (b && b.day === dayKey) marks.push(`予約メモ ${clock(b.t)}（本人入力）`);
    else if (m.reservable) marks.push("予約は未確認");
    return `${f.short}（${m.label}・${m.total}分）${marks.length ? `【${marks.join("／")}】` : ""}`;
  }
  function toRows(model, plan, prefs) {
    if (!plan) return [];
    const P = interpret(model, prefs || {});
    const rows = [];
    const L = model.limits, pts = model.points;
    const row = (day, time, end, text, ref) => {
      const r = { day, time: hhmm(time) };
      if (end != null && end !== time) r.end = hhmm(end);
      r.text = text; r.status = "tentative";
      if (ref) r.ref = ref;
      rows.push(r);
    };
    for (const d of plan.days) {
      const day = model.dayByKey[d.day], s = d.sched;
      if (!day.first) (model.lodgingRows.morning || []).forEach(x => row(d.day, toMin(x.time), null, x.text));
      if (day.first && model.depart.firstFrom === "pickup" && s.originDepart != null) {
        const e0 = model.edge("origin", "pickup");
        row(d.day, s.originDepart, null, `${pts.origin.short}を出発`, pts.origin.ref);
        row(d.day, s.originDepart, s.pickupArrive, `${pts.pickup.short}へ移動（${rangeText(e0)}）`);
        row(d.day, s.depart.at - L.dwell, s.depart.at, `${pts.pickup.short}で同行者と合流（乗り降り${L.dwell}分${s.depart.postponed ? "・開店に合わせて出発を遅らせた" : ""}）`, pts.pickup.ref);
      } else if (day.first) {
        row(d.day, s.depart.at, null, `${pts.origin.short}を出発${pts.pickup ? "（同行者と一緒に）" : ""}`, pts.origin.ref);
      } else if (pts.lodging) {
        const opt = model.depart.lodgingById[P.s.morning];
        row(d.day, s.depart.at, null, `${pts.lodging.short}を出発（朝：${opt ? opt.label : ""}${s.depart.postponed ? "・開店に合わせて遅らせた" : ""}）`, pts.lodging.ref);
      }
      let t = s.depart.at;
      s.visits.forEach((v, i) => {
        const f = model.fac[v.id];
        row(d.day, t, v.arrive, `${f.short}へ移動（${rangeText(v.edge)}）`);
        if (v.wait > 0) {
          const why = v.waitKind === "booking" ? "予約の時刻まで待つ" : v.waitKind === "open" ? "開店を待つ" : "入店の時刻まで待つ";
          row(d.day, v.arrive, v.start, `${f.short}：${why}（${v.wait}分）`);
        }
        row(d.day, v.start, v.end, visitText(model, P, v, d.day), f.ref);
        t = v.end;
        void i;
      });
      const e = s.end;
      if (e.kind === "lodging") {
        row(d.day, t, e.arrHigh, `${pts.lodging.short}へ移動（${rangeText(e.legs[0])}）`);
        row(d.day, e.arrHigh, null, `${pts.lodging.short}に到着（通常計画 ${clock(e.arrPlan)}／上限寄り ${clock(e.arrHigh)}／予備込み ${clock(e.judge)}・上限 ${clock(e.limit)}）`, pts.lodging.ref);
        if (e.checkInWait > 0) row(d.day, e.arrHigh, L.checkIn, `チェックインの開始（${clock(L.checkIn)}）まで待つ`);
        (model.lodgingRows.evening || []).forEach(x => row(d.day, toMin(x.time), null, x.text));
      } else if (e.kind === "home") {
        if (pts.pickup) {
          row(d.day, t, e.pickupHigh, `${pts.pickup.short}へ移動（${rangeText(e.legs[0])}）`);
          row(d.day, e.pickupHigh, e.pickupHigh + L.dwell, `${pts.pickup.short}で同行者を送る（乗り降り${L.dwell}分・通常計画 ${clock(e.pickupPlan)}）`, pts.pickup.ref);
          row(d.day, e.pickupHigh + L.dwell, e.homeHigh, `${pts.origin.short}へ移動（${rangeText(e.legs[1])}）`);
        } else {
          row(d.day, t, e.homeHigh, `${pts.origin.short}へ移動（${rangeText(e.legs[0])}）`);
        }
        row(d.day, e.homeHigh, null, `${pts.origin.short}に到着（通常計画 ${clock(e.homePlan)}／上限寄り ${clock(e.homeHigh)}／予備込み ${clock(e.judge)}・上限 ${clock(e.limit)}）`, pts.origin.ref);
      }
    }
    return rows;
  }

  /* toText：コピーする旅程の本文（選んだ案・確認事項・送りと帰着まで含める） */
  function toText(model, plan, extras) {
    extras = extras || {};
    const rows = extras.rows || toRows(model, plan, extras.prefs);
    const lines = [];
    if (extras.title) lines.push(extras.title);
    model.days.forEach(day => {
      const rs = rows.filter(r => r.day === day.key);
      if (!rs.length) return;
      lines.push("", `■ ${day.label}`);
      rs.forEach(r => lines.push(`${r.time}${r.end ? `〜${r.end}` : ""}　${r.text}`));
    });
    if ((extras.checks || []).length) {
      lines.push("", "■ 確認すること");
      extras.checks.forEach(c => lines.push(`・${c}`));
    }
    if ((extras.notes || []).length) { lines.push(""); extras.notes.forEach(n => lines.push(n)); }
    return lines.join("\n");
  }

  /* checkRows：本命プラン・予備プランの行を営業データに当てる（データ更新後に古い旅程を有効のまま残さない） */
  function checkRows(model, rows) {
    const byRef = {};
    model.facilities.forEach(f => { byRef[f.ref] = f; });
    const out = [];
    (rows || []).forEach((r, i) => {
      const f = r && byRef[r.ref];
      if (!f || !model.dayByKey[r.day]) return;
      const st = dayStatus(model, f.id, r.day);
      const label = model.dayByKey[r.day].label;
      if (st.state === "closed") { out.push({ index: i, ref: r.ref, day: r.day, level: "error", text: `${label}の${f.short}は${st.label}です` }); return; }
      if (!st.allDay) {
        const t = toMin(r.time), end = toMin(r.end);
        const lastStart = st.lastOrder != null ? st.lastOrder : st.lastEntry;
        if (t != null && (t < st.open || (lastStart != null && t > lastStart) || t >= st.close)) {
          out.push({ index: i, ref: r.ref, day: r.day, level: "error", text: `${label}の${f.short}は ${clock(t)} 開始だと営業時間外です（${clock(st.open)}〜${clock(st.close)}${lastStart != null ? `・最終 ${clock(lastStart)}` : ""}）` });
          return;
        }
        if (end != null && end > st.close) out.push({ index: i, ref: r.ref, day: r.day, level: "error", text: `${label}の${f.short}は ${clock(end)} までだと閉店（${clock(st.close)}）を過ぎます` });
      }
      if (st.state === "check") out.push({ index: i, ref: r.ref, day: r.day, level: "warn", text: `${label}の${f.short}は${st.label}${st.note ? `（${st.note}）` : ""}` });
    });
    // 手で並べ替えた行も、食事の間隔（mealGap）を点検する。行には滞在の仕方が無いので、食事の滞在を持つ施設を食事とみなす
    const meals = {};
    (rows || []).forEach((r, i) => {
      const f = r && byRef[r.ref], t = r && toMin(r.time), end = r && toMin(r.end);
      if (f && model.dayByKey[r.day] && t != null && end != null && (f.role === "lunch" || f.modes.some(m => m.meal))) (meals[r.day] = meals[r.day] || []).push({ i, f, t, end, ref: r.ref });
    });
    for (const [day, list] of Object.entries(meals)) for (const a of list) {
      if (!a.f.mealGap) continue;
      for (const b of list) {
        if (b === a || b.f === a.f) continue;
        const gap = b.t >= a.t ? b.t - a.end : a.t - b.end;
        if (gap < a.f.mealGap) out.push({ index: b.i, ref: b.ref, day, level: "warn",
          text: `${model.dayByKey[day].label}の${b.f.short}と${a.f.short}の間が${Math.max(0, gap)}分です（${a.f.short}の前後は食事の間を${a.f.mealGap}分あける）` });
      }
    }
    return out;
  }

  /* 画面の選択肢（質問の文言はデータから、汎用の語だけここに置く） */
  function pickChoices(model, q) {
    const labels = q.choiceLabels || {};
    return q.ids.map(id => ({ value: id, label: model.fac[id].short, facility: id }))
      .concat((q.allow || []).map(a => ({ value: a, label: labels[a] || PICK_LABELS[a] || a })));
  }

  return {
    normalize, dayStatus, generate, daySchedule, returnEstimate, toRows, toText, checkRows, signature,
    pickChoices, levelChoices: () => LEVELS.map(x => Object.assign({}, x)), levelKey,
    toMin, hhmm, clock, weekdayOf, MAX_CANDIDATES
  };
});
