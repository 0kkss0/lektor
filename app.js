/* Lektor: drop in a PDF, hear it read aloud (English or Polish).
   Voice: Google Gemini-TTS narrator (directed like an audiobook narrator) with the user's own key,
   falling back to Google Chirp 3 HD.
   Fallback: the iPhone's built-in voice. Everything is stored on the phone. */
{
'use strict';
const $ = s => document.querySelector(s);
const API = 'https://texttospeech.googleapis.com/v1';
const FREE = 1000000;
const CHUNK = 1000;            // characters per spoken section (about 70 seconds)
const FIRST = 380;             // the first section of a chapter is short, so playback starts within seconds
const SPEEDS = [0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const PREF = ['Charon', 'Algieba', 'Iapetus', 'Orus', 'Achird', 'Enceladus', 'Kore', 'Aoede'];
const SAMPLE = {
  en: 'The morning was cold, and the road ran straight toward the mountains. "Are you sure about this?" she asked quietly. He didn\'t answer. He just smiled, and kept driving.',
  pl: 'Poranek był chłodny, a droga biegła prosto w stronę gór. — Jesteś tego pewien? — zapytała cicho. Nie odpowiedział. Tylko się uśmiechnął i jechał dalej.'
};
/* Gemini narrator: an expressive voice that takes acting directions */
const GEMINI_VOICES = [
  ['Algieba', 'smooth, male'], ['Sadaltager', 'knowledgeable, male'], ['Charon', 'informative, male'], ['Gacrux', 'mature, female'],
  ['Achird', 'friendly, male'], ['Iapetus', 'clear, male'], ['Umbriel', 'easy-going, male'], ['Orus', 'firm, male'],
  ['Sulafat', 'warm, female'], ['Vindemiatrix', 'gentle, female'], ['Achernar', 'soft, female'], ['Aoede', 'breezy, female'],
  ['Kore', 'firm, female'], ['Despina', 'smooth, female'], ['Leda', 'youthful, female'], ['Callirrhoe', 'easy-going, female']
];
const NARRATOR = {
  en: 'You are an award-winning audiobook narrator recording an unabridged audiobook. Read the text exactly as written, word for word: never skip, add, summarise or comment. ' +
    'Perform it the way the best narrators do: warm, intimate and fully engaged, as if telling it to one listener on a long drive. Let the meaning drive your delivery: vary pace, pitch and energy naturally, ' +
    'slow down for important or emotional moments, build tension where the story builds, give dialogue a light, believable touch of character, and pause naturally between paragraphs. ' +
    'For non-fiction, sound like a passionate expert explaining something fascinating to a friend. Never sound flat, robotic or like a news reader.',
  pl: 'Jesteś nagradzanym lektorem audiobooków i nagrywasz pełną, nieskróconą wersję książki. Czytaj tekst dokładnie tak, jak jest napisany, słowo w słowo: niczego nie pomijaj, nie dodawaj, nie streszczaj i nie komentuj. ' +
    'Czytaj tak jak najlepsi polscy lektorzy: ciepło, blisko i z pełnym zaangażowaniem, jakbyś opowiadał jednej osobie podczas długiej jazdy samochodem. Niech sens tekstu prowadzi interpretację: naturalnie zmieniaj tempo, wysokość głosu i energię, ' +
    'zwalniaj w ważnych i emocjonalnych momentach, buduj napięcie, nadaj dialogom lekki, wiarygodny charakter postaci i rób naturalne pauzy między akapitami. ' +
    'W literaturze faktu brzmij jak zafascynowany ekspert, który opowiada coś ciekawego przyjacielowi. Nigdy nie brzmij płasko, mechanicznie ani jak prezenter wiadomości. Mów naturalną, poprawną polszczyzną.'
};
if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';

/* ---------- small helpers ---------- */
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const month = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); };
const fmtH = sec => { const m = Math.max(1, Math.round(sec / 60)); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const set = {
  get key() { return ls.get('key', ''); },
  get voices() { return ls.get('voices', { en: '', pl: '' }); },
  get engine() { return ls.get('engine', 'gemini'); },
  get gmodel() { return ls.get('gmodel', 'gemini-3.1-flash-tts-preview'); },
  get gvoices() { return ls.get('gvoices', { en: 'Algieba', pl: 'Algieba' }); },
  get speed() { return ls.get('speed', 1); },
  get ahead() { return ls.get('ahead', 4); }
};

/* ---------- IndexedDB ---------- */
let dbp;
function db() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('lektor', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('books', { keyPath: 'id' }); r.result.createObjectStore('audio'); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode); const s = t.objectStore(store); let out;
    const r = fn(s); if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
}
const books = {
  all: () => tx('books', 'readonly', s => s.getAll()),
  get: id => tx('books', 'readonly', s => s.get(id)),
  put: b => tx('books', 'readwrite', s => s.put(b)),
  del: id => tx('books', 'readwrite', s => s.delete(id))
};
const acache = {
  get: k => tx('audio', 'readonly', s => s.get(k)).catch(() => null),
  put: (k, v) => tx('audio', 'readwrite', s => s.put(v, k)).catch(() => {}),
  keys: () => tx('audio', 'readonly', s => s.getAllKeys()).catch(() => []),
  del: k => tx('audio', 'readwrite', s => s.delete(k)).catch(() => {}),
  clear: () => tx('audio', 'readwrite', s => s.clear()).catch(() => {})
};
async function trimCache(keepPrefix) {
  const keys = await acache.keys();
  const MAX = 120;
  if (keys.length <= MAX) return;
  const others = keys.filter(k => !String(k).startsWith(keepPrefix));
  const behind = keys.filter(k => String(k).startsWith(keepPrefix) && +String(k).split(':')[1] < (P.i || 0) - 3)
    .sort((x, y) => +String(x).split(':')[1] - +String(y).split(':')[1]);
  for (const k of [...others, ...behind].slice(0, keys.length - MAX)) await acache.del(k);
}

