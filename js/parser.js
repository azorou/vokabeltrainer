'use strict';

/* js/parser.js: Tabellen-Parser: Spalten, Stichwort, Sätze, Lücken, Überschriften, Lösungskästen, Laufschrift.
   Ladereihenfolge in index.html: core, sync, dict, ocr, parser, learn, lists, app (alles teilt einen gemeinsamen globalen Namensraum). */

/* ================= Tabellen-Parser (3 Spalten) ================= */
const PHON_CHARS = /[ˈˌːəɪʊɒʌæðθʃʒŋɑɔɜɛɡʁɥɲøʔʎ\u0250-\u02AF\u02C8\u02CC\u02D0\u02D1\u0303\u0329\u032F\u0361\u1D00-\u1D7F]/;
/** Typische Spuren falsch gelesener Lautschrift: Kleinbuchstabe direkt vor Großbuchstabe (ɛ→E, ɔ→O) oder Ziffer/Sonderzeichen im Wort */
const phonCue = (tok) => /\p{Ll}\p{Lu}/u.test(tok) || /\p{L}[0-9@$%&*+=<>~^]|[0-9@$%&*+=<>~^]\p{L}/u.test(tok);
/** Kleingeschriebenes, mindestens 4-buchstabiges Wort, das das Wörterbuch nicht kennt (ohne Wörterbuch nie) */
const unknownTok = (tok, lang) => /^\p{Ll}{4,}$/u.test(tok) && !SKIP_WORDS.has(tok) && !isProtected(tok) && !isKnown(tok, lang);
const ARROW_RE = /[→↔⇒⇔⟶⟷]|«\s*»|»\s*«|<\s*[-–—=]{1,3}\s*>|<\s*>|[-–—=]{1,3}\s*>|<\s*[-–—=]{1,3}/;
const GRAM_TAGS = /^(?:fam\.|m\.\/f\.|m\.|f\.|adj\.|adv\.|pl\.|m\.pl\.|f\.pl\.|sg\.|\+inf\.|\+)$/i;
const SUP = { '⁰': 0, '¹': 1, '²': 2, '³': 3, '⁴': 4, '⁵': 5, '⁶': 6, '⁷': 7, '⁸': 8, '⁹': 9 };
const supToNum = (s) => Number([...s].map((ch) => (ch in SUP ? SUP[ch] : ch)).join(''));

function groupLines(ws, medH) {
    const sorted = [...ws].sort((a, b) => a.yc - b.yc);
    const lines = [];
    for (const w of sorted) {
        const last = lines[lines.length - 1];
        if (last && Math.abs(last.yc - w.yc) < medH * 0.6) {
            last.words.push(w);
            last.yc = last.words.reduce((s, x) => s + x.yc, 0) / last.words.length;
        } else {
            lines.push({ yc: w.yc, words: [w] });
        }
    }
    lines.forEach((l) => {
        l.words.sort((a, b) => a.x0 - b.x0);
        l.text = l.words.map((w) => w.t).join(' ');
    });
    return lines;
}

/** Spaltenanfänge: die 3 häufigsten Zeilenanfangs-Positionen (Histogramm-Spitzen) */
function findColumnStarts(words, pageW, medH) {
    const starts = [];
    groupLines(words, medH).forEach((line) => {
        starts.push(line.words[0].x0);
        for (let i = 1; i < line.words.length; i++) {
            if (line.words[i].x0 - line.words[i - 1].x1 > pageW * 0.02) starts.push(line.words[i].x0);
        }
    });
    const bins = new Array(101).fill(0);
    starts.forEach((x) => { bins[Math.min(100, Math.max(0, Math.round((x / pageW) * 100)))]++; });
    const work = bins.map((_, i) => (bins[i - 1] || 0) + bins[i] + (bins[i + 1] || 0));
    const peaks = [];
    for (let k = 0; k < 3; k++) {
        let bi = 0;
        for (let i = 1; i < work.length; i++) if (work[i] > work[bi]) bi = i;
        if (work[bi] < 3) break;
        peaks.push(bi);
        for (let i = Math.max(0, bi - 9); i <= Math.min(100, bi + 9); i++) work[i] = 0;
    }
    if (peaks.length < 3) return null;
    peaks.sort((a, b) => a - b);
    return peaks.map((p) => {
        const near = starts.filter((x) => Math.abs((x / pageW) * 100 - p) <= 3);
        return near.length ? median(near) : (p / 100) * pageW;
    });
}

