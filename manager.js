'use strict';
/* global BSD */

const L = window.BSD;
const params = new URLSearchParams(location.search);

const state = {
  tabId: Number(params.get('tabId')),
  origin: params.get('origin') || '',
  versions: { lp: null, le: null },
  courses: [],
  settings: null,
  downloaded: {},
  tocs: new Map(),        // courseId -> toc json (cached between rule changes)
  tocErrors: new Map(),   // courseId -> error message
  pageHtml: new Map(),    // `${courseId}:${topicId}` -> HTML text of a web-page topic
  plans: new Map(),       // courseId -> items[]
  overrides: new Map(),   // item.key -> boolean (manual checkbox changes in preview)
  itemStatus: new Map(),  // item.key -> 'done' | 'fail'
  running: false,
  cancel: false,
};

const $ = sel => document.querySelector(sel);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'disabled' || k === 'open' || k === 'hidden') el[k] = !!v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function setStatus(text) { $('#status').textContent = text; }

/* ---------------- settings ---------------- */

const settingsKey = () => `settings:${state.origin}`;
const historyKey = () => `downloaded:${state.origin}`;

function defaultSettings() {
  return {
    rootFolder: 'Brightspace',
    numberPrefix: false,
    skipDownloaded: true,
    concurrency: 3,
    showInactive: false,
    global: { categories: { ...L.DEFAULT_CATEGORY_STATE }, excludeKeywords: '' },
    courses: {}, // id -> { selected, custom, categories, excludeKeywords }
  };
}

async function loadSettings() {
  const stored = await browser.storage.local.get([settingsKey(), historyKey()]);
  const s = Object.assign(defaultSettings(), stored[settingsKey()] || {});
  s.global = Object.assign({ excludeKeywords: '' }, s.global);
  s.global.categories = Object.assign({ ...L.DEFAULT_CATEGORY_STATE }, s.global.categories);
  s.courses = s.courses || {};
  state.settings = s;
  state.downloaded = stored[historyKey()] || {};
}

let saveTimer;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => browser.storage.local.set({ [settingsKey()]: state.settings }), 250);
}

function courseSettings(id) {
  const c = state.settings.courses;
  if (!c[id]) {
    const course = state.courses.find(x => x.id === id);
    c[id] = { selected: course ? course.current : false, custom: false, categories: null, excludeKeywords: '' };
  }
  return c[id];
}

function rulesFor(courseId) {
  const cs = courseSettings(courseId);
  if (cs.custom && cs.categories) {
    return { categories: Object.assign({ ...L.DEFAULT_CATEGORY_STATE }, cs.categories), excludeKeywords: cs.excludeKeywords || '' };
  }
  return state.settings.global;
}

/* ---------------- talking to the Brightspace tab ---------------- */

class AccessError extends Error {}
class HttpError extends Error {
  constructor(status, path) { super(`HTTP ${status} for ${path}`); this.status = status; }
}

// Runs `func` inside the Brightspace page (MAIN world), so requests use your logged-in session.
async function inPage(func, args) {
  let results;
  try {
    results = await browser.scripting.executeScript({
      target: { tabId: state.tabId }, world: 'MAIN', func, args,
    });
  } catch (e) {
    throw new AccessError(e.message || String(e));
  }
  const r = results && results[0];
  if (!r) throw new AccessError('No response from the Brightspace tab');
  if (r.error) throw new Error(String(r.error.message || r.error));
  if (r.result && r.result.wrongOrigin) {
    throw new AccessError(`The original tab is now on ${r.result.wrongOrigin}, not Brightspace`);
  }
  return r.result;
}