/* ---------- PDF to clean text ---------- */
async function extract(file, prog) {
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
  const pages = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const tc = await page.getTextContent();
    const lines = []; let cur = null;
    const flush = () => { if (cur && cur.s.trim()) lines.push(cur); cur = null; };
    for (const it of tc.items) {
      if (typeof it.str !== 'string') continue;
      const x = it.transform[4], y = it.transform[5];
      const h = Math.abs(it.transform[3]) || it.height || 10;
      if (it.str.trim() === '' && !cur) { if (it.hasEOL) flush(); continue; }
      if (cur && Math.abs(y - cur.y) > Math.max(h, cur.h) * 0.6) flush();
      if (!cur) cur = { s: '', y, x, h, end: x };
      if (cur.s && !/\s$/.test(cur.s) && !/^\s/.test(it.str) && x - cur.end > h * 0.12) cur.s += ' ';
      cur.s += it.str; cur.end = Math.max(cur.end, x + (it.width || 0)); cur.h = Math.max(cur.h, h);
      if (it.hasEOL) flush();
    }
    flush();
    pages.push(lines.map(l => ({ s: l.s.normalize('NFKC').replace(/\s+/g, ' ').trim(), y: l.y, x: l.x, h: l.h, w: l.end - l.x })).filter(l => l.s));
    page.cleanup();
    prog(n / pdf.numPages);
    if (n % 10 === 0) await sleep(0);
  }
  let title = '';
  try { const m = await pdf.getMetadata(); title = (m.info && m.info.Title || '').trim(); } catch {}
  // chapters from the PDF's own bookmarks
  const toc = [];
  try {
    const walk = async (items, lvl) => {
      for (const it of items || []) {
        let page = null;
        try {
          const dest = typeof it.dest === 'string' ? await pdf.getDestination(it.dest) : it.dest;
          if (dest && dest[0]) page = (typeof dest[0] === 'number' ? dest[0] : await pdf.getPageIndex(dest[0])) + 1;
        } catch {}
        const t = String(it.title || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
        if (page && t) toc.push({ t, page, lvl });
        if (it.items && it.items.length && lvl < 4) await walk(it.items, lvl + 1);
      }
    };
    await walk(await pdf.getOutline(), 1);
  } catch {}
  return { pages, title, toc };
}

function median(a) { if (!a.length) return 0; const s = [...a].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; }
function pct(a, p) { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; }

