// Reads your grades from Brightspace for homebase's Grades window. background.js runs this inside
// the Brightspace tab you're signed in to, so the requests use that tab's session: no password is
// seen, stored or sent anywhere. It only reads (GET requests to Brightspace's own /d2l/api/).
// The value of this script is a promise for { origin, courses: [...], notes: [...] } or { error }.
(async () => {
  "use strict";
  const get = async (path) => {
    const res = await fetch(path, { credentials: "same-origin", headers: { Accept: "application/json" } });
    if (!res.ok) { const err = new Error(`Brightspace answered ${res.status} for ${path}`); err.status = res.status; throw err; }
    return res.json();
  };
  // Students aren't allowed every grades call on every site: a refused one is simply left out.
  const soft = (path) => get(path).catch(() => null);
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
  const day = (iso) => {
    const d = iso ? new Date(iso) : null;
    if (!d || isNaN(d)) return null;
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  const list = (v) => (Array.isArray(v) ? v : v && Array.isArray(v.Objects) ? v.Objects : v && Array.isArray(v.Items) ? v.Items : []);
  // Grade object types: 1 numeric, 2 pass/fail, 3 select box, 4 text, 6 calculated, 7 formula,
  // 8 final calculated, 9 final adjusted, 10 category. Only 1–3 are things you get a mark on.
  const TYPE = { Numeric: 1, PassFail: 2, SelectBox: 3, Text: 4, Calculated: 6, Formula: 7, FinalCalculated: 8, FinalAdjusted: 9, Category: 10 };
  const markable = (t) => { const n = typeof t === "number" ? t : TYPE[t]; return n === 1 || n === 2 || n === 3; };
  const KIND = { 1: "numeric", 2: "passfail", 3: "selectbox" };
  const past = (iso) => !!iso && Date.parse(iso) < Date.now();
  // a page of Brightspace's own (not the API), as a document; null if it can't be had
  const page = async (url) => {
    try { const r = await fetch(url, { credentials: "same-origin" }); return r.ok ? new DOMParser().parseFromString(await r.text(), "text/html") : null; } catch (e) { return null; }
  };
  const leafRows = (doc) => (doc ? [...doc.querySelectorAll("tr")].filter((tr) => !tr.querySelector("tr")).map((tr) => ({ tr, text: tr.textContent.replace(/\s+/g, " ").trim() })) : []);
  // the row naming this item, when no link gives it away; a longer name that contains this one wins elsewhere
  const byName = (rows, name, names) => {
    const n = String(name || "").trim().toLowerCase();
    if (!n) return null;
    const longer = names.map((x) => String(x || "").trim().toLowerCase()).filter((x) => x !== n && x.includes(n));
    return rows.find((r) => { const t = r.text.toLowerCase(); return t.includes(n) && !longer.some((x) => t.includes(x)); }) || null;
  };

  try {
    if (!/^https:$/.test(location.protocol)) return { error: "This isn't a Brightspace page." };
    let versions;
    try { versions = await get("/d2l/api/versions/"); } catch (err) {
      return { error: err.status === 401 || err.status === 403 ? "Sign in to Brightspace in this tab first."
        : `Couldn't reach Brightspace's API from this tab (${(err && err.message) || err}). Reload the page and try again.` };
    }
    const pick = (code, fallback) => { const v = list(versions).find((x) => String(x.ProductCode).toLowerCase() === code); return (v && v.LatestVersion) || fallback; };
    const lp = pick("lp", "1.30"), le = pick("le", "1.40");

    const getMine = (path) => get(path).catch((err) => {
      throw err.status === 401 || err.status === 403 ? new Error("Sign in to Brightspace in this tab first, then send the grades again.") : err;
    });
    // the courses you're enrolled in now (same test as the downloader's "current")
    const enrolled = [];
    let bookmark = "", guard = 0;
    do {
      const data = await getMine(`/d2l/api/lp/${lp}/enrollments/myenrollments/?orgUnitTypeId=3` + (bookmark ? `&bookmark=${encodeURIComponent(bookmark)}` : ""));
      enrolled.push(...list(data));
      bookmark = data.PagingInfo && data.PagingInfo.HasMoreItems ? data.PagingInfo.Bookmark : "";
    } while (bookmark && ++guard < 50);
    const current = (a) => !a || !(a.IsActive === false || a.CanAccess === false || (a.EndDate && Date.parse(a.EndDate) < Date.now() - 14 * 864e5));
    const seen = new Set();
    const mine = enrolled
      .filter((i) => i.OrgUnit && (!i.OrgUnit.Type || i.OrgUnit.Type.Id === 3) && current(i.Access))
      .map((i) => {
        const name = i.OrgUnit.Name || `Course ${i.OrgUnit.Id}`;
        const m = `${name} ${i.OrgUnit.Code || ""}`.match(/\b([A-Z]{3,4})[ _-]?(\d{4})/); // "MATH1001A …" -> "MATH 1001"
        return { id: String(i.OrgUnit.Id), name, code: m ? `${m[1]} ${m[2]}` : "" };
      })
      .filter((c) => !seen.has(c.id) && seen.add(c.id));

    // Brightspace keeps old courses "active" for years, so go by the term in the course's name:
    // Winter = Jan–Apr, Summer = May–Aug, Fall = Sep–Dec. Last term stays for 4 weeks (final grades).
    const termOf = (y, m) => ({ y, t: m < 4 ? 0 : m < 8 ? 1 : 2 }); // m is 0-based
    const now = new Date();
    const nowTerm = termOf(now.getFullYear(), now.getMonth());
    const back = new Date(now.getTime() - 28 * 864e5), prevTerm = termOf(back.getFullYear(), back.getMonth());
    const T = { winter: 0, spring: 1, summer: 1, fall: 2, autumn: 2 };
    const termTest = (name) => {
      const m = name.match(/\b(winter|spring|summer|fall|autumn)\s*(\d{4})\b/i);
      if (m) {
        const t = T[m[1].toLowerCase()], y = +m[2];
        return (t === nowTerm.t && y === nowTerm.y) || (t === prevTerm.t && y === prevTerm.y);
      }
      const ay = name.match(/\b(20\d\d)\s*[-–\/]\s*(\d{2}|\d{4})\b/); // "2024-25": over by the end of April 2025
      if (ay) return new Date(2000 + (+ay[2] % 100), 4, 1) > back;
      return null; // no term in the name: decided below by due dates
    };
    const recent = (iso) => iso && Date.parse(iso) > now.getTime() - 120 * 864e5;

    const notes = [];
    let refused = 0;
    const courses = [];
    for (const c of mine) {
      const termOk = termTest(c.name);
      if (termOk === false) continue;
      const at = `/d2l/api/le/${le}/${c.id}`;
      const [values, objects, cats, setup, final, folders, quizzes] = await Promise.all([
        soft(`${at}/grades/values/myGradeValues/`), soft(`${at}/grades/`), soft(`${at}/grades/categories/`),
        soft(`${at}/grades/setup/`), soft(`${at}/grades/final/values/myGradeValue`),
        soft(`${at}/dropbox/folders/`), soft(`${at}/quizzes/`),
      ]);
      if (values === null && objects === null) { refused++; continue; } // not a course with grades, or not allowed
      const points = !!setup && /points/i.test(String(setup.GradingSystem || ""));
      const catById = new Map(list(cats).map((k) => [String(k.Id), k]));
      const items = new Map(); // grade object id -> item
      const catOf = new Map(); // item key -> its category id
      const shareOf = new Map(); // item key -> its share of that category, from the gradebook list
      const item = (id, name) => {
        const key = "g" + id;
        if (!items.has(key)) items.set(key, { bs_id: key, name: name || "", score: null, out_of: null, weight: null, category: "", due: null, bonus: false, excluded: false, display: "", kind: "", missed: false, missed_why: "" });
        const it = items.get(key);
        if (name && !it.name) it.name = name;
        return it;
      };

      // 1. every grade item the course has, marked or not (when students may list them)
      for (const o of list(objects)) {
        if (!markable(o.GradeType)) continue;
        const it = item(o.Id, o.Name);
        it.out_of = num(o.MaxPoints);
        it.bonus = !!o.IsBonus;
        it.excluded = !!o.ExcludeFromFinalGradeCalculation;
        it.kind = String(o.GradeType || "").toLowerCase();
        const cat = o.CategoryId ? catById.get(String(o.CategoryId)) : null;
        if (cat) it.category = cat.Name || "";
        if (o.CategoryId) { catOf.set(it.bs_id, String(o.CategoryId)); if (num(o.Weight) != null) shareOf.set(it.bs_id, o.Weight); }
        if (!points && num(o.Weight) != null) {
          // an item's weight is a share of its category when it's in one, of the course otherwise
          it.weight = cat && num(cat.Weight) != null ? (cat.Weight * o.Weight) / 100 : cat ? null : o.Weight;
        }
      }
      // 2. your marks. In a weighted gradebook WeightedDenominator is what the thing is worth to its
      //    parent: a category's share of the course, or an item's share of its category (of the course
      //    when it has none). So a categorised item counts for share × category weight.
      const catWeight = new Map(); // category id -> % of the course
      for (const k of list(cats)) if (num(k.Weight) != null) catWeight.set(String(k.Id), k.Weight);
      for (const v of list(values)) {
        const t = typeof v.GradeObjectType === "number" ? v.GradeObjectType : TYPE[v.GradeObjectType];
        if (t === 10 && num(v.WeightedDenominator) != null) catWeight.set(String(v.GradeObjectIdentifier), v.WeightedDenominator);
      }
      // Totals the instructor set up as formula/calculated items ("Assignment (1)", "Assignments Total"):
      // shown for reference but never counted, since they add up marks that are already there.
      // An unmarked total reads 0, so a 0 is taken as "nothing marked yet".
      for (const v of list(values)) {
        const t = typeof v.GradeObjectType === "number" ? v.GradeObjectType : TYPE[v.GradeObjectType];
        if ((t !== 6 && t !== 7) || !num(v.PointsNumerator) || !num(v.PointsDenominator)) continue;
        const it = item(v.GradeObjectIdentifier, v.GradeObjectName);
        Object.assign(it, { kind: "total", excluded: true, weight: null, category: "Brightspace totals",
          score: v.PointsNumerator, out_of: v.PointsDenominator, display: String(v.DisplayedGrade || "") });
      }
      for (const v of list(values)) {
        if (!markable(v.GradeObjectType)) continue;
        const it = item(v.GradeObjectIdentifier, v.GradeObjectName);
        if (!it.kind) it.kind = KIND[v.GradeObjectType] || "";
        if (num(v.PointsDenominator) != null) it.out_of = v.PointsDenominator;
        if (num(v.PointsNumerator) != null && it.out_of) it.score = v.PointsNumerator;
        if (!points && num(v.WeightedDenominator) != null) {
          const cid = catOf.get(it.bs_id);
          if (!cid) it.weight = v.WeightedDenominator;
          else if (catWeight.has(cid)) it.weight = Math.round(v.WeightedDenominator * catWeight.get(cid) * 100) / 1e4;
        }
        it.display = String(v.DisplayedGrade || "");
      }
      // categorised items with no mark yet go by their listed share; with no category weight, unknown rather than wrong
      for (const [key, cid] of catOf) {
        const it = items.get(key);
        if (!it) continue;
        if (!catWeight.has(cid)) it.weight = null;
        else if (it.score == null && shareOf.has(key)) it.weight = Math.round(shareOf.get(key) * catWeight.get(cid) * 100) / 1e4;
      }
      // 3. due dates (and items not yet in the gradebook view) from assignments and quizzes
      for (const f of list(folders)) {
        if (f.GradeItemId == null) continue;
        const it = item(f.GradeItemId, f.Name);
        it.due = day(f.DueDate) || it.due;
        if (it.out_of == null && f.Assessment && num(f.Assessment.ScoreDenominator) != null) it.out_of = f.Assessment.ScoreDenominator;
        if (!it.category) it.category = "Assignments";
      }
      for (const q of list(quizzes)) {
        if (q.GradeItemId == null) continue;
        const it = item(q.GradeItemId, q.Name);
        it.due = day(q.DueDate) || it.due;
        if (!it.category) it.category = "Quizzes";
      }
      // 4. What the grades API can't say. Work you skipped and work not marked yet both just have no
      //    mark, and assignment marks can be released in Assignments before the gradebook. Students'
      //    own Assignments and Quizzes pages show both, so read those (the API's submission calls are
      //    closed to students): "Not Submitted" on a closed drop box or "0 / 1" attempts on a closed
      //    quiz is a miss, and a mark shown there fills in one the gradebook doesn't have yet.
      const fl = list(folders).filter((f) => f.GradeItemId != null && items.has("g" + f.GradeItemId));
      if (fl.length) {
        const rows = leafRows(await page(`/d2l/lms/dropbox/user/folders_list.d2l?ou=${c.id}&isprv=0`));
        for (const f of fl) {
          const row = rows.find((r) => r.tr.querySelector(`a[href*="db=${f.Id}&"]`)) || byName(rows, f.Name, fl.map((x) => x.Name));
          const m = row && row.text.match(/(Not Submitted|\d+\s+Submissions?(?:,\s*\d+\s+Files?)?)\s*([\d.]+|-)\s*\/\s*([\d.]+|-)/i);
          if (!m) continue;
          const it = items.get("g" + f.GradeItemId);
          if (it.score == null && m[2] !== "-") {
            it.score = +m[2];
            if (m[3] !== "-") it.out_of = +m[3];
            if (!it.display) it.display = "from Assignments";
          }
          if (it.score == null && /^not/i.test(m[1]) && past((f.Availability && f.Availability.EndDate) || f.DueDate)) {
            it.missed = true; it.missed_why = "Not submitted, and the drop box has closed";
          }
        }
      }
      const ql = list(quizzes).filter((q) => q.GradeItemId != null && items.has("g" + q.GradeItemId));
      if (ql.length) {
        const rows = leafRows(await page(`/d2l/lms/quizzing/user/quizzes_list.d2l?ou=${c.id}`));
        for (const q of ql) {
          const row = rows.find((r) => r.tr.querySelector(`a[href*="qi=${q.QuizId}&"]`)) || byName(rows, q.Name, ql.map((x) => x.Name));
          const m = row && row.text.match(/(\d+)\s*\/\s*(\d+|Unlimited)\s*$/i);
          const it = items.get("g" + q.GradeItemId);
          if (m && +m[1] === 0 && it.score == null && past(q.EndDate || q.DueDate)) {
            it.missed = true; it.missed_why = "No attempt, and the quiz has closed";
          }
        }
      }
      const all = [...items.values()].filter((it) => it.name);
      if (!all.length) continue;
      if (termOk === null && !all.some((it) => recent(it.due))) continue; // e.g. "Residence Standards"
      courses.push({
        org_unit: c.id, name: c.name, code: c.code, scheme: points ? "points" : "percent",
        final: final && (final.DisplayedGrade || num(final.PointsNumerator) != null)
          ? { display: String(final.DisplayedGrade || ""), score: num(final.PointsNumerator), out_of: num(final.PointsDenominator) } : null,
        items: all,
      });
    }
    if (!courses.length && refused) notes.push(`Brightspace refused the grades request for ${refused === mine.length ? "every course" : refused + " of them"}`);
    return { origin: location.origin, courses, notes, enrolled: mine.length };
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
})();
