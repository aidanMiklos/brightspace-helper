const $ = (id) => document.getElementById(id);
const send = (msg) => browser.runtime.sendMessage(msg);
let tab = null;
let gradesAuto = "";

const bsOrigin = () => { try { const u = new URL(tab.url); return /brightspace|d2l/i.test(u.hostname) && u.protocol === "https:" ? u.origin : ""; } catch (e) { return ""; } };

async function ping() {
  const res = await send({ cmd: "ping" });
  $("hb").textContent = res.ok ? "homebase is running." : "homebase isn't running here (or is on another port). Course downloads work without it.";
  $("hb").className = res.ok ? "muted" : "muted bad";
  return res.ok;
}

$("bs").addEventListener("click", async () => { await send({ cmd: "brightspace" }); window.close(); });

$("bs-grades").addEventListener("click", async () => {
  const done = $("bs-grades-done");
  $("bs-grades").disabled = true;
  $("bs-grades").textContent = "Reading your grades…";
  const r = await send({ cmd: "grades-sync" });
  $("bs-grades").disabled = false;
  $("bs-grades").textContent = "Send grades to homebase";
  done.hidden = false;
  done.className = r.ok ? "ok" : "bad";
  if (!r.ok) { done.textContent = /fetch|NetworkError/i.test(r.error) ? "homebase isn't running." : r.error; return; }
  const d = r.data, fresh = (d.new_grades || []).length;
  done.textContent = d.courses
    ? `Sent ${d.items} grade item${d.items === 1 ? "" : "s"} from ${d.courses} course${d.courses === 1 ? "" : "s"}${fresh ? `, ${fresh} new` : ""}.` + (d.notes.length ? ` (${d.notes.join("; ")})` : "")
    : `No grade items found in your ${d.enrolled || 0} current course${d.enrolled === 1 ? "" : "s"}.` + (d.notes.length ? ` (${d.notes.join("; ")})` : "");
});

// Checking automatically needs standing permission for the Brightspace site; Firefox asks once.
$("bs-auto").addEventListener("change", async () => {
  if (!$("bs-auto").checked) { await browser.storage.local.remove("gradesAuto"); return; }
  const origin = bsOrigin() || gradesAuto;
  if (!origin) { $("bs-auto").checked = false; return; }
  // Ask first, with nothing awaited before it: Firefox only allows the question straight from a click.
  // The site is remembered right away because the question can close this popup; background.js
  // checks the permission itself before it ever reads anything.
  const asked = browser.permissions.request({ origins: [origin + "/*"] }).catch(() => false);
  await browser.storage.local.set({ gradesAuto: origin });
  if (!(await asked)) { await browser.storage.local.remove("gradesAuto"); $("bs-auto").checked = false; }
});

$("port").addEventListener("change", async () => {
  await browser.storage.local.set({ port: Number($("port").value) || 7070 });
  ping();
});

(async function () {
  [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  const s = await browser.storage.local.get(["port", "gradesAuto"]);
  $("port").value = s.port || 7070;
  gradesAuto = s.gradesAuto || "";
  if (bsOrigin()) $("bs-hint").textContent = "Lists your courses from this tab and downloads what you pick into Downloads/Brightspace.";
  $("bs-auto").checked = !!gradesAuto;
  $("bs-grades").disabled = !bsOrigin();
  $("bs-auto").disabled = !bsOrigin() && !gradesAuto;
  if (!bsOrigin()) $("bs-grades").title = "Open Brightspace in this tab first";
  ping();
})();