function clean(pages) {
  const DROP = /^[“"‘']?[A-ZĄĆĘŁŃÓŚŹŻ]$/u; // a big decorative first letter ("drop cap") printed on its own
  // 1. drop running headers, footers and page numbers
  const norm = s => s.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  const freq = new Map();
  for (const pl of pages) {
    const edge = new Set([...pl.slice(0, 2), ...pl.slice(-2)].map(l => norm(l.s)));
    edge.forEach(k => freq.set(k, (freq.get(k) || 0) + 1));
  }
  const thr = Math.max(3, pages.length * 0.25);
  const isNum = s => s.length < 12 && !DROP.test(s) && /^[\s\-–—.|]*([0-9]+|[ivxlcdm]+)[\s\-–—.|]*$/i.test(s);
  const kept = pages.map(pl => pl.filter((l, i) => {
    const edge = i < 2 || i >= pl.length - 2;
    if (!edge || DROP.test(l.s)) return true;
    if (isNum(l.s)) return false;
    return !(pages.length >= 4 && freq.get(norm(l.s)) >= thr);
  }));
  // 2. typical line metrics
  const gaps = [], widths = [], heights = [];
  for (const pl of kept) for (let i = 0; i < pl.length; i++) {
    widths.push(pl[i].w); heights.push(pl[i].h);
    if (i) { const g = pl[i - 1].y - pl[i].y; if (g > 0 && g < pl[i].h * 4) gaps.push(g); }
  }
  const gap = median(gaps) || 14, full = pct(widths, 0.8) || 400, hMed = median(heights) || 10;
  // 3. join lines into paragraphs
  const paras = []; let cur = null; let drop = null;
  const end = s => /[.!?…:;"”»)]$/.test(s);
  kept.forEach((pl, pi) => {
    const left = median(pl.map(l => l.x));
    pl.forEach((l, i) => {
      if (DROP.test(l.s)) { drop = { c: l.s, n: 0, y: l.y, h: l.h, pi }; return; }
      if (drop && (++drop.n > 40 || drop.pi !== pi)) drop = null;
      let s = l.s;
      let dropped = false;
      // the drop cap belongs to the lowercase line printed beside it (same height on the page)
      if (drop && /^[a-ząćęłńóśźż]/.test(s) && l.y >= drop.y - drop.h * 0.3 && l.y <= drop.y + drop.h * 1.1) { s = drop.c + s; drop = null; dropped = true; }
      const prev = i ? pl[i - 1] : null;
      const heading = l.h > hMed * 1.25 && s.length < 90;
      let brk = !cur || heading || cur.heading || dropped;
      if (!brk && prev && !DROP.test(prev.s)) {
        const g = prev.y - l.y;
        if (g > gap * 1.45 || g < -gap) brk = true;
        else if (end(prev.s) && prev.w < full * 0.8) brk = true;
        else if (end(prev.s) && l.x - left > hMed * 0.9) brk = true;
      }
      if (!brk && !prev && cur && end(cur.t) && l.x - left > hMed * 0.9) brk = true; // indented first line on a new page
      if (brk) { cur = { t: s, p: pi + 1, heading }; paras.push(cur); return; }
      if (/\p{L}[-­]$/u.test(cur.t) && /^[a-ząćęłńóśźż]/.test(s)) cur.t = cur.t.replace(/[-­]$/, '\u0001') + s; // decided below
      else cur.t += ' ' + s;
    });
  });
  // 4. words split at line ends: "twenty-|three" keeps its hyphen, "remem-|ber" does not
  const words = new Set();
  for (const p of paras) for (const w of p.t.toLowerCase().match(/[\p{L}-]+/gu) || []) words.add(w);
  const fix = t => t
    .replace(/(\p{L}+)\u0001(\p{L}+)/gu, (m, x, y) => words.has((x + y).toLowerCase()) || !words.has((x + '-' + y).toLowerCase()) && /[a-z]{3,}/.test(y) && !/^(one|two|three|four|five|six|seven|eight|nine|year|old|based|free|like|term|time)/i.test(y) ? x + y : x + '-' + y)
    .replace(/­/g, '')
    .replace(/\s*\[(\*|†|‡|\d{1,3})\]/g, '')            // footnote markers like [*] or [12]
    .replace(/_{3,}/g, ' … ')                              // fill-in-the-blank lines
    .replace(/(\d)\. (\d)/g, '$1.$2').replace(/(^|\s)\. (\d)/g, '$1.$2') // ". 340" -> ".340", "3. 21" -> "3.21"
    .replace(/\s+/g, ' ').trim();
  // 5. SHOUTED headings read better in normal case
  const tame = t => {
    const letters = t.replace(/[^\p{L}]/gu, '');
    if (letters.length < 4 || letters !== letters.toUpperCase() || t.length > 160) return t;
    return t.toLowerCase().replace(/(^|[.!?:—–-]\s*|\s)(\p{L})/gu, (m, a, c) => a + c.toUpperCase());
  };
  return paras.map(p => ({ t: fix(p.t), p: p.p, h: p.heading }))
    .map(p => ({ ...p, t: p.t.split(/(?<=\S)\s(?=—\p{Lu}{2,})/u).map(tame).join(' ') }))
    .map(p => ({ ...p, t: tame(p.t).replace(/(\b\p{Lu}{2,}(?:[\s,’'.-]+\p{Lu}{2,})+\b)/gu, m => tame(m)) }))
    .filter(p => /[\p{L}\p{N}]/u.test(p.t));
}

// map bookmarks to sections; find where the real book starts (skip cover, copyright, contents...)
const JUNK = /^(cover|image|title( page)?|copyright|dedication|epigraph|contents|table of contents|also by|praise|spis treści|strona tytułowa|dedykacja|okładka|motto)\b/i;
const MAIN = /^(introduction|preface|foreword|prologue|prolog|author'?s note|chapter\s*(1|one|i)\b|part\s*(1|one|i)\b|1[.:\s]|wstęp|wprowadzenie|przedmowa|słowo wstępne|rozdział\s*(1|i|pierwszy)\b|część\s*(1|i|pierwsza)\b)/i;
function chapters(toc, chunks) {
  const idx = page => { let i = chunks.findIndex(c => c.p >= page); return i < 0 ? chunks.length - 1 : i; };
  const calm = t => { const L = t.replace(/[^\p{L}]/gu, ''); return L.length > 3 && L === L.toUpperCase() ? t.toLowerCase().replace(/(^|[\s:—–-])(\p{L})/gu, (m, a, c) => a + c.toUpperCase()) : t; };
  const list = toc.map(c => ({ t: calm(c.t), i: idx(c.page), lvl: c.lvl, junk: JUNK.test(c.t) }));
  let start = 0;
  if (list.length) {
    // begin at the first real chapter after cover, copyright, contents and similar pages
    const firstReal = list.find(c => !c.junk);
    if (firstReal && list.some(c => c.junk && c.i <= firstReal.i)) start = firstReal.i;
  } else {
    // no bookmarks: if the opening pages look like front matter, jump to the first "Introduction"/"Chapter 1"
    const head = chunks.slice(0, Math.max(3, Math.ceil(chunks.length * 0.08)));
    if (head.some(c => /copyright|isbn|all rights reserved|wszelkie prawa/i.test(c.t))) {
      const k = head.findIndex((c, i) => i > 0 && MAIN.test(c.t.trim()) && !/contents|spis treści/i.test(c.t.slice(0, 200)));
      if (k > 0) start = k;
    }
  }
  if (start > chunks.length * 0.3) start = 0; // never skip a big part of the book by mistake
  return { toc: list, start };
}
function chapterAt(b, i) {
  if (!b.toc || !b.toc.length) return null;
  let cur = null;
  for (const c of b.toc) { if (c.i <= i) cur = c; else break; }
  return cur;
}

function detectLang(paras) {
  const s = paras.slice(0, 400).map(p => p.t).join(' ').slice(0, 40000).toLowerCase();
  const words = Math.max(1, (s.match(/\p{L}+/gu) || []).length);
  const dia = (s.match(/[ąćęłńóśźż]/g) || []).length;
  const w = re => (s.match(re) || []).length;
  const pl = w(/(?<!\p{L})(się|nie|jest|że|oraz|jak|już|tylko|przez|który|która|które|był|była|jego|tego)(?!\p{L})/gu);
  const en = w(/(?<!\p{L})(the|and|of|is|that|with|which|this|for|was|were|you)(?!\p{L})/gu);
  return (dia / words > 0.04 || pl > en) ? 'pl' : 'en';
}

function chunkify(paras, chapterPages = new Set()) {
  const out = []; let cur = null; let lastP = 0; let first = true;
  const push = () => { if (cur && cur.t.trim()) { out.push(cur); first = false; } cur = null; };
  const chapterBreak = () => { push(); first = true; };
  const split = t => t.split(/(?<=[.!?…]["”»)\]’]*)\s+/u);
  for (const para of paras) {
    if (para.p !== lastP && chapterPages.has(para.p)) chapterBreak(); // a chapter in the bookmarks starts a new section
    else if (para.h && cur && cur.t.length > 300) chapterBreak(); // a big heading starts a new section
    lastP = para.p;
    let sents = split(para.t).map(s => s.trim()).filter(Boolean);
    sents = sents.flatMap(s => {
      if (s.length <= CHUNK) return [s];
      const parts = []; let rest = s;
      while (rest.length > CHUNK) {
        let cut = rest.lastIndexOf(', ', CHUNK); if (cut < CHUNK / 2) cut = rest.lastIndexOf(' ', CHUNK); if (cut < 1) cut = CHUNK;
        parts.push(rest.slice(0, cut + 1).trim()); rest = rest.slice(cut + 1);
      }
      if (rest.trim()) parts.push(rest.trim());
      return parts;
    });
    sents.forEach((s, i) => {
      if (cur && cur.t.length + s.length + 2 > (first ? FIRST : CHUNK)) push();
      if (!cur) cur = { t: s, p: para.p };
      else cur.t += (i === 0 ? '\n\n' : ' ') + s;
    });
  }
  push();
  // merge tiny sections (lone headings) into the next one
  const merged = [];
  for (const c of out) {
    const last = merged[merged.length - 1];
    if (last && last.t.length < 200 && last.t.length + c.t.length + 2 <= 600 && !(chapterPages.has(c.p) && c.p !== last.p)) last.t += '\n\n' + c.t;
    else merged.push({ ...c });
  }
  return merged;
}

/* ---------- Google voices ---------- */
let voiceList = ls.get('voiceList', { en: [], pl: [] });
async function gfetch(path, body) {
  const key = set.key;
  if (!key) throw Object.assign(new Error('No Google key'), { code: 'nokey' });
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 120000);
  let r;
  try {
    r = await fetch(API + path + (path.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(key),
      body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal } : { signal: ctl.signal });
  } finally { clearTimeout(to); }
  if (!r.ok) {
    let msg = 'HTTP ' + r.status;
    try { const j = await r.json(); msg = (j.error && j.error.message) || msg; } catch {}
    throw Object.assign(new Error(msg), { code: r.status });
  }
  return r.json();
}
function rank(v) {
  const n = v.name;
  let s = n.includes('Chirp3-HD') ? 0 : n.includes('Chirp-HD') ? 100 : n.includes('Studio') ? 150 : n.includes('Neural2') ? 200 : n.includes('Wavenet') ? 300 : 900;
  const i = PREF.findIndex(p => n.endsWith('-' + p)); s += i < 0 ? 50 : i;
  if (n.startsWith('en-GB')) s += 0.5; else if (n.startsWith('en-AU')) s += 0.7;
  return s;
}
async function loadVoices() {
  const [en, pl] = await Promise.all([gfetch('/voices?languageCode=en'), gfetch('/voices?languageCode=pl-PL')]);
  voiceList = {
    en: (en.voices || []).filter(v => /^en-(US|GB|AU)-/.test(v.name)).sort((a, b) => rank(a) - rank(b)).map(v => ({ name: v.name, g: v.ssmlGender })),
    pl: (pl.voices || []).filter(v => v.name.startsWith('pl-PL-')).sort((a, b) => rank(a) - rank(b)).map(v => ({ name: v.name, g: v.ssmlGender }))
  };
  ls.set('voiceList', voiceList);
  const cur = set.voices;
  for (const l of ['en', 'pl']) if (!voiceList[l].some(v => v.name === cur[l]) && voiceList[l][0]) cur[l] = voiceList[l][0].name;
  ls.set('voices', cur);
  return voiceList;
}
function voiceFor(lang) {
  const name = set.voices[lang] || (lang === 'pl' ? 'pl-PL-Chirp3-HD-Charon' : 'en-US-Chirp3-HD-Charon');
  return { name, languageCode: name.split('-').slice(0, 2).join('-') };
}
const label = n => n ? n.replace(/^[a-z]{2}-[A-Z]{2}-/, '').replace('Chirp3-HD-', 'HD ').replace('Chirp-HD-', 'HD ').replace('Wavenet-', 'WaveNet ').replace('Neural2-', 'Neural ')
  + (n.startsWith('en-GB') ? ' (UK)' : n.startsWith('en-AU') ? ' (AU)' : n.startsWith('en-US') ? ' (US)' : '') : 'iPhone voice';

function b64ToBlob(b64, type) {
  const bin = atob(b64); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type });
}
function addUsage(n) { const k = 'use:' + month(); ls.set(k, ls.get(k, 0) + n); }
const usage = () => ls.get('use:' + month(), 0);
// estimated Google cost in USD this month (Gemini Pro ≈ $1.80, Flash ≈ $0.90 per hour of audio; HD free up to 1M characters)
const RATE = { 'gemini-2.5-pro-tts': 33e-6, 'gemini-2.5-flash-tts': 17e-6, 'gemini-3.1-flash-tts-preview': 17e-6 };
function addCost(usd) { const k = 'cost:' + month(); ls.set(k, ls.get(k, 0) + usd); }
const cost = () => ls.get('cost:' + month(), 0);

/* Which voice is actually in use: Gemini narrator unless it failed on this phone.
   Two routes to the narrator: (A) the Cloud Text-to-Speech key, (B) an optional Gemini API key from aistudio.google.com */
let gemFail = ls.get('gfail', '');
let routeAFail = ls.get('gfailA', '');
const today = () => new Date().toLocaleDateString('en-CA');
const useGemini = () => set.engine === 'gemini' && !gemFail && ls.get('gquota', '') !== today();
function voiceLabel(lang) {
  if (useGemini()) return 'Narrator ' + set.gvoices[lang];
  return label(voiceFor(lang).name);
}
function voiceId(lang) { return useGemini() ? `${set.gmodel}/${set.gvoices[lang]}` : voiceFor(lang).name; }

let asking = null;
async function guard(chars) {
  const allowed = ls.get('allowOver', '') === month();
  const overFree = !useGemini() && usage() + chars > FREE;
  const overSpend = cost() > 25;
  if ((overFree || overSpend) && !allowed) {
    const body = overSpend
      ? `Listening this month has used about $${cost().toFixed(0)} of Google credit (about $1.80 per hour with the narrator voice). Your Google free credit covers this until it runs out, after which your card would be charged.`
      : 'This phone has sent about 1,000,000 characters to Google this month. Continuing costs about $30 per further million characters (roughly $1.70 per hour of listening).';
    asking ||= ask('Monthly check', body, 'Continue this month', 'Stop').finally(() => { asking = null; });
    const ok = await asking;
    if (!ok) throw Object.assign(new Error('Stopped at the monthly limit'), { code: 'limit' });
    ls.set('allowOver', month());
  }
}
// Route A: Cloud Text-to-Speech, Gemini-TTS model, MP3
async function synthGemini(text, lang, model) {
  const j = await gfetch('/text:synthesize', {
    input: { prompt: NARRATOR[lang] || NARRATOR.en, text },
    voice: { languageCode: lang === 'pl' ? 'pl-PL' : 'en-US', name: set.gvoices[lang] || 'Algieba', modelName: model },
    audioConfig: { audioEncoding: 'MP3' }
  });
  addCost(text.length * (RATE[model] || 33e-6));
  return b64ToBlob(j.audioContent, 'audio/mpeg');
}
// Route B: Gemini API (AI Studio key), returns raw 24 kHz PCM which we wrap as WAV
function pcmToWav(b64, rate) {
  const bin = atob(b64), n = bin.length, buf = new ArrayBuffer(44 + n), v = new DataView(buf);
  const w = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n, true);
  const u = new Uint8Array(buf, 44); for (let i = 0; i < n; i++) u[i] = bin.charCodeAt(i);
  return new Blob([buf], { type: 'audio/wav' });
}
async function synthStudio(text, lang, model) {
  const key = ls.get('gkey', '');
  if (!key) throw Object.assign(new Error('No Gemini API key'), { code: 'nokey' });
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 150000);
  let r;
  try {
    r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: (NARRATOR[lang] || NARRATOR.en) + '\n\n' + (lang === 'pl' ? 'TEKST DO PRZECZYTANIA:' : 'TEXT TO READ:') + '\n' + text }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: set.gvoices[lang] || 'Algieba' } } } }
      })
    });
  } finally { clearTimeout(to); }
  if (!r.ok) {
    let msg = 'HTTP ' + r.status, raw = '';
    try { const j = await r.json(); raw = JSON.stringify(j); msg = (j.error && j.error.message) || msg; } catch {}
    // free tier: a daily limit means "come back tomorrow"; a per-minute limit means "wait a moment"
    const code = r.status === 429 && /per.?day|PerDay|daily/i.test(msg + raw) ? 'quota-day' : r.status;
    throw Object.assign(new Error(msg), { code });
  }
  const j = await r.json();
  const part = j.candidates && j.candidates[0] && j.candidates[0].content && (j.candidates[0].content.parts || []).find(p => p.inlineData);
  if (!part) throw Object.assign(new Error('No audio returned'), { code: 400 });
  const m = /rate=(\d+)/.exec(part.inlineData.mimeType || ''); 
  addCost(text.length * (model.includes('2.5-pro') ? 33e-6 : 17e-6));
  return pcmToWav(part.inlineData.data, m ? +m[1] : 24000);
}
const refused = err => [400, 401, 402, 403, 404, 'nokey'].includes(err.code);
async function narrate(text, lang) {
  const A = ['gemini-3.1-flash-tts-preview', 'gemini-2.5-pro-tts', 'gemini-2.5-flash-tts'];
  const orderA = [set.gmodel, ...A.filter(m => m !== set.gmodel)];
  let last;
  if (!routeAFail) {
    for (const m of orderA) {
      try { const blob = await synthGemini(text, lang, m); if (m !== set.gmodel) ls.set('gmodel', m); return blob; }
      catch (err) { last = err; if (!refused(err)) throw err; }
    }
    routeAFail = String(last && last.message); ls.set('gfailA', routeAFail);
  }
  let lastB = null, dayOut = 0;
  if (ls.get('gkey', '')) {
    const B = set.gmodel.includes('2.5-pro') ? ['gemini-2.5-pro-preview-tts', 'gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts'] : ['gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts']; // both Flash models have a free tier
    for (const m of B) {
      try { return await synthStudio(text, lang, m); }
      catch (err) { last = err; lastB = err; if (err.code === 'quota-day') { dayOut++; continue; } if (!refused(err)) throw err; }
    }
  }
  if (dayOut && lastB && lastB.code === 'quota-day') throw Object.assign(new Error('Free narrator limit reached for today'), { code: 'quota-day' });
  const why = lastB ? 'Your Gemini (AI Studio) key was refused: ' + lastB.message
    : /aiplatform|permission/i.test(routeAFail) ? 'Google does not let a plain Cloud key use the narrator voices.' : (routeAFail || 'not available');
  throw Object.assign(new Error(why), { code: 'gemini' });
}
async function synth(text, lang) {
  await guard(text.length);
  if (useGemini()) {
    try { return await narrate(text, lang); }
    catch (err) {
      if (err.code === 'quota-day') {
        // free daily allowance used up: plain HD voice until tomorrow, narrator comes back by itself
        ls.set('gquota', today());
        status('Free narrator time for today is used up. HD voice until tomorrow.');
        if (P.book) renderChunk();
        const j = await gfetch('/text:synthesize', { input: { text }, voice: voiceFor(lang), audioConfig: { audioEncoding: 'MP3' } });
        addUsage(text.length);
        return b64ToBlob(j.audioContent, 'audio/mpeg');
      }
      if (err.code !== 'gemini') throw err;
      // narrator not available with these keys: remember why, use the HD voice so playback never stops
      gemFail = err.message; ls.set('gfail', gemFail);
      status('Narrator voice not available, using HD voice. See Settings.');
      if (P.book) renderChunk();
    }
  }
  const j = await gfetch('/text:synthesize', { input: { text }, voice: voiceFor(lang), audioConfig: { audioEncoding: 'MP3' } });
  addUsage(text.length);
  return b64ToBlob(j.audioContent, 'audio/mpeg');
}

