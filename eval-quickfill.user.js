// ==UserScript==
// @name         Course Eval Quick-Fill
// @namespace    evalfill.local
// @version      1.1.1
// @description  Fills Likert-style course-evaluation questions from your own saved rating profile. Never submits.
// @match        https://fallzabdesk.szabist-isb.edu.pk/*
// @match        https://zabdesk.szabist-isb.edu.pk/*
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// ==/UserScript==

/*
 * HOW THIS WORKS
 *  - It scans the page for radio groups, eval-style <select>s and ARIA
 *    radiogroups. No portal-specific selectors required.
 *  - Each detected question gets a rating 1-5 (5 = best) from the rules
 *    below, matched against the question text.
 *  - The rating is mapped onto however many options that question has,
 *    using the option labels ("Strongly agree", "Poor", ...) to work out
 *    which end of the scale is "best", so reversed scales still land right.
 *  - It only clicks inputs. It never clicks submit/save/next.
 *
 * TARGETS
 *  - fallzabdesk.szabist-isb.edu.pk (ZABDesk, classic ASP on IIS). These pages
 *    are table-based, usually one <tr> per question with one radio per <td>
 *    and the anchors ("Excellent", "Good", ...) in a header row. That is why
 *    options are grouped by table row and anchors are read from header cells.
 *  - @noframes is deliberately absent: ZABDesk opens some panels in frames.
 *
 * TUNING
 *  - Edit RULES to change how a question is rated.
 *  - Add the frame's URL to @match if the evaluation opens in an iframe on
 *    another host.
 */

