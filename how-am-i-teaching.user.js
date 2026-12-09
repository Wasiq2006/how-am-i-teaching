// ==UserScript==
// @name         How Am I Teaching
// @namespace    tesfill.local
// @version      2.2.0
// @description  Teacher list -> popup asking how to rate -> fills the evaluation -> clicks Next -> next teacher. Stops when the list is exhausted.
// @author       Wasiq Mansoor (wasiqmansoor2006@gmail.com)
// @copyright    2026 Wasiq Mansoor
// @match        https://zabdesk.szabist-isb.edu.pk/tesnew/*
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// ==/UserScript==

/*
 * FLOW (matches the real portal)
 *   StudentData.aspx  -> list of teachers. Script picks the first unrated one.
 *   TES.aspx          -> 18 questions, 4 options. A popup asks how to rate.
 *                        You pick 1-4, it fills every box, clicks Next.
 *   StudentData.aspx  -> back to the list, picks the next unrated teacher.
 *   ...until no unrated teachers remain, then it stops and says so.
 *
 * The popup buttons are built from the option labels actually on the page, so
 * a 4-point or 5-point scale both work. "1" is always the best option
 * (Strongly Agree) and the last number is the worst.
 *
 * Fill never simulates clicks on the radios; it sets the state and fires
 * input/change. That avoids one postback per answer if TES reloads on change.
 */