/* ---------- dialogs ---------- */
function ask(title, body, yes, no) {
  return new Promise(res => {
    const d = $('#ask');
    $('#askT').textContent = title; $('#askB').textContent = body; $('#askYes').textContent = yes; $('#askNo').textContent = no;
    const done = v => { $('#askYes').onclick = $('#askNo').onclick = null; if (d.open) d.close(); res(v); };
    $('#askYes').onclick = () => done(true); $('#askNo').onclick = () => done(false);
    d.oncancel = e => { e.preventDefault(); done(false); };
    if (!d.open) d.showModal();
  });
}

/* ---------- library ---------- */
async function renderLib() {
  const list = (await books.all()).sort((a, b) => (ls.get('pos:' + b.id, {}).at || b.added) - (ls.get('pos:' + a.id, {}).at || a.added));
  $('#keyBanner').classList.toggle('hidden', !!(set.key || ls.get('gkey', '')));
  const el = $('#books');
  if (!list.length) { el.innerHTML = '<div class="empty">Tap <b>Add PDF</b> and pick a book from Files. It starts reading right away.</div>'; return; }
  el.innerHTML = list.map(b => {
    const pos = ls.get('pos:' + b.id, { i: 0 });
    const done = b.chunks.length ? pos.i / b.chunks.length : 0;
    const left = b.chars * (1 - done) / 15; // about 15 characters per second of speech
    return `<div class="book" data-id="${esc(b.id)}" role="button" tabindex="0"><div class="t">${esc(b.title)}</div>
      <button class="del" data-del="${esc(b.id)}" aria-label="Remove book">×</button>
      <div class="m"><span class="lang">${b.lang.toUpperCase()}</span>${Math.round(done * 100)}% · about ${fmtH(left)} left</div>
      <div class="bar"><i style="width:${(done * 100).toFixed(1)}%"></i></div></div>`;
  }).join('');
}
$('#books').addEventListener('click', async e => {
  const del = e.target.closest('[data-del]');
  if (del) {
    e.stopPropagation();
    const b = await books.get(del.dataset.del);
    if (await ask('Remove book?', `"${b.title}" will be removed from Lektor. The PDF in Files is not touched.`, 'Remove', 'Keep')) {
      await books.del(b.id); localStorage.removeItem('pos:' + b.id); renderLib();
    }
    return;
  }
  const card = e.target.closest('.book');
  if (card) { unlockAudio(); openBook(card.dataset.id, true); }
});
$('#books').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.classList.contains('book')) openBook(e.target.dataset.id, true); });

