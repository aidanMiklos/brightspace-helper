/* Shared logic: classifying Brightspace topics, filtering, and building folder/file names.
   Runs in the extension page (window.BSD) and in Node for tests (module.exports). */
(function (root) {
  'use strict';

  const CATEGORIES = [
    { id: 'documents', label: 'Documents (PDF, Word, text)', exts: ['pdf', 'doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'epub', 'pages', 'tex'] },
    { id: 'slides', label: 'Slides (PowerPoint, Keynote)', exts: ['ppt', 'pptx', 'pps', 'ppsx', 'odp', 'key'] },
    { id: 'spreadsheets', label: 'Spreadsheets & CSV', exts: ['xls', 'xlsx', 'xlsm', 'csv', 'ods', 'numbers'] },
    { id: 'code', label: 'Code & data files', exts: ['py', 'ipynb', 'java', 'c', 'cpp', 'cc', 'h', 'hpp', 'cs', 'js', 'ts', 'r', 'rmd', 'm', 'mat', 'sql', 'json', 'xml', 'yaml', 'yml', 'sh', 'asm', 's', 'v', 'vhd', 'sv', 'mlx', 'slx', 'dat'] },
    { id: 'archives', label: 'Archives (zip, rar, …)', exts: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz'] },
    { id: 'images', label: 'Images', exts: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'tif', 'tiff', 'heic'] },
    { id: 'audio', label: 'Audio', exts: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'wma'] },
    { id: 'videos', label: 'Videos (video files + video links)', exts: ['mp4', 'mov', 'm4v', 'avi', 'mkv', 'webm', 'wmv', 'flv', 'mpg', 'mpeg', '3gp'] },
    { id: 'pages', label: 'Brightspace web pages (HTML)', exts: ['html', 'htm'] },
    { id: 'links', label: 'External links (saved as shortcuts)', exts: [] },
    { id: 'activities', label: 'Quizzes, assignments & other tools (shortcuts)', exts: [] },
    { id: 'other', label: 'Other files', exts: [] },
  ];

  const CATEGORY_LABEL = Object.fromEntries(CATEGORIES.map(c => [c.id, c.label]));

  // Everything on by default except videos and Brightspace-tool shortcuts.
  const DEFAULT_CATEGORY_STATE = Object.fromEntries(
    CATEGORIES.map(c => [c.id, !['videos', 'activities'].includes(c.id)])
  );

  const EXT_TO_CATEGORY = {};
  for (const c of CATEGORIES) for (const e of c.exts) EXT_TO_CATEGORY[e] = c.id;

  const VIDEO_URL = /(youtube\.com|youtu\.be|vimeo\.com|kaltura|mediaspace|panopto|echo360|yuja|ensemblevideo|mediasite|zoom\.us\/rec|microsoftstream|stream\.aspx|ted\.com\/talks|loom\.com\/share|wistia|dailymotion|mediaLibrary|videoPlayer|\/d2l\/le\/content\/.*\/video)/i;

  function fileNameFromUrl(url) {
    if (!url) return '';
    const path = String(url).split(/[?#]/)[0];
    let name = path.substring(path.lastIndexOf('/') + 1);
    try { name = decodeURIComponent(name); } catch (_) { /* keep raw */ }
    return name;
  }

  function extOf(name) {
    const m = /\.([a-z0-9]{1,8})$/i.exec(name || '');
    return m ? m[1].toLowerCase() : '';
  }

  function classifyTopic(topic, origin) {
    const url = topic.Url || '';
    const type = String(topic.TypeIdentifier || '').toLowerCase();
    const looksLikeFile = type === 'file' || /^\/content\//i.test(url);

    if (looksLikeFile) {
      const ext = extOf(fileNameFromUrl(url)) || extOf(topic.Title);
      return { kind: 'file', category: EXT_TO_CATEGORY[ext] || 'other', ext };
    }
    if (VIDEO_URL.test(url)) return { kind: 'link', category: 'videos', ext: '' };

    let abs = null;
    try { abs = new URL(url, origin || 'https://invalid.local'); } catch (_) { /* ignore */ }
    const internal = !url || url.startsWith('/') ||
      (abs && origin && abs.origin === origin && abs.pathname.startsWith('/d2l/'));
    if (internal) return { kind: 'link', category: 'activities', ext: '' };
    return { kind: 'link', category: 'links', ext: '' };
  }

  function parseKeywords(str) {
    return String(str || '')
      .split(/[,\n]/)
      .map(s => s.trim().toLowerCase())
      .filter(Boolean);
  }

  function evaluate(item, rules) {
    if (!rules.categories[item.category]) {
      return { include: false, reason: `${CATEGORY_LABEL[item.category] || item.category} is turned off` };
    }
    const haystack = (item.title + ' ' + item.modulePath.join(' ')).toLowerCase();
    const kw = parseKeywords(rules.excludeKeywords).find(k => haystack.includes(k));
    if (kw) return { include: false, reason: `Matches excluded keyword “${kw}”` };
    return { include: true, reason: '' };
  }

  function sanitizeSegment(s, max) {
    max = max || 80;
    let out = String(s || '')
      .normalize('NFC')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, '');
    if (!out) out = 'Untitled';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(out)) out = '_' + out;
    if (out.length > max) out = out.slice(0, max).trim().replace(/[.\s]+$/, '');
    return out;
  }

  const pad = n => String(n).padStart(2, '0');

  const ATTR_RE = /(\b(?:href|src)\s*=\s*)(["'])([^"']*)\2/gi;

  function decodeEntities(s) {
    return String(s).replace(/&amp;/gi, '&').replace(/&#38;/g, '&').replace(/&quot;/gi, '"').replace(/&#39;/g, "'");
  }

  // Canonical form of a URL for matching: no hash, resolved "..", lower-case host.
  function normUrl(href, base) {
    try {
      const u = new URL(decodeEntities(href).trim(), base);
      u.hash = '';
      return u.href;
    } catch (_) { return ''; }
  }

  /** True for the topics whose contents are an HTML page we should look inside. */
  function isHtmlPageTopic(topic, origin) {
    const c = classifyTopic(topic, origin);
    return c.kind === 'file' && (c.ext === 'html' || c.ext === 'htm');
  }

  /** Every topic in a table of contents, flattened. */
  function listTopics(toc) {
    const out = [];
    (function walk(mods) {
      for (const m of mods || []) { out.push(...(m.Topics || [])); walk(m.Modules); }
    })(toc && toc.Modules);
    return out;
  }

  /**
   * Links in an HTML page that point to files stored in Brightspace course files
   * (same site, path under /content/), excluding other HTML pages. Returns absolute URLs.
   */
  function extractLinkedFiles(html, pageUrl, origin) {
    const found = [];
    const seen = new Set();
    let m;
    ATTR_RE.lastIndex = 0;
    while ((m = ATTR_RE.exec(String(html || '')))) {
      const abs = normUrl(m[3], pageUrl);
      if (!abs) continue;
      const u = new URL(abs);
      if (origin && u.origin !== origin) continue;
      if (!/^\/content\//i.test(u.pathname)) continue;
      const ext = extOf(fileNameFromUrl(abs));
      if (!ext || ext === 'html' || ext === 'htm') continue;
      const key = u.origin + u.pathname.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(abs);
    }
    return found;
  }

  /**
   * Rewrite href/src values in a saved page: links listed in `replacements` (absUrl -> new value)
   * are pointed at local copies; other relative links are made absolute so they still work offline.
   */
  function rewriteLinks(html, pageUrl, replacements) {
    return String(html || '').replace(ATTR_RE, (all, pre, q, val) => {
      const v = val.trim();
      if (!v || v.startsWith('#') || /^(javascript|mailto|tel|data):/i.test(v)) return all;
      const abs = normUrl(v, pageUrl);
      if (!abs) return all;
      if (replacements && replacements[abs] != null) return pre + q + replacements[abs] + q;
      if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return all;
      return pre + q + abs.replace(/&/g, '&amp;') + q;
    });
  }

  const pathKey = abs => { try { const u = new URL(abs); return u.origin + u.pathname.toLowerCase(); } catch (_) { return abs; } };

  /**
   * Turn a course's table of contents into a flat list of download items.
   * opts: { course:{id,name}, toc, origin, rules, options:{rootFolder, numberPrefix, skipDownloaded}, downloaded:{key:true} }
   */
  function buildCoursePlan(opts) {
    const { course, toc, origin, rules, options } = opts;
    const downloaded = opts.downloaded || {};
    const pageLinks = opts.pageLinks || {}; // topicId -> [absolute file URLs found in that page]
    const items = [];
    const used = new Map();
    const rootParts = [options.rootFolder ? sanitizeSegment(options.rootFolder, 60) : null,
      sanitizeSegment(course.name, 80)].filter(Boolean);

    function uniqueName(folder, base, ext) {
      const key = folder.toLowerCase();
      let set = used.get(key);
      if (!set) { set = new Set(); used.set(key, set); }
      let n = 1, name;
      do {
        name = (n === 1 ? base : `${base} (${n})`) + (ext ? '.' + ext : '');
        n++;
      } while (set.has(name.toLowerCase()));
      set.add(name.toLowerCase());
      return name;
    }

    function children(mod) {
      const list = [];
      (mod.Modules || []).forEach((m, i) => list.push({ m, s: m.SortOrder ?? i, i }));
      (mod.Topics || []).forEach((t, i) => list.push({ t, s: t.SortOrder ?? i, i: 1000 + i }));
      return list.sort((a, b) => (a.s - b.s) || (a.i - b.i));
    }

    function addTopic(t, n, folderParts, titleParts) {
      const c = classifyTopic(t, origin);
      const prefix = options.numberPrefix ? pad(n) + ' - ' : '';
      let base, ext;
      if (c.kind === 'file') {
        ext = c.ext;
        let title = t.Title || fileNameFromUrl(t.Url) || 'Untitled';
        if (ext && title.toLowerCase().endsWith('.' + ext)) title = title.slice(0, -(ext.length + 1));
        base = sanitizeSegment(prefix + title, 90);
      } else {
        ext = 'html';
        base = sanitizeSegment(prefix + (t.Title || 'Link') + ' (link)', 90);
      }
      const folder = rootParts.concat(folderParts).join('/');
      const filename = uniqueName(folder, base, ext);
      const key = `${course.id}:${t.TopicId}:${t.LastModifiedDate || ''}`;

      let absUrl = '';
      try { absUrl = new URL(t.Url || '', origin).href; } catch (_) { /* ignore */ }

      const item = {
        key,
        courseId: String(course.id),
        topicId: t.TopicId,
        title: t.Title || filename,
        modulePath: titleParts,
        kind: c.kind,
        category: c.category,
        ext,
        url: t.Url || '',
        absUrl,
        path: folder + '/' + filename,
        displayPath: folderParts.concat(filename).join(' / '),
      };

      let ev;
      if (t.IsBroken) ev = { include: false, reason: 'Marked as broken in Brightspace' };
      else ev = evaluate(item, rules);
      if (ev.include && options.skipDownloaded && downloaded[key]) {
        ev = { include: false, reason: 'Already downloaded (unchanged)' };
      }
      item.include = ev.include;
      item.reason = ev.reason;
      items.push(item);

      // Files linked from inside an HTML page (e.g. a "Course notes" page listing PDFs).
      const links = pageLinks[String(t.TopicId)];
      if (links && links.length) {
        const pageBase = filename.replace(/\.[^.]+$/, '');
        const subSeg = sanitizeSegment(pageBase + ' files', 90);
        const subFolder = folder + '/' + subSeg;
        item.pageUrl = absUrl;
        item.linkedChildren = [];
        for (const linkUrl of links) {
          const fname = fileNameFromUrl(linkUrl);
          const lext = extOf(fname);
          const lbase = sanitizeSegment(fname.slice(0, -(lext.length + 1)) || 'file', 90);
          const lname = uniqueName(subFolder, lbase, lext);
          const child = {
            key: `${course.id}:link:${pathKey(linkUrl)}`,
            courseId: String(course.id),
            topicId: null,
            title: fname || lname,
            modulePath: titleParts.concat(t.Title || pageBase),
            kind: 'file',
            category: EXT_TO_CATEGORY[lext] || 'other',
            ext: lext,
            url: linkUrl,
            absUrl: linkUrl,
            path: subFolder + '/' + lname,
            displayPath: folderParts.concat(subSeg, lname).join(' / '),
            parentKey: key,
            localHref: encodeURI(subSeg + '/' + lname),
          };
          let cev = evaluate(child, rules);
          if (cev.include && options.skipDownloaded && downloaded[child.key]) {
            cev = { include: false, reason: 'Already downloaded' };
          }
          child.include = cev.include;
          child.reason = cev.reason;
          item.linkedChildren.push(child.key);
          items.push(child);
        }
      }
    }

    function walk(mod, folderParts, titleParts) {
      let n = 0;
      for (const ch of children(mod)) {
        n++;
        if (ch.m) {
          const seg = sanitizeSegment((options.numberPrefix ? pad(n) + ' - ' : '') + (ch.m.Title || 'Module'), 60);
          walk(ch.m, folderParts.concat(seg), titleParts.concat(ch.m.Title || ''));
        } else {
          addTopic(ch.t, n, folderParts, titleParts);
        }
      }
    }

    walk({ Modules: (toc && toc.Modules) || [], Topics: [] }, [], []);

    // A linked file that is also a regular topic elsewhere in the course is only downloaded once.
    const topicFiles = new Map();
    for (const it of items) {
      if (it.topicId != null && it.kind === 'file' && it.absUrl) topicFiles.set(pathKey(it.absUrl), it);
    }
    for (const it of items) {
      if (it.parentKey && topicFiles.has(pathKey(it.absUrl))) {
        const dup = topicFiles.get(pathKey(it.absUrl));
        it.include = false;
        it.reason = `Also a topic in ${dup.modulePath.join(' / ') || 'this course'}`;
      }
    }
    // If a page was already downloaded but it links to new files, save the page again so its links point to them.
    const byKey = new Map(items.map(i => [i.key, i]));
    for (const it of items) {
      if (it.linkedChildren && !it.include && it.reason.startsWith('Already downloaded') &&
          it.linkedChildren.some(k => byKey.get(k).include)) {
        it.include = true;
        it.reason = '';
      }
    }
    return items;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function makeShortcutHtml(title, url) {
    const t = escapeHtml(title), u = escapeHtml(url);
    return `<!doctype html>\n<html><head><meta charset="utf-8"><title>${t}</title>` +
      `<meta http-equiv="refresh" content="0; url=${u}"></head>` +
      `<body><p>Opening <a href="${u}">${t}</a>…</p></body></html>\n`;
  }

  const api = {
    CATEGORIES, CATEGORY_LABEL, DEFAULT_CATEGORY_STATE,
    classifyTopic, evaluate, parseKeywords, sanitizeSegment,
    buildCoursePlan, makeShortcutHtml, extOf, fileNameFromUrl,
    isHtmlPageTopic, listTopics, extractLinkedFiles, rewriteLinks, normUrl,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BSD = api;
})(typeof window !== 'undefined' ? window : globalThis);
