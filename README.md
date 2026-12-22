# Brightspace helper

A Firefox extension for students whose university uses Brightspace (D2L):

- **Course files**: downloads course content into tidy folders, `Downloads/Brightspace/<Course>/<Module>/<Sub-module>/<File>`. You pick which kinds of files (videos are off by default), globally or per course, preview the list, and re-runs fetch only what is new.
- **Grades**: reads your grades from the Brightspace tab you are signed in to and sends them to [homebase](https://github.com/aidanMiklos/homebase), a self-hosted start page with a Grades window that works out current, best and worst possible grades. This part needs homebase running on the same computer; the downloader works on its own.

It uses Brightspace's own API (`/d2l/api/…`) from inside your signed-in tab, read-only, so no password is ever seen, stored or sent anywhere. Settings and download history stay in Firefox. Nothing is sent anywhere except to `localhost`.

## Install

**Try it (removed when Firefox restarts):** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick `manifest.json` in this folder.

**Keep it:** Firefox release only keeps signed add-ons. Build a zip with `npx web-ext build`, sign it for free as an *unlisted* add-on at https://addons.mozilla.org/developers/ ("On your own"), and install the `.xpi` it gives you. Or use Firefox Developer Edition / Nightly with `xpinstall.signatures.required` set to `false` in `about:config`.

Requires Firefox 140 or newer.

## Use


1. Log in to Brightspace and stay on any Brightspace page.
2. Click the **Brightspace helper** toolbar button → **Download course content…**. A manager tab opens.
3. Under **What to download**, tick the file types you want (e.g. untick *Videos*). Add keywords to skip things like `lecture recording`.
4. In **Courses**, pick courses. Tick **Custom rules** on a course to give it different settings.
5. Click **Scan selected courses**, review the preview (you can tick/untick individual items), then **Download**.

Keep the manager tab and the Brightspace tab open while it runs.

### Tips
- **Skip files already downloaded** makes re-runs only fetch new or changed files — great for a weekly sync.
- Brightspace web pages that link to course files (e.g. a "Course notes" page listing PDFs) are opened during the scan; the linked files are downloaded into a `<page name> files` folder next to the page, and the saved page's links point to those local copies.
- Links (and optionally quizzes/assignments) are saved as small `.html` shortcut files that open the page.
- **Always allow on this site** means you won't need to re-click the toolbar button after reloading Brightspace.
- To stop Firefox popping open the downloads panel for every file, set `browser.download.alwaysOpenPanel` to `false` in `about:config`.

## Sending grades to homebase

On a Brightspace tab, click the toolbar button → **Send grades to homebase**. Tick **Keep grades up to date when I open Brightspace** to have it check by itself (at most every three hours) whenever you open Brightspace; Firefox asks once for permission for that site. If homebase runs on a port other than 7070, set it in the popup.

What it reads (`grades.js`, run inside the page): your current courses (`/d2l/api/lp/…/enrollments/myenrollments/`), and per course the grade values, grade objects and categories, the grading scheme, the final grade, and the Assignments and Quizzes lists (due dates, and work that closed with no submission). All GET requests.

### The interface

One request to homebase on this computer:

```
POST http://localhost:7070/api/grades/import
Content-Type: application/json
X-Homebase: 1

{
  "origin": "https://school.brightspace.com",
  "courses": [{
    "org_unit": "123456",                 // Brightspace's course id; courses are matched on it
    "name": "Intro to Programming",
    "code": "CS 101",
    "scheme": "percent",                  // or "points": the course counts points instead of weights
    "final": {"display": "84 %", "score": 84, "out_of": 100},   // or null
    "items": [{
      "bs_id": "998877",                  // grade item id; items are matched on it
      "name": "Assignment 1",
      "score": 18, "out_of": 20,          // null while unmarked
      "weight": 10,                       // percent of the course, or null when Brightspace doesn't say
      "category": "Assignments",
      "due": "2026-10-03",                // YYYY-MM-DD or null
      "bonus": false, "excluded": false,
      "missed": false, "missed_why": "",  // true: closed with nothing submitted, counts as 0
      "display": "90 %",
      "kind": ""                          // "total" for Brightspace's own totals: shown, never counted
    }]
  }]
}
```

homebase answers `{"courses": n, "items": n, "added": n, "new_grades": [{"course", "name", "score", "out_of"}]}`, and the extension shows a notification for new marks. homebase merges rather than replaces: anything you typed or pinned there survives a sync. It only answers requests from localhost that carry the `X-Homebase: 1` header. Any other tool can send grades in this shape.

## License

MIT, see [LICENSE](LICENSE).