$('#file').addEventListener('click', () => unlockAudio());
$('#file').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  const busy = $('#busy'); busy.classList.remove('hidden'); $('#busyT').textContent = 'Reading “' + f.name + '”…'; $('#busyBar').style.width = '0';
  try {
    const { pages, title, toc } = await extract(f, p => { $('#busyBar').style.width = (p * 100).toFixed(0) + '%'; });
    const paras = clean(pages);
    const chars = paras.reduce((n, p) => n + p.t.length, 0);
    busy.classList.add('hidden');
    if (chars < 200) {
      await ask('No text found', 'This PDF looks like scanned pages (pictures of text). Lektor needs a PDF with real text. Try another copy of the book.', 'OK', 'Close');
      return;
    }
    const name = f.name.replace(/\.pdf$/i, '').replace(/_+/g, ' ').trim();
    const chunks = chunkify(paras, new Set(toc.map(c => c.page)));
    const b = { id: 'b' + Date.now().toString(36), title: (title && title.length > 3 && !/untitled|microsoft word|^document/i.test(title)) ? title : name,
      lang: detectLang(paras), pages: pages.length, chunks, chars, added: Date.now(), ...chapters(toc, chunks) };
    await books.put(b);
    renderLib();
    openBook(b.id, true);
  } catch (err) {
    busy.classList.add('hidden');
    await ask('Could not open this PDF', String(err && err.message || err), 'OK', 'Close');
  }
});

/* ---------- player ---------- */
const audio = $('#audio');
const P = { book: null, i: 0, playing: false, engine: 'google', urls: new Map(), pending: new Map(), gen: 0, devSent: 0, unlocked: false };
const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';

