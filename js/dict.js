'use strict';

/* js/dict.js: Wörterbücher (en/de/fr), Rechtschreibkorrektur, Kontextkorrektur, Warnungen beim Import.
   Ladereihenfolge in index.html: core, sync, dict, ocr, parser, learn, lists, app (alles teilt einen gemeinsamen globalen Namensraum). */

/* ================= Wörterbuch ================= */
const DICT_SOURCES = {
    en: { local: 'woerter-en.json', pkg: 'an-array-of-english-words@2.0.0' },
    de: { local: 'woerter-de.json', pkg: 'an-array-of-german-words@1.2.0' },
    fr: { local: 'woerter-fr.json', pkg: 'an-array-of-french-words@2.0.0' }
};
const dicts = { en: null, de: null, fr: null };
const dictPromises = {};
const CONFUSION_CONF = { en: 90, de: 85, fr: 90 };   // Verwechslungs-Korrektur nur unter dieser Erkennungssicherheit
const EDIT_CONF = { en: 70, de: -1, fr: 65 };        // Einzelbuchstaben-Korrektur (Deutsch aus: Liste zu lückenhaft)
const ALPHA = {
    en: 'abcdefghijklmnopqrstuvwxyz',
    de: 'abcdefghijklmnopqrstuvwxyzäöüß',
    fr: 'abcdefghijklmnopqrstuvwxyzàâçéèêëîïôûùüÿœ'
};
const SIMILAR = [['e', 'c'], ['a', 'o'], ['i', 'l'], ['u', 'v'], ['n', 'h'], ['t', 'f'], ['g', 'q'], ['b', 'h']];
const SKIP_WORDS = new Set(['sb', 'sth', 'qn', 'qc', 'etw', 'jmdn', 'jmd', 'jmdm', 'jdn', 'usw', 'bzw', 'fam', 'lat', 'pl', 'adj', 'adv']);
// Typische OCR-Verwechslungen: [steht im Text, richtig wäre]
const CONFUSIONS = [['m', 'rn'], ['rn', 'm'], ['w', 'vv'], ['vv', 'w'], ['d', 'cl'], ['cl', 'd'], ['h', 'li'], ['li', 'h']];

async function fetchWordArray(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data)) throw new Error('kein Wort-Array');
    return data;
}
/** 1. lokale Datei im Repo (falls vorhanden), 2. jsDelivr-Paket (JSON-Datei wird per API gesucht) */
async function loadDict(lang) {
    const { local, pkg } = DICT_SOURCES[lang];
    const attempts = [
        () => fetchWordArray(local),
        async () => {
            const res = await fetch(`https://data.jsdelivr.com/v1/packages/npm/${pkg}?structure=flat`);
            const meta = await res.json();
            const file = (meta.files || [])
                .filter((f) => /\.json$/i.test(f.name) && !/package\.json$/i.test(f.name))
                .sort((a, b) => b.size - a.size)[0];
            if (!file) throw new Error('keine JSON-Datei im Paket');
            return fetchWordArray(`https://cdn.jsdelivr.net/npm/${pkg}${file.name}`);
        }
    ];
    for (const attempt of attempts) {
        try {
            return new Set((await attempt()).map((w) => String(w).toLowerCase()));
        } catch (err) {
            console.warn(`Wörterbuch ${lang}: Quelle fehlgeschlagen`, err);
        }
    }
    return null;
}
async function ensureDicts(langs) {
    const state = {};
    await Promise.all(langs.map(async (l) => {
        if (!dictPromises[l]) dictPromises[l] = loadDict(l).then((d) => { dicts[l] = d; return !!d; });
        state[l] = await dictPromises[l];
    }));
    return state;
}

/** Bekannt = im Wörterbuch, auch mit gängiger Endung */
function isKnown(w, lang) {
    const d = dicts[lang];
    if (!d) return true;                       // ohne Wörterbuch nie "unbekannt" behaupten
    if (d.has(w)) return true;
    const suffixes = {
        en: ['s', 'es', 'd', 'ed', 'ing', 'ly', 'er', 'est', 'ness'],
        de: ['e', 'en', 'er', 'es', 'em', 'n', 's', 't', 'te', 'st', 'ten', 'et'],
        fr: ['s', 'x', 'e', 'es']
    }[lang];
    for (const suf of suffixes) {
        if (w.length > suf.length + 2 && w.endsWith(suf)) {
            const stem = w.slice(0, -suf.length);
            if (d.has(stem) || d.has(stem + 'e') || (stem.length > 3 && stem.at(-1) === stem.at(-2) && d.has(stem.slice(0, -1)))) return true;
        }
    }
    if (lang === 'en' && /(ies|ied)$/.test(w) && d.has(w.slice(0, -3) + 'y')) return true;
    return false;
}

/** Alle Varianten eines Wortes mit einer Verwechslungs-Ersetzung (auch zweistufig) */
function variants(word) {
    const one = (w) => {
        const out = new Set();
        for (const [a, b] of CONFUSIONS) {
            let i = w.indexOf(a);
            while (i !== -1) {
                out.add(w.slice(0, i) + b + w.slice(i + a.length));
                i = w.indexOf(a, i + 1);
            }
        }
        return [...out];
    };
    const first = one(word);
    return [...new Set([...first, ...first.flatMap(one)])].filter((v) => v !== word);
}

