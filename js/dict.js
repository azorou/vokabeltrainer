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

/* ---- Hunspell (nspell): echte Rechtschreibung mit Beugung und Zusammensetzungen.
   Optional: schlägt das Laden fehl, arbeitet alles wie bisher mit den Wortlisten. Abschalten: localStorage 'vokabeltrainer.hunspell' = '0'. ---- */
const HUN_SOURCES = {
    en: ['dictionary-en@4.0.0', 'dictionary-en@4'],
    de: ['dictionary-de@3.0.0', 'dictionary-de@3'],
    fr: ['dictionary-fr@3.0.0', 'dictionary-fr@3']
};
const NSPELL_URLS = ['https://cdn.jsdelivr.net/npm/nspell@2.1.5/+esm', 'https://cdn.jsdelivr.net/npm/nspell@2/+esm'];
const HUN_TIMEOUT = 90000;
const hun = { en: null, de: null, fr: null };
const hunPromises = {};
let nspellPromise = null;
const EDIT_CONF_HUN = { en: 75, de: 70, fr: 70 };   // Einzelbuchstaben-Korrektur mit Hunspell-Vorschlägen

const hunDisabled = () => { try { return localStorage.getItem('vokabeltrainer.hunspell') === '0'; } catch (e) { return false; } };
async function fetchText(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
}
function loadNspell() {
    if (!nspellPromise) {
        nspellPromise = (async () => {
            for (const url of NSPELL_URLS) {
                try {
                    const m = await import(url);
                    const f = m.default || m.nspell;
                    if (typeof f === 'function') return f;
                } catch (err) { console.warn('nspell: Quelle fehlgeschlagen', err); }
            }
            return null;
        })();
    }
    return nspellPromise;
}
async function loadHun(lang) {
    if (hunDisabled()) return null;
    const factory = await loadNspell();
    if (!factory) return null;
    for (const pkg of HUN_SOURCES[lang]) {
        try {
            const base = `https://cdn.jsdelivr.net/npm/${pkg}`;
            const [aff, dic] = await Promise.all([fetchText(`${base}/index.aff`), fetchText(`${base}/index.dic`)]);
            await new Promise((r) => setTimeout(r, 30));      // Statusanzeige zuerst zeichnen (das Einlesen blockiert kurz)
            return factory(aff, dic);
        } catch (err) { console.warn(`Hunspell ${lang}: Quelle fehlgeschlagen`, err); }
    }
    return null;
}
function ensureHun(lang) {
    if (!hunPromises[lang]) {
        hunPromises[lang] = Promise.race([loadHun(lang), new Promise((r) => setTimeout(() => r(null), HUN_TIMEOUT))])
            .then((h) => { hun[lang] = h; return !!h; })
            .catch(() => false);
    }
    return hunPromises[lang];
}
const hasDict = (lang) => !!(dicts[lang] || hun[lang]);
const capFirst = (w) => (w ? w[0].toUpperCase() + w.slice(1) : w);
/** Hunspell kennt das Wort (Deutsch: auch großgeschrieben) */
function hunKnown(w, lang) {
    const h = hun[lang];
    if (!h) return false;
    try { return !!(h.correct(w) || (lang === 'de' && h.correct(capFirst(w)))); } catch (e) { return false; }
}
function hunSuggest(w, lang) {
    try { return hun[lang] ? hun[lang].suggest(w) || [] : []; } catch (e) { return []; }
}
/** Wort laut Wortliste oder Hunspell vorhanden (ohne Endungs-Raten) */
const wordKnown = (w, lang) => !!(dicts[lang] && dicts[lang].has(w)) || hunKnown(w, lang);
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
const CONFUSIONS = [['m', 'rn'], ['rn', 'm'], ['w', 'vv'], ['vv', 'w'], ['d', 'cl'], ['cl', 'd'], ['h', 'li'], ['li', 'h'], ['ii', 'ü']];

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
    await Promise.all(langs.map(ensureHun));     // optional, Fehler sind unkritisch
    return state;
}