function unlockAudio() {
  // iOS: touch the audio element inside a tap so later playback is allowed
  if (P.unlocked) return; P.unlocked = true;
  try { audio.src = SILENCE; const p = audio.play(); if (p) p.then(() => audio.pause()).catch(() => {}); } catch {}
}
function savePos(t) {
  if (!P.book) return;
  const cur = (t ?? (P.engine === 'google' ? audio.currentTime : 0)) || 0;
  ls.set('pos:' + P.book.id, { i: P.i, t: Math.max(0, cur), at: Date.now() });
}
function status(s) { $('#pStatus').textContent = s || ''; }
function setPlayIcon(on) {
  $('#icoPlay').classList.toggle('hidden', on); $('#icoPause').classList.toggle('hidden', !on);
  $('#play').setAttribute('aria-label', on ? 'Pause' : 'Play');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = on ? 'playing' : 'paused';
}
function renderChunk() {
  const b = P.book, c = b.chunks[P.i];
  $('#pText').textContent = c ? c.t : '';
  $('#pText').scrollTop = 0;
  $('#seek').max = b.chunks.length - 1; $('#seek').value = P.i;
  const done = P.i / b.chunks.length;
  const ch = chapterAt(b, P.i);
  $('#pChap').textContent = ch ? ch.t : '';
  $('#chapBtn').classList.toggle('hidden', !(b.toc && b.toc.length));
  $('#pMeta').textContent = `Page ${c ? c.p : b.pages} of ${b.pages} · ${Math.round(done * 100)}% · about ${fmtH(b.chars * (1 - done) / 15)} left`;
  $('#langChip').textContent = b.lang === 'pl' ? 'Polski' : 'English';
  $('#voiceChip').textContent = P.engine === 'google' ? voiceLabel(b.lang) : 'iPhone voice';
  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: ch ? ch.t : b.title, artist: b.title, album: `Lektor · ${Math.round(done * 100)}%`,
        artwork: [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }, { src: 'icon-192.png', sizes: '192x192', type: 'image/png' }] });
    } catch {}
  }
}

async function openBook(id, autoplay) {
  stopAll();
  const b = await books.get(id); if (!b) return;
  P.urls.forEach(u => URL.revokeObjectURL(u)); P.urls.clear(); P.pending.clear();
  P.book = b;
  const pos = ls.get('pos:' + id, { i: b.start || 0, t: 0 });
  P.i = Math.min(pos.i || 0, b.chunks.length - 1); P.devSent = 0;
  P.engine = (set.key || ls.get('gkey', '')) ? 'google' : 'device';
  $('#lib').classList.add('hidden'); $('#player').classList.remove('hidden');
  $('#pTitle').textContent = b.title;
  renderSpeeds(); renderChunk(); setPlayIcon(false); status('');
  if (autoplay) play(Math.max(0, (pos.t || 0) - 3));
}
function closeBook() {
  savePos(); stopAll(); P.book = null;
  $('#player').classList.add('hidden'); $('#lib').classList.remove('hidden');
  renderLib();
}

function ckey(i) { return `${P.book.id}:${i}:${voiceId(P.book.lang)}`; }
function getUrl(i) {
  if (P.urls.has(i)) return Promise.resolve(P.urls.get(i));
  if (P.pending.has(i)) return P.pending.get(i);
  const b = P.book, k = ckey(i);
  const pr = (async () => {
    let blob = await acache.get(k);
    if (!blob) {
      for (let tries = 1; ; tries++) {
        try { blob = await synth(b.chunks[i].t, b.lang); break; }
        catch (err) {
          if (err.code === 'limit' || err.code === 'nokey' || err.code === 400 || err.code === 403 || tries >= 4) throw err;
          await sleep((err.code === 429 ? 12000 : 1500) * tries); // per-minute limit: wait and retry
        }
      }
      acache.put(`${b.id}:${i}:${voiceId(b.lang)}`, blob); trimCache(b.id + ':');
    }
    const url = URL.createObjectURL(blob);
    if (P.book === b) P.urls.set(i, url);
    return url;
  })();
  P.pending.set(i, pr);
  pr.then(() => P.pending.delete(i), () => P.pending.delete(i));
  return pr;
}
function prefetch() {
  if (P.engine !== 'google' || !P.book) return;
  const n = P.book.chunks.length;
  // one after another, so the next section is always ready first
  const start = P.i, book = P.book, todo = [];
  for (let j = 1; j <= set.ahead * 2 && start + j < n; j++) todo.push(start + j); // sections are ~70 s, so ahead*2
  const worker = async () => {
    while (todo.length) {
      if (P.book !== book || P.i - start > 3) return;
      const k = todo.shift();
      try { await getUrl(k); } catch { return; }
    }
  };
  worker(); if (!(routeAFail && ls.get('gkey', ''))) setTimeout(worker, 400); // two at a time on paid keys, one at a time on the free tier
  for (const k of [...P.urls.keys()]) if (k < P.i - 2) { URL.revokeObjectURL(P.urls.get(k)); P.urls.delete(k); }
}

async function play(t) {
  if (!P.book) return;
  if (P.engine === 'device') return devPlay();
  const gen = ++P.gen, i = P.i;
  P.playing = true; setPlayIcon(true);
  if (!P.urls.has(i)) status(useGemini() ? 'Narrator is preparing the next part…' : 'Preparing voice…');
  let url;
  try { url = await getUrl(i); }
  catch (err) {
    if (gen !== P.gen) return;
    P.playing = false; setPlayIcon(false); status('');
    if (err.code === 'limit') return;
    const msg = err.code === 'nokey' ? 'No Google key is set.' :
      (err.code === 400 || err.code === 403) ? 'Google refused the request: ' + err.message :
      navigator.onLine === false ? 'No internet connection right now.' : 'Google voice failed: ' + err.message;
    if (await ask('Natural voice not available', msg + ' Use the iPhone voice for now?', 'Use iPhone voice', 'Cancel')) { P.engine = 'device'; renderChunk(); devPlay(); }
    return;
  }
  if (gen !== P.gen) return;
  status('');
  audio.src = url;
  audio.defaultPlaybackRate = audio.playbackRate = set.speed;
  if (t) audio.addEventListener('loadedmetadata', () => {
    const d = audio.duration || 0;
    audio.currentTime = t < 0 ? Math.max(0, d + t) : Math.min(t, Math.max(0, d - 1));
  }, { once: true });
  try { await audio.play(); audio.playbackRate = set.speed; }
  catch (err) { if (gen === P.gen) { P.playing = false; setPlayIcon(false); status('Tap play to start'); } return; }
  prefetch();
}
function pause() {
  P.playing = false; P.gen++;
  if (P.engine === 'device') speechSynthesis.cancel();
  else { audio.pause(); savePos(); }
  setPlayIcon(false); status('');
}
function stopAll() { P.gen++; P.playing = false; try { audio.pause(); } catch {} try { speechSynthesis.cancel(); } catch {} }
function go(i, t) {
  if (!P.book) return;
  i = Math.max(0, Math.min(P.book.chunks.length - 1, i));
  const was = P.playing;
  stopAll(); P.i = i; P.devSent = 0; savePos(t > 0 ? t : 0); renderChunk();
  if (was) play(t); else setPlayIcon(false);
}
function skip(sec) {
  if (!P.book) return;
  if (P.engine === 'device') { go(sec < 0 ? (P.devSent < 2 ? P.i - 1 : P.i) : P.i + 1); return; }
  if (!audio.src || audio.src === SILENCE) return;
  const t = audio.currentTime + sec;
  if (t < 0) { if (P.i > 0) go(P.i - 1, t); else audio.currentTime = 0; }
  else if (audio.duration && t > audio.duration) go(P.i + 1);
  else audio.currentTime = t;
  savePos();
}