(function () {
  'use strict';

  const STATE_KEY = 'tesfill.v2';
  const MARK = 'data-tesfill';

  const DEFAULT_STATE = {
    active: false,
    speed: 900,
    done: {},     // "name|course" -> timestamp
    ratings: {},  // "name|course" -> option index chosen (0 = best)
  };

  // Set to false if you want every item rated the same as the number you pick.
  // Note that the TES scale has 4 points (1 Strongly Agree ... 4 Strongly
  // Disagree), so "one step worse" turns Agree into Disagree with no neutral
  // in between. Flip this to false if that feels too harsh.
  const DOWNGRADE_SECONDARY = false;

  // Items that get one step worse than the rest.
  const SECONDARY = [
    /textbook/i,
    /reading\s+assignment/i,
    /pakistani\s+example/i,
    /punctual|starts?\s+(the\s+)?class\s+on\s+time/i,
    /zabdesk/i,
    /syllabus/i,
    /real[-\s]world/i,
    /modern|updated\s+(course\s+)?material/i,
  ];

  const FINAL_RE = /save\s*(&|and)\s*submit|final\s*submit|submit\s+(the\s+)?evaluation|finish|complete/i;
  const SAVE_RE = /^(save|save\s*(&|and)\s*next|next|continue|update|proceed|submit)\b/i;
  const PICK_RE = /^(next|go|evaluate|select|proceed|open|start|continue|submit)\b/i;

  /* ------------------------------------------------------------------ *
   * Storage / helpers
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
      } catch (e) { return fallback; }
    },
    set(key, value) {
      try {
        if (typeof GM_setValue === 'function') GM_setValue(key, JSON.stringify(value));
        else localStorage.setItem(key, JSON.stringify(value));
      } catch (e) { /* ignore */ }
    },
  };

  let state = Object.assign({}, DEFAULT_STATE, store.get(STATE_KEY, {}));
  if (!state.done || typeof state.done !== 'object') state.done = {};
  if (!state.ratings || typeof state.ratings !== 'object') state.ratings = {};

  const save = () => store.set(STATE_KEY, state);
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => clean(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  const isCode = (t) => /^[a-z]{2,4}[-\s]?\d{3,4}$/i.test(clean(t));

  function visible(el) {
    if (!el) return false;
    if (el.type === 'radio' || el.type === 'checkbox') return true;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function textOf(el) {
    // Image buttons (the TES "NEXT" is one) carry no text at all: the label is
    // inside submit.png, so fall back to alt/title/id/name/src.
    if (el.tagName === 'INPUT' && el.type === 'image') {
      return clean([
        el.getAttribute('alt'),
        el.getAttribute('title'),
        el.value,
        el.id,
        el.name,
        el.getAttribute('src'),
      ].filter(Boolean).join(' '));
    }
    return clean(el.value || el.getAttribute('aria-label') || el.textContent);
  }

  function labelFor(input) {
    if (input.id) {
      const esc = window.CSS && CSS.escape ? CSS.escape(input.id) : input.id;
      const l = document.querySelector('label[for="' + esc + '"]');
      if (l && clean(l.textContent)) return clean(l.textContent);
    }
    const wrap = input.closest('label');
    if (wrap && clean(wrap.textContent)) return clean(wrap.textContent);

    const next = input.nextElementSibling;
    if (next && clean(next.textContent)) return clean(next.textContent);

    const cell = input.closest('td, th');
    if (cell) {
      const t = clean(cell.textContent);
      if (t) return t;
      const nextCell = cell.nextElementSibling;
      if (nextCell && clean(nextCell.textContent)) return clean(nextCell.textContent);
    }
    return clean(input.getAttribute('title') || input.value || '');
  }

  /* ------------------------------------------------------------------ *
   * Sentiment
   * ------------------------------------------------------------------ */

  // Ordered: first match wins, so "disagree" is never read as "agree".
  const LADDER = [
    [/strongly disagree|very dissatisfied|very poor|never|not at all|strongly negative|nothing/, -3],
    [/strongly agree|very satisfied|excellent|outstanding|always|very good|definitely|completely/, 3],
    [/somewhat disagree|below average|rarely|seldom|insufficient/, -1],
    [/somewhat agree|above average|usually|generally|mostly|satisfactory/, 1],
    [/disagree|dissatisfied|poor|unsatisfactory|inadequate|inferior|negative|not really/, -2],
    [/agree|satisfied|good|effective|helpful|clear|organized|often|frequently|\byes\b/, 2],
    [/neutral|average|acceptable|fair|moderate|undecided|neither|sometimes|occasionally/, 0],
  ];

  function score(text) {
    const t = ' ' + String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
    for (const [re, v] of LADDER) if (re.test(t)) return v;
    return 0;
  }

  /* ------------------------------------------------------------------ *
   * Reading the evaluation form
   * ------------------------------------------------------------------ */

  let rowSeq = 0;
  const rowIds = new WeakMap();
  function rowKey(row) {
    if (!rowIds.has(row)) rowIds.set(row, 'r' + ++rowSeq);
    return rowIds.get(row);
  }

  function commonAncestor(nodes) {
    let node = nodes[0] && nodes[0].parentElement;
    while (node && !nodes.every((n) => node.contains(n))) node = node.parentElement;
    return node;
  }

  function questionText(els) {
    const first = els[0];

    // Horizontal row: question sits in the row's text-only cell. The TES page
    // puts the Q. No. in its own cell ("1"), so pick the longest real text
    // rather than the first cell.
    const row = first.closest('tr');
    if (row && row.querySelectorAll('input[type="radio"]').length >= 2) {
      let best = '';
      for (const cell of Array.from(row.cells)) {
        if (cell.querySelector('input, select, textarea')) continue;
        const t = clean(cell.textContent);
        if (!t || t.length < 3) continue;
        if (/^\d+[.)]?$/.test(t)) continue;
        if (t.length <= 24 && score(t) !== 0) continue;
        if (t.length > best.length) best = t;
      }
      if (best) return best;
    }

    // Vertical RadioButtonList: text sits before the group container.
    const container = commonAncestor(els) || first.parentElement;
    let scope = container;
    for (let depth = 0; depth < 7 && scope && scope !== document.body; depth++, scope = scope.parentElement) {
      const kids = Array.from(scope.childNodes);
      const start = kids.findIndex((n) => n.nodeType === 1 && n.contains(first));
      for (let i = (start < 0 ? kids.length : start) - 1; i >= 0; i--) {
        const t = clean(kids[i].textContent);
        if (!t || t.length < 2 || t.length > 320) continue;
        if (t.length <= 24 && score(t) !== 0) continue; // scale label, not a question
        if (kids[i].querySelector && kids[i].querySelector('input[type="radio"]')) continue;
        return t;
      }
    }
    return '';
  }

  function units() {
    const radios = Array.from(document.querySelectorAll('input[type="radio"]')).filter((r) => !r.disabled);
    const byName = new Map();

    for (const r of radios) {
      const key = r.name || '__anon:' + (r.closest('tr') ? rowKey(r.closest('tr')) : 'x');
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push(r);
    }

    const out = [];
    for (const [, els] of byName) {
      if (els.length < 2) continue;

      if (els.length > 12) {
        const rows = new Map();
        for (const r of els) {
          const tr = r.closest('tr');
          const k = tr ? rowKey(tr) : '__all';
          if (!rows.has(k)) rows.set(k, []);
          rows.get(k).push(r);
        }
        for (const rowEls of rows.values()) {
          if (rowEls.length >= 2) out.push(makeUnit(rowEls));
        }
        continue;
      }
      out.push(makeUnit(els));
    }
    return out;
  }

  function makeUnit(els) {
    const options = els.map((el, index) => {
      const text = labelFor(el);
      return { el, text, score: score(text), index };
    });
    return {
      els,
      options,
      label: questionText(els),
      row: els[0].closest('tr') || els[0].parentElement,
    };
  }

  // Best -> worst. Leftmost is best when labels are unreadable.
  function order(unit) {
    const opts = unit.options.slice();
    const signal = opts.filter((o) => o.score !== 0).length;
    if (signal >= 2) opts.sort((a, b) => (b.score - a.score) || (a.index - b.index));
    else opts.sort((a, b) => a.index - b.index);
    return opts;
  }

  function choice(unit, rank) {
    const opts = order(unit);
    if (!opts.length) return null;
    return opts[clamp(rank, 0, opts.length - 1)];
  }

  // Plain names for the popup when the page only prints numbers or images.
  const FOUR = ['Strongly Agree', 'Agree', 'Disagree', 'Strongly Disagree'];
  const FIVE = ['Strongly Agree', 'Agree', 'Neutral', 'Disagree', 'Strongly Disagree'];

  function displayLabel(option, rank, count) {
    const t = option && option.text;
    if (t && /[a-z]{3}/i.test(t) && score(t) !== 0) return t;
    if (count === 4) return FOUR[rank] || t || 'Option ' + (rank + 1);
    if (count === 5) return FIVE[rank] || t || 'Option ' + (rank + 1);
    return t || 'Option ' + (rank + 1);
  }

  const isSecondary = (label) => SECONDARY.some((re) => re.test(label || ''));

  function formPresent() {
    const us = units();
    if (us.length < 8) return false;
    // Real evaluation pages repeat the same scale for every question. This
    // keeps a teacher-selection list with a couple of radios from being
    // mistaken for an 18-question form.
    const tally = new Map();
    for (const u of us) tally.set(u.options.length, (tally.get(u.options.length) || 0) + 1);
    let best = 0;
    for (const n of tally.values()) best = Math.max(best, n);
    return best >= Math.ceil(us.length * 0.6);
  }

  /* ------------------------------------------------------------------ *
   * Reading the teacher list
   * ------------------------------------------------------------------ */

  function rowName(row) {
    const cells = Array.from(row.cells || []).map((c) => clean(c.textContent)).filter(Boolean);
    for (const t of cells) {
      if (t.length < 4 || t.length > 70) continue;
      if (isCode(t) || /^\d+$/.test(t)) continue;
      if (!/[a-z]{3}/i.test(t)) continue;
      return t;
    }
    return clean(row.textContent).slice(0, 70);
  }

  function rowCourse(row) {
    const m = clean(row.textContent).match(/\b[A-Z]{2,4}[-\s]?\d{3,4}\b/);
    return m ? m[0] : '';
  }

  function isFinalControl(el) {
    return FINAL_RE.test(textOf(el));
  }

  function pickerButton(exclude) {
    const els = Array.from(document.querySelectorAll('input[type=submit], input[type=button], button, a[role=button]'));
    for (const el of els) {
      if (el === exclude || !visible(el) || isFinalControl(el)) continue;
      if (PICK_RE.test(textOf(el))) return el;
    }
    return null;
  }

  function listCandidates() {
    const out = [];
    const seen = new Set();
    const push = (el, name, course, how, submit) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      out.push({ el, name: clean(name), course: clean(course), how, submit: submit || null });
    };

    // A. Controls that explicitly open TES.aspx.
    for (const el of Array.from(document.querySelectorAll('a[href], a[onclick], [onclick], input[type=button], input[type=submit], button'))) {
      if (!visible(el) || isFinalControl(el)) continue;
      const trig = (el.getAttribute('href') || '') + ' ' + (el.getAttribute('onclick') || '');
      if (!/TES\.aspx/i.test(trig)) continue;
      const row = el.closest('tr') || el.closest('li') || el.parentElement;
      push(el, row ? rowName(row) : textOf(el), row ? rowCourse(row) : '', 'tes-link');
    }

    // B. One radio per teacher plus a Next/Go button.
    if (!out.length) {
      const radios = Array.from(document.querySelectorAll('input[type="radio"]')).filter((r) => !r.disabled && visible(r));
      const rows = new Map();
      for (const r of radios) {
        const row = r.closest('tr') || r.closest('li');
        if (row) rows.set(row, r);
      }
      const submit = pickerButton(null);
      if (rows.size >= 2 && submit) {
        for (const [row, r] of rows) push(r, rowName(row), rowCourse(row), 'radio-row', submit);
      }
    }

    // C. A dropdown of teachers plus a Go button.
    if (!out.length) {
      const submit = pickerButton(null);
      const select = Array.from(document.querySelectorAll('select'))
        .find((s) => visible(s) && Array.from(s.options).filter((o) => o.value && !o.disabled).length >= 2);
      if (submit && select) {
        for (const opt of Array.from(select.options)) {
          if (!opt.value || opt.disabled) continue;
          push({ select, option: opt, type: '__select' }, opt.textContent, '', 'select-option', submit);
        }
      }
    }

    // D. Last resort: a table row with a clickable element that isn't navigation.
    if (!out.length) {
      for (const row of Array.from(document.querySelectorAll('tr'))) {
        const text = clean(row.textContent);
        if (!text || text.length > 180) continue;
        const el = row.querySelector('a[href], a[onclick], button, input[type=button]');
        if (!el || !visible(el) || isFinalControl(el)) continue;
        const name = rowName(row);
        if (!name || /home|logout|sign out|menu|back|help|about|contact|profile/i.test(name)) continue;
        push(el, name, rowCourse(row), 'row-link');
      }
    }

    return out;
  }

  function isDone(name, course) {
    const n = norm(name);
    if (!n) return false;
    const c = norm(course);
    return Object.keys(state.done).some((k) => {
      const [kn, kc] = k.split('|');
      if (kn.indexOf(n) === -1 && n.indexOf(kn) === -1) return false;
      if (c && kc && c !== kc) return false;
      return true;
    });
  }

  function nextTeacher() {
    const candidates = listCandidates();
    for (const c of candidates) {
      if (!isDone(c.name, c.course)) return c;
    }
    return null;
  }

  function openTeacher(c) {
    if (!c) return false;
    if (c.how === 'select-option') {
      c.el.select.value = c.el.option.value;
      c.el.select.dispatchEvent(new Event('input', { bubbles: true }));
      c.el.select.dispatchEvent(new Event('change', { bubbles: true }));
      if (c.submit) { c.submit.click(); return true; }
      return false;
    }
    if (c.how === 'radio-row') {
      // Set the selection without clicking the radio (an ASP.NET radio with
      // AutoPostBack would navigate away before the submit button is pressed).
      c.el.checked = true;
      c.el.dispatchEvent(new Event('change', { bubbles: true }));
      if (c.submit) { c.submit.click(); return true; }
      c.el.click();
      return true;
    }
    c.el.click();
    return true;
  }

  /* ------------------------------------------------------------------ *
   * Teacher identity on the form
   * ------------------------------------------------------------------ */

  function textLines(el) {
    let out = '';
    const walk = (node) => {
      for (const c of Array.from(node.childNodes)) {
        if (c.nodeType === 3) out += c.nodeValue;
        else if (c.nodeType === 1) {
          if (c.tagName === 'BR') out += '\n';
          else {
            walk(c);
            if (/^(DIV|P|TR|LI|TABLE)$/.test(c.tagName)) out += '\n';
          }
        }
      }
    };
    walk(el);
    return out.replace(/\u00a0/g, ' ');
  }

  // The TES form prints the identity in one label:
  //   Faculty: Adeel Ahmed
  //   Course: CSCL 2102 Lab: Data Structures and Algorithms
  //   Class: BCS/BS 3 C
  function identityBlock() {
    const el = document.getElementById('lblName')
      || Array.from(document.querySelectorAll('span,div,td,p'))
        .find((e) => /^\s*(faculty|teacher|instructor)\s*:/im.test(textLines(e)));
    if (!el) return null;

    const out = { teacher: '', course: '', code: '' };
    for (const raw of textLines(el).split(/\r?\n/)) {
      const line = clean(raw);
      if (!line) continue;
      let m = line.match(/^(?:faculty|teacher|instructor|name)\s*[:\-]\s*(.+)$/i);
      if (m && !out.teacher) out.teacher = m[1].slice(0, 90).trim();
      m = line.match(/^course\s*[:\-]\s*(.+)$/i);
      if (m && !out.course) {
        out.course = m[1].slice(0, 120).trim();
        const c = out.course.match(/\b([A-Z]{2,5}[\s-]?\d{3,5})\b/i);
        if (c) out.code = c[1];
      }
    }
    return out.teacher ? out : null;
  }

  function teacherName() {
    const identity = identityBlock();
    if (identity) return identity.teacher;

    const nodes = Array.from(document.querySelectorAll('h1,h2,h3,h4,legend,strong,b,span[id*=lbl],div[class*=title]'));
    const named = [];
    for (const el of nodes) {
      const t = clean(el.textContent);
      if (!t || t.length > 90) continue;
      if (/teacher|instructor|faculty/i.test(t)) named.push(t);
    }
    const explicit = named.find((t) => /name\s*[:\-]/i.test(t) || /teacher\s*:/i.test(t) || /instructor\s*:/i.test(t));
    if (explicit) return explicit;

    // ASP.NET labels like lblTeacherName / lblInstructor hold just the name.
    for (const el of Array.from(document.querySelectorAll('[id]'))) {
      if (!/teacher|instructor|faculty/i.test(el.id)) continue;
      if (el.tagName === 'INPUT' && el.type === 'hidden') continue;
      const t = clean(el.value || el.textContent);
      if (!t || t.length < 3 || t.length > 90) continue;
      if (/evaluation|system|select|choose/i.test(t)) continue;
      if (!/[a-z]{3}/i.test(t)) continue;
      return t;
    }

    const heading = clean((document.querySelector('h1,h2,h3') || {}).textContent);
    if (heading && heading.length <= 90 && !/evaluation system|tes\b/i.test(heading)) return heading;

    const tableName = Array.from(document.querySelectorAll('td, th'))
      .map((c) => clean(c.textContent))
      .find((t) => /^(teacher|instructor|faculty)\s*(name)?\s*[:\-]/i.test(t));
    if (tableName) return tableName;

    return clean(document.title) || 'this teacher';
  }

  function courseName() {
    const identity = identityBlock();
    if (identity && identity.code) return identity.code;

    const body = clean(document.body ? document.body.textContent : '');
    const near = body.match(/(?:course|subject)\s*(?:code|name)?\s*[:\-]?\s*([A-Z]{2,4}[-\s]?\d{3,4})/i);
    if (near) return near[1];
    const m = body.match(/\b[A-Z]{2,4}[-\s]?\d{3,4}\b/);
    return m ? m[0] : '';
  }

  const teacherKey = () => norm(teacherName()) + '|' + norm(courseName());

  /* ------------------------------------------------------------------ *
   * Filling
   * ------------------------------------------------------------------ */

  function setChoice(unit, option) {
    const el = option.el;
    if (!el.checked) {
      el.checked = true;
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
    }
    if (unit.row && unit.row.setAttribute) unit.row.setAttribute(MARK, '1');
  }

  function clearMarks() {
    for (const el of Array.from(document.querySelectorAll('[' + MARK + ']'))) el.removeAttribute(MARK);
  }

  async function fillRank(rank, onStep) {
    const plan = units().map((unit) => {
      const r = DOWNGRADE_SECONDARY && isSecondary(unit.label) ? rank + 1 : rank;
      return { unit, pick: choice(unit, r) };
    }).filter((p) => p.pick);

    for (let i = 0; i < plan.length; i++) {
      setChoice(plan[i].unit, plan[i].pick);
      if (onStep) onStep(i + 1, plan.length);
      if (state.speed > 0) await sleep(state.speed);
    }
    return plan.length;
  }

  function saveButton() {
    const els = Array.from(document.querySelectorAll('input[type=submit], input[type=button], button, a[role=button]'));
    const scored = [];
    for (const el of els) {
      const t = textOf(el);
      if (!t || isFinalControl(el) || !SAVE_RE.test(t) || !visible(el)) continue;
      scored.push({ el, score: /save/i.test(t) ? 3 : /next|continue/i.test(t) ? 2 : 1 });
    }
    scored.sort((a, b) => b.score - a.score);
    if (scored.length) return scored[0].el;

    // ASP.NET sometimes renders the button as a LinkButton: an <a> that posts
    // back through javascript. Only trust anchors that actually post back, so
    // a plain navigation link called "Next" is never clicked here.
    for (const a of Array.from(document.querySelectorAll('a[onclick], a[href^="javascript:"]'))) {
      const t = textOf(a);
      if (!/^(next|save|save\s*(&|and)\s*next|continue|proceed)$/i.test(t)) continue;
      if (isFinalControl(a) || !visible(a)) continue;
      return a;
    }

    // Image buttons: the real TES page uses
    //   <input type="image" name="cmdSubmit" src="images/submit.png">
    // with the word NEXT drawn inside the picture, so there is no text to
    // match. Accept one named/hinted like submit/next/save, or the only image
    // button on the page.
    const images = Array.from(document.querySelectorAll('input[type=image]'))
      .filter((el) => visible(el) && !isFinalControl(el));
    const hinted = images.filter((el) => /submit|next|save|continue|proceed|\bgo\b/i.test(textOf(el)));
    if (hinted.length) return hinted[0];
    if (images.length === 1) return images[0];
    return null;
  }

  function finalButton() {
    const els = Array.from(document.querySelectorAll('input[type=submit], input[type=button], input[type=image], button, a[role=button], a[onclick], a[href^="javascript:"]'));
    for (const el of els) {
      if (visible(el) && isFinalControl(el)) return el;
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * UI
   * ------------------------------------------------------------------ */

  const ui = {};

  function mount() {
    const host = document.createElement('div');
    host.id = 'tesfill-host';
    document.documentElement.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });

    // Material You (M3) tonal palette seeded from zabdesk blue. Flat surfaces
    // only — no gradients anywhere. Dark scheme follows the OS preference.
    root.innerHTML = [
      '<style>',
      ':host{all:initial;',
      '--md-primary:#0b57d0;--md-on-primary:#ffffff;--md-primary-container:#d8e2ff;--md-on-primary-container:#001a41;',
      '--md-surface:#fdfbff;--md-surface-low:#f7f5fa;--md-surface-container:#f0eef4;',
      '--md-surface-high:#eae8ee;--md-surface-highest:#e4e2e8;',
      '--md-on-surface:#1b1b1f;--md-on-surface-variant:#45464f;',
      '--md-outline:#767680;--md-outline-variant:#c6c6d0;',
      '--md-tertiary:#8b4a63;--md-tertiary-container:#ffd9e2;--md-on-tertiary-container:#3b071d;',
      '--md-success:#146c2e;--md-on-success-container:#00210b;--md-success-container:#c4eed0;',
      '--md-error:#ba1a1a;--md-error-container:#ffdad6;--md-on-error-container:#410002;',
      '--md-inverse-surface:#303034;--md-inverse-on-surface:#f3f0f4;',
      '--md-elev-2:0 1px 3px rgba(0,0,0,.14),0 4px 12px rgba(0,0,0,.10);',
      '--md-elev-3:0 2px 6px rgba(0,0,0,.16),0 10px 28px rgba(0,0,0,.14);}',
      '@media (prefers-color-scheme: dark){:host{',
      '--md-primary:#adc6ff;--md-on-primary:#002e69;--md-primary-container:#0842a0;--md-on-primary-container:#d8e2ff;',
      '--md-surface:#121316;--md-surface-low:#1a1b1f;--md-surface-container:#1e1f23;',
      '--md-surface-high:#282a2e;--md-surface-highest:#33353a;',
      '--md-on-surface:#e4e2e6;--md-on-surface-variant:#c6c6d0;',
      '--md-outline:#90909a;--md-outline-variant:#45464f;',
      '--md-tertiary:#ffb0c8;--md-tertiary-container:#6e344b;--md-on-tertiary-container:#ffd9e2;',
      '--md-success:#7bda95;--md-on-success-container:#c4eed0;--md-success-container:#005319;',
      '--md-error:#ffb4ab;--md-error-container:#93000a;--md-on-error-container:#ffdad6;',
      '--md-inverse-surface:#e4e2e6;--md-inverse-on-surface:#303034;',
      '--md-elev-2:0 1px 3px rgba(0,0,0,.5),0 4px 12px rgba(0,0,0,.4);',
      '--md-elev-3:0 2px 6px rgba(0,0,0,.55),0 10px 28px rgba(0,0,0,.45);}}',
      '*{box-sizing:border-box;font-family:Roboto,"Segoe UI",system-ui,-apple-system,sans-serif}',
      '.wrap{position:fixed;inset:0;z-index:2147483647;pointer-events:none}',
      '.backdrop{position:absolute;inset:0;background:rgba(0,0,0,.32);opacity:0;transition:opacity .18s ease;pointer-events:none}',
      '.backdrop.on{opacity:1;pointer-events:auto}',
      '.modal{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:420px;max-width:calc(100vw - 24px);',
      'max-height:calc(100vh - 32px);overflow:auto;background:var(--md-surface);color:var(--md-on-surface);',
      'border-radius:28px;box-shadow:var(--md-elev-3);display:none;font-size:13px;pointer-events:auto}',
      '.modal.on{display:block;animation:m3in .2s cubic-bezier(.2,0,0,1)}',
      '@keyframes m3in{from{opacity:0;transform:translate(-50%,-48%) scale(.98)}to{opacity:1;transform:translate(-50%,-50%) scale(1)}}',
      '.hd{display:flex;align-items:center;gap:8px;padding:16px 20px 0;font-size:12px;font-weight:500;',
      'color:var(--md-on-surface-variant)}',
      '.hd .count{margin-left:auto;background:var(--md-surface-container);color:var(--md-on-surface-variant);',
      'border-radius:999px;padding:3px 9px;font-size:11px;font-weight:500}',
      '.hd .count:empty{display:none}',
      '.bd{padding:12px 20px 20px}',
      '.name{font-size:21px;font-weight:600;line-height:1.25;letter-spacing:-.01em;margin-bottom:7px}',
      '.course{display:inline-flex;align-items:center;gap:6px;background:var(--md-surface-container);',
      'color:var(--md-on-surface-variant);border-radius:8px;padding:3px 9px;font-size:11px;margin-bottom:16px}',
      '.course:empty{display:none}',
      '.course::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--md-tertiary);flex:none}',
      '.ask{font-size:13px;color:var(--md-on-surface-variant);margin-bottom:10px}',
      '.opts{display:grid;grid-template-columns:1fr 1fr;gap:8px}',
      '.opts button{display:flex;align-items:center;gap:10px;padding:10px 12px;min-height:52px;',
      'border-radius:16px;border:1px solid transparent;background:var(--md-surface-container);',
      'color:var(--md-on-surface);font-size:12.5px;font-weight:500;line-height:1.3;',
      'cursor:pointer;text-align:left;transition:background-color .12s ease}',
      '.opts button:hover{background:var(--md-surface-high)}',
      '.opts button:active{background:var(--md-surface-highest)}',
      '.opts button:focus-visible{outline:2px solid var(--md-primary);outline-offset:2px}',
      '.opts button:disabled{opacity:.38;cursor:default}',
      '.opts .n{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;',
      'border-radius:50%;background:var(--md-primary-container);color:var(--md-on-primary-container);',
      'font-size:12px;font-weight:600;flex:none}',
      '.opts .lbl{overflow:hidden}',
      '.bar{height:4px;background:var(--md-surface-highest);border-radius:999px;overflow:hidden;margin-top:14px;display:none}',
      '.bar.on{display:block}',
      '.bar i{display:block;height:100%;width:0;background:var(--md-primary);border-radius:999px;transition:width .12s linear}',
      '.status{margin-top:10px;font-size:12px;color:var(--md-on-surface-variant);line-height:1.45;min-height:17px}',
      '.status.ok{color:var(--md-success)}',
      '.status.warn{color:var(--md-tertiary)}',
      '.status.err{color:var(--md-error)}',
      '.details{display:none;margin-top:12px;max-height:160px;overflow:auto;',
      'background:var(--md-surface-low);border-radius:12px;padding:10px 12px;',
      'scrollbar-width:thin;scrollbar-color:var(--md-outline-variant) transparent}',
      '.details::-webkit-scrollbar{width:8px}',
      '.details::-webkit-scrollbar-thumb{background:var(--md-outline-variant);border-radius:999px}',
      '.details.on{display:block}',
      '.details div{display:flex;gap:10px;padding:4px 0;font-size:11px;line-height:1.4}',
      '.details .q{flex:1;color:var(--md-on-surface-variant)}',
      '.details .a{color:var(--md-primary);font-weight:600;white-space:nowrap}',
      '.tools{display:flex;align-items:center;flex-wrap:wrap;gap:2px 4px;margin-top:12px;font-size:11.5px}',
      '.tools a{color:var(--md-primary);cursor:pointer;text-decoration:none;font-weight:600;',
      'padding:5px 7px;border-radius:8px}',
      '.tools a:hover{background:var(--md-primary-container);color:var(--md-on-primary-container)}',
      '.tools a:focus-visible{outline:2px solid var(--md-primary);outline-offset:1px}',
      '.tools select{margin-left:auto;background:transparent;color:var(--md-on-surface-variant);',
      'border:1px solid var(--md-outline);border-radius:8px;font-size:11px;padding:4px 6px;cursor:pointer}',
      '.tools select:focus-visible{outline:2px solid var(--md-primary);outline-offset:1px}',
      '.foot{display:flex;justify-content:flex-end;gap:4px;margin-top:8px}',
      '.foot button{height:40px;padding:0 14px;border-radius:999px;border:none;background:transparent;',
      'color:var(--md-primary);font-size:12.5px;font-weight:600;cursor:pointer;',
      'transition:background-color .12s ease}',
      '.foot button:hover{background:var(--md-primary-container);color:var(--md-on-primary-container)}',
      '.foot .stop{color:var(--md-on-surface-variant)}',
      '.foot .stop:hover{background:var(--md-surface-high);color:var(--md-on-surface)}',
      '.foot button:focus-visible{outline:2px solid var(--md-primary);outline-offset:2px}',
      '.credit{margin-top:10px;padding-top:9px;border-top:1px solid var(--md-outline-variant);',
      'display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:2px 10px;',
      'font-size:11px;color:var(--md-on-surface-variant)}',
      '.credit a{color:var(--md-primary);text-decoration:none;font-weight:500}',
      '.credit a:hover{text-decoration:underline}',
      '.credit a:focus-visible{outline:2px solid var(--md-primary);outline-offset:1px;border-radius:4px}',
      '.toast{position:absolute;right:18px;bottom:18px;background:var(--md-inverse-surface);',
      'color:var(--md-inverse-on-surface);border-radius:12px;padding:11px 16px;font-size:12px;',
      'box-shadow:var(--md-elev-2);display:none;pointer-events:auto;max-width:320px;line-height:1.4}',
      '.toast.on{display:block}',
      '.pill{position:absolute;right:18px;bottom:18px;display:none;align-items:center;gap:8px;padding:10px 16px;',
      'border-radius:999px;border:1px solid transparent;background:var(--md-primary-container);',
      'color:var(--md-on-primary-container);font-size:12.5px;font-weight:600;cursor:pointer;',
      'box-shadow:var(--md-elev-2);pointer-events:auto;transition:box-shadow .12s ease}',
      '.pill.on{display:inline-flex}',
      '.pill:hover{box-shadow:var(--md-elev-3)}',
      '.pill:focus-visible{outline:2px solid var(--md-primary);outline-offset:2px}',
      '.pill .dot{width:8px;height:8px;border-radius:50%;background:var(--md-success);flex:none}',
      '.pill .n{color:var(--md-on-primary-container);opacity:.7;font-weight:500}',
      '@media (prefers-reduced-motion: reduce){*{transition:none!important;animation:none!important}}',
      '</style>',

      '<div class="wrap">',
      ' <div class="backdrop"></div>',
      ' <div class="modal" role="dialog" aria-modal="true" aria-label="How Am I Teaching">',
      '  <div class="hd"><span>How Am I Teaching</span><span class="count"></span></div>',
      '  <div class="bd">',
      '   <div class="name">…</div>',
      '   <div class="course"></div>',
      '   <div class="ask">How would you rate this teacher?</div>',
      '   <div class="opts"></div>',
      '   <div class="bar"><i></i></div>',
      '   <div class="status"></div>',
      '   <div class="details"></div>',
      '   <div class="tools"><a class="toggle">details</a><a class="reset">reset history</a><a class="debug">copy debug info</a>',
      '    <select class="speed" title="Delay between answers">',
      '     <option value="0">instant</option><option value="300">0.3s</option>',
      '     <option value="900">0.9s</option><option value="1500">1.5s</option></select>',
      '   </div>',
      '   <div class="foot"><button class="skip">Skip teacher</button><button class="stop">Stop</button></div>',
      '   <div class="credit"><span>© 2026 Wasiq Mansoor</span>',
      '    <a href="mailto:wasiqmansoor2006@gmail.com">wasiqmansoor2006@gmail.com</a></div>',
      '  </div>',
      ' </div>',
      ' <div class="toast" role="status" aria-live="polite"></div>',
      ' <button class="pill"><span class="dot"></span> How Am I Teaching <span class="n"></span></button>',
      '</div>',
    ].join('');

    const $ = (s) => root.querySelector(s);
    Object.assign(ui, {
      root,
      backdrop: $('.backdrop'),
      modal: $('.modal'),
      toast: $('.toast'),
      pill: $('.pill'),
      pillCount: $('.pill .n'),
      name: $('.name'),
      course: $('.course'),
      ask: $('.ask'),
      opts: $('.opts'),
      bar: $('.bar'),
      barFill: $('.bar i'),
      status: $('.status'),
      details: $('.details'),
      count: $('.count'),
      speed: $('.speed'),
    });

    ui.pill.addEventListener('click', start);
    $('.stop').addEventListener('click', stop);
    $('.skip').addEventListener('click', skip);
    $('.toggle').addEventListener('click', () => {
      ui.details.classList.toggle('on');
      renderDetails();
    });
    $('.reset').addEventListener('click', resetHistory);
    $('.debug').addEventListener('click', copyDebug);

    ui.speed.value = String(state.speed);
    ui.speed.addEventListener('change', () => {
      state.speed = Number(ui.speed.value) || 0;
      save();
    });

    window.addEventListener('keydown', (e) => {
      if (!ui.modal.classList.contains('on')) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (!/^[1-9]$/.test(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
      const btn = ui.opts.querySelector('[data-rank="' + (Number(e.key) - 1) + '"]');
      if (btn && !btn.disabled) {
        e.preventDefault();
        btn.click();
      }
    });

    observe();
    resume();
  }

  function status(text, kind) {
    ui.status.textContent = text || '';
    ui.status.className = 'status' + (kind ? ' ' + kind : '');
  }

  function showModal(show) {
    ui.modal.classList.toggle('on', show);
    ui.backdrop.classList.toggle('on', show);
    if (show) ui.pill.classList.remove('on');
  }

  function toast(text, ms) {
    ui.toast.innerHTML = '';
    const b = document.createElement('span');
    b.textContent = text;
    ui.toast.appendChild(b);
    ui.toast.classList.add('on');
    clearTimeout(toast._t);
    if (ms) toast._t = setTimeout(() => ui.toast.classList.remove('on'), ms);
  }

  function hideToast() {
    ui.toast.classList.remove('on');
  }

  function renderIdentity() {
    ui.name.textContent = teacherName();
    const c = courseName();
    ui.course.textContent = c ? 'Course ' + c : '';
  }

  function renderOptions() {
    ui.opts.innerHTML = '';
    const us = units();
    if (!us.length) return;

    const opts = order(us[0]);
    opts.forEach((o, rank) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.rank = String(rank);

      const n = document.createElement('span');
      n.className = 'n';
      n.textContent = String(rank + 1);

      const l = document.createElement('span');
      l.className = 'lbl';
      l.textContent = displayLabel(o, rank, opts.length);

      b.append(n, l);
      b.addEventListener('click', () => rate(rank));
      ui.opts.appendChild(b);
    });
  }

  function renderDetails(rank) {
    ui.details.innerHTML = '';
    if (!ui.details.classList.contains('on')) return;
    for (const unit of units()) {
      const opts = order(unit);
      const r = DOWNGRADE_SECONDARY && isSecondary(unit.label) ? (rank || 0) + 1 : (rank || 0);
      const pick = choice(unit, r);
      const row = document.createElement('div');
      const q = document.createElement('span');
      q.className = 'q';
      q.textContent = unit.label || '(question text not found)';
      const a = document.createElement('span');
      a.className = 'a';
      a.textContent = pick ? displayLabel(pick, r, opts.length) : String(r + 1);
      row.append(q, a);
      ui.details.appendChild(row);
    }
  }

  function setBusy(busy) {
    for (const b of ui.opts.querySelectorAll('button')) b.disabled = busy;
  }

  function offerStart() {
    const hasForm = formPresent();
    const cands = hasForm ? 0 : listCandidates().length;
    ui.pill.classList.toggle('on', !ui.modal.classList.contains('on') && (hasForm || cands > 0));
    if (!ui.modal.classList.contains('on')) ui.pillCount.textContent = cands ? '(' + cands + ')' : '';
  }

  /* ------------------------------------------------------------------ *
   * Actions
   * ------------------------------------------------------------------ */

  function start() {
    state.active = true;
    save();
    hideToast();

    if (formPresent()) {
      ask();
      return;
    }

    const next = nextTeacher();
    if (next) {
      toast('Opening ' + next.name + '…');
      setTimeout(() => openTeacher(next), 300);
      return;
    }

    if (listCandidates().length) {
      finished('All ' + Object.keys(state.done).length + ' teachers are already rated.');
      return;
    }

    status('I cannot find the teacher list or an evaluation form on this page.', 'err');
    toast('Could not find teachers on this page.');
    showModal(true);
  }

  function stop() {
    state.active = false;
    save();
    clearMarks();
    showModal(false);
    hideToast();
    offerStart();
  }

  function skip() {
    const name = teacherName();
    const course = courseName();
    try {
      const skipped = JSON.parse(sessionStorage.getItem('tesfill.skipped') || '[]');
      const key = norm(name) + '|' + norm(course);
      if (skipped.indexOf(key) === -1) skipped.push(key);
      sessionStorage.setItem('tesfill.skipped', JSON.stringify(skipped));
    } catch (e) { /* ignore */ }
    showModal(false);
    toast('Skipped ' + name + '. Back to the list…');
    setTimeout(backToList, 200);
  }

  function resetHistory() {
    const n = Object.keys(state.done).length;
    if (!window.confirm('Forget the ' + n + ' teacher(s) marked as rated? This clears my memory only, not the portal.')) return;
    state.done = {};
    state.ratings = {};
    save();
    try { sessionStorage.removeItem('tesfill.skipped'); } catch (e) { /* ignore */ }
    status('History cleared. All teachers are available again.', 'ok');
    offerStart();
  }

  function backToList() {
    const link = Array.from(document.querySelectorAll('a[href]'))
      .find((a) => /StudentData\.aspx/i.test(a.getAttribute('href') || ''));
    if (link) {
      link.click();
      return;
    }
    if (history.length > 1) {
      history.back();
      return;
    }
    location.href = 'StudentData.aspx';
  }

  function ask(attempt) {
    const tries = attempt || 0;
    if (!formPresent()) {
      // ASP.NET can render the question table a moment after the script runs.
      if (state.active && tries < 10) {
        setTimeout(() => ask(tries + 1), 600);
        return;
      }
      resume();
      return;
    }
    hideToast();
    showModal(true);
    renderIdentity();
    renderOptions();
    renderDetails(0);
    setBusy(false);
    ui.ask.textContent = 'How would you rate this teacher?';
    ui.bar.classList.remove('on');
    ui.count.textContent = Object.keys(state.done).length
      ? Object.keys(state.done).length + ' rated'
      : '';
    status('Click an option, or press 1–4.');

    const key = teacherKey();
    const alreadyRated = Boolean(state.done[key]) || isDone(teacherName(), courseName());
    setBusy(alreadyRated);
    if (alreadyRated) {
      status('This teacher is already marked as rated. Reset history only if you intend to rate them again.', 'warn');
    }
    if (!ui.opts.children.length) {
      status('No answer options found on this page. Try "copy debug info".', 'err');
    }
  }

  async function rate(rank) {
    const first = ui.opts.querySelector('button');
    if (first && first.disabled) return;
    if (!formPresent()) {
      status('This page has no evaluation form.', 'err');
      return;
    }

    const key = teacherKey();
    if (state.done[key] || isDone(teacherName(), courseName())) {
      setBusy(true);
      status('This teacher is already marked as rated. Reset history only if you intend to rate them again.', 'warn');
      return;
    }

    setBusy(true);
    ui.ask.textContent = 'Filling answers…';
    ui.bar.classList.add('on');
    ui.barFill.style.width = '0%';
    renderDetails(rank);

    const total = await fillRank(rank, (done, all) => {
      ui.barFill.style.width = Math.round((done / all) * 100) + '%';
      status('Answering ' + done + ' of ' + all + '…');
    });

    if (!total) {
      setBusy(false);
      status('I found no questions to answer. Try "copy debug info".', 'err');
      return;
    }

    state.done[key] = Date.now();
    state.ratings[key] = rank;
    save();

    status('Filled ' + total + ' answers. Clicking Next…', 'ok');
    await sleep(250);

    const btn = saveButton();
    if (btn) {
      sessionStorage.setItem('tesfill.justSaved', key);
      btn.click();
      status('Saved. Returning to the teacher list…', 'ok');
      return;
    }

    setBusy(false);
    const final = finalButton();
    if (final) {
      final.style.outline = '3px solid #f59e0b';
      status('Filled ' + total + '. Last step: click "' + textOf(final) + '" yourself.', 'ok');
      state.active = false;
      save();
      return;
    }

    status('Filled ' + total + ', but I could not find the Next button. Click it yourself.', 'warn');
  }

  /* ------------------------------------------------------------------ *
   * Resume / page-state routing
   * ------------------------------------------------------------------ */

  function resume() {
    offerStart();

    if (!state.active) return;

    // Just came back from a saved form.
    const justSaved = sessionStorage.getItem('tesfill.justSaved');
    if (justSaved) {
      sessionStorage.removeItem('tesfill.justSaved');
    }

    if (formPresent()) {
      ask();
      return;
    }

    // Teacher list: pick the next one, or finish.
    const candidates = listCandidates();
    if (!candidates.length) {
      toast('Waiting for the teacher list. Click Start.');
      return;
    }

    if (justSaved) {
      clearMarks();
    }

    const next = nextTeacher();
    if (next) {
      toast('Opening ' + next.name + '…');
      setTimeout(() => openTeacher(next), 500);
      return;
    }

    finished('All ' + Object.keys(state.done).length + ' teachers are rated.');
  }

  function finished(message) {
    state.active = false;
    save();
    showModal(false);
    offerStart();
    toast(message, 8000);
  }

  function observe() {
    let pending = null;
    const obs = new MutationObserver(() => {
      clearTimeout(pending);
      pending = setTimeout(() => {
        if (!ui.modal.classList.contains('on')) offerStart();
      }, 700);
    });
    try { obs.observe(document.documentElement, { childList: true, subtree: true }); } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ *
   * Debug export
   * ------------------------------------------------------------------ */

  function copyDebug() {
    const summary = {
      url: location.href,
      title: document.title,
      radios: document.querySelectorAll('input[type="radio"]').length,
      checks: document.querySelectorAll('input[type="checkbox"]').length,
      selects: document.querySelectorAll('select').length,
      buttons: Array.from(document.querySelectorAll('input[type=submit], input[type=button], button, a[role=button]'))
        .slice(0, 25)
        .map((el) => ({ tag: el.tagName, type: el.type || '', id: el.id || '', name: el.name || '', text: textOf(el).slice(0, 60) })),
      links: Array.from(document.querySelectorAll('a[href], a[onclick]'))
        .slice(0, 40)
        .map((a) => ({ text: clean(a.textContent).slice(0, 60), href: (a.getAttribute('href') || '').slice(0, 120), onclick: (a.getAttribute('onclick') || '').slice(0, 120) })),
      tables: Array.from(document.querySelectorAll('table')).slice(0, 4).map((t) => ({
        rows: t.rows ? t.rows.length : 0,
        sample: Array.from(t.rows || []).slice(0, 3).map((r) => Array.from(r.cells || []).map((c) => clean(c.textContent).slice(0, 40))),
      })),
      headings: Array.from(document.querySelectorAll('h1,h2,h3,legend')).slice(0, 10).map((h) => clean(h.textContent).slice(0, 80)),
    };

    const text = JSON.stringify(summary, null, 1);
    const done = () => status('Page info copied. Paste it to me and I will pin the selectors.', 'ok');

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }

    function fallbackCopy() {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); }
      catch (e) { status('Could not copy. Open the console and read window.__tesfillDebug.', 'err'); window.__tesfillDebug = summary; }
      ta.remove();
    }
  }

  /* ------------------------------------------------------------------ *
   * Boot
   * ------------------------------------------------------------------ */

  function boot() {
    if (document.getElementById('tesfill-host')) return;
    const style = document.createElement('style');
    style.textContent = '[' + MARK + ']{outline:2px solid #22c55e !important;outline-offset:1px !important}';
    (document.head || document.documentElement).appendChild(style);
    mount();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