/** Bekannt = im Wörterbuch, auch mit gängiger Endung */
function isKnown(w, lang) {
    const d = dicts[lang];
    if (!d && !hun[lang]) return true;         // ohne Wörterbuch nie "unbekannt" behaupten
    if (wordKnown(w, lang)) return true;
    if (!d) return false;                      // nur Hunspell geladen: es kennt Beugungen selbst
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
    for (const w of dicts[lang] || []) {
        const s = strip(w);
        if (s === w) continue;
        const cur = map.get(s);
        if (cur === undefined) map.set(s, w);
        else if (cur !== w) map.set(s, null);
    }
    accentIdx[lang] = map;
    return map;
}

/** Hunspell-Vorschlag, der sich nur durch Akzente/Umlaute unterscheidet (genau einer) */
function hunAccent(w, lang) {
    const out = new Set();
    for (const c of hunSuggest(w, lang)) {
        const l = c.toLowerCase();
        if (l !== w && !/[\s-]/.test(l) && strip(l) === strip(w)) out.add(l);
    }
    return out.size === 1 ? [...out][0] : null;
}
/** Hunspell-Vorschlag mit einem Einzelbuchstaben-Fehler; OCR-typische Verwechslungen zählen zuerst, mehrdeutig: nichts ändern */
function hunEdit(w, lang) {
    if (lang === 'de' && w.length > 11) return null;       // lange deutsche Wörter sind oft Zusammensetzungen
    const edits = edits1(w, lang);
    const cands = [...new Set(hunSuggest(w, lang).map((c) => c.toLowerCase()))]
        .filter((c) => c !== w && edits.has(c) && firstOk(w, c))
        .map((c) => [c, edits.get(c)]);
    if (!cands.length) return null;
    const min = Math.min(...cands.map(([, sc]) => sc));
    const best = cands.filter(([, sc]) => sc === min);
    return best.length === 1 ? best[0][0] : null;
}

/** Der erste Buchstabe wird nur bei typischen OCR-Verwechslungen (l/I ...) geändert, nie gelöscht oder eingefügt (Asexuell bleibt Asexuell) */
const firstOk = (w, c) => c[0] === w[0] || isSimilar(c[0], w[0]);

/** Typische Fehllesungen von Umlauten durch das englische Modell: ü als ii, li oder i, ä als d, dazu a/o/u ohne Striche.
    Gibt das Wort zurück, wenn genau eine Umlaut-Form (höchstens zwei Ersetzungen) im Wörterbuch steht. */
const UMLAUT_MISREADS = [['ii', 'ü'], ['li', 'ü'], ['i', 'ü'], ['u', 'ü'], ['a', 'ä'], ['o', 'ö'], ['d', 'ä']];
function umlautMisread(w, lang) {
    const occ = [];
    UMLAUT_MISREADS.forEach(([from, to]) => {
        for (let i = w.indexOf(from); i >= 0; i = w.indexOf(from, i + 1)) occ.push({ i, len: from.length, to });
    });
    if (!occ.length || occ.length > 14) return null;
    const apply = (set) => {
        let out = '';
        let pos = 0;
        for (const o of [...set].sort((a, b) => a.i - b.i)) {
            if (o.i < pos) return null;                           // überlappende Ersetzungen
            out += w.slice(pos, o.i) + o.to;
            pos = o.i + o.len;
        }
        return out + w.slice(pos);
    };
    const hits = new Set();
    for (let a = 0; a < occ.length; a++) {
        const one = apply([occ[a]]);
        if (one && wordKnown(one, lang)) hits.add(one);
        for (let b = a + 1; b < occ.length; b++) {
            const two = apply([occ[a], occ[b]]);
            if (two && wordKnown(two, lang)) hits.add(two);
        }
    }
    return hits.size === 1 ? [...hits][0] : null;
}