async function apiGet(path) {
  const r = await inPage(async (p, origin) => {
    if (location.origin !== origin) return { wrongOrigin: location.origin };
    const res = await fetch(p, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    return { ok: res.ok, status: res.status, text: await res.text() };
  }, [path, state.origin]);
  if (!r.ok) throw new HttpError(r.status, path);
  try { return JSON.parse(r.text); }
  catch (_) { throw new Error(`Unexpected (non-JSON) response for ${path} — are you logged in?`); }
}

async function fetchBinary(path) {
  return inPage(async (p, origin) => {
    if (location.origin !== origin) return { wrongOrigin: location.origin };
    const res = await fetch(p, { credentials: 'same-origin' });
    if (!res.ok) return { ok: false, status: res.status };
    return {
      ok: true,
      status: res.status,
      type: res.headers.get('content-type') || '',
      disposition: res.headers.get('content-disposition') || '',
      buffer: await res.arrayBuffer(),
    };
  }, [path, state.origin]);
}

/* ---------------- connecting & courses ---------------- */

function isCurrent(access) {
  if (!access) return true;
  if (access.IsActive === false || access.CanAccess === false) return false;
  if (access.EndDate && Date.parse(access.EndDate) < Date.now() - 14 * 864e5) return false;
  return true;
}

async function connect() {
  $('#fatal').hidden = true;
  $('#retry').hidden = true;
  setStatus('Connecting to Brightspace…');

  const versions = await apiGet('/d2l/api/versions/');
  const pick = (code, fallback) => {
    const v = (versions || []).find(x => String(x.ProductCode).toLowerCase() === code);
    return (v && v.LatestVersion) || fallback;
  };
  state.versions.lp = pick('lp', '1.30');
  state.versions.le = pick('le', '1.40');

  setStatus('Loading your courses…');
  const items = [];
  let bookmark = '';
  let guard = 0;
  do {
    const q = `/d2l/api/lp/${state.versions.lp}/enrollments/myenrollments/?orgUnitTypeId=3` +
      (bookmark ? `&bookmark=${encodeURIComponent(bookmark)}` : '');
    const data = await apiGet(q);
    items.push(...(data.Items || []));
    bookmark = data.PagingInfo && data.PagingInfo.HasMoreItems ? data.PagingInfo.Bookmark : '';
  } while (bookmark && ++guard < 50);

  const seen = new Set();
  state.courses = items
    .filter(i => i.OrgUnit && (!i.OrgUnit.Type || i.OrgUnit.Type.Id === 3))
    .map(i => ({
      id: String(i.OrgUnit.Id),
      name: i.OrgUnit.Name || `Course ${i.OrgUnit.Id}`,
      code: i.OrgUnit.Code || '',
      current: isCurrent(i.Access),
    }))
    .filter(c => !seen.has(c.id) && seen.add(c.id))
    .sort((a, b) => (b.current - a.current) || a.name.localeCompare(b.name));

  renderCourses();
  const cur = state.courses.filter(c => c.current).length;
  setStatus(`${state.courses.length} courses (${cur} current)`);
  $('#scan').disabled = false;
}

function showConnectError(e) {
  let msg;
  if (e instanceof AccessError) {
    msg = 'Can’t reach your Brightspace tab. Go back to it (reload it if you navigated away), ' +
      'then click the Brightspace helper toolbar button again. Details: ' + e.message;
  } else if (e instanceof HttpError && (e.status === 401 || e.status === 403)) {
    msg = 'Brightspace says you’re not logged in (or not allowed). Log in on the Brightspace tab and press Retry.';
  } else if (e instanceof HttpError && e.status === 404) {
    msg = 'This doesn’t look like a Brightspace site (the API wasn’t found). Open your school’s Brightspace home page and click the toolbar button there.';
  } else {
    msg = 'Something went wrong: ' + (e.message || e);
  }
  const box = $('#fatal');
  box.textContent = msg;
  box.hidden = false;
  $('#retry').hidden = false;
  setStatus('Not connected');
  $('#courses').replaceChildren(h('p', { class: 'hint' }, 'No courses loaded.'));
}

/* ---------------- rendering: rules & options ---------------- */

function categoryCheckboxes(categories, onChange) {
  return L.CATEGORIES.map(c => h('label', { class: 'check' },
    h('input', {
      type: 'checkbox', checked: !!categories[c.id],
      onchange: e => { categories[c.id] = e.target.checked; onChange(); },
    }),
    c.label));
}

function renderGlobalRules() {
  const g = state.settings.global;
  $('#globalCats').replaceChildren(...categoryCheckboxes(g.categories, rulesChanged));
  const kw = $('#globalKw');
  kw.value = g.excludeKeywords;
  kw.oninput = () => { g.excludeKeywords = kw.value; rulesChanged(); };
}

function renderOptions() {
  const s = state.settings;
  const root = $('#rootFolder');
  root.value = s.rootFolder;
  root.oninput = () => { s.rootFolder = root.value.trim(); rulesChanged(); };

  for (const id of ['numberPrefix', 'skipDownloaded', 'showInactive']) {
    const el = $('#' + id);
    el.checked = !!s[id];
    el.onchange = () => {
      s[id] = el.checked;
      if (id === 'showInactive') { saveSettings(); renderCourses(); } else rulesChanged();
    };
  }
  const conc = $('#concurrency');
  conc.value = String(s.concurrency);
  conc.onchange = () => { s.concurrency = Number(conc.value); saveSettings(); };

  $('#forget').onclick = async () => {
    if (!confirm('Forget which files were already downloaded? Next run will download everything again.')) return;
    state.downloaded = {};
    await browser.storage.local.remove(historyKey());
    rulesChanged();
  };
}

async function setupAllowSite() {
  if (!state.origin) return;
  const perm = { origins: [state.origin + '/*'] };
  const btn = $('#allowSite');
  if (await browser.permissions.contains(perm)) { btn.hidden = true; return; }
  btn.hidden = false;
  btn.title = 'Lets the downloader keep working even after the Brightspace tab is reloaded.';
  btn.onclick = async () => {
    if (await browser.permissions.request(perm)) btn.hidden = true;
  };
}

/* ---------------- rendering: courses ---------------- */

function renderCourses() {
  const list = $('#courses');
  const shown = state.courses.filter(c => c.current || state.settings.showInactive);
  if (!shown.length) {
    list.replaceChildren(h('p', { class: 'hint' },
      state.courses.length ? 'No current courses. Tick “Show past courses” to see older ones.' : 'No courses found.'));
    return;
  }
  list.replaceChildren(...shown.map(courseRow));
}

function courseRow(c) {
  const cs = courseSettings(c.id);
  const box = h('div', { class: 'custom-box', hidden: !cs.custom });

  function renderBox() {
    if (!cs.custom) { box.hidden = true; return; }
    if (!cs.categories) {
      cs.categories = { ...state.settings.global.categories };
      cs.excludeKeywords = state.settings.global.excludeKeywords;
    }
    const kw = h('textarea', { rows: 2, placeholder: 'e.g. lecture recording' });
    kw.value = cs.excludeKeywords || '';
    kw.addEventListener('input', () => { cs.excludeKeywords = kw.value; rulesChanged(); });
    box.replaceChildren(
      h('div', { class: 'cats' }, ...categoryCheckboxes(cs.categories, rulesChanged)),
      h('label', { class: 'field' }, h('span', {}, 'Skip items containing'), kw)
    );
    box.hidden = false;
  }

  const tag = h('span', { class: 'tag custom', hidden: !cs.custom }, 'custom rules');
  const toggle = h('label', { class: 'check small' },
    h('input', {
      type: 'checkbox', checked: cs.custom,
      onchange: e => { cs.custom = e.target.checked; tag.hidden = !cs.custom; renderBox(); rulesChanged(); },
    }),
    'Custom rules');

  if (cs.custom) renderBox();

  return h('div', { class: 'course' },
    h('div', { class: 'course-row' },
      h('label', { class: 'check' },
        h('input', {
          type: 'checkbox', checked: cs.selected,
          onchange: e => { cs.selected = e.target.checked; saveSettings(); },
        }),
        h('span', {}, h('span', { class: 'course-name' }, c.name), c.code ? h('span', { class: 'course-code' }, c.code) : null)),
      c.current ? null : h('span', { class: 'tag' }, 'past'),
      tag,
      toggle),
    box);
}

function setAllSelected(val) {
  for (const c of state.courses) {
    if (c.current || state.settings.showInactive) courseSettings(c.id).selected = val;
  }
  saveSettings();
  renderCourses();
}

/* ---------------- scanning & planning ---------------- */

async function scan() {
  const selected = state.courses.filter(c => courseSettings(c.id).selected &&
    (c.current || state.settings.showInactive));
  if (!selected.length) { alert('Select at least one course first.'); return; }

  $('#scan').disabled = true;
  state.tocs.clear();
  state.tocErrors.clear();
  state.overrides.clear();
  state.itemStatus.clear();

  let n = 0;
  const queue = selected.slice();
  const worker = async () => {
    while (queue.length) {
      const c = queue.shift();
      try {
        state.tocs.set(c.id, await apiGet(`/d2l/api/le/${state.versions.le}/${c.id}/content/toc`));
      } catch (e) {
        state.tocErrors.set(c.id, e instanceof AccessError ? e.message : (e.message || String(e)));
      }
      setStatus(`Scanning courses… ${++n}/${selected.length}`);
    }
  };
  await Promise.all([worker(), worker(), worker()]);

  // Look inside HTML page topics for links to course files (e.g. a page listing lecture PDFs).
  state.pageHtml.clear();
  const pages = [];
  for (const c of selected) {
    const toc = state.tocs.get(c.id);
    if (!toc) continue;
    for (const t of L.listTopics(toc)) {
      if (!t.IsBroken && L.isHtmlPageTopic(t, state.origin)) pages.push({ courseId: c.id, topic: t });
    }
  }
  let p = 0;
  const pageWorker = async () => {
    while (pages.length) {
      const { courseId, topic } = pages.shift();
      setStatus(`Checking pages for linked files… ${++p}`);
      try {
        const res = await fetchTopicFile(courseId, topic.TopicId, topic.Url);
        state.pageHtml.set(`${courseId}:${topic.TopicId}`, new TextDecoder('utf-8').decode(res.buffer));
      } catch (_) { /* page unreadable; it will still be downloaded as-is */ }
    }
  };
  await Promise.all([pageWorker(), pageWorker(), pageWorker()]);

  state.scannedIds = selected.map(c => c.id);
  buildPlans();
  setStatus(`Scanned ${selected.length} course(s)`);
  $('#scan').disabled = false;
  $('#previewSec').hidden = false;
  $('#previewSec').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function buildPlans() {
  state.plans.clear();
  for (const id of state.scannedIds || []) {
    const course = state.courses.find(c => c.id === id);
    if (!course || !state.tocs.has(id)) continue;
    const toc = state.tocs.get(id);
    const pageLinks = {};
    for (const t of L.listTopics(toc)) {
      const html = state.pageHtml.get(`${id}:${t.TopicId}`);
      if (html == null) continue;
      const pageUrl = L.normUrl(t.Url || '', state.origin);
      pageLinks[String(t.TopicId)] = L.extractLinkedFiles(html, pageUrl, state.origin);
    }
    const items = L.buildCoursePlan({
      course, toc, origin: state.origin, pageLinks,
      rules: rulesFor(id), options: state.settings, downloaded: state.downloaded,
    });
    state.plans.set(id, items);
  }
  renderPreview();
}

function rulesChanged() {
  saveSettings();
  if (state.scannedIds && !state.running) buildPlans();
}

const isOn = it => state.overrides.has(it.key) ? state.overrides.get(it.key) : it.include;

/* ---------------- rendering: preview ---------------- */

function renderPreview() {
  const showSkipped = $('#showSkipped').checked;
  const out = [];
  let total = 0, chosen = 0;

  for (const id of state.scannedIds || []) {
    const course = state.courses.find(c => c.id === id);
    if (!course) continue;

    if (state.tocErrors.has(id)) {
      out.push(h('details', { class: 'course-plan' },
        h('summary', {}, h('span', { class: 'plan-title' }, course.name), h('span', { class: 'err' }, 'Could not load')),
        h('div', { class: 'plan-body' }, h('p', { class: 'err' }, state.tocErrors.get(id)))));
      continue;
    }

    const items = state.plans.get(id) || [];
    const on = items.filter(isOn).length;
    total += items.length; chosen += on;

    const body = h('div', { class: 'plan-body' });
    let lastFolder = null;
    const visible = items.filter(it => showSkipped || isOn(it));
    for (const it of visible) {
      const folder = it.modulePath.join(' / ') || '(top level)';
      if (folder !== lastFolder) { body.append(h('div', { class: 'folder' }, folder)); lastFolder = folder; }
      body.append(itemRow(it));
    }
    if (!visible.length) body.append(h('p', { class: 'hint' }, items.length ? 'Everything in this course is skipped.' : 'No content found.'));

    const counter = h('span', { class: 'tag' }, `${on} of ${items.length}`);
    out.push(h('details', { class: 'course-plan', open: state.scannedIds.length <= 3 },
      h('summary', {},
        h('span', { class: 'plan-title' }, course.name),
        counter,
        h('button', { class: 'ghost small', type: 'button', onclick: e => { e.preventDefault(); bulk(items, true); } }, 'All'),
        h('button', { class: 'ghost small', type: 'button', onclick: e => { e.preventDefault(); bulk(items, false); } }, 'None')),
      body));
  }

  $('#preview').replaceChildren(...out);
  $('#summary').textContent = `${chosen} item(s) will be downloaded, ${total - chosen} skipped. ` +
    `Uncheck or check individual items to override the rules.`;
  $('#download').disabled = state.running || chosen === 0;
}

function itemRow(it) {
  const on = isOn(it);
  const st = state.itemStatus.get(it.key);
  return h('label', { class: 'item' + (on ? '' : ' off') },
    h('input', {
      type: 'checkbox', checked: on, disabled: state.running,
      onchange: e => { state.overrides.set(it.key, e.target.checked); renderPreview(); },
    }),
    h('span', { class: 'tag' }, it.category),
    h('span', { class: 'name' }, it.title, !on && it.reason ? h('span', { class: 'reason' }, ' — ' + it.reason) : null),
    h('span', { class: 'st ' + (st || ''), title: st === 'fail' ? 'Failed' : '' }, st === 'done' ? '✓' : st === 'fail' ? '✕' : ''));
}

function bulk(items, val) {
  for (const it of items) state.overrides.set(it.key, val);
  renderPreview();
}

/* ---------------- downloading ---------------- */

function waitForDownload(id) {
  return new Promise((resolve, reject) => {
    const done = () => browser.downloads.onChanged.removeListener(listener);
    function listener(delta) {
      if (delta.id !== id || !delta.state) return;
      if (delta.state.current === 'complete') { done(); resolve(); }
      else if (delta.state.current === 'interrupted') {
        done(); reject(new Error('Download interrupted' + (delta.error ? ': ' + delta.error.current : '')));
      }
    }
    browser.downloads.onChanged.addListener(listener);
    browser.downloads.search({ id }).then(([d]) => {
      if (!d) return;
      if (d.state === 'complete') { done(); resolve(); }
      else if (d.state === 'interrupted') { done(); reject(new Error('Download interrupted: ' + d.error)); }
    });
  });
}

function extFromDisposition(disp) {
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disp || '');
  if (!m) return '';
  let name = m[1];
  try { name = decodeURIComponent(name); } catch (_) { /* keep */ }
  return L.extOf(name);
}

// Fetch a topic's file (topicId may be null for files linked from inside a page).
async function fetchTopicFile(courseId, topicId, url) {
  const candidates = [
    topicId != null ? `/d2l/api/le/${state.versions.le}/${courseId}/content/topics/${topicId}/file?stream=false` : null,
    url,
  ].filter(Boolean);
  let res = null, lastStatus = '?';
  for (const u of candidates) {
    res = await fetchBinary(u);
    if (res && res.ok) return res;
    lastStatus = res ? res.status : '?';
  }
  throw new Error(`Brightspace returned HTTP ${lastStatus}`);
}

function findItem(key) {
  for (const items of state.plans.values()) {
    const it = items.find(i => i.key === key);
    if (it) return it;
  }
  return null;
}

async function downloadItem(it) {
  let blob;
  let path = it.path;
  const cachedHtml = it.linkedChildren ? state.pageHtml.get(`${it.courseId}:${it.topicId}`) : null;

  if (cachedHtml != null) {
    // Save the page with its links pointing at the local copies we're downloading.
    const repl = {};
    for (const k of it.linkedChildren) {
      const child = findItem(k);
      if (child && (isOn(child) || state.downloaded[child.key])) repl[child.absUrl] = child.localHref;
    }
    blob = new Blob([L.rewriteLinks(cachedHtml, it.pageUrl, repl)], { type: 'text/html' });
  } else if (it.kind === 'file') {
    const res = await fetchTopicFile(it.courseId, it.topicId, it.url);
    if (it.ext && !['html', 'htm'].includes(it.ext) && /text\/html/i.test(res.type)) {
      throw new Error('Got a web page instead of the file (session expired or file restricted)');
    }
    if (!it.ext) {
      const ext = extFromDisposition(res.disposition);
      if (ext) path += '.' + ext;
    }
    blob = new Blob([res.buffer], { type: res.type || 'application/octet-stream' });
  } else {
    blob = new Blob([L.makeShortcutHtml(it.title, it.absUrl)], { type: 'text/html' });
  }

  const url = URL.createObjectURL(blob);
  try {
    const id = await browser.downloads.download({ url, filename: path, conflictAction: 'overwrite', saveAs: false });
    await waitForDownload(id);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}

async function runDownloads() {
  const queue = [];
  for (const items of state.plans.values()) for (const it of items) if (isOn(it)) queue.push(it);
  if (!queue.length) return;

  state.running = true;
  state.cancel = false;
  state.itemStatus.clear();
  const total = queue.length;
  let done = 0, failed = 0;
  const errors = [];

  $('#download').disabled = true;
  $('#scan').disabled = true;
  $('#stop').hidden = false;
  $('#progressWrap').hidden = false;
  $('#log').hidden = true;
  const progress = $('#progress');
  progress.max = total;
  renderPreview();

  const update = () => {
    progress.value = done + failed;
    $('#progressText').textContent = `${done + failed}/${total}` + (failed ? ` (${failed} failed)` : '');
    setStatus(`Downloading… ${done + failed}/${total}`);
  };
  update();

  let lastSave = Date.now();
  const worker = async () => {
    while (queue.length && !state.cancel) {
      const it = queue.shift();
      try {
        await downloadItem(it);
        state.downloaded[it.key] = Date.now();
        state.itemStatus.set(it.key, 'done');
        done++;
      } catch (e) {
        failed++;
        state.itemStatus.set(it.key, 'fail');
        errors.push(`${it.displayPath}: ${e.message || e}`);
        if (e instanceof AccessError) state.cancel = true; // tab gone; no point continuing
      }
      update();
      if (Date.now() - lastSave > 5000) {
        lastSave = Date.now();
        browser.storage.local.set({ [historyKey()]: state.downloaded });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, state.settings.concurrency) }, worker));
  await browser.storage.local.set({ [historyKey()]: state.downloaded });

  state.running = false;
  $('#stop').hidden = true;
  $('#scan').disabled = false;
  const stopped = state.cancel ? ' (stopped)' : '';
  setStatus(`Done: ${done} downloaded, ${failed} failed${stopped}`);
  if (errors.length) {
    $('#log').textContent = errors.join('\n');
    $('#log').hidden = false;
  }
  renderPreview();
}

/* ---------------- startup ---------------- */

async function init() {
  if (!state.tabId || !state.origin) {
    const box = $('#fatal');
    box.textContent = 'Open your Brightspace site in a tab, log in, and click the Brightspace helper toolbar button from that tab.';
    box.hidden = false;
    setStatus('Not connected');
    return;
  }
  $('#site').textContent = new URL(state.origin).host;
  await loadSettings();
  renderGlobalRules();
  renderOptions();
  setupAllowSite();

  $('#selAll').onclick = () => setAllSelected(true);
  $('#selNone').onclick = () => setAllSelected(false);
  $('#scan').onclick = scan;
  $('#download').onclick = runDownloads;
  $('#stop').onclick = () => { state.cancel = true; setStatus('Stopping after current files…'); };
  $('#showSkipped').onchange = renderPreview;
  $('#retry').onclick = () => connect().catch(showConnectError);

  window.addEventListener('beforeunload', e => { if (state.running) e.preventDefault(); });

  try { await connect(); } catch (e) { showConnectError(e); }
}

init();
