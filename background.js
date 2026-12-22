// Brightspace helper: the course downloader page (manager.html), opened from the popup, and
// "Send grades to homebase" (grades.js), which posts what it reads to homebase on this computer.
// Pages can't reach localhost themselves, so the post goes through here.
const DEFAULT_PORT = 7070;

async function base() {
  const { port } = await browser.storage.local.get("port");
  return `http://localhost:${port || DEFAULT_PORT}`;
}

// Every request that changes something in homebase carries X-Homebase: 1 (homebase refuses it otherwise).
async function homebase(path, opts = {}) {
  const res = await fetch((await base()) + path, { ...opts, headers: { "X-Homebase": "1", ...(opts.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `homebase answered ${res.status}`);
  return body;
}

function notify(title, message) {
  browser.notifications.create({ type: "basic", iconUrl: browser.runtime.getURL("icon.svg"), title, message });
}

/* ------------------------------------------------------------ course downloader */
function openManager(tab) {
  let origin = "";
  try {
    const u = new URL(tab.url || "");
    if (u.protocol === "https:" || u.protocol === "http:") origin = u.origin;
  } catch (_) { /* not a web page */ }
  const params = new URLSearchParams({ tabId: String(tab.id), origin });
  return browser.tabs.create({ url: browser.runtime.getURL("manager.html") + "?" + params.toString(), index: tab.index + 1 });
}

/* ------------------------------------------------------------ grades */
// grades.js reads them inside the signed-in Brightspace tab; homebase merges them into its Grades
// window and says which marks are new. See README.md ("Sending grades to homebase") for the format.
async function syncGrades(tab, quiet) {
  // Runs in the page itself (MAIN world): from Firefox's isolated content-script world the
  // requests don't count as Brightspace's own and come back refused.
  let res;
  try {
    const [r] = await browser.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", files: ["grades.js"] });
    if (r && r.error) throw new Error(String(r.error.message || r.error));
    res = r && r.result;
  } catch (err) {
    throw new Error("Firefox doesn't let the extension read this tab (" + (err.message || err) + "). Open Brightspace and click the toolbar button from that tab.");
  }
  if (!res) throw new Error("No answer from the Brightspace tab.");
  if (res.error) throw new Error(res.error);
  const report = await homebase("/api/grades/import", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ origin: res.origin, courses: res.courses }),
  });
  await browser.storage.local.set({ gradesAt: Date.now(), gradesOrigin: res.origin });
  const fresh = report.new_grades || [];
  if (fresh.length) {
    notify(fresh.length === 1 ? "New grade" : `${fresh.length} new grades`,
      fresh.slice(0, 4).map((g) => `${g.course}: ${g.name} ${g.score}/${g.out_of}`).join("\n"));
  }
  return { ...report, notes: res.notes || [], enrolled: res.enrolled, quiet: !!quiet };
}

// "Keep grades up to date": with the site allowed, opening Brightspace refreshes the grades, at most
// once every three hours. Quiet unless there's a new mark.
let gradesBusy = false;
browser.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (change.status !== "complete" || gradesBusy || !tab.url) return;
  try {
    const { gradesAuto, gradesAt } = await browser.storage.local.get(["gradesAuto", "gradesAt"]);
    if (!gradesAuto || !tab.url.startsWith(gradesAuto + "/d2l/") || Date.now() - (gradesAt || 0) < 3 * 3600e3) return;
    if (!(await browser.permissions.contains({ origins: [gradesAuto + "/*"] }))) return;
    gradesBusy = true;
    await syncGrades(tab, true);
  } catch (err) {
    await browser.storage.local.set({ gradesAt: Date.now() - 2.5 * 3600e3 }); // signed out or homebase is off: try again in half an hour
  } finally {
    gradesBusy = false;
  }
});

/* ------------------------------------------------------------ messages from the popup */
const activeTab = async () => (await browser.tabs.query({ active: true, currentWindow: true }))[0];
const wrap = (p) => p.then((data) => ({ ok: true, data }), (err) => ({ ok: false, error: err.message }));

browser.runtime.onMessage.addListener((msg) => {
  if (msg.cmd === "brightspace") return activeTab().then(openManager).then(() => ({ ok: true }));
  if (msg.cmd === "grades-sync") return wrap(activeTab().then((tab) => syncGrades(tab)));
  if (msg.cmd === "ping") return homebase("/api/poll").then(() => ({ ok: true }), (err) => ({ ok: false, error: err.message }));
});