function suggestWord(word, lang, conf, opts = {}) {
    const d = dicts[lang];
    const w = word.toLowerCase();
    if (!hasDict(lang) || w.length < 3 || SKIP_WORDS.has(w) || isProtected(w) || isKnown(w, lang)) return null;

    // 1) rn/m usw.: Ergebnis muss ein echtes Wörterbuchwort sein, genau ein Treffer
    if (conf < CONFUSION_CONF[lang]) {
        const vs = variants(w).filter((v) => wordKnown(v, lang));
        if (vs.length === 1) return vs[0];
        if (vs.length > 1) return null;
    }
    // 2) fehlende Akzente (Französisch) bzw. Umlaute (Deutsch)
    if ((lang === 'fr' && conf < 95) || (lang === 'de' && (w.length >= 4 || conf < 90))) {     // Deutsch: das englische Erkennungsmodell liest Umlaute sicher, aber falsch (kurze Wörter nur bei Unsicherheit)
        const c = d && w.length >= 4 ? accentIndex(lang).get(w) : null;
        if (c) return c;
        const h = hunAccent(w, lang);       // Hunspell schlägt auch kurze Wörter vor (fur → für), aber nur bei genau einem Akzent-Treffer
        if (h) return h;
        if (lang === 'de' && w.length >= 4) { const m = umlautMisread(w, lang); if (m) return m; }
    }
    // 3) Einzelbuchstaben-Fehler, nur bei sehr unsicherer Erkennung (nicht beim Stichwort)
    if (!opts.noEdit && w.length >= 5) {
        if (d && conf < EDIT_CONF[lang]) {
            const cands = [...edits1(w, lang)].filter(([c]) => d.has(c) && firstOk(w, c));
            if (cands.length) {
                const min = Math.min(...cands.map(([, s]) => s));
                const best = cands.filter(([, s]) => s === min);
                if (best.length === 1) return best[0][0];
            }
        }
        if (hun[lang] && conf < EDIT_CONF_HUN[lang]) return hunEdit(w, lang);
    }
    return null;
}

function matchCase(src, dst) {
    if (src.length > 1 && src === src.toUpperCase()) return dst.toUpperCase();
    if (src[0] !== src[0].toLowerCase()) return dst[0].toUpperCase() + dst.slice(1);
    return dst;
}