/** Stichwort ohne Lautschrift, Grammatikkürzel und Marker */
/** Zeile sieht nach Lautschrift aus: Lautschrift-Zeichen oder nur unbekannte Kleinwörter */
function phoneticLine(text, lang) {
    const toks = text.split(/\s+/).filter(Boolean);
    if (!toks.length) return false;
    if (toks.some((t) => PHON_CHARS.test(t))) return true;
    return toks.every((t) => unknownTok(t, lang) || phonCue(t) || !/\p{L}/u.test(t));
}
function parseHeadword(raw, lang, keepDigits) {
    const tokens = raw.replace(/^[\s\d*.]+/, '').split(/\s+/).filter(Boolean);
    while (tokens.length && /^\(.{0,3}\)$/.test(tokens[0])) tokens.shift();     // Marker wie "(é)"
    const hasBracket = tokens.some((t) => t.includes('['));
    const startRe = lang === 'fr' ? /^[[{|,;ˈˌ]/ : /^[[({|,;'’ˈˌ]/;
    const kept = [];
    for (let ti = 0; ti < tokens.length; ti++) {
        const tok = tokens[ti];
        const br = tok.indexOf('[');
        if (br > 0) { kept.push(tok.slice(0, br)); break; }
        // Lautschrift ohne eckige Klammer: Spuren falsch gelesener Zeichen, oder der Rest der Zeile besteht nur noch aus unbekannten Wörtern
        if (kept.length) {
            const rest = tokens.slice(ti);
            if (phonCue(tok) || (unknownTok(tok, lang) && rest.length >= 2
                && rest.every((t) => unknownTok(t, lang) || phonCue(t) || !/\p{L}/u.test(t)))) break;
        }
        // "(song)" oder "(pl)" sind Teil des Stichworts, wenn die Lautschrift sicher in [ ] steht
        const plainParen = hasBracket && /^\([\p{L}-]+\)?$/u.test(tok);
        if ((!plainParen && startRe.test(tok)) || /\]$/.test(tok) || PHON_CHARS.test(tok) || /\w:|:\w/.test(tok)) break;
        // verirrtes "I" oder "!" (rotes Ausrufezeichen) direkt nach einem Schrägstrich
        const prev = kept[kept.length - 1];
        if (prev && /\/$/.test(prev) && /^[I|!l1]$/.test(tok)) continue;
        kept.push(tok.replace(/,$/, ''));
        if (/,$/.test(tok)) break;
    }
    return kept.filter((t) => !GRAM_TAGS.test(t)).join(' ')
        .replace(/\((?:no\s+)?pl\.?\)/gi, ' ')
        .replace(keepDigits ? /[^\p{L}\p{N}\s/.'’()-]/gu : /[^\p{L}\s/.'’()-]/gu, '')
        .replace(/\s*\/\s*/g, ' / ')
        .replace(/\s+/g, ' ')
        .replace(/[.\s]+$/, '')
        .trim();
}

/** Deutsch: Bindestrich am Zeilenende = Silbentrennung (Folgezeile klein); vor Großbuchstaben bleibt er (Hochhaus-Siedlung) */
function joinHyphenated(lines) {
    let out = '';
    for (const l of lines) {
        if (out.endsWith('-') && /^\p{Ll}/u.test(l)) out = out.slice(0, -1) + l;
        else if (out.endsWith('-')) out += l;
        else out += (out ? ' ' : '') + l;
    }
    return out.replace(/\s+/g, ' ').trim();
}
/** Englisch/Französisch: "porte-" + "monnaie" bleibt "porte-monnaie", ein losgelöstes "-" ist eine Lücke */
function joinFrench(lines) {
    let out = '';
    for (const l of lines) out = /\p{L}-$/u.test(out) ? out + l : out + (out ? ' ' : '') + l;
    return out.replace(/\s+/g, ' ').trim();
}

/** Satzzeichen sauber setzen (OCR trennt sie oft durch Leerzeichen ab) */
function fixPunct(s) {
    return s
        .replace(/\s+([.,;:!?%)\]”’])/g, '$1')
        .replace(/([(\[“‘„])\s+/g, '$1')
        .replace(/([,;!?])(?=\p{L})/gu, '$1 ')
        .replace(/(\p{Ll})\.(?=\p{Lu}\p{Ll})/gu, '$1. ')
        .replace(/\s{2,}/g, ' ')
        .replace(/(\p{L})\s*['’](-\p{L}+)\s*['’]/gu, '$1 ’$2’')          // Endung in Anführungszeichen: suffix ’-ify’ (nach dem Entfernen der Leerzeichen vor ’)
        .trim();
}

/** Beispielsatz = Zeilen bis zum ersten Zusatz (Fr./Lat., Pfeile, "x = y", "Stichwort – Erklärung" nach dem Satz) */
function extractSentence(lines, lang, term) {
    const stem = stemOf(coreWord(term || '')).slice(0, 6);
    const startsWithTerm = (left) => {
        if (stem.length < 3) return false;
        const first = normAns(left).split(' ')[0] || '';
        return first.startsWith(stem);
    };
    const isRelation = (l, first) => {
        // ~ ist im Französischen die Lücke, deshalb zählt es in der ersten Zeile nicht als Beziehung
        let m = (first ? l.match(/^([^=→↔←–—~]{1,40}?)\s*(?:=|→|↔|←|–|—|<->|->|<-)\s*\S/u) : l.match(/^([^=→↔←–—~]{1,40}?)\s*(?:=|→|↔|←|–|—|~|<->|->|<-)\s*\S/u));
        if (!m) m = l.match(/^(.{1,40}?)\s-\s\S/u);
        return !!m && startsWithTerm(m[1]);
    };
    const shortRelation = (l) => {
        if (!isRelation(l, true)) return false;
        const right = l.split(/\s*(?:=|→|↔|←|–|—|<->|->|<-)\s*|\s-\s/)[1] || '';
        return right.trim().split(/\s+/).filter(Boolean).length <= 3;
    };
    const out = [];
    for (const l of lines) {
        if (/^(Fr|Lat)\.?\s/i.test(l) || ARROW_RE.test(l)) break;
        if (out.length ? (/\s=\s/.test(l) || isRelation(l)) : shortRelation(l)) break;     // Synonyme und Ableitungen (rechts höchstens 3 Wörter) sind kein Beispielsatz, längere Erklärungen bleiben
        out.push(l);
    }
    return fixPunct(joinFrench(out));
}

/** Lücken des Buchs ("-" + hochgestellte Nummer) werden zu "_____", die Nummern werden gemerkt */
/** Gaps mit unleserlicher Hochzahl bekommen die Nummer aus der Reihenfolge (1 ? 3 ergibt 2; nach 4 folgt 5) */
function inferGapNumbers(entries) {
    const gaps = entries.flatMap((e) => e.gaps || []);
    gaps.forEach((g, i) => {
        if (!g.sym || g.n != null) return;
        let p = null;
        let q = null;
        for (let j = i - 1; j >= 0; j--) if (gaps[j].n != null) { p = gaps[j].n; break; }
        for (let j = i + 1; j < gaps.length; j++) if (gaps[j].n != null) { q = gaps[j].n; break; }
        if (p != null && q != null) { if (q - p === 2) g.n = p + 1; } else if (p != null) g.n = p + 1;
        else if (q != null && q > 1) g.n = q - 1;
    });
}
function convertGaps(sentence) {
    const toks = sentence.split(/\s+/).filter(Boolean);
    const out = [];
    const gaps = [];
    let lastNoNum = null;
    for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (lastNoNum && (/^[⁰¹²³⁴⁵⁶⁷⁸⁹]+$/.test(t) || /^\d{1,2}$/.test(t))) {
            lastNoNum.n = supToNum(t);       // Nummer wurde als eigenes Wort erkannt
            lastNoNum = null;
            continue;
        }
        lastNoNum = null;
        // Lückenzeichen: Bindestrich, Gedankenstrich oder Tilde, danach oft die hochgestellte Nummer
        const m = t.match(/^((?:\S*?['’])?)([-–—‑−~˜∼]+)([⁰¹²³⁴⁵⁶⁷⁸⁹]+|\d{1,2}|[^\s\p{L}\p{N}.,;:!?»”)"~\-–—‑−˜∼]{1,2}|[lIi|oOzZsSgG])?([.,;:!?»”)"]*)$/u);
        if (m) {
            const [, prefix, dashes, num, trail] = m;
            const plain = /^[-‑−~˜∼]+$/.test(dashes);
            const numOk = !!num && /^(?:[⁰¹²³⁴⁵⁶⁷⁸⁹]+|\d{1,2})$/.test(num);
            // falsch gelesene Hochzahl: Sonderzeichen (* ' ° ...), bei einer echten Tilde auch einzelne Buchstaben (l I | o z s g)
            const symOk = !!num && !numOk && (/^[^\p{L}\p{N}]{1,2}$/u.test(num) || (/[~˜∼]/.test(dashes) && /^[lIi|oOzZsSgG]$/.test(num)));
            if (num && !numOk && !symOk) { out.push(t); continue; }
            const prevEnds = i === 0 || /[.?!»"”:]$/.test(toks[i - 1]);
            // Ein alleinstehender Gedankenstrich (– / —) am Satzanfang oder nach Satzende ist ein Dialogstrich, keine Lücke
            if (numOk || plain || prefix || !prevEnds) {
                const gap = { n: numOk ? supToNum(num) : null, a: '', auto: false, alts: [] };
                if (symOk) gap.sym = true;                 // Nummer war da, wurde aber nicht gelesen
                gaps.push(gap);
                if (!numOk) lastNoNum = gap;
                out.push(`${prefix}${GAP}${trail}`);
                continue;
            }
        }
        out.push(t);
    }
    return { text: fixPunct(out.join(' ')), gaps };
}

/** "hier:" (auch als "hier." erkannt), Verweise wie "▶ Verbes, p. 158" und Konjugationshinweise weglassen */
function cleanGerman(s) {
    return s
        .replace(/(^|[;,]\s*|\.\s+)hier\s*[:.;,]\s*/gi, '$1')
        .replace(/\s*[▶►]\s*[^;]*$/u, '')
        .replace(/\s*[▶►]?\s*\p{Lu}\p{L}+,\s*p\.\s*\d+\s*$/u, '')
        .replace(/\bwird wie \p{L}+ konjugiert\b/giu, '')
        .replace(/\s{2,}/g, ' ')
        .replace(/^[\s;,.:]+|[\s;,.:]+$/g, '')
        .trim();
}

const ABBR = new Set(['jdn', 'jdm', 'jmdn', 'jmdm', 'jmd', 'etw', 'usw', 'bzw', 'ca', 'sth', 'sb', 'etc', 'fr', 'lat', 'pl', 'sg', 'adj', 'adv',
    'vs', 'nr', 'dr', 'mr', 'mrs', 'ms', 'st', 'bspw', 'ggf', 'evtl', 'inkl', 'vgl', 'sog', 'od', 'gen', 'dat', 'akk', 'konj', 'inf', 'tel', 'str']);
/** Punkt und Komma besser unterscheiden: Ein Punkt mitten im Satz vor einem Kleinbuchstaben ist ein Komma, ein Komma am Satzende ein Punkt */
function fixPeriodsCommas(s, kind) {
    let out = '';
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c !== '.' && c !== ',') { out += c; continue; }
        const prev = s[i - 1] || '';
        const next = s[i + 1] || '';
        if (c === '.') {
            if (next === '.' || prev === '.') { out += c; continue; }                       // Auslassungspunkte
            if (/\d/.test(prev) && /\d/.test(next)) { out += c; continue; }                  // Dezimalzahl
            const word = ((s.slice(0, i).match(/(\p{L}+)$/u)) || [])[1] || '';
            const lw = word.toLowerCase();
            if (ABBR.has(lw) || lw.length === 1) { out += c; continue; }                    // Abkürzungen, z. B., d. h.
            if (next === ' ' && /^\p{Ll}/u.test(s.slice(i + 2))) { out += ','; continue; }  // Punkt mitten im Satz
            out += c;
        } else {
            if (kind === 'sentence' && s.slice(i + 1).trim() === '') { out += '.'; continue; }   // Komma am Satzende
            out += c;
        }
    }
    return out;
}

/** Buchstabiert geschriebene Kopfzeile ("U N I T É 1") zusammenziehen */
function collapseSpaced(text) {
    const toks = text.split(/\s+/).filter(Boolean);
    const singles = toks.filter((t) => t.length === 1).length;
    if (toks.length >= 4 && singles / toks.length >= 0.6) return toks.join('');
    return text;
}

/** Französisch: Zeilen unter dem Stichwort, die mit einer Flagge (als Zeichen erkannt) und englischem Wort oder mit =, ≠, → beginnen, gehören nicht zum Stichwort */
function cutHeadwordLines(lines) {
    if (!lines.length) return lines;
    const out = [lines[0]];
    for (let i = 1; i < lines.length; i++) {
        const l = lines[i];
        if (/^[≠=→<>~≈↔]/.test(l)) break;
        const t = l.split(/\s+/);
        if (t.length >= 2 && t[0].length <= 3 && !/\p{Ll}/u.test(t[0])) break;
        out.push(l);
    }
    return out;
}

/* ---- Überschriften (Gliederung) ----
   Hauptbereiche (Ebene 1): Unité, Unit, Module, Across cultures, Focus
   Unterbereiche (Ebene 2): Volet, Mots en contexte, Texts, Introduction, Section */
const HEAD_PATTERNS = [
    { re: /unit[ée]\s*(\d{1,2})\b/i, level: 0, name: (m) => `Unité ${m[1]}` },
    { re: /\bunit\s*(\d{1,2})\b/i, level: 0, name: (m) => `Unit ${m[1]}` },
    { re: /\bmodule\s*([a-z0-9])\b/i, level: 0, name: (m) => `Module ${m[1].toUpperCase()}` },
    { re: /\bacross\s+cult\w{2,6}\s*(\d{1,2})\b/i, level: 0, name: (m) => `Across cultures ${m[1]}` },
    { re: /\bf[o0]cus\s*(\d{1,2})\b/i, level: 0, name: (m) => `Focus ${m[1]}` },
    { re: /\bvolet\s*(\d{1,2})\b/i, level: 1, name: (m) => `Volet ${m[1]}` },
    { re: /\bmots en contexte\b/i, level: 1, name: () => 'Mots en contexte' },
    { re: /\btexts?\s*([a-z0-9])\b/i, level: 1, name: (m) => `Texts ${m[1].toUpperCase()}` },
    { re: /\bintroduction\b/i, level: 1, name: () => 'Introduction' },
    { re: /\bsection\s*([a-z0-9])\b/i, level: 1, name: (m) => `Section ${m[1].toUpperCase()}` }
];
function parseHeading(text) {
    const t = String(text).replace(/[|¦│]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || t.length > 90) return [];
    const found = [];
    HEAD_PATTERNS.forEach((p) => {
        const m = t.match(p.re);
        if (m) found.push({ idx: m.index, level: p.level, name: p.name(m) });
    });
    return found.sort((a, b) => a.idx - b.idx);
}
function applyHeadings(ctx, items) {
    items.forEach((h) => {
        ctx.l[h.level] = h.name;
        for (let k = h.level + 1; k < 3; k++) ctx.l[k] = '';
    });
}

/* ---- Lösungskästen ("1 s'allume 2 rejoins ...") ---- */
function isSolutionLine(l, medH) {
    const nums = [];
    l.words.forEach((w) => { if (/^\d{1,2}$/.test(w.t)) nums.push(Number(w.t)); });
    if (nums.length < 2) return false;
    const consecutive = nums.some((n, i) => nums.indexOf(n + 1) > i);
    if (!consecutive) return false;
    const small = median(l.words.map((w) => w.y1 - w.y0)) < medH * 0.92;
    return nums.length >= 3 || small;
}
function parseSolutions(tokens) {
    const map = {};
    let cur = null;
    let expected = null;
    for (const tok of tokens) {
        if (/^\d{1,2}$/.test(tok) && (expected === null || Number(tok) === expected)) {
            cur = Number(tok);
            expected = cur + 1;
            map[cur] = [];
        } else if (cur !== null) {
            map[cur].push(tok);
        }
    }
    const out = {};
    Object.keys(map).forEach((k) => {
        const t = map[k].join(' ').replace(/\s+/g, ' ').trim();
        if (t) out[k] = t;
    });
    return out;
}

/** Bereich der deutschen Spalte (Spalte 2) einer Seite, für einen zweiten Erkennungsdurchgang nur mit dem deutschen Modell */
function secondColumnRange(rawWords, pageW) {
    const all = rawWords
        .map((w) => ({ t: (w.text || '').trim(), c: w.confidence, x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1 }))
        .filter((w) => w.t && !(w.c < 15 && w.t.length <= 2));
    if (all.length < 6) return null;
    all.forEach((w) => { w.yc = (w.y0 + w.y1) / 2; });
    const starts = findColumnStarts(all, pageW, median(all.map((w) => w.y1 - w.y0)));
    if (!starts) return null;
    const margin = pageW * 0.012;
    return { x0: Math.max(0, starts[1] - margin), x1: Math.min(pageW, starts[2] - margin) };
}
/** Wörter der Spalte 2 durch die eines zweiten Durchgangs ersetzen. readCol(x0, breite) liefert Wörter relativ zum Ausschnitt; bei zu wenig Treffern bleibt alles wie es war */
async function mergeColumnPass(words, pageW, readCol) {
    const r = secondColumnRange(words, pageW);
    if (!r || r.x1 - r.x0 < 40) return words;
    const fresh = (await readCol(r.x0, r.x1 - r.x0))
        .filter((w) => w.text && w.text.trim())
        .map((w) => ({ ...w, bbox: { x0: w.bbox.x0 + r.x0, x1: w.bbox.x1 + r.x0, y0: w.bbox.y0, y1: w.bbox.y1 } }));
    if (fresh.length < 2) return words;
    return [...words.filter((w) => !(w.bbox.x0 >= r.x0 - 1 && w.bbox.x0 < r.x1)), ...fresh];
}

/* ================= Fließtext, aus dem Buch oder PDF kopiert =================
   Muster je Eintrag: Stichwort [Lautschrift] (Grammatikkürzel) (englischer Hinweis) Deutsch Satz mit ~ und Zahl.
   Spalten gehen beim Kopieren verloren; Deutsch und Satz stehen hintereinander in einer Zeile. */
const FR_WORDS = new Set('je tu il elle on nous vous ils elles le la les un une des du de et est sont pas que qui dans pour avec sur sous mon ma mes ton ta tes son sa ses notre nos votre vos leur leurs ce cette ces au aux en ne se mais ou où très plus moins quand comme si y a ai as avons avez ont suis sommes êtes fait fais va vais vont avait était sera ni car donc alors aussi encore toujours jamais rien tout tous toute toutes ici là sans chez entre vers depuis pendant après avant hier'.split(' '));
const EN_WORDS = new Set('the a an is are was were be been to of in and it he she they we you i that this with for on at by from as not or but have has had do does did will would can could should may might there their its his her our your my me him them what which who when where how if so than then these those into about over under'.split(' '));
const DE_WORDS = new Set('der die das den dem des ein eine einen einem einer eines und oder sich jdn jdm jmdn jmdm etw zu von mit für über auf aus bei nach vor um durch gegen ohne sein haben werden wird ist sind war nicht auch noch nur sehr wenn dass als wie'.split(' '));
/** Sprache eines Wortes: positiv = Satzsprache (fr/en), negativ = Deutsch, 0 = unklar */
function tokLang(tok, lang) {
    const w = tok.replace(/^[("„«‹]+|[.,;:!?)"”»›]+$/g, '');
    if (!w) return 0;
    if (/^~\d{0,2}$/.test(w)) return 2;
    const lw = w.toLowerCase();
    if (/[äöüß]/i.test(w) || DE_WORDS.has(lw)) return -1.5;
    if (lang === 'fr') {
        if (/^(?:j|l|d|n|s|m|t|c|qu|jusqu|lorsqu|puisqu)['’]/i.test(w)) return 2;
        if (/[éèêàâçîôûëïœ]/i.test(w)) return 1;
        if (FR_WORDS.has(lw)) return 1;
    } else if (EN_WORDS.has(lw) || /^[A-Za-z]+['’](?:s|t|re|ve|ll|d|m)$/.test(w)) return 1;
    if (typeof hasDict === 'function') {
        const inL = hasDict(lang) && wordKnown(lw, lang);
        const inD = hasDict('de') && wordKnown(w, 'de');
        if (inL && !inD) return 0.8;
        if (inD && !inL) return -0.8;
    }
    return 0;
}
/* ---- Text und Bild zusammen: das Bild liefert nur die Spalten, die Wörter kommen aus dem Text ---- */
const foldTok = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss').replace(/[^a-z0-9~]/g, '');
/** Erkannte Wörter der Seiten in Lesereihenfolge (Zeile für Zeile) mit ihrer Spalte (0 = Stichwort, 1 = Deutsch, 2 = Satz) */
function ocrSequence(pages) {
    const seq = [];
    (pages || []).forEach((pg) => {
        const all = (pg.words || [])
            .map((w) => ({ t: (w.text || '').trim(), c: w.confidence, x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1 }))
            .filter((w) => w.t && !(w.c < 15 && w.t.length <= 2));
        if (all.length < 6) return;
        all.forEach((w) => { w.yc = (w.y0 + w.y1) / 2; });
        const medH = median(all.map((w) => w.y1 - w.y0));
        const starts = findColumnStarts(all, pg.width, medH);
        const margin = pg.width * 0.012;
        const colOf = (w) => { if (!starts) return null; let c = 0; starts.forEach((s, k) => { if (w.x0 >= s - margin) c = k; }); return c; };
        groupLines(all, medH).forEach((l) => l.words.forEach((w) => { const f = foldTok(w.t); if (f) seq.push({ f, col: colOf(w) }); }));
    });
    return seq;
}
/** Spalte jedes Textwortes: das Wort wird im erkannten Bild gesucht (ähnlich genug), state.p merkt die Stelle */
function hintTokens(tokens, seq, state) {
    const sim = (a, b) => { if (!a || !b) return 0; if (a === b) return 1; const m = Math.max(a.length, b.length); return m < 4 ? 0 : 1 - levenshtein(a, b) / m; };
    return tokens.map((t) => {
        const f = foldTok(t);
        if (f.length < 3) return null;
        let best = -1;
        let bestV = 0;
        const lo = Math.max(0, state.p - 4);
        const hi = Math.min(seq.length, state.p + 70);
        for (let j = lo; j < hi; j++) {
            const sc = sim(f, seq[j].f);
            if (sc < 0.7) continue;
            const v = sc - 0.004 * Math.abs(j - state.p);
            if (v > bestV) { bestV = v; best = j; }
        }
        if (best < 0) return null;
        state.p = Math.max(state.p, best + 1);
        return seq[best].col;
    });
}

/** Index des ersten Wortes des Satzes (nach der deutschen Übersetzung) oder -1 */
function splitDeSentence(tokens, lang, stem, hints) {
    const L = tokens.map((t) => tokLang(t, lang));
    if (hints) hints.forEach((h, j) => { if (h === 1) L[j] -= 2; else if (h === 2) L[j] += 2; });     // Spalte aus dem Bild: 1 = Deutsch, 2 = Satz
    let best = -1;
    let bestScore = -Infinity;
    for (let i = 1; i < tokens.length; i++) {
        const startsLikeTerm = stem && stem.length >= 3 && (normAns(tokens[i]).startsWith(stem) || (/^to$/i.test(tokens[i]) && normAns(tokens[i + 1] || '').startsWith(stem)));
        if (!/^[\p{Lu}~«–—]/u.test(tokens[i]) && !startsLikeTerm) continue;   // Satzanfang: Großbuchstabe, ~ oder das Stichwort selbst (Erklärung "to proclaim = ...")
        let s = 0;
        for (let j = 0; j < i; j++) { s -= L[j]; if (j > 0 && /^\p{Lu}/u.test(tokens[j])) s += 0.4; }   // deutsche Substantive
        for (let j = i; j < tokens.length; j++) s += L[j];
        if (tokens.slice(i).some((x) => x.includes('~'))) s += 2;
        const pos = L.slice(i).reduce((a, b) => a + Math.max(b, 0), 0);
        if (pos < 2) continue;                                              // zu wenig Hinweise auf einen Satz (z. B. nur Deutsch)
        if (s > bestScore) { bestScore = s; best = i; }
    }
    return best;
}
/** Zusatzzeilen wie bei der Bilderkennung weglassen: Ableitungen/Synonyme (→ ↔ « » ≈ =, rechts höchstens 3 Wörter), "Lat."/"Fr."-Zeilen und alles danach */
function cutRelations(lines, term) {
    const stem = stemOf(coreWord(term || '')).slice(0, 6);
    const out = [];
    for (const l of lines) {
        if (/^(?:Fr|Lat)\.?\s/i.test(l)) break;
        const tk = l.split(' ');
        const k = tk.findIndex((x, i) => /^(?:→|↔|⇒|⇔|←|«»|»«|<->|->|<-|≈)$/.test(x) || (x === '=' && i > 0)
            || (/^[–—-]$/.test(x) && i > 0 && stem.length >= 3 && normAns(tk[i - 1]).startsWith(stem)));
        if (k < 0) { out.push(l); continue; }
        const right = tk.slice(k + 1);
        if (/^(?:=|[–—-])$/.test(tk[k]) && right.length > 3) { out.push(l); continue; }   // längere Erklärung bleibt (wie bei der Bilderkennung)
        let start = k - 1;
        while (start > 0 && /^(?:to|a|an|the)$/i.test(tk[start - 1])) start--;
        const kept = tk.slice(0, Math.max(0, start)).join(' ').trim();
        if (kept) out.push(kept);
        else if (k <= 1 || start <= 0) { /* ganze Zeile war eine Beziehung */ }
    }
    return out;
}
function parseFlowText(text, lang, basePath, pages) {
    const seq = pages && pages.length ? ocrSequence(pages) : null;
    const hstate = { p: 0 };
    let t = String(text).replace(/\r/g, '').replace(/\u00a0/g, ' ');
    t = t.replace(/~[ \t]*\n?[ \t]*(\d{1,2})(?=[.,;:!?]?(?:[ \t]|\n|$))/g, '~$1');    // Hochzahl steht oft auf der nächsten Zeile
    const lines = t.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)
        .filter((l) => !/^\d{1,2}[.,]?$/.test(l) && !/^(?:e|→|↔|⇒|>)\s+\S/.test(l));
    const isHead = (i) => {
        const l = lines[i];
        const b = l.indexOf('[');
        if (b > 0 && l.indexOf(']', b) > b && /\p{L}{2}/u.test(l.slice(0, b))) return true;
        return b === -1 && i + 1 < lines.length && lines[i + 1].startsWith('[') && !l.includes('~') && l.length <= 70 && /\p{L}/u.test(l);
    };
    let path = [...(basePath || [])];
    const blocks = [];
    let cur = null;
    lines.forEach((l, i) => {
        const hs = !l.includes('~') && !l.includes('[') ? parseHeading(l) : [];
        if (hs.length) { hs.forEach((h) => { path = path.slice(0, h.level); path[h.level] = h.name; }); return; }
        if (isHead(i)) { cur = { path: [...path], lines: [l] }; blocks.push(cur); } else if (cur) cur.lines.push(l);
    });
    const stripGram = (s) => { const w = s.split(' '); while (w.length && GRAM_TAGS.test(w[0])) w.shift(); return w.join(' '); };
    const isGloss = (l) => { const w = l.split(' '); return w.length <= 3 && w.every((x) => /^[a-z][a-z'’-]*$/.test(x)); };
    const out = [];
    blocks.forEach((b) => {
        const first = b.lines[0];
        const bi = first.indexOf('[');
        let headRaw;
        let rest;
        if (bi > 0) { headRaw = first.slice(0, bi); rest = [first.slice(first.indexOf(']', bi) + 1), ...b.lines.slice(1)]; }
        else { headRaw = first; const sec = b.lines[1] || ''; rest = [sec.slice(sec.indexOf(']') + 1), ...b.lines.slice(2)]; }
        rest = rest.map((x) => x.trim());
        rest[0] = stripGram(rest[0] || '');
        rest = rest.filter(Boolean);
        if (lang === 'fr') while (rest.length > 1 && isGloss(rest[0])) rest.shift();   // englischer Hinweis neben der Flagge
        const term0 = parseHeadword(headRaw.trim(), lang, true);
        rest = cutRelations(rest, term0).map((x) => x.split(' ').filter((w) => !/^[!|•]+$/.test(w)).join(' ')).filter(Boolean);   // Beziehungen, Fr./Lat., rotes ! weglassen
        let joined = '';
        rest.forEach((l) => {      // "(Abschluss-)" + "Zeugnis" ohne Leerzeichen, Silbentrennung zusammenziehen
            if (!joined) joined = l;
            else if (/-\)$/.test(joined)) joined += l;
            else if (joined.endsWith('-')) joined = /^\p{Ll}/u.test(l) ? joined.slice(0, -1) + l : joined + l;
            else joined += ` ${l}`;
        });
        const tokens = joined.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
        const term = term0;
        if (!term || !tokens.length) return;
        const hints = seq && seq.length ? hintTokens(tokens, seq, hstate) : null;
        const i = splitDeSentence(tokens, lang, stemOf(coreWord(term)).slice(0, 6), hints);
        const de = cleanGerman(i < 0 ? tokens.join(' ') : tokens.slice(0, i).join(' '));
        const sent = i < 0 ? '' : tokens.slice(i).join(' ');
        const unsplit = i < 0 && tokens.length > 6;
        const conv = lang === 'fr' ? convertGaps(sent) : { text: sent, gaps: [] };
        out.push({ term, de, sentence: conv.text, gaps: conv.gaps, path: b.path, warn: unsplit ? ['Deutsch und Satz konnten nicht getrennt werden'] : undefined });
    });
    inferGapNumbers(out);
    return out;
}

function parsePage(rawWords, pageW, headerText, ctx, lang, pageH) {
    const result = { entries: [], solutions: [] };
    const all = rawWords
        .map((w) => ({ t: (w.text || '').trim(), c: w.confidence, x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1 }))
        .filter((w) => w.t && !/^[!|•·▶►◀◄]+$/.test(w.t) && !(w.c < 15 && w.t.length <= 2));
    if (all.length < 6) return result;
    all.forEach((w) => { w.yc = (w.y0 + w.y1) / 2; });
    const medH = median(all.map((w) => w.y1 - w.y0));

    // Laufender Seitenkopf aus dem blauen Balken: nur als Startkontext (Zwischenüberschriften haben Vorrang)
    if (ctx.auto && !ctx.manual && headerText) {
        const hs = parseHeading(collapseSpaced(headerText.replace(/\s+/g, ' ')));
        const l1 = hs.find((h) => h.level === 0);
        const empty = !ctx.l.some(Boolean);
        if (hs.length && (empty || (l1 && l1.name !== ctx.l[0]))) applyHeadings(ctx, hs);
    }

    let starts = findColumnStarts(all, pageW, medH);
    if (!starts) return result;
    // Rote Ausrufezeichen-Marker links von Spalte 3 entfernen (OCR liest sie oft als I, l, 1 oder |)
    const isMarker = (w) => w.t.length === 1 && /[Il1|!]/.test(w.t) && w.x1 < starts[2]
        && starts[2] - w.x0 < pageW * 0.06 && w.x0 > starts[1] + pageW * 0.1;
    const words = all.filter((w) => !isMarker(w));
    starts = findColumnStarts(words, pageW, medH) || starts;
    const margin = pageW * 0.012;
    const colOf = (w) => (w.x0 >= starts[2] - margin ? 2 : w.x0 >= starts[1] - margin ? 1 : 0);

    const events = [];
    const skip = new Set();
    const pageLines = groupLines(words, medH);

    // Laufschrift: Kopfzeile (Großbuchstaben, "UNITÉ 1 | VOLET 2", "MODULE A") und Fußzeile mit Seitenzahl ("168 cent-soixante-huit") gehören nicht zu den Vokabeln
    if (pageH) {
        const zoneTop = pageH * 0.075;
        const zoneBottom = pageH * 0.925;
        pageLines.forEach((l) => {
            const text = collapseSpaced(l.text);
            if (l.yc < zoneTop) {
                const lt = text.replace(/[^\p{L}]/gu, '');
                const items = parseHeading(text);
                if ((lt.length >= 4 && lt === lt.toUpperCase()) || items.length) {
                    l.words.forEach((w) => skip.add(w));
                    if (items.length && ctx.auto && !ctx.manual && !ctx.l.some(Boolean)) events.push({ y: -1, type: 'head', items });
                }
            } else if (l.yc > zoneBottom && l.words.length <= 6 && /(^|\s)\d{1,3}(\s|$)/.test(text)) {
                l.words.forEach((w) => skip.add(w));
            }
        });
    }

    // Lösungskästen erkennen und aus der Tabelle nehmen
    const blocks = [];
    let block = null;
    pageLines.forEach((l) => {
        if (l.words.some((w) => skip.has(w)) || !isSolutionLine(l, medH)) return;
        if (block && l.yc - block.last < medH * 2.4) { block.lines.push(l); block.last = l.yc; }
        else { block = { lines: [l], last: l.yc }; blocks.push(block); }
    });
    blocks.forEach((b) => {
        b.lines.forEach((l) => l.words.forEach((w) => skip.add(w)));
        const map = parseSolutions(b.lines.flatMap((l) => l.words.map((w) => w.t)));
        if (Object.keys(map).length) events.push({ y: b.lines[0].yc, type: 'sol', map });
    });

    // Überschriften: Zeilen, die ganz in Spalte 1 stehen oder deutlich größer gedruckt sind (breite Titel wie "Across cultures 1 ...")
    pageLines.forEach((l) => {
        if (l.words.some((w) => skip.has(w)) || l.words.length > 10) return;
        const items = parseHeading(collapseSpaced(l.text));
        if (!items.length) return;
        const allCol0 = l.words.every((w) => colOf(w) === 0);
        const big = median(l.words.map((w) => w.y1 - w.y0)) >= medH * 1.15;
        if (!(allCol0 || big)) return;
        l.words.forEach((w) => skip.add(w));
        events.push({ y: l.yc, type: 'head', items });
    });

    const body = words.filter((w) => !skip.has(w));
    const cols = [[], [], []];
    body.forEach((w) => cols[colOf(w)].push(w));
    const [l1, l2, l3] = cols.map((c) => groupLines(c, medH));

    // Zeilenanfänge: Spalte-1-Zeile, die mit Spalte 2/3 oben bündig ist und Abstand zur Vorzeile hat
    const tol = medH * 0.7;
    const anchors = [];
    l1.forEach((l, i) => {
        const aligned = [...l2, ...l3].some((o) => Math.abs(o.yc - l.yc) <= tol);
        const gapOk = i === 0 || l.yc - l1[i - 1].yc > medH * 1.7;
        // Eine Zeile, die direkt unter der Vorzeile steht und wie Lautschrift aussieht (Klammern fehlen oft), beginnt keinen neuen Eintrag
        const phonetic = i > 0 && l.yc - l1[i - 1].yc < medH * 2.4 && phoneticLine(l.text, lang);
        if (aligned && gapOk && !phonetic && parseHeadword(l.text, lang).length >= 2) anchors.push(l);
    });

    const collect = (colLines, row) => {
        const out = [];
        let prev = row.a.yc;
        for (const l of colLines) {
            if (l.yc < row.top || l.yc >= row.end) continue;
            if (l.yc - prev > medH * 3) break;
            out.push(l.text.replace(/\s+/g, ' ').trim());
            prev = l.yc;
        }
        return out;
    };

    anchors.forEach((a, i) => {
        const row = { a, top: a.yc - tol, end: anchors[i + 1] ? anchors[i + 1].yc - tol : Infinity };
        const termLines = collect(l1, row);
        const term = parseHeadword((lang === 'fr' ? cutHeadwordLines(termLines) : termLines).join(' '), lang);
        // Deutsche Übersetzung: alle Zeilen und alle Bedeutungen, aber ohne "hier:"
        const deLines = collect(l2, row).map((l) => l.replace(/^hier\s*[:.;,]\s*/i, ''));
        const de = fixPeriodsCommas(cleanGerman(fixPunct(joinHyphenated(deLines).replace(/[|!•]/g, ''))), 'de');
        const rawSent = extractSentence(collect(l3, row), lang, term).replace(/\|/g, 'I');
        const conv = lang === 'fr' ? convertGaps(rawSent) : { text: rawSent, gaps: [] };
        conv.text = fixPeriodsCommas(conv.text, 'sentence');
        const okTerm = /^\(?\p{L}/u.test(term) && term.split(' ').length <= 11;
        const hasPhon = /\[/.test(termLines.join(' ')) || PHON_CHARS.test(termLines.join(' '));
        const okSent = lang === 'fr' || conv.text.length > 5 || (de.length >= 3 && hasPhon);   // ohne Satz nur mit Lautschrift (sicheres Zeichen für eine Vokabelzeile)
        if (!(okTerm && de.length > 1 && okSent)) return;

        const inRow = (arr) => arr.filter((w) => w.yc >= row.top && w.yc < row.end);
        const confMap = (arr) => {
            const m = {};
            inRow(arr).forEach((w) => {
                const c = w.c ?? 100;
                (w.t.toLowerCase().match(/\p{L}+/gu) || []).forEach((k) => { m[k] = Math.min(m[k] ?? 100, c); });
            });
            return m;
        };
        const confs = { term: confMap(cols[0]), de: confMap(cols[1]), sent: confMap(cols[2]) };
        events.push({ y: a.yc, type: 'entry', entry: refineEntry({ term, de, sentence: conv.text, gaps: conv.gaps }, confs, lang) });
    });

    // Von oben nach unten durchgehen: Überschriften ändern den Bereich für die folgenden Einträge
    events.sort((x, y) => x.y - y.y);
    for (const ev of events) {
        if (ev.type === 'head') {
            if (ctx.auto) applyHeadings(ctx, ev.items);
        } else if (ev.type === 'sol') {
            result.solutions.push({ key: ctx.l.filter(Boolean).join(' › '), map: ev.map });
        } else {
            ev.entry.path = ctx.l.filter(Boolean);
            ctx.seen.add(ev.entry.path.join(' › ') || 'Ohne Bereich');
            result.entries.push(ev.entry);
        }
    }
    inferGapNumbers(result.entries);
    return result;
}