const isSimilar = (a, b) => strip(a) === strip(b) || SIMILAR.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
function edits1(w, lang) {
    const out = new Map();
    const add = (c, s) => { if (!out.has(c) || out.get(c) > s) out.set(c, s); };
    const A = ALPHA[lang];
    for (let i = 0; i <= w.length; i++) {
        if (i < w.length) {
            add(w.slice(0, i) + w.slice(i + 1), 1);
            for (const ch of A) if (ch !== w[i]) add(w.slice(0, i) + ch + w.slice(i + 1), isSimilar(ch, w[i]) ? 0 : 1);
        }
        for (const ch of A) add(w.slice(0, i) + ch + w.slice(i), 1);
        if (i < w.length - 1) add(w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2), 1);
    }
    out.delete(w);
    return out;
}

/** Akzent-Index (fehlende Akzente und Umlaute wiederherstellen), nur bei eindeutigem Treffer */
const accentIdx = {};
function accentIndex(lang) {
    if (accentIdx[lang]) return accentIdx[lang];
    const map = new Map();
    for (const w of dicts[lang]) {
        const s = strip(w);
        if (s === w) continue;
        const cur = map.get(s);
        if (cur === undefined) map.set(s, w);
        else if (cur !== w) map.set(s, null);
    }
    accentIdx[lang] = map;
    return map;
}

function suggestWord(word, lang, conf, opts = {}) {
    const d = dicts[lang];
    const w = word.toLowerCase();
    if (!d || w.length < 3 || SKIP_WORDS.has(w) || isProtected(w) || isKnown(w, lang)) return null;

    // 1) rn/m usw.: Ergebnis muss ein echtes Wörterbuchwort sein, genau ein Treffer
    if (conf < CONFUSION_CONF[lang]) {
        const vs = variants(w).filter((v) => d.has(v));
        if (vs.length === 1) return vs[0];
        if (vs.length > 1) return null;
    }
    // 2) fehlende Akzente (Französisch) bzw. Umlaute (Deutsch)
    if ((lang === 'fr' || lang === 'de') && w.length >= 4 && conf < (lang === 'de' ? 90 : 95)) {
        const c = accentIndex(lang).get(w);
        if (c) return c;
    }
    // 3) Einzelbuchstaben-Fehler, nur bei sehr unsicherer Erkennung (nicht beim Stichwort)
    if (!opts.noEdit && w.length >= 5 && conf < EDIT_CONF[lang]) {
        const cands = [...edits1(w, lang)].filter(([c]) => d.has(c));
        if (!cands.length) return null;
        const min = Math.min(...cands.map(([, s]) => s));
        const best = cands.filter(([, s]) => s === min);
        return best.length === 1 ? best[0][0] : null;     // mehrdeutig: nichts ändern
    }
    return null;
}

function matchCase(src, dst) {
    if (src.length > 1 && src === src.toUpperCase()) return dst.toUpperCase();
    if (src[0] !== src[0].toLowerCase()) return dst[0].toUpperCase() + dst.slice(1);
    return dst;
}

function dictCorrect(text, lang, confMap, label, notes, skipProper, skipStem, opts = {}) {
    if (!dicts[lang] || !text) return text;
    return text.replace(/\p{L}+/gu, (tok, offset) => {
        const low = tok.toLowerCase();
        if (skipProper && offset > 0 && tok[0] !== low[0]) return tok;     // Eigennamen
        if (skipStem && low.startsWith(skipStem)) return tok;              // passt zum Stichwort
        const sug = suggestWord(tok, lang, confMap[low] ?? 70, opts);
        if (!sug) return tok;
        const fixed = matchCase(tok, sug);
        notes.push(`Wörterbuch (${label}): „${tok}“ → „${fixed}“`);
        return fixed;
    });
}

/* ================= Kontext: Satz an Stichwort anpassen (Englisch) ================= */
function adaptSentence(e, sentConf, notes) {
    const base = coreWord(e.term);
    if (base.length < 3 || !e.sentence) return;
    const stem = stemOf(base);
    const tokens = [...e.sentence.matchAll(/\p{L}+/gu)];
    if (tokens.some((m) => m[0].toLowerCase().startsWith(stem))) return;   // Stichwort kommt vor: nichts tun

    let best = null;
    for (const m of tokens) {
        const orig = m[0];
        const t = orig.toLowerCase();
        if (t.length < 3 || isProtected(t)) continue;
        const conf = sentConf[t] ?? 70;
        // Nur unsichere bzw. unbekannte Satzwörter dürfen angepasst werden
        const mayChange = dicts.en ? ((!isKnown(t, 'en') && conf < 90) || conf < 60) : conf < 65;
        if (!mayChange) continue;

        let cand = null;
        let d = 99;
        const v = variants(t).find((x) => x.startsWith(stem));
        if (v) { cand = v; d = 0.5; }
        else if (base.length >= 4) {
            const maxD = base.length >= 8 ? 2 : 1;
            for (const L of [base.length - 1, base.length, base.length + 1]) {
                if (L > t.length) continue;
                const dist = levenshtein(t.slice(0, L), base);
                if (dist >= 1 && dist <= maxD && dist < d) { d = dist; cand = base + t.slice(L); }
            }
        }
        if (cand && (!best || d < best.d)) best = { idx: m.index, orig, cand, d };
    }
    if (best) {
        const fixed = matchCase(best.orig, best.cand);
        e.sentence = e.sentence.slice(0, best.idx) + fixed + e.sentence.slice(best.idx + best.orig.length);
        notes.push(`Satz: „${best.orig}“ → „${fixed}“ (an Stichwort angepasst)`);
    }
}