audio.addEventListener('ended', () => {
  if (!P.playing || !P.book || P.engine !== 'google') return;
  if (P.i + 1 >= P.book.chunks.length) { P.playing = false; setPlayIcon(false); status('Finished: the end of the book.'); savePos(0); return; }
  P.i++; savePos(0); renderChunk(); play(0);
});
let lastSave = 0;
audio.addEventListener('timeupdate', () => { if (P.engine === 'google' && Date.now() - lastSave > 4000) { lastSave = Date.now(); savePos(); } });
audio.addEventListener('pause', () => {
  // paused from outside (lock screen, CarPlay, a phone call)
  if (P.playing && P.engine === 'google' && !audio.ended && audio.currentTime > 0 && audio.src !== SILENCE) { P.playing = false; setPlayIcon(false); savePos(); }
});
audio.addEventListener('play', () => { if (P.book && P.engine === 'google' && audio.src !== SILENCE) { P.playing = true; setPlayIcon(true); } });
audio.addEventListener('waiting', () => { if (P.playing) status('Buffering…'); });
audio.addEventListener('playing', () => status(''));

/* iPhone voice fallback (works while the screen is on) */
function bestDeviceVoice(lang) {
  const vs = speechSynthesis.getVoices().filter(v => v.lang.toLowerCase().startsWith(lang));
  const score = v => (/premium/i.test(v.name) ? 0 : /enhanced|rozszerz|ulepsz/i.test(v.name) ? 1 : 2);
  return vs.sort((a, b) => score(a) - score(b))[0] || null;
}
function devPlay() {
  const b = P.book; if (!b) return;
  const gen = ++P.gen; P.playing = true; setPlayIcon(true); status('');
  const sents = b.chunks[P.i].t.match(/[^.!?…]+[.!?…]*\s*/gu) || [b.chunks[P.i].t];
  const v = bestDeviceVoice(b.lang);
  const speakFrom = k => {
    if (gen !== P.gen) return;
    if (k >= sents.length) {
      if (P.i + 1 >= b.chunks.length) { P.playing = false; setPlayIcon(false); status('Finished.'); return; }
      P.i++; P.devSent = 0; savePos(0); renderChunk(); devPlay(); return;
    }
    P.devSent = k;
    const u = new SpeechSynthesisUtterance(sents[k]);
    u.lang = b.lang === 'pl' ? 'pl-PL' : 'en-US'; if (v) u.voice = v; u.rate = set.speed;
    u.onend = () => speakFrom(k + 1);
    u.onerror = () => { if (gen === P.gen) setTimeout(() => speakFrom(k + 1), 50); };
    speechSynthesis.speak(u);
  };
  speechSynthesis.cancel();
  speakFrom(P.devSent || 0);
}

/* controls */
function playPause() {
  if (!P.book) return;
  unlockAudio();
  if (P.playing) return pause();
  if (P.engine === 'google' && audio.src && audio.src === P.urls.get(P.i) && audio.currentTime > 0 && !audio.ended) {
    P.playing = true; setPlayIcon(true); audio.playbackRate = set.speed; audio.play().catch(() => {}); return;
  }
  play(ls.get('pos:' + P.book.id, {}).t || 0);
}
$('#play').onclick = playPause;
$('#b15').onclick = () => skip(-15);
$('#f30').onclick = () => skip(30);
function chapterJump(dir) {
  const b = P.book; if (!b) return;
  const list = (b.toc || []).filter(c => !c.junk);
  if (!list.length) return go(P.i + dir);
  const starts = [...new Set(list.map(c => c.i))].sort((x, y) => x - y);
  if (dir > 0) { const n = starts.find(i => i > P.i); go(n ?? P.i + 1); return; }
  const curStart = [...starts].reverse().find(i => i <= P.i);
  const playedInto = P.engine === 'google' ? audio.currentTime : 0;
  if (curStart != null && (P.i > curStart || playedInto > 8)) return go(curStart);
  const prev = [...starts].reverse().find(i => i < P.i);
  go(prev ?? 0);
}
$('#prev').onclick = () => chapterJump(-1);
$('#next').onclick = () => chapterJump(1);
$('#chapBtn').onclick = () => {
  const b = P.book; const cur = chapterAt(b, P.i);
  $('#chapList').innerHTML = (b.toc || []).filter(c => !c.junk).map((c, k) => `<button class="chap${cur && c.i === cur.i && c.t === cur.t ? ' on' : ''}" data-i="${c.i}" style="padding-left:${12 + (c.lvl - 1) * 16}px">${esc(c.t)}</button>`).join('');
  $('#chaps').showModal();
  const on = $('#chapList .on'); if (on) on.scrollIntoView({ block: 'center' });
};
$('#chapList').onclick = e => { const btn = e.target.closest('[data-i]'); if (!btn) return; $('#chaps').close(); P.playing = P.playing || true; go(+btn.dataset.i); };
$('#chapClose').onclick = () => $('#chaps').close();
$('#back').onclick = closeBook;
$('#seek').oninput = e => { const b = P.book, i = +e.target.value, c = b.chunks[i]; $('#pMeta').textContent = `Jump to page ${c.p} of ${b.pages} · ${Math.round(i / b.chunks.length * 100)}%`; };
$('#seek').onchange = e => go(+e.target.value);
function renderSpeeds() {
  $('#speeds').innerHTML = SPEEDS.map(s => `<button class="chip${s === set.speed ? ' on' : ''}" data-s="${s}">${s}×</button>`).join('');
}
$('#speeds').onclick = e => {
  const b = e.target.closest('[data-s]'); if (!b) return;
  ls.set('speed', +b.dataset.s); audio.defaultPlaybackRate = audio.playbackRate = set.speed; renderSpeeds();
  if (P.engine === 'device' && P.playing) devPlay();
};
$('#langChip').onclick = async () => {
  const b = P.book; const to = b.lang === 'pl' ? 'en' : 'pl';
  if (!(await ask('Switch reading language?', `Read this book as ${to === 'pl' ? 'Polish' : 'English'}? Use this only if Lektor guessed the language wrong.`, 'Switch', 'Cancel'))) return;
  b.lang = to; await books.put(b); P.urls.clear(); go(P.i);
};
$('#voiceChip').onclick = () => openSettings();

