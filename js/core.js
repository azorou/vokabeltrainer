'use strict';

/* js/core.js: Grundlagen: Konstanten, Zustand, Hilfsfunktionen, Datum/Einstellungen/Statistik, Datenbereinigung.
   Ladereihenfolge in index.html: core, sync, dict, ocr, parser, learn, lists, app (alles teilt einen gemeinsamen globalen Namensraum). */

/* ================= Konstanten & State ================= */
const SESSION_KEY = 'vokabeltrainer.session';
const LANG_KEY = 'vokabeltrainer.lang';
const PREF_KEY = 'vokabeltrainer.practicePrefs';
const OLD_POOL_KEY = 'vokabeltrainer.pool.v1';
const GAP = '_____';
const $ = (id) => document.getElementById(id);

const LANGS = {
    fr: { name: 'Französisch', adj: 'französischen', ocr: 'fra+deu', dict: ['fr', 'de'] },
    en: { name: 'Englisch', adj: 'englischen', ocr: 'eng+deu', dict: ['en', 'de'] }
};
const DEFAULT_SETTINGS = { intervals: [0, 1, 3, 7, 14, 30], onWrong: 'reset', dailyGoal: 20, reminderTime: '18:00' };
const QMODES = ['translate', 'reverse', 'gap', 'mixed'];
// Texte auf der Karteikarte (hier einfach ändern)
const CARD_TEXT = { front: 'Tippen zum Umdrehen', back: 'Weiter mit Tippen oder Enter' };

let account = null;
let currentLang = 'fr';
let currentTab = 'learn';
let vocabularyPool = [];            // alle Sprachen
const confirmedWords = new Set();   // vom Nutzer bestätigte Wörter: nie automatisch ändern
let protectedWords = new Set();     // Wörter aus Stichwörtern: nie automatisch ändern
const deselected = new Set();       // abgewählte Bereiche beim Üben
const openSections = new Set();
let listQuery = '';
let onlyWarn = false;
let settings = { ...DEFAULT_SETTINGS, intervals: [...DEFAULT_SETTINGS.intervals] };
let stats = { days: {} };

let sessionKind = 'free';           // 'free' | 'daily' | 'trouble' | 'exam'
let qChoice = 'translate';          // gewählte Frageart: translate | reverse | gap | mixed
let practiceMode = false;           // Übungsmodus: vor der Abfrage Karteikarten für Vokabeln in Phase 1
let pendingKind = null;
let pendingExamId = null;
let sessionExam = null;
let exams = [];                     // Prüfungen: {id, name, date, ids, affect, progress}
let areas = [];                     // Bereiche ohne Vokabeln: {lang, path}
let sectionOrder = {};              // Reihenfolge der Unterbereiche: { "fr|Unité 1": ["Mots en contexte", ...] }
let selectMode = false;             // Auswahlmodus in den Listen
const selectedIds = new Set();
let moveCtx = null;
let editingExamId = null;
let exCatState = [];
let cardList = [];
let cardIndex = 0;
let cardFlipped = false;
let afterCards = null;
let sessionPool = [];
let sessionDone = new Set();
let activeList = [];
let wrongAnswers = [];
let roundQueue = [];
let currentIndex = 0;
let mode = 'translate';             // Modus der aktuellen Runde (freies Üben)
let qMode = 'translate';            // Modus der aktuellen Frage
let isRetry = false;
let isShowingResolution = false;
let mistakeCount = 0;
let answeredCount = 0;
let promoted = 0;
let demoted = 0;
let isScanning = false;
let previewUrls = [];
let clearTimer = null;