/** Anzahl und Durchschnitt unsicher erkannter Wörter eines Feldes */
/** Hinweise, die der Nutzer prüfen sollte (unsicher gelesen, unbekannte Wörter, fehlende Lücken-Nummern) */
/** unsicher gelesene Wörter eines Feldes (Erkennungssicherheit unter der Schwelle, mit Wörterbuch auch unbekannte Wörter) */
function lowWords(text, map, thr, lang, proper, useProtected) {
    const out = new Set();
    const re = /\p{L}+/gu;
    let m;
    while ((m = re.exec(text))) {
        const tok = m[0];
        const w = tok.toLowerCase();
        if (w.length < 3 || SKIP_WORDS.has(w)) continue;
        const c = map[w];
        if (c === undefined) continue;
        if (c < thr) { out.add(w); continue; }
        if (lang && dicts[lang] && c < 85 && !(proper && m.index > 0 && tok[0] !== w[0])
            && !isKnown(w, lang) && !(useProtected && isProtected(w))) out.add(w);
    }
    return [...out];
}

/** Hinweise, die der Nutzer prüfen sollte */
function computeWarnings(e, lang) {
    const w = [];
    const L = e.lowc || {};
    if (L.term && L.term.length) w.push(`Stichwort unsicher gelesen (${L.term.join(', ')})`);
    if (L.de && L.de.length >= 2) w.push(`Übersetzung unsicher gelesen (${L.de.slice(0, 4).join(', ')})`);
    if (L.sentence && L.sentence.length >= 2) w.push(`Satz unsicher gelesen (${L.sentence.slice(0, 4).join(', ')})`);
    if (lang === 'en' && e.sentence) {
        const stem = stemOf(coreWord(e.term));
        if (stem.length >= 3 && !letters(e.sentence).some((t) => t.startsWith(stem))) w.push('Das Stichwort kommt im Satz nicht vor');
    }
    if (e.gaps && e.gaps.some((g) => g.n == null)) w.push('Lücke ohne erkannte Nummer: Lösung bitte ergänzen');
    return w;
}

function refineEntry(e, confs, lang) {
    const notes = [];
    const labels = { term: 'Stichwort', de: 'Deutsch', sentence: 'Satz' };
    if (lang === 'fr') {      // typografische Apostrophe vereinheitlichen
        e.term = e.term.replace(/[´`‘']/g, '’');
        e.sentence = e.sentence.replace(/[´`‘']/g, '’');
    }
    // Zeichenverwechslungen mitten im Wort (0 → o, 1 oder | → l, großes I → l)
    const fixChars = (s) => s
        .replace(/(\p{L})0(?=\p{L})/gu, '$1o')
        .replace(/(\p{L})[1|](?=\p{L})/gu, '$1l')
        .replace(/(\p{Ll})I(?=\p{Ll})/gu, '$1l');
    for (const key of ['term', 'de', 'sentence']) {
        const fixed = fixChars(e[key]);
        if (fixed !== e[key]) { notes.push(`${labels[key]}: „${e[key]}“ → „${fixed}“`); e[key] = fixed; }
    }
    if (autofixOn()) {
        // Stichwort: nur Verwechslungen und Akzente, die zu einem echten Wörterbuchwort führen
        e.term = dictCorrect(e.term, lang, confs.term, 'Stichwort', notes, false, '', { noEdit: true });
        letters(e.term).forEach((w) => protectedWords.add(w));       // Stichwort ist danach maßgeblich
        if (lang === 'en') adaptSentence(e, confs.sent, notes);
        const stem = lang === 'en' ? stemOf(coreWord(e.term)) : '';
        e.de = dictCorrect(e.de, 'de', confs.de, 'Deutsch', notes, false, '');
        e.sentence = dictCorrect(e.sentence, lang, confs.sent, 'Satz', notes, true, stem);
    }
    if (notes.length) e.fix = notes;
    // unsicher gelesene Wörter merken (werden in den Listen markiert)
    const low = {
        term: lowWords(e.term, confs.term, 65, lang, false, false),
        de: lowWords(e.de, confs.de, 60, 'de', false, true),
        sentence: lowWords(e.sentence, confs.sent, 55, lang, true, true)
    };
    if (low.term.length || low.de.length || low.sentence.length) e.lowc = low;
    const warn = computeWarnings(e, lang);
    if (warn.length) e.warn = warn;
    return e;
}