(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * Config
   * ------------------------------------------------------------------ */

  const STORE_KEY = 'evalfill.profile.v1';
  const MARK_ATTR = 'data-evalfill';

  // 5 = most positive answer. Rules are tested top to bottom, first match wins.
  const DEFAULT_PROFILE = {
    defaultRating: 4,
    invertScale: false,
    fillComments: false,
    commentTemplate: '',
    rules: [
      { pattern: '\\boverall\\b|overall (rating|effectiveness|experience|quality)', rating: 5 },
      { pattern: 'clarity|clear(ly)? (explain|present|communicat)|explain(s|ed)? (concepts|material|ideas) clearly|communicat', rating: 5 },
      { pattern: 'organi[sz]ed|prepared|structure|planning|well[- ]planned', rating: 5 },
      { pattern: 'knowledge|expertise|command of (the )?(subject|material)', rating: 5 },
      { pattern: 'enthusias|engag|interesting|motivat|inspir', rating: 5 },
      { pattern: 'availab|office hours|responsive|accessib|approachab|respect|support|helpful', rating: 5 },
      { pattern: 'recommend', rating: 5 },
      { pattern: 'feedback|grading|assessment|fair|consistent|rubric', rating: 4 },
      { pattern: 'workload|amount of work|pace|difficult|challeng', rating: 4 },
    ],
  };

  // Ordered ladder: first match wins. Taking the "largest absolute score"
  // instead would read "Disagree" as positive, because it contains "agree".
  const LADDER = [
    [/strongly disagree|very dissatisfied|very poor|never|not at all|strongly negative|nothing/, -3],
    [/strongly agree|very satisfied|excellent|outstanding|exceptional|always|very effective|very good|definitely|highly|completely/, 3],
    [/somewhat disagree|below average|rarely|seldom|insufficient/, -1],
    [/somewhat agree|above average|usually|generally|satisfactory|mostly/, 1],
    [/disagree|dissatisfied|poor|unsatisfactory|inadequate|inferior|negative|not really/, -2],
    [/agree|satisfied|good|effective|helpful|clear|organized|often|frequently|\byes\b|sufficient|adequate/, 2],
    [/neutral|average|acceptable|fair|moderate|undecided|neither|sometimes|occasionally/, 0],
  ];

  // Placeholder / non-answer options that must never be chosen. Legacy ASP
  // pages often use "-- Select --" or value="0" as the empty choice.
  const SKIP_OPTION = /^[-–—\s]*(select|choose|please\s+select|make\s+a\s+selection|pick\s+one|n\/?a|na|not\s+applicable|no\s+answer|none\s+of\s+the\s+above)[-–—\s]*$/i;

  /* ------------------------------------------------------------------ *
   * Storage
   * ------------------------------------------------------------------ */

  const store = {
    get(key, fallback) {
      try {
        if (typeof GM_getValue === 'function') {
          const v = GM_getValue(key, null);
          return v == null ? fallback : typeof v === 'string' ? JSON.parse(v) : v;
        }
        const raw = localStorage.getItem(key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch (e) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        if (typeof GM_setValue === 'function') {
          GM_setValue(key, JSON.stringify(value));
        } else {
          localStorage.setItem(key, JSON.stringify(value));
        }
      } catch (e) { /* ignore */ }
    },
  };

  function loadProfile() {
    const saved = store.get(STORE_KEY, null) || {};
    const profile = Object.assign({}, DEFAULT_PROFILE, saved);
    profile.rules = (Array.isArray(saved.rules) && saved.rules.length ? saved.rules : DEFAULT_PROFILE.rules)
      .map((r) => ({
        rating: clampRating(r.rating),
        re: compile(r.pattern),
      }))
      .filter((r) => r.re);
    return profile;
  }

  function compile(pattern) {
    try {
      return new RegExp(pattern, 'i');
    } catch (e) {
      return null;
    }
  }

  function clampRating(n) {
    const v = Math.round(Number(n));
    return Number.isFinite(v) ? Math.min(5, Math.max(1, v)) : 4;
  }

  /* ------------------------------------------------------------------ *
   * Small helpers
   * ------------------------------------------------------------------ */

  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

  function fire(el, type) {
    el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
  }

  function isUsable(el) {
    if (!el || el.disabled) return false;
    if (el.type === 'radio' || el.type === 'checkbox') return true;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  function scoreLabel(text) {
    const t = ' ' + String(text || '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ').replace(/\s+/g, ' ') + ' ';
    for (const [re, score] of LADDER) if (re.test(t)) return score;
    return 0;
  }

  function firstNumber(text) {
    const m = String(text || '').match(/-?\d+(\.\d+)?/);
    return m ? parseFloat(m[0]) : null;
  }

  function optionText(input) {
    const tag = input.tagName;
    if (tag === 'OPTION') return clean(input.textContent);

    const label = input.closest('label');
    if (label) {
      const t = clean(label.textContent);
      if (t) return t;
    }
    if (input.id) {
      const forLabel = document.querySelector('label[for="' + (window.CSS && CSS.escape ? CSS.escape(input.id) : input.id) + '"]');
      if (forLabel) {
        const t = clean(forLabel.textContent);
        if (t) return t;
      }
    }
    const sib = input.nextElementSibling;
    if (sib && clean(sib.textContent)) return clean(sib.textContent);
    const cell = input.closest('td, th');
    if (cell) {
      const t = clean(cell.textContent);
      if (t) return t;
    }
    return clean(input.getAttribute('title') || input.value || input.getAttribute('aria-label') || '');
  }

  // Text of the column header above a matrix radio, used when each cell is
  // blank and only the header row carries the "Strongly agree"/"1" labels.
  // Walks every row above within the same table, because the scale row sits
  // at the top and question rows can be dozens deep.
  function columnHeader(input) {
    const cell = input.closest('td, th');
    if (!cell) return '';
    const row = cell.parentElement;
    const colIndex = Array.prototype.indexOf.call(row.cells, cell);
    if (colIndex < 0) return '';

    let scan = row.previousElementSibling;
    for (let i = 0; i < 60 && scan; i++, scan = scan.previousElementSibling) {
      if (!scan.cells || !scan.cells[colIndex]) continue;
      const t = clean(scan.cells[colIndex].textContent);
      if (t && t.length < 60) return t;
    }
    return '';
  }

  // Legacy ZABDesk-style tables: the anchors sit in a header row and the
  // radio cells themselves are blank or hold "1".."5". Resolve per-column
  // first, then fall back to ordinal matching against a header row, and
  // finally to a scale block sitting just above the table.
  function resolveAnchors(options) {
    const perCell = options.map((o) => columnHeader(o.el));
    const filled = perCell.filter(Boolean).length;
    if (filled >= Math.max(2, options.length - 1)) return perCell;

    const first = options[0].el;
    const row = first.closest('tr');
    const table = first.closest('table');
    if (!row) return null;

    const isScaleRow = (texts) =>
      (texts.length === options.length || texts.length === options.length + 1) &&
      texts.filter((t) => scoreLabel(t) !== 0).length >= 2;

    let scan = row.previousElementSibling;
    for (let i = 0; i < 60 && scan; i++, scan = scan.previousElementSibling) {
      const texts = Array.from(scan.cells || []).map((c) => clean(c.textContent)).filter(Boolean);
      if (isScaleRow(texts)) return texts.length === options.length ? texts : texts.slice(1);
    }

    // Some portals put a one-row scale legend in its own small table above.
    let block = table && table.previousElementSibling;
    for (let i = 0; i < 4 && block; i++, block = block.previousElementSibling) {
      for (const r of Array.from(block.querySelectorAll ? block.querySelectorAll('tr') : [])) {
        const texts = Array.from(r.cells || []).map((c) => clean(c.textContent)).filter(Boolean);
        if (isScaleRow(texts)) return texts.length === options.length ? texts : texts.slice(1);
      }
    }
    return null;
  }

  function commonAncestor(nodes) {
    if (!nodes.length) return null;
    let node = nodes[0].parentElement;
    while (node) {
      if (nodes.every((n) => node.contains(n))) return node;
      node = node.parentElement;
    }
    return document.body;
  }

  function unitText(elements) {
    const first = elements[0];

    const fieldset = first.closest('fieldset');
    if (fieldset) {
      const legend = fieldset.querySelector('legend');
      const t = legend && clean(legend.textContent);
      if (t) return t;
    }

    const row = first.closest('tr');
    if (row) {
      for (const cell of Array.from(row.cells)) {
        if (cell.querySelector('input, select, textarea')) continue;
        const t = clean(cell.textContent);
        if (t) return t;
      }
    }

    // Walk outward from the group, taking the nearest preceding text block.
    const container = commonAncestor(elements) || first.parentElement;
    let scope = container;
    for (let depth = 0; depth < 5 && scope && scope !== document.body; depth++, scope = scope.parentElement) {
      const siblings = Array.from(scope.childNodes);
      const firstIdx = siblings.findIndex((n) => n.nodeType === 1 && elements.some((e) => n.contains(e)));
      for (let i = (firstIdx < 0 ? siblings.length : firstIdx) - 1; i >= 0; i--) {
        const t = clean(siblings[i].textContent);
        if (t && t.length >= 2 && t.length <= 300) return t;
      }
      const own = clean(scope.getAttribute && scope.getAttribute('aria-label'));
      if (own) return own;
    }
    return '';
  }

  /* ------------------------------------------------------------------ *
   * Detection
   * ------------------------------------------------------------------ */

  let rowIds = new WeakMap();
  let rowSeq = 0;

  function rowId(row) {
    if (!rowIds.has(row)) rowIds.set(row, 'r' + ++rowSeq);
    return rowIds.get(row);
  }

  function makeOptions(elements, getText) {
    return elements.map((el, i) => {
      const text = clean(getText(el));
      return { el, text, score: scoreLabel(text), numeric: firstNumber(text), index: i };
    });
  }

  function findUnits() {
    const units = [];

    // --- native radio groups ---
    const radios = Array.from(document.querySelectorAll('input[type="radio"]')).filter(isUsable);
    const groups = new Map();

    for (const radio of radios) {
      const row = radio.closest('tr');
      const key = row ? 'row:' + rowId(row) : 'name:' + (radio.name || 'anon');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(radio);
    }

    for (const [key, els] of groups) {
      if (els.length < 2) continue;
      let options = makeOptions(els, optionText).filter((o) => !SKIP_OPTION.test(o.text || ''));

      // Duplicated hidden/visible radios can double the option count.
      if (options.length > 12) {
        const seen = new Set();
        options = options.filter((o) => {
          const k = (o.text || '#' + o.index).toLowerCase();
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      }
      if (options.length < 2) continue;

      // If option labels are blank/numeric, borrow the matrix/header anchors.
      if (options.filter((o) => o.score !== 0).length < 2) {
        const anchors = resolveAnchors(options);
        if (anchors) {
          options = options.map((o, i) => {
            const text = (anchors[i] && clean(anchors[i])) || o.text;
            return Object.assign({}, o, { text, score: scoreLabel(text), numeric: firstNumber(text) });
          });
        }
      }

      // Header anchors can reveal an "N/A" column that the cells hid.
      options = options.filter((o) => !SKIP_OPTION.test(o.text || ''));
      if (options.length < 2) continue;

      // Re-index after any filtering so option.index matches the array.
      options = options.map((o, i) => Object.assign({}, o, { index: i }));

      const label = unitText(els);
      if (!label && options.every((o) => !o.text && o.numeric == null)) continue;

      units.push({ kind: 'radio', key, elements: els, options, label });
    }

    // --- eval-style selects ---
    for (const sel of Array.from(document.querySelectorAll('select')).filter(isUsable)) {
      const raw = Array.from(sel.options).filter((o) => o.value !== '' && !o.disabled);
      if (raw.length < 3 || raw.length > 12) continue;
      const options = makeOptions(raw, (o) => clean(o.textContent))
        .filter((o) => !SKIP_OPTION.test(o.text || ''))
        .map((o, i) => Object.assign({}, o, { index: i }));
      if (options.length < 3) continue;
      const signal = options.filter((o) => o.score !== 0 || o.numeric != null).length;
      const label = unitText([sel]);
      const looksLikeQuestion = /\?/.test(label) || signal >= 2;
      if (!looksLikeQuestion) continue;
      units.push({ kind: 'select', key: 'sel:' + (sel.name || sel.id || units.length), elements: [sel], options, label });
    }

    // --- ARIA radiogroups (custom widgets) ---
    for (const group of Array.from(document.querySelectorAll('[role="radiogroup"]'))) {
      if (group.querySelector('input')) continue;
      const els = Array.from(group.querySelectorAll('[role="radio"]'));
      if (els.length < 2) continue;
      const label = clean(
        group.getAttribute('aria-label') ||
        (group.getAttribute('aria-labelledby') && (document.getElementById(group.getAttribute('aria-labelledby')) || {}).textContent) ||
        unitText(els)
      );
      const options = makeOptions(els, (el) => clean(el.getAttribute('aria-label') || el.textContent));
      units.push({ kind: 'aria', key: 'aria:' + units.length, elements: els, options, label });
    }

    return units;
  }

  /* ------------------------------------------------------------------ *
   * Rating logic
   * ------------------------------------------------------------------ */

  function ratingFor(label, profile) {
    const text = label || '';
    for (const rule of profile.rules) {
      if (rule.re.test(text)) return rule.rating;
    }
    return profile.defaultRating;
  }

  function pickOption(options, target, invert) {
    const n = options.length;
    if (!n) return null;

    const signal = options.filter((o) => o.score !== 0).length;
    const numeric = options.filter((o) => o.numeric != null).length;

    let order;
    if (signal >= 2) {
      order = options.slice().sort(
        (a, b) => (b.score - a.score) || ((b.numeric || 0) - (a.numeric || 0)) || (a.index - b.index)
      );
    } else if (numeric >= 2) {
      order = options.slice().sort((a, b) => ((b.numeric || 0) - (a.numeric || 0)) || (a.index - b.index));
      if (invert) order.reverse(); // "1 = best"
    } else {
      order = options.slice().sort((a, b) => a.index - b.index);
      if (!invert) order.reverse(); // assume left-to-right = worst-to-best
    }

    const rank = Math.round(((5 - clampRating(target)) / 4) * (n - 1));
    return order[Math.max(0, Math.min(n - 1, rank))];
  }

  function answeringUnit(unit) {
    if (unit.kind === 'radio') return unit.elements.some((e) => e.checked);
    if (unit.kind === 'select') {
      // A "-- Select --" option with value="0" must count as unanswered.
      const sel = unit.elements[0];
      return unit.options.some((o) => o.el.value === sel.value);
    }
    if (unit.kind === 'aria') return unit.options.some((o) => o.el.getAttribute('aria-checked') === 'true');
    return false;
  }

  /* ------------------------------------------------------------------ *
   * Filling
   * ------------------------------------------------------------------ */

  let lastRun = null;

  function choose(el) {
    if (el.type === 'radio') {
      el.click();
      if (!el.checked) {
        el.checked = true;
        fire(el, 'input');
        fire(el, 'change');
      }
      return;
    }
    if (el.tagName === 'OPTION') return;
    if (el.getAttribute('role') === 'radio') {
      el.click();
      if (el.getAttribute('aria-checked') !== 'true') {
        el.setAttribute('aria-checked', 'true');
        fire(el, 'change');
      }
    }
  }

  function fillPage(settings) {
    const profile = settings.profile;
    const units = findUnits();
    const changes = [];
    let skipped = 0;

    for (const unit of units) {
      if (settings.blanksOnly && answeringUnit(unit)) { skipped++; continue; }

      const target = ratingFor(unit.label, profile);
      const choice = pickOption(unit.options, target, profile.invertScale);
      if (!choice) continue;

      if (unit.kind === 'radio') {
        if (choice.el.checked) continue;
        const prev = unit.elements.find((e) => e.checked) || null;
        changes.push({ kind: 'radio', prev, next: choice.el, unit });
      } else if (unit.kind === 'select') {
        const sel = unit.elements[0];
        if (sel.value === choice.el.value) continue;
        changes.push({ kind: 'select', sel, prev: sel.value, next: choice.el.value, unit });
      } else {
        const prev = unit.options.find((o) => o.el.getAttribute('aria-checked') === 'true');
        if (prev === choice) continue;
        changes.push({ kind: 'aria', prevEl: prev ? prev.el : null, nextEl: choice.el, unit });
      }
    }

    for (const c of changes) {
      if (c.kind === 'radio') {
        choose(c.next);
        c.next.setAttribute(MARK_ATTR, '1');
      } else if (c.kind === 'select') {
        c.sel.value = c.next;
        fire(c.sel, 'input');
        fire(c.sel, 'change');
        c.sel.setAttribute(MARK_ATTR, '1');
      } else {
        choose(c.nextEl);
        c.nextEl.setAttribute(MARK_ATTR, '1');
      }
    }

    // Optional: drop your comment template into empty comment boxes.
    const commentChanges = [];
    if (settings.comments && profile.commentTemplate) {
      for (const box of Array.from(document.querySelectorAll('textarea'))) {
        if (box.value.trim() || !isUsable(box)) continue;
        commentChanges.push({ el: box, prev: box.value });
        box.value = profile.commentTemplate;
        fire(box, 'input');
        fire(box, 'change');
      }
    }

    lastRun = { changes, commentChanges };
    return { total: units.length, filled: changes.length, skipped, comments: commentChanges.length };
  }

  function undoLast() {
    if (!lastRun) return 0;
    let n = 0;
    for (const c of lastRun.changes) {
      if (c.kind === 'radio') {
        if (c.prev) choose(c.prev);
        else c.next.checked = false;
        c.next.removeAttribute(MARK_ATTR);
      } else if (c.kind === 'select') {
        c.sel.value = c.prev;
        fire(c.sel, 'input');
        fire(c.sel, 'change');
        c.sel.removeAttribute(MARK_ATTR);
      } else {
        if (c.prevEl) choose(c.prevEl);
        else c.nextEl.setAttribute('aria-checked', 'false');
        c.nextEl.removeAttribute(MARK_ATTR);
      }
      n++;
    }
    for (const c of lastRun.commentChanges) {
      c.el.value = c.prev;
      fire(c.el, 'input');
      fire(c.el, 'change');
      n++;
    }
    lastRun = null;
    return n;
  }

  /* ------------------------------------------------------------------ *
   * UI
   * ------------------------------------------------------------------ */

  const state = {
    profile: loadProfile(),
    blanksOnly: true,
    open: false,
  };

  function saveProfile() {
    store.set(STORE_KEY, {
      defaultRating: state.profile.defaultRating,
      invertScale: state.profile.invertScale,
      fillComments: state.profile.fillComments,
      commentTemplate: state.profile.commentTemplate,
      rules: state.profile.rules.map((r) => ({ pattern: r.re.source, rating: r.rating })),
    });
  }

  function injectMarkStyle() {
    const id = 'evalfill-mark-style';
    if (document.getElementById(id)) return;
    const style = document.createElement('style');
    style.id = id;
    style.textContent =
      'input[' + MARK_ATTR + '], select[' + MARK_ATTR + '], [' + MARK_ATTR + '][role="radio"]' +
      '{outline:2px solid #22c55e !important;outline-offset:2px !important;}';
    (document.head || document.documentElement).appendChild(style);
  }

  function buildPanel() {
    injectMarkStyle();

    const host = document.createElement('div');
    host.id = 'evalfill-host';
    document.documentElement.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });

    root.innerHTML = [
      '<style>',
      ':host{all:initial}',
      '*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}',
      '.pill{position:fixed;right:16px;bottom:16px;z-index:2147483647;display:none;align-items:center;gap:6px;',
      'padding:8px 12px;border-radius:999px;border:1px solid #1e293b;background:#0f172a;color:#e2e8f0;',
      'font-size:12px;font-weight:600;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.28)}',
      '.pill:hover{background:#1e293b}',
      '.panel{position:fixed;right:16px;bottom:16px;z-index:2147483647;width:356px;max-height:76vh;display:none;',
      'flex-direction:column;background:#0f172a;color:#e2e8f0;border:1px solid #1e293b;border-radius:12px;',
      'box-shadow:0 12px 40px rgba(0,0,0,.4);overflow:hidden;font-size:13px}',
      '.panel.open{display:flex}',
      '.hd{display:flex;align-items:center;gap:8px;padding:10px 12px;background:#111c33;cursor:move;user-select:none}',
      '.hd b{font-size:13px;letter-spacing:.01em}',
      '.hd .count{font-size:11px;color:#64748b;margin-left:auto}',
      '.x{background:none;border:0;color:#94a3b8;font-size:18px;line-height:1;cursor:pointer;padding:0 2px}',
      '.x:hover{color:#e2e8f0}',
      '.body{padding:12px;overflow:auto;display:flex;flex-direction:column;gap:10px}',
      '.row{display:flex;align-items:center;gap:8px;font-size:12px;color:#cbd5e1}',
      '.row label{flex:1;display:flex;align-items:center;gap:6px;cursor:pointer}',
      'select,input[type=number]{background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:6px;',
      'padding:4px 6px;font-size:12px}',
      'input[type=checkbox]{accent-color:#22c55e;width:14px;height:14px}',
      '.preview{list-style:none;margin:0;padding:0;border-top:1px solid #1e293b;max-height:34vh;overflow:auto}',
      '.preview:empty{display:none}',
      '.preview li{display:flex;gap:8px;padding:6px 2px;border-bottom:1px solid #16233a;align-items:baseline}',
      '.preview .q{flex:1;color:#94a3b8;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;',
      '-webkit-line-clamp:2;-webkit-box-orient:vertical;font-size:11px;line-height:1.35}',
      '.preview .a{color:#4ade80;font-size:11px;white-space:nowrap;max-width:110px;overflow:hidden;',
      'text-overflow:ellipsis}',
      '.actions{display:flex;gap:8px}',
      'button.act{flex:1;padding:8px;border-radius:8px;border:1px solid #334155;background:#1e293b;',
      'color:#e2e8f0;font-size:12px;font-weight:600;cursor:pointer}',
      'button.act:hover{background:#273449}',
      'button.primary{background:#2563eb;border-color:#2563eb;color:#fff}',
      'button.primary:hover{background:#1d4ed8}',
      '.status{font-size:11px;color:#64748b;min-height:14px}',
      '.warn{font-size:11px;color:#fbbf24;display:none}',
      '</style>',

      '<button class="pill" type="button">Eval Fill <span class="c"></span></button>',

      '<div class="panel">',
      '  <div class="hd"><b>Eval Quick-Fill</b><span class="count"></span><button class="x" type="button" title="Close">&times;</button></div>',
      '  <div class="body">',
      '    <div class="row"><label for="ef-default">Default rating (5 = best)</label>',
      '      <select id="ef-default">',
      '        <option value="5">5</option><option value="4">4</option><option value="3">3</option>',
      '        <option value="2">2</option><option value="1">1</option>',
      '      </select></div>',
      '    <div class="row"><label><input type="checkbox" class="invert"> Scale is reversed (1 = best)</label></div>',
      '    <div class="row"><label><input type="checkbox" class="blanks" checked> Only fill unanswered</label></div>',
      '    <div class="row"><label><input type="checkbox" class="comments"> Fill comments with template</label></div>',
      '    <ol class="preview"></ol>',
      '    <div class="actions">',
      '      <button class="act primary fill" type="button">Fill</button>',
      '      <button class="act undo" type="button">Undo</button>',
      '      <button class="act rescan" type="button">Rescan</button>',
      '    </div>',
      '    <div class="status"></div>',
      '    <div class="warn">Numbers look like a reversed scale. Tick the box above if answers land on the wrong end.</div>',
      '    <div class="status">Fills only — review, then submit the form yourself.</div>',
      '  </div>',
      '</div>',
    ].join('');

    const $ = (sel) => root.querySelector(sel);
    const pill = $('.pill');
    const panel = $('.panel');
    const countEl = $('.count');
    const previewEl = $('.preview');
    const statusEl = $('.status');
    const warnEl = $('.warn');

    const defaultSel = $('#ef-default');
    defaultSel.value = String(state.profile.defaultRating);
    $('.invert').checked = state.profile.invertScale;
    $('.comments').checked = state.profile.fillComments;

    function refreshPreview() {
      const units = findUnits();
      countEl.textContent = units.length + ' question' + (units.length === 1 ? '' : 's');
      pill.querySelector('.c').textContent = units.length ? '(' + units.length + ')' : '';
      pill.style.display = units.length >= 2 ? 'inline-flex' : 'none';

      previewEl.textContent = '';
      for (const unit of units.slice(0, 60)) {
        const li = document.createElement('li');
        const q = document.createElement('span');
        q.className = 'q';
        q.textContent = unit.label || '(no question text found)';
        const a = document.createElement('span');
        a.className = 'a';
        const choice = pickOption(unit.options, ratingFor(unit.label, state.profile), state.profile.invertScale);
        a.textContent = choice ? (choice.text || '(option ' + (choice.index + 1) + ')') : '—';
        li.append(q, a);
        previewEl.appendChild(li);
      }

      const numericOnly = units.length > 0 && units.every((u) => u.options.every((o) => o.score === 0));
      warnEl.style.display = numericOnly ? 'block' : 'none';
    }

    pill.addEventListener('click', () => { panel.classList.add('open'); refreshPreview(); });
    $('.x').addEventListener('click', () => panel.classList.remove('open'));

    defaultSel.addEventListener('change', () => {
      state.profile.defaultRating = clampRating(defaultSel.value);
      saveProfile();
      refreshPreview();
    });

    $('.invert').addEventListener('change', (e) => {
      state.profile.invertScale = e.target.checked;
      saveProfile();
      refreshPreview();
    });

    $('.comments').addEventListener('change', (e) => {
      state.profile.fillComments = e.target.checked;
      saveProfile();
    });

    $('.fill').addEventListener('click', () => {
      const res = fillPage({
        profile: state.profile,
        blanksOnly: $('.blanks').checked,
        comments: $('.comments').checked,
      });
      statusEl.textContent =
        'Filled ' + res.filled + ' of ' + res.total +
        (res.skipped ? ' (' + res.skipped + ' already answered)' : '') +
        (res.comments ? ', ' + res.comments + ' comment box(es)' : '') + '.';
      setTimeout(refreshPreview, 60);
    });

    $('.undo').addEventListener('click', () => {
      const n = undoLast();
      statusEl.textContent = n ? 'Reverted ' + n + ' change(s).' : 'Nothing to undo.';
    });

    $('.rescan').addEventListener('click', () => {
      refreshPreview();
      statusEl.textContent = 'Rescanned.';
    });

    // Drag by header
    let drag = null;
    $('.hd').addEventListener('mousedown', (e) => {
      if (e.target.closest('.x')) return;
      const r = panel.getBoundingClientRect();
      drag = { x: e.clientX, y: e.clientY, left: r.left, top: r.top };
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      panel.style.left = r.left + 'px';
      panel.style.top = r.top + 'px';
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      panel.style.left = Math.max(0, drag.left + e.clientX - drag.x) + 'px';
      panel.style.top = Math.max(0, drag.top + e.clientY - drag.y) + 'px';
    });
    window.addEventListener('mouseup', () => { drag = null; });

    window.addEventListener('keydown', (e) => {
      if (e.altKey && e.shiftKey && (e.key === 'E' || e.key === 'e')) {
        e.preventDefault();
        panel.classList.toggle('open');
        if (panel.classList.contains('open')) refreshPreview();
      }
    });

    refreshPreview();
    return { panel, refreshPreview };
  }

  /* ------------------------------------------------------------------ *
   * Boot
   * ------------------------------------------------------------------ */

  let ui = null;

  function boot() {
    if (ui) return;
    ui = buildPanel();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  // Single-page-app portals swap the form without reloading.
  let pending = null;
  const observer = new MutationObserver(() => {
    if (!ui) return;
    clearTimeout(pending);
    pending = setTimeout(() => {
      const panel = ui.panel;
      if (panel.classList.contains('open')) ui.refreshPreview();
      else {
        const n = document.querySelectorAll('input[type="radio"]').length;
        const pill = panel.getRootNode().querySelector('.pill');
        if (pill) {
          pill.style.display = n >= 2 ? 'inline-flex' : 'none';
          pill.querySelector('.c').textContent = n >= 2 ? '(' + findUnits().length + ')' : '';
        }
      }
    }, 700);
  });

  try {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) { /* ignore */ }
})();