function dictCorrect(text, lang, confMap, label, notes, skipProper, skipStem, opts = {}) {
    if (!hasDict(lang) || !text) return text;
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
/** Kontext umgekehrt (Englisch): Ist das Stichwort unbekannt und unsicher gelesen, der Satz enthält aber genau ein bekanntes, 1 Zeichen entferntes Wort, wird das Stichwort danach korrigiert */
function adaptTerm(e, sentConf, termConf, notes) {
    if (!e.sentence || !hasDict('en')) return;
    const core = coreWord(e.term);
    if (core.length < 4 || isKnown(core, 'en') || isProtected(core) || (termConf[core] ?? 70) >= 85) return;
    const maxD = core.length >= 9 ? 2 : 1;
    let best = [];
    let min = 99;
    for (const t of new Set(letters(e.sentence))) {
        if (t.length < 4 || (sentConf[t] ?? 70) < 50 || !isKnown(t, 'en')) continue;
        if (t.startsWith(core) || core.startsWith(t)) continue;       // Ableitung (trace/tracery), kein Lesefehler
        const d = levenshtein(t, core);
        if (d < 1 || d > maxD) continue;
        if (d < min) { min = d; best = [t]; } else if (d === min) best.push(t);
    }
    if (best.length !== 1) return;                                  // mehrdeutig: nichts ändern
    const re = new RegExp(`(?<![\\p{L}])${escapeRe(core)}(?![\\p{L}])`, 'iu');
    const m = e.term.match(re);
    if (!m) return;
    const fixed = matchCase(m[0], best[0]);
    e.term = e.term.replace(re, fixed);
    notes.push(`Stichwort: „${m[0]}“ → „${fixed}“ (aus dem Satz)`);
}

function adaptSentence(e, sentConf, notes) {
    const base = coreWord(e.term);
    if (base.length < 3 || !e.sentence) return;
    const stem = stemOf(base);
    const forms = enForms(base, /^\s*\*?to\s/i.test(e.term)).filter((f) => f.length >= 3);   // auch unregelmäßige Formen (took, children)
    const tokens = [...e.sentence.matchAll(/\p{L}+/gu)];
    if (tokens.some((m) => { const t = m[0].toLowerCase(); return t.startsWith(stem) || forms.includes(t); })) return;   // Stichwort kommt vor: nichts tun

    let best = null;
    for (const m of tokens) {
        const orig = m[0];
        const t = orig.toLowerCase();
        if (t.length < 3 || isProtected(t)) continue;
        const conf = sentConf[t] ?? 70;
        // Nur unsichere bzw. unbekannte Satzwörter dürfen angepasst werden
        const mayChange = hasDict('en') ? ((!isKnown(t, 'en') && conf < 90) || conf < 60) : conf < 65;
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
        if (!cand) {       // kleiner Abstand zu einer Beugungsform des Stichworts
            for (const f of forms) {
                const dist = levenshtein(t, f);
                if (dist >= 1 && dist <= (f.length >= 8 ? 2 : 1) && dist < d) { d = dist; cand = f; }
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
        if (lang && hasDict(lang) && c < 85 && !(proper && m.index > 0 && tok[0] !== w[0])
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
        const forms = enForms(coreWord(e.term), /^\s*\*?to\s/i.test(e.term));
        if (stem.length >= 3 && !letters(e.sentence).some((t) => t.startsWith(stem) || forms.includes(t))) w.push('Das Stichwort kommt im Satz nicht vor');
    }
    if (e.sentence && !/[.!?…»”)"]\s*$/.test(e.sentence) && /(?:^|\s)(?:le|la|les|l['’]|un|une|des|du|de|d['’]|à|au|aux|et|ou|que|qui|dans|pour|avec|sur|sans|en|ses|mes|son|sa|ma|mon|ta|ton|leur|leurs|the|a|an|of|to|in|and|or|with|for|on)\s*$/i.test(e.sentence)) w.push('Der Satz scheint abgeschnitten (letzte Zeile fehlt?)');
    const multiPunct = (s) => /[.,;:!?]{2,}/.test(String(s || '').replace(/\.{3}|…/g, ' '));
    if ([e.term, e.de, e.sentence].some(multiPunct)) w.push('Mehrere Satzzeichen hintereinander');
    if (e.gaps && e.gaps.some((g) => g.n == null)) w.push('Lücke ohne erkannte Nummer: Lösung bitte ergänzen');
    return w;
}

/** Lautschrift ohne Klammern: das letzte Wort des Stichworts ist unbekannt, unsicher gelesen und kommt im Satz nicht vor */
function trimPhonTail(term, sentence, termConf, lang) {
    if (!hasDict(lang)) return term;
    const toks = term.split(' ');
    const sw = new Set(letters(sentence));
    while (toks.length > 1) {
        const last = toks[toks.length - 1];
        const low = last.toLowerCase();
        if (!/^\p{Ll}{5,}$/u.test(last) || isKnown(low, lang) || isProtected(low) || (termConf[low] ?? 100) >= 75 || sw.has(low)) break;
        toks.pop();
    }
    return toks.join(' ');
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
        const trimmed = trimPhonTail(e.term, e.sentence, confs.term, lang);
        if (trimmed !== e.term) { notes.push(`Stichwort: Lautschrift entfernt („${e.term.slice(trimmed.length).trim()}“)`); e.term = trimmed; }
        // Stichwort: nur Verwechslungen und Akzente, die zu einem echten Wörterbuchwort führen
        e.term = dictCorrect(e.term, lang, confs.term, 'Stichwort', notes, false, '', { noEdit: true });
        if (lang === 'en') adaptTerm(e, confs.sent, confs.term, notes);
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