if ('mediaSession' in navigator) {
  const h = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch {} };
  h('play', () => { if (!P.playing) playPause(); });
  h('pause', () => { if (P.playing) pause(); });
  h('seekbackward', () => skip(-15));
  h('seekforward', () => skip(30));
  h('previoustrack', () => chapterJump(-1));
  h('nexttrack', () => chapterJump(1));
}
document.addEventListener('visibilitychange', () => { if (document.hidden) savePos(); });
window.addEventListener('pagehide', () => savePos());

/* ---------- settings ---------- */
function fillVoiceSelect(sel, lang) {
  if (set.engine === 'gemini') {
    const cur = set.gvoices[lang];
    sel.innerHTML = GEMINI_VOICES.map(([n, d]) => `<option value="${n}"${n === cur ? ' selected' : ''}>${n} · ${d}</option>`).join('');
    return;
  }
  const list = voiceList[lang] || [];
  const cur = voiceFor(lang).name;
  sel.innerHTML = list.length
    ? list.slice(0, 60).map(v => `<option value="${esc(v.name)}"${v.name === cur ? ' selected' : ''}>${esc(label(v.name))}${v.g === 'MALE' ? ' · male' : v.g === 'FEMALE' ? ' · female' : ''}</option>`).join('')
    : `<option value="">${set.key ? 'Tap Test to load voices' : 'Add a Google key first'}</option>`;
}
function renderUsage() {
  const u = usage();
  $('#usage').textContent = `About $${cost().toFixed(2)} of narrator audio this month (paid from your Google credit) · HD voice: ${u.toLocaleString('en-US')} of 1,000,000 free characters`;
}
function renderEngine() {
  const g = set.engine === 'gemini';
  $('#eng').value = set.engine; $('#gmodel').value = set.gmodel;
  $('#gmodelRow').classList.toggle('hidden', !g); $('#gkeyRow').classList.toggle('hidden', !g);
  $('#gstate').classList.toggle('hidden', !(g && gemFail));
  $('#gstateT').textContent = gemFail ? 'The narrator voice did not work with your key, so Lektor is using the HD voice. Google said: ' + gemFail : '';
  fillVoiceSelect($('#vEn'), 'en'); fillVoiceSelect($('#vPl'), 'pl');
}
function openSettings() {
  $('#key').value = set.key; $('#gkey').value = ls.get('gkey', '');
  renderEngine();
  $('#ahead').value = String(set.ahead); renderUsage();
  $('#keyNote').textContent = 'Stored only on this phone.';
  $('#set').showModal();
}
$('#openSet').onclick = openSettings; $('#openSet2').onclick = openSettings; $('#bannerSet').onclick = openSettings;
$('#testKey').onclick = async () => {
  ls.set('key', $('#key').value.trim()); ls.set('gkey', $('#gkey').value.trim());
  $('#keyNote').textContent = 'Checking…';
  let msg = '';
  try { await loadVoices(); msg = `Key works for the HD voice (${voiceList.en.length} English, ${voiceList.pl.length} Polish).`; }
  catch (err) { msg = 'Cloud key problem: ' + err.message + '.'; }
  if (set.engine === 'gemini') {
    $('#keyNote').textContent = msg + ' Checking the narrator voice…';
    gemFail = ''; ls.set('gfail', ''); routeAFail = ''; ls.set('gfailA', ''); ls.set('gquota', '');
    try { await narrate('Test.', 'en'); msg += ' Narrator voice works. Tap ▶ to hear it.'; }
    catch (err) {
      if (err.code === 'quota-day') { ls.set('gquota', today()); msg += ' Narrator key works, but today\'s free narrator time is used up. It comes back tomorrow; until then Lektor uses the HD voice.'; }
      else { gemFail = err.message; ls.set('gfail', gemFail); msg += ' Narrator voice is NOT available yet (see below).'; }
    }
  }
  $('#keyNote').textContent = msg;
  renderEngine(); renderUsage();
};
$('#key').addEventListener('change', () => ls.set('key', $('#key').value.trim()));
$('#eng').onchange = e => { ls.set('engine', e.target.value); renderEngine(); };
$('#gmodel').onchange = e => { ls.set('gmodel', e.target.value); };
$('#gretry').onclick = () => $('#testKey').onclick();
$('#gkey').addEventListener('change', () => ls.set('gkey', $('#gkey').value.trim()));
const pickVoice = (lang, name) => {
  if (!name) return;
  if (set.engine === 'gemini') { const g = set.gvoices; g[lang] = name; ls.set('gvoices', g); return; }
  const v = set.voices; v[lang] = name; ls.set('voices', v);
};
$('#vEn').onchange = e => pickVoice('en', e.target.value);
$('#vPl').onchange = e => pickVoice('pl', e.target.value);
$('#ahead').onchange = e => ls.set('ahead', +e.target.value);
const preview = new Audio();
document.querySelectorAll('[data-prev]').forEach(btn => btn.onclick = async () => {
  const lang = btn.dataset.prev;
  ls.set('key', $('#key').value.trim());
  if (!set.key) { $('#keyNote').textContent = 'Paste your key and tap Test first.'; return; }
  btn.textContent = '…';
  try { const blob = await synth(SAMPLE[lang], lang); preview.src = URL.createObjectURL(blob); await preview.play(); renderUsage(); renderEngine(); }
  catch (err) { $('#keyNote').textContent = 'Preview failed: ' + err.message; }
  btn.textContent = '▶';
});
$('#clearCache').onclick = async () => { await acache.clear(); $('#keyNote').textContent = 'Saved audio cleared.'; };
$('#closeSet').onclick = () => {
  ls.set('key', $('#key').value.trim()); ls.set('gkey', $('#gkey').value.trim());
  $('#set').close();
  if (P.book) {
    const want = (set.key || ls.get('gkey', '')) ? 'google' : 'device';
    stopAll(); setPlayIcon(false);
    P.engine = want; P.urls.forEach(u => URL.revokeObjectURL(u)); P.urls.clear(); P.pending.clear(); renderChunk();
  }
  renderLib();
};

/* ---------- start ---------- */
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
if ('speechSynthesis' in window) speechSynthesis.getVoices();
renderLib();
window.__lektor = { clean, chunkify, detectLang, P };
}