/* ================= Helfer ================= */
const median = (arr) => {
    const a = [...arr].sort((x, y) => x - y);
    return a.length ? a[Math.floor(a.length / 2)] : 0;
};
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const shuffle = (arr) => {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
};
function levenshtein(a, b) {
    const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) dp[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
    }
    return dp[a.length][b.length];
}
const strip = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
/** Vergleichsform: ohne "to", ohne sb/sth/qn/qc, klein geschrieben */
const norm = (s) => String(s).toLowerCase()
    .replace(/^\s*\*?to\s+/, '')
    .replace(/\b(?:sb|sth|qn|qc)\b(?:\s*\/\s*\b(?:sb|sth|qn|qc)\b)*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
/** Antwort-Vergleich: ohne Satzzeichen, einheitliche Apostrophe */
const normAns = (s) => norm(String(s).replace(/[’‘´`]/g, "'"))
    .replace(/[.,;:!?"“”„«»()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const letters = (s) => String(s).toLowerCase().match(/\p{L}+/gu) || [];
const FR_ART = /^(?:l'\s*|s'\s*|(?:le|la|les|un|une|des|se)\s+)+/;
const stripArticle = (s) => s.replace(FR_ART, '').trim();
const stemOf = (w) => (w.length >= 4 && /[ey]$/.test(w) ? w.slice(0, -1) : w);
/** Kernwort eines Stichworts (ohne Artikel/to/qn/qc, erste Alternative, erstes Wort) */
function coreWord(term) {
    const t = normAns(String(term).split('/')[0].replace(/\([^)]*\)?/g, ' '));
    return (stripArticle(t).split(' ')[0] || '').trim();
}
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
const naturalCompare = (a, b) => a.localeCompare(b, 'de', { numeric: true });
const groupKey = (v) => (v.path.length ? v.path.join(' › ') : 'Ohne Bereich');
const sameVocab = (a, b) => a.lang === b.lang && norm(a.term) === norm(b.term);
const langPool = () => vocabularyPool.filter((v) => v.lang === currentLang);
const autofixOn = () => { const el = $('autofix'); return !el || el.checked; };
const normGapMarks = (s) => String(s).replace(/_{2,}/g, GAP);
const clampInt = (v, lo, hi, def) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };
const setVal = (id, v) => { const el = $(id); if (el) el.value = v; };
const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };

function setStatus(msg, type = 'busy') {
    const el = $('status-text');
    el.hidden = !msg;
    el.textContent = msg;
    el.style.color = { busy: '#b9770e', ok: '#1e8449', error: '#c0392b' }[type];
}
function showScreen(name) {
    ['login', 'main', 'trainer', 'card', 'end'].forEach((n) => { $(`${n}-screen`).hidden = n !== name; });
}
function showTab(name) {
    currentTab = name;
    ['learn', 'lists', 'add', 'settings'].forEach((n) => {
        $(`view-${n}`).hidden = n !== name;
        $(`tab-${n}`).setAttribute('aria-selected', String(n === name));
    });
    if (name === 'learn') renderLearn();
    else if (name === 'lists') renderLists();
    else if (name === 'add') updatePathSuggest();
    else syncSettingsUI();
}
function refreshAll() {
    renderLearn();
    renderLists();
    updatePathSuggest();
    updateAddLabels();
}

function setLang(lang) {
    if (isScanning) { setStatus('Bitte warten, bis der Scan fertig ist.', 'busy'); return; }
    currentLang = lang;
    try { localStorage.setItem(LANG_KEY, lang); } catch (e) { /* egal */ }
    document.querySelectorAll('.lang-btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === lang)));
    deselected.clear();
    openSections.clear();
    refreshAll();
}
function updateAddLabels() {
    const L = LANGS[currentLang];
    $('m-term-label').textContent = `${L.name} (z. B. ${currentLang === 'fr' ? 'le raté / la ratée' : 'to tower'})`;
    $('clear-btn').textContent = `Alle ${L.adj} Vokabeln löschen`;
    $('clear-btn').hidden = langPool().length === 0;
    $('export-btn').hidden = vocabularyPool.length === 0;
}

/* ================= Datum, Einstellungen, Statistik ================= */
const dateKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** Fälligkeit: 0 Tage = sofort, sonst Mitternacht (lokal) in n Tagen */
const dueTs = (days) => {
    const d = new Date();
    if (days <= 0) return d.getTime();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + days);
    return d.getTime();
};
const todayStats = () => stats.days[dateKey()] || { n: 0, ok: 0, nw: 0 };
function touchToday() {
    const k = dateKey();
    if (!stats.days[k]) stats.days[k] = { n: 0, ok: 0, nw: 0 };
    return stats.days[k];
}
function streakDays() {
    const d = new Date();
    if (!(stats.days[dateKey(d)] && stats.days[dateKey(d)].n)) d.setDate(d.getDate() - 1);
    let n = 0;
    while (stats.days[dateKey(d)] && stats.days[dateKey(d)].n) { n++; d.setDate(d.getDate() - 1); }
    return n;
}
function relDay(ts) {
    const a = new Date(); a.setHours(0, 0, 0, 0);
    const b = new Date(ts); b.setHours(0, 0, 0, 0);
    const diff = Math.round((b - a) / 86400000);
    if (diff <= 0) return 'heute';
    if (diff === 1) return 'morgen';
    return `in ${diff} Tagen`;
}

function sanitizeSettings(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const iv = Array.isArray(r.intervals) && r.intervals.length === 6
        ? r.intervals.map((n, i) => clampInt(n, 0, 365, DEFAULT_SETTINGS.intervals[i]))
        : [...DEFAULT_SETTINGS.intervals];
    return {
        intervals: iv,
        onWrong: r.onWrong === 'back' ? 'back' : 'reset',
        dailyGoal: clampInt(r.dailyGoal, 1, 500, DEFAULT_SETTINGS.dailyGoal),
        reminderTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(r.reminderTime)) ? String(r.reminderTime) : DEFAULT_SETTINGS.reminderTime
    };
}
function sanitizeStats(raw) {
    const days = {};
    const src = raw && raw.days && typeof raw.days === 'object' ? raw.days : {};
    Object.keys(src).forEach((k) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) return;
        const d = src[k] || {};
        days[k] = { n: clampInt(d.n, 0, 100000, 0), ok: clampInt(d.ok, 0, 100000, 0), nw: clampInt(d.nw, 0, 100000, 0) };
    });
    const keys = Object.keys(days).sort();
    keys.slice(0, Math.max(0, keys.length - 400)).forEach((k) => delete days[k]);
    return { days };
}
function mergeStats(a, b) {
    const days = { ...a.days };
    Object.keys(b.days).forEach((k) => {
        const x = days[k], y = b.days[k];
        days[k] = x ? { n: Math.max(x.n, y.n), ok: Math.max(x.ok, y.ok), nw: Math.max(x.nw, y.nw) } : y;
    });
    return { days };
}

/* ================= Daten bereinigen ================= */
/** Reihenfolge der Unterbereiche: Objekt mit Listen von Namen */
function sanitizeOrder(o) {
    const out = {};
    if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
    Object.keys(o).slice(0, 500).forEach((k) => {
        if (!Array.isArray(o[k])) return;
        const names = [...new Set(o[k].map((n) => String(n).trim()).filter(Boolean))].slice(0, 200);
        if (names.length) out[k] = names;
    });
    return out;
}
/** Leere Bereiche (Kategorien ohne Vokabeln): gültige Pfade mit 1 bis 3 Ebenen, ohne Doppelte */
function sanitizeAreas(arr) {
    const seen = new Set();
    return (Array.isArray(arr) ? arr : []).map((a) => {
        const path = a && Array.isArray(a.path) ? a.path.map((p) => String(p).trim()).filter(Boolean).slice(0, 3) : [];
        if (!path.length) return null;
        const lang = a.lang === 'fr' ? 'fr' : 'en';
        const key = `${lang}|${path.join('>')}`;
        if (seen.has(key)) return null;
        seen.add(key);
        return { lang, path };
    }).filter(Boolean);
}
function sanitizePool(arr) {
    const strs = (x) => (Array.isArray(x) ? x.map(String).slice(0, 20) : []);
    return (Array.isArray(arr) ? arr : []).map((v) => {
        if (!v) return null;
        const term = String(v.term ?? v.en ?? '').trim();   // v.en: Format der alten Version
        const de = String(v.de ?? '').trim();
        if (!term || !de) return null;
        let path = Array.isArray(v.path) ? v.path.map((p) => String(p).trim()).filter(Boolean).slice(0, 3) : [];
        const mi = path.findIndex((p, i) => i > 0 && /^module\s/i.test(p));
        if (mi > 0) path = path.slice(mi);                    // Module sind eigene Hauptbereiche
        let lowc;
        if (v.lowc && typeof v.lowc === 'object') {
            const l = { term: strs(v.lowc.term), de: strs(v.lowc.de), sentence: strs(v.lowc.sentence) };
            if (l.term.length || l.de.length || l.sentence.length) lowc = l;
        }
        return {
            id: String(v.id || uid()),
            lang: v.lang === 'fr' ? 'fr' : 'en',
            term,
            de,
            sentence: normGapMarks(v.sentence || ''),
            gaps: Array.isArray(v.gaps) ? v.gaps.map((g) => ({
                n: Number.isFinite(g && g.n) ? g.n : null,
                a: String((g && g.a) || ''),
                auto: !!(g && g.auto),
                alts: Array.isArray(g && g.alts) ? g.alts.map(String).slice(0, 12) : []
            })) : [],
            path,
            fix: Array.isArray(v.fix) && v.fix.length ? v.fix : undefined,
            warn: Array.isArray(v.warn) && v.warn.length ? v.warn.map(String) : undefined,
            lowc,
            phase: clampInt(v.phase, 1, 6, 1),
            due: Number(v.due) || 0,
            ok: Number(v.ok) || 0,
            bad: Number(v.bad) || 0,
            streak: clampInt(v.streak, 0, 1000, 0)
        };
    }).filter(Boolean);
}
function rebuildProtected() {
    protectedWords = new Set();
    vocabularyPool.forEach((v) => letters(v.term).forEach((w) => protectedWords.add(w)));
}
const isProtected = (w) => protectedWords.has(w) || confirmedWords.has(w);
const addConfirmed = (text) => letters(text).forEach((w) => confirmedWords.add(w));
