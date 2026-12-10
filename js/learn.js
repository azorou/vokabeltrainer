'use strict';

/* js/learn.js: Lernlogik: Prüfungen (Datenmodell), Antwortprüfung, Phasen, Üben-Ansicht, Prüfungsliste, Abfrage und Karteikarten.
   Ladereihenfolge in index.html: core, sync, dict, ocr, parser, learn, lists, app (alles teilt einen gemeinsamen globalen Namensraum). */

/* ================= Prüfungen ================= */
function sanitizeExams(arr) {
    return (Array.isArray(arr) ? arr : []).map((x) => {
        if (!x || !/^\d{4}-\d{2}-\d{2}$/.test(String(x.date))) return null;
        const progress = {};
        if (x.progress && typeof x.progress === 'object') {
            Object.keys(x.progress).forEach((k) => {
                const p = x.progress[k] || {};
                progress[k] = { ok: clampInt(p.ok, 0, 9999, 0), bad: clampInt(p.bad, 0, 9999, 0), streak: clampInt(p.streak, 0, 99, 0), due: Number(p.due) || 0 };
            });
        }
        return {
            id: String(x.id || uid()),
            name: String(x.name || 'Prüfung').slice(0, 60),
            date: String(x.date),
            ids: Array.isArray(x.ids) ? [...new Set(x.ids.map(String))] : [],
            affect: !!x.affect,
            progress
        };
    }).filter(Boolean);
}
/** Tage bis zur Prüfung (0 = heute, negativ = vorbei) */
function examDays(exam) {
    const a = new Date();
    a.setHours(0, 0, 0, 0);
    const [y, m, d] = exam.date.split('-').map(Number);
    return Math.round((new Date(y, m - 1, d) - a) / 86400000);
}
const fmtDate = (iso) => { const [y, m, d] = iso.split('-'); return `${d}.${m}.${y}`; };
function examItems(exam) {
    const set = new Set(exam.ids);
    return vocabularyPool.filter((v) => set.has(v.id));
}
function examDueItems(exam) {
    const now = Date.now();
    return examItems(exam).filter((v) => { const p = exam.progress[v.id]; return !p || p.due <= now; });
}
/** Eigene Wiederholungsplanung der Prüfung: Schwache Vokabeln kommen täglich, sichere seltener, alle spätestens am Tag vor der Prüfung */
function examSchedule(exam, item, correct) {
    const p = exam.progress[item.id] || (exam.progress[item.id] = { ok: 0, bad: 0, streak: 0, due: 0 });
    if (correct) { p.ok++; p.streak++; } else { p.bad++; p.streak = 0; }
    const days = examDays(exam);
    const ladder = [0, 1, 2, 3, 5, 7];
    let interval = ladder[Math.min(p.streak, ladder.length - 1)];
    if (days <= 3) interval = Math.min(interval, 1);
    if (days <= 0) interval = 0;
    let due = dueTs(interval);
    if (days > 1) { const last = dueTs(days - 1); if (due > last) due = last; }
    p.due = correct ? due : Date.now();
}

/* ================= Prüflogik ================= */
/* ---- Englische Formen (Beugung) für Lückentext und Antwortprüfung ---- */
const EN_IRREG = {
    be: 'am is are was were been being', have: 'has had having', do: 'does did done doing', go: 'goes went gone going',
    arise: 'arose arisen', awake: 'awoke awoken', bear: 'bore born borne', beat: 'beaten', become: 'became', begin: 'began begun beginning',
    bend: 'bent', bind: 'bound', bite: 'bit bitten', bleed: 'bled', blow: 'blew blown', break: 'broke broken', bring: 'brought',
    build: 'built', burn: 'burnt burned', buy: 'bought', catch: 'caught', choose: 'chose chosen', come: 'came coming', cut: 'cutting',
    deal: 'dealt', dig: 'dug digging', draw: 'drew drawn', dream: 'dreamt dreamed', drink: 'drank drunk', drive: 'drove driven driving',
    eat: 'ate eaten', fall: 'fell fallen', feed: 'fed', feel: 'felt', fight: 'fought', find: 'found', fly: 'flew flown flies',
    forget: 'forgot forgotten', forgive: 'forgave forgiven', freeze: 'froze frozen', get: 'got gotten getting', give: 'gave given giving',
    grow: 'grew grown', hang: 'hung', hear: 'heard', hide: 'hid hidden', hit: 'hitting', hold: 'held', keep: 'kept', know: 'knew known',
    lay: 'laid', lead: 'led', leave: 'left leaving', lend: 'lent', let: 'letting', lie: 'lay lain lying', light: 'lit', lose: 'lost losing',
    make: 'made making', mean: 'meant', meet: 'met', pay: 'paid', put: 'putting', ride: 'rode ridden riding', ring: 'rang rung',
    rise: 'rose risen', run: 'ran running', say: 'said', see: 'saw seen', seek: 'sought', sell: 'sold', send: 'sent', set: 'setting',
    shake: 'shook shaken', shine: 'shone', shoot: 'shot', show: 'showed shown', shut: 'shutting', sing: 'sang sung', sink: 'sank sunk',
    sit: 'sat sitting', sleep: 'slept', speak: 'spoke spoken', spend: 'spent', stand: 'stood', steal: 'stole stolen', stick: 'stuck',
    strike: 'struck', swear: 'swore sworn', sweep: 'swept', swim: 'swam swum swimming', take: 'took taken taking', teach: 'taught',
    tear: 'tore torn', tell: 'told', think: 'thought', throw: 'threw thrown', understand: 'understood', wake: 'woke woken',
    wear: 'wore worn', win: 'won winning', write: 'wrote written writing',
    child: 'children', man: 'men', woman: 'women', foot: 'feet', tooth: 'teeth', mouse: 'mice', person: 'people', life: 'lives',
    knife: 'knives', wife: 'wives', leaf: 'leaves', half: 'halves', good: 'better best', bad: 'worse worst'
};
const EN_PREFIX = /^(?:over|under|out|up|mis|re|with|fore|for|be)/;
function enIrregular(b) {
    if (EN_IRREG[b]) return EN_IRREG[b].split(' ');
    const m = b.match(EN_PREFIX);
    if (m && EN_IRREG[b.slice(m[0].length)] && b.length - m[0].length >= 3) return EN_IRREG[b.slice(m[0].length)].split(' ').map((f) => m[0] + f);
    return null;
}
/** Alle gebeugten Formen eines englischen Wortes (verb = Stichwort beginnt mit "to") */
function enForms(base, verb) {
    const b = String(base || '').toLowerCase();
    if (!/^[a-z]{2,}$/.test(b)) return b ? [b] : [];
    const f = new Set([b]);
    const irr = enIrregular(b);
    if (irr) {
        irr.forEach((x) => f.add(x));
        f.add(/(s|x|z|ch|sh|o)$/.test(b) ? b + 'es' : b + 's');
        return [...f];
    }
    if (/[^aeiou]y$/.test(b)) {
        const st = b.slice(0, -1);
        f.add(st + 'ies'); f.add(st + 'ied'); f.add(b + 'ing');
        if (!verb) { f.add(st + 'ier'); f.add(st + 'iest'); }
    } else {
        f.add(/(s|x|z|ch|sh|o)$/.test(b) ? b + 'es' : b + 's');
        if (/e$/.test(b)) {
            f.add(b + 'd'); f.add(b.slice(0, -1) + 'ing');
            if (!verb) { f.add(b + 'r'); f.add(b + 'st'); }
        } else {
            f.add(b + 'ed'); f.add(b + 'ing');
            if (!verb) { f.add(b + 'er'); f.add(b + 'est'); }
            if (/[^aeiou][aeiou][^aeiouwxy]$/.test(b)) {
                const c = b.slice(-1);
                f.add(b + c + 'ed'); f.add(b + c + 'ing');
                if (!verb) { f.add(b + c + 'er'); f.add(b + c + 'est'); }
            }
        }
    }
    if (/ie$/.test(b)) f.add(b.slice(0, -2) + 'ying');
    return [...f];
}
const enFormsOf = (item) => enForms(coreWord(item.term), /^\s*\*?to\s/i.test(item.term));

/** Lückentext (Englisch ohne Buchlücken): ersetzt das Lernwort im Satz, auch in gebeugter Form (took, towered, stopping) */
function makeGap(item) {
    if (item.lang !== 'en' || !item.sentence) return null;
    const base = coreWord(item.term);
    if (!base || base.length < 2) return null;
    const forms = new Set(enFormsOf(item));
    let first = null;
    const text = item.sentence.replace(/\p{L}+/gu, (w) => {
        if (!forms.has(w.toLowerCase())) return w;
        if (!first) first = w.toLowerCase();
        return GAP;
    });
    if (first) return { text, match: first };
    if (base.length < 4 || enIrregular(base)) return null;   // Reserve (Wortanfang) nur für längere, regelmäßige Wörter
    const src = `\\b${escapeRe(stemOf(base))}\\p{L}*`;
    const m = item.sentence.match(new RegExp(src, 'iu'));
    if (!m) return null;
    return { text: item.sentence.replace(new RegExp(src, 'giu'), GAP), match: m[0].toLowerCase() };
}
const countGaps = (s) => (s.match(/_____/g) || []).length;
const numberGaps = (s, n) => { if (n < 2) return s; let i = 0; return s.replace(/_____/g, () => `(${++i}) ${GAP}`); };
const fillGaps = (s, answers) => { let i = 0; return s.replace(/_____/g, () => answers[i++] ?? '...'); };

/** Alternativen einer Lösung: "désolé/e" ergibt désolé und désolée */
function altList(a) {
    const s = String(a).trim();
    if (!s.includes('/')) return [s];
    const parts = s.split('/').map((p) => p.trim()).filter(Boolean);
    if (parts.length === 2 && parts[1].length <= 3) return [parts[0], parts[0] + parts[1]];
    return parts;
}

/* ---- Unregelmäßige französische Verben (Formen, die frForms nicht erzeugen kann) ---- */
const FR_IRREG = {
    avoir: 'ai as a avons avez ont avais avait avions aviez avaient aurai auras aura aurons aurez auront aurais aurait auraient aie aies ait ayons ayez aient eu eue eus eues ayant',
    être: 'suis es est sommes êtes sont étais était étions étiez étaient serai seras sera serons serez seront serais serait seraient sois soit soyons soyez soient été étant',
    aller: 'vais vas va allons allez vont allais allait allions alliez allaient irai iras ira irons irez iront irais irait iraient aille ailles aillent allé allée allés allées allant',
    faire: 'fais fait faisons faites font faisais faisait faisions faisiez faisaient ferai feras fera ferons ferez feront ferais ferait feraient fasse fasses fassions fassiez fassent faite faits faites faisant',
    pouvoir: 'peux peut pouvons pouvez peuvent pouvais pouvait pouvions pouviez pouvaient pourrai pourras pourra pourrons pourrez pourront pourrais pourrait pourraient puisse puisses puissions puissiez puissent pu pouvant',
    vouloir: 'veux veut voulons voulez veulent voulais voulait voulions vouliez voulaient voudrai voudras voudra voudrons voudrez voudront voudrais voudrait voudraient veuille veuillent voulu voulant',
    savoir: 'sais sait savons savez savent savais savait savions saviez savaient saurai sauras saura saurons saurez sauront saurais saurait sauraient sache saches sachent su sachant',
    devoir: 'dois doit devons devez doivent devais devait devions deviez devaient devrai devras devra devrons devrez devront devrais devrait devraient doive doives doivent dû due dus dues devant',
    venir: 'viens vient venons venez viennent venais venait venions veniez venaient viendrai viendras viendra viendrons viendrez viendront viendrais viendrait viendraient vienne viennes venu venue venus venues venant',
    tenir: 'tiens tient tenons tenez tiennent tenais tenait tenions teniez tenaient tiendrai tiendras tiendra tiendrons tiendrez tiendront tiendrais tiendrait tiendraient tienne tiennes tenu tenue tenus tenues tenant',
    prendre: 'prends prend prenons prenez prennent prenais prenait prenions preniez prenaient prendrai prendras prendra prendrons prendrez prendront prendrais prendrait prendraient prenne prennes pris prise prises prenant',
    voir: 'vois voit voyons voyez voient voyais voyait voyions voyiez voyaient verrai verras verra verrons verrez verront verrais verrait verraient voie voies vu vue vus vues voyant',
    dire: 'dis dit disons dites disent disais disait disions disiez disaient dirai diras dira dirons direz diront dirais dirait diraient dise dises dits dite disant',
    mettre: 'mets met mettons mettez mettent mettais mettait mettions mettiez mettaient mettrai mettras mettra mettrons mettrez mettront mettrais mettrait mettraient mette mettes mis mise mises mettant',
    partir: 'pars part partons partez partent partais partait partions partiez partaient partirai partiras partira partirons partirez partiront partirais partirait partiraient parte partes parti partie partis parties partant',
    sortir: 'sors sort sortons sortez sortent sortais sortait sortions sortiez sortaient sortirai sortiras sortira sortirons sortirez sortiront sortirais sortirait sortiraient sorte sortes sorti sortie sortis sorties sortant',
    connaître: 'connais connaît connaissons connaissez connaissent connaissais connaissait connaîtrai connaîtra connaîtront connaisse connu connue connus connues connaissant',
    croire: 'crois croit croyons croyez croient croyais croyait croirai croira croiront croie cru crue crus crues croyant',
    lire: 'lis lit lisons lisez lisent lisais lisait lirai lira liront lise lu lue lus lues lisant',
    écrire: 'écris écrit écrivons écrivez écrivent écrivais écrivait écrirai écrira écriront écrive écrite écrits écrites écrivant',
    ouvrir: 'ouvre ouvres ouvrons ouvrez ouvrent ouvrais ouvrait ouvrirai ouvrira ouvriront ouvert ouverte ouverts ouvertes ouvrant',
    offrir: 'offre offres offrons offrez offrent offrais offrait offrirai offrira offriront offert offerte offerts offertes offrant',
    boire: 'bois boit buvons buvez boivent buvais buvait boirai boira boiront boive bu bue bus bues buvant',
    recevoir: 'reçois reçoit recevons recevez reçoivent recevais recevait recevrai recevra recevront reçoive reçu reçue reçus reçues recevant',
    suivre: 'suis suit suivons suivez suivent suivais suivait suivrai suivra suivront suive suivi suivie suivis suivies suivant',
    vivre: 'vis vit vivons vivez vivent vivais vivait vivrai vivra vivront vive vécu vécue vécus vécues vivant',
    courir: 'cours court courons courez courent courais courait courrai courra courront coure couru courue courus courues courant'
};
const FR_IRREG_ROOTS = ['venir', 'tenir', 'prendre', 'mettre'];   // auch mit Vorsilbe: devenir, retenir, comprendre, permettre
function frIrregular(core) {
    let list = FR_IRREG[core];
    if (list) return [core, ...list.split(' ')];
    for (const root of FR_IRREG_ROOTS) {
        if (core.length > root.length + 1 && core.endsWith(root)) {
            const pre = core.slice(0, -root.length);
            return [core, ...FR_IRREG[root].split(' ').map((f) => pre + f)];
        }
    }
    return null;
}

/* ---- Lücken-Lösungen mit dem Wörterbuch vorschlagen (Französisch) ---- */
/** Gebeugte Formen des Stichworts (Verb, Nomen, Adjektiv); nur echte Wörterbuchwörter bleiben übrig */
function frForms(core) {
    const irr = frIrregular(core);
    if (irr) return irr;
    const forms = new Set([core]);
    const add = (stem, ends) => ends.forEach((e) => forms.add(stem + e));
    if (/er$/.test(core) && core.length > 3) {
        const s = core.slice(0, -2);
        add(s, ['e', 'es', 'ent', 'ons', 'ez', 'é', 'ée', 'és', 'ées', 'ais', 'ait', 'aient', 'ions', 'iez', 'erai', 'eras', 'era', 'erons', 'erez', 'eront', 'erais', 'erait', 'eraient', 'ant', 'a', 'ai', 'èrent']);
        if (/g$/.test(s)) add(s, ['eons', 'eant', 'eais', 'eait', 'eaient']);
        if (/c$/.test(s)) add(s.slice(0, -1) + 'ç', ['ons', 'ais', 'ait', 'aient', 'ant']);
    } else if (/ir$/.test(core) && core.length > 3) {
        const s = core.slice(0, -2);
        add(s, ['is', 'it', 'issons', 'issez', 'issent', 'i', 'ie', 'ies', 'issais', 'issait', 'issaient', 'irai', 'iras', 'ira', 'irons', 'irez', 'iront', 'ît']);
    } else if (/re$/.test(core) && core.length > 4) {
        const s = core.slice(0, -2);
        add(s, ['', 's', 't', 'ons', 'ez', 'ent', 'u', 'ue', 'us', 'ues', 'ais', 'ait', 'aient', 'rai', 'ras', 'ra', 'rons', 'rez', 'ront']);
        if (/nd$/.test(s)) add(s.slice(0, -1), ['s', 't', 'gnons', 'gnez', 'gnent', 'gnais', 'gnait', 'gnant']);   // rejoindre: rejoins, rejoint, rejoignent
    } else {
        add(core, ['s', 'x', 'e', 'es']);
        if (/al$/.test(core)) forms.add(core.slice(0, -2) + 'aux');
    }
    return [...forms];
}
const PRON = [
    [/^(je|j')$/, ['e', 'ai', 'ais', 'is', 's', 'x']],
    [/^tu$/, ['es', 'as', 'ais', 'is', 's']],
    [/^(il|elle|on|qui|ce|c'|qu')$/, ['e', 'a', 'ait', 'it', 't', 'd']],
    [/^nous$/, ['ons', 'ions', 'sommes']],
    [/^vous$/, ['ez', 'iez', 'êtes', 'faites', 'dites']],
    [/^(ils|elles)$/, ['ent', 'aient', 'ont']]
];
const AUX_FR = new Set(['ai', 'as', 'a', 'avons', 'avez', 'ont', 'est', 'suis', 'es', 'sommes', 'êtes', 'sont', 'avais', 'avait', 'étais', 'était', 'aurai', 'sera']);
const INF_BEFORE = new Set(['pour', 'de', "d'", 'à', 'sans', 'dois', 'doit', 'peux', 'peut', 'veux', 'veut', 'vais', 'va', 'faut', 'aller', 'pouvoir', 'vouloir', 'devoir', 'savoir', 'sais', 'sait', 'aime', 'aimes']);
const DET_PL = new Set(['les', 'des', 'mes', 'tes', 'ses', 'nos', 'vos', 'leurs', 'ces', 'plusieurs', 'quelques', 'autres', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf', 'dix', 'certains', 'certaines', 'tous', 'toutes']);
const DET_SG = new Set(['le', 'la', "l'", 'un', 'une', 'mon', 'ma', 'ton', 'ta', 'son', 'sa', 'ce', 'cet', 'cette', 'notre', 'votre', 'leur', 'du', 'au']);
/** Wort direkt vor der n-ten Lücke (kleingeschrieben) */
function gapPrevWord(sentence, idx) {
    let pos = -1;
    for (let i = 0; i <= idx; i++) {
        pos = sentence.indexOf(GAP, pos + 1);
        if (pos < 0) return '';
    }
    const m = sentence.slice(0, pos).match(/([\p{L}’']+)[\s’']*$/u);
    return m ? m[1].toLowerCase().replace(/’/g, "'") : '';
}
/** Formen nach der Grammatik der Umgebung ordnen (Personalpronomen, Hilfsverb, Artikel, Infinitiv) */
function rankForms(forms, core, prev) {
    const pr = PRON.find(([re]) => re.test(prev));
    const scored = forms.map((f, i) => {
        let s = 0;
        if (INF_BEFORE.has(prev)) s = f === core ? 3 : 0;
        else if (AUX_FR.has(prev)) {
            // Partizip: bei -er-Verben é/ée/és/ées, sonst i/u/t-Formen (Vermeidet "souhaite" als Partizip von souhaiter)
            const part = /er$/.test(core) ? /(é|ée|és|ées)$/ : /(i|ie|is|ies|u|ue|us|ues|t|te|ts|tes)$/;
            s = f !== core && part.test(f) ? 3 : 0;
        }
        else if (DET_PL.has(prev)) s = f !== core && /[sx]$/.test(f) ? 3 : 0;
        else if (DET_SG.has(prev)) s = f === core ? 3 : (/e$/.test(f) ? 1 : 0);
        else if (pr) s = f !== core && pr[1].some((e) => f.endsWith(e)) ? 2 : 0;
        return { f, s, i };
    });
    return scored.sort((a, b) => b.s - a.s || a.i - b.i);
}
/** Feste Teile des Stichworts je Lücke; Alternativen "a/b" als Liste ("avoir qc en poche" ergibt [[[avoir]], [[en, poche]]]) */
function termSegmentAlts(term) {
    const t = String(term).toLowerCase().replace(/’/g, "'").replace(/\([^)]*\)?/g, ' ')
        .replace(new RegExp(`${PLACEHOLDER}(?:\\s*/\\s*${PLACEHOLDER})*`, 'gu'), '|');
    return t.split('|')
        .map((seg) => seg.split('/').map((a) => a.match(/\d+|\p{L}+(?:'\p{L}+)?/gu) || []).filter((w) => w.length))
        .filter((alts) => alts.length);
}
const FR_LEAD = /^(?:le|la|les|un|une)$/;
const FR_FEM = /^(?:elle|elles|la|une|ma|ta|sa|cette)$/;
/** Im Buch steht "~" für das Stichwort: Lösung aus Stichwort und Umgebung ableiten (ganze Wendung, passende Beugung) */
function headwordGap(item, idx) {
    if (item.lang !== 'fr' || !item.gaps) return null;
    const segs = termSegmentAlts(item.term);
    if (!segs.length || segs.length !== item.gaps.length) return null;
    const known = (f) => !hasDict('fr') || wordKnown(f, 'fr');
    let prev = gapPrevWord(item.sentence, idx);
    if (prev.includes("'")) { const tail = prev.split("'").pop(); if (tail && (DET_PL.has(tail) || DET_SG.has(tail))) prev = tail; }
    const before = item.sentence.slice(0, item.sentence.indexOf(GAP)).toLowerCase().match(/\p{L}+/gu) || [];
    const fem = before.slice(-4).some((w) => FR_FEM.test(w));
    const out = [];        // je Alternative: { a, alts }
    let sure = true;
    segs[idx].forEach((words0) => {
        let words = idx === 0 ? [...words0] : words0;
        const full = words.join(' ');
        if (idx === 0) {                                                // Artikel steht meist schon im Satz
            if (words.length > 1 && FR_LEAD.test(words[0])) words = words.slice(1);
            else if (/^l'\p{L}/u.test(words[0])) words = [words[0].slice(2), ...words.slice(1)];
        }
        let first = words[0];
        let refl = '';
        if (/^s'\p{L}/u.test(first)) { refl = "s'"; first = first.slice(2); }
        else if (first === 'se' && words.length > 1) { refl = 'se '; words = words.slice(1); first = words[0]; }
        const rest = words.slice(1).join(' ');
        const tailText = rest ? ` ${rest}` : '';
        const verbLike = (/(er|ir|re|oir)$/.test(first) && first.length > 3) || !!FR_IRREG[first];
        const cand = new Set([full]);
        let a;
        if (verbLike && idx === 0 && INF_BEFORE.has(prev)) {              // nach pour/de/à ...: Grundform
            a = `${refl}${first}${tailText}`;
            cand.add(a); cand.add(`${first}${tailText}`);
        } else if (verbLike && idx === 0 && AUX_FR.has(prev)) {            // nach Hilfsverb: Partizip
            const forms = frForms(first).filter(known);
            const ranked = forms.length ? rankForms(forms, first, prev) : [{ f: first, s: 0 }];
            a = `${ranked[0].f}${tailText}`;
            ranked.filter((r) => r.s > 0).forEach((r) => cand.add(`${r.f}${tailText}`));
            if (!(ranked[0].s > 0)) sure = false;
        } else if (verbLike && idx === 0 && PERSON_FORMS.some(([re]) => re.test(prev))) {   // nach Pronomen: konjugiert
            let forms = frFormsForContext(first, prev);
            if (!forms.length) { forms = frForms(first).filter(known); sure = false; }
            a = `${forms[0] || first}${tailText}`;
            forms.forEach((f) => { cand.add(`${f}${tailText}`); cand.add(`${refl}${f}${tailText}`); });
        } else if (verbLike && idx === 0) {                               // Umgebung unklar: Grundform, bitte prüfen
            a = `${refl}${first}${tailText}`;
            cand.add(a); cand.add(`${first}${tailText}`);
            sure = false;
        } else if (words.length === 1) {                                  // Einzelwort: Beugung nach Artikel/Zahl
            const forms = frForms(first).filter(known);
            const ranked = forms.length && !AUX_FR.has(prev) ? rankForms(forms, first, prev) : [{ f: first }];   // nach "est": Adjektiv, kein Partizip
            a = ranked[0].f;
            (forms.length ? forms : [first]).forEach((f) => cand.add(f));
        } else {                                                          // Wortgruppe bleibt, wie sie ist
            a = words.join(' ');
            cand.add(a);
        }
        out.push({ a, alts: [...cand] });
    });
    if (!out.length) return null;
    // Bei Alternativen (männlich/weiblich) die zum Satz passende zuerst
    if (out.length > 1 && fem) out.sort((x, y) => Number(/e$/.test(y.a)) - Number(/e$/.test(x.a)));
    const alts = [...new Set(out.flatMap((o) => o.alts))].filter((x) => x !== out[0].a);
    return { a: out[0].a, alts: [out[0].a, ...alts], sure };
}
function suggestGap(item, idx) {
    if (item.lang !== 'fr') return null;
    const hw = headwordGap(item, idx);
    if (hw) return hw;
    if (!hasDict('fr')) return null;
    const core = coreWord(item.term);
    if (core.length < 3) return null;
    const forms = frForms(core).filter((f) => wordKnown(f, 'fr'));
    if (!forms.length) return null;
    const ranked = rankForms(forms, core, gapPrevWord(item.sentence, idx));
    return { a: ranked[0].f, alts: forms.slice(0, 12), sure: false };
}
/** Lösung aus dem Kasten am Stichwort ausrichten: ein unbekanntes Wort wird durch die nächste Beugungsform des Stichworts ersetzt (eindeutig, höchstens 1 bzw. 2 Zeichen Abstand) */
function fitAnswerToTerm(answer, item) {
    if (item.lang !== 'fr' || !hasDict('fr')) return answer;
    const core = coreWord(item.term);
    if (core.length < 4) return answer;
    const forms = frForms(core).filter((f) => wordKnown(f, 'fr'));
    if (!forms.length) return answer;
    return answer.replace(/\p{L}+/gu, (tok) => {
        const low = tok.toLowerCase();
        if (low.length < 4 || forms.includes(low) || wordKnown(low, 'fr')) return tok;
        let best = null, bd = 99, tie = false;
        for (const f of forms) {
            const dist = levenshtein(strip(low), strip(f));
            if (dist > (f.length >= 8 ? 2 : 1)) continue;
            if (dist < bd) { bd = dist; best = f; tie = false; } else if (dist === bd && strip(f) !== strip(best)) tie = true;   // Formen nur mit anderem Akzent sind kein Gleichstand
        }
        return best && !tie ? matchCase(tok, best) : tok;
    });
}
const AUTO_MSG = 'Lücken-Lösung automatisch vorgeschlagen, bitte prüfen';
/** Fehlende Lücken-Lösungen mit Formen des Stichworts füllen; als "Bitte prüfen" markiert, alle passenden Formen werden akzeptiert */
function fillGapSuggestions(lang) {
    if (lang !== 'fr') return 0;
    let n = 0;
    vocabularyPool.forEach((v) => {
        if (v.lang !== 'fr' || countGaps(v.sentence) !== v.gaps.length) return;
        let unsure = false;
        let any = false;
        v.gaps.forEach((g, i) => {
            if (g.a && !g.auto) return;                   // Buch-Lösungen bleiben; frühere Vorschläge werden neu berechnet
            const s = suggestGap(v, i);
            if (!s) return;
            const before = v.sentence.split(GAP).slice(0, i + 1).join('x');
            const atStart = !/[\p{L}\p{N}]/u.test(before) || /[.!?…]["»”)]?\s*$/.test(before);     // Satzanfang: Großbuchstabe
            g.a = atStart ? s.a.charAt(0).toUpperCase() + s.a.slice(1) : s.a;
            g.alts = s.alts;
            g.auto = true;
            any = true;
            if (!s.sure) unsure = true;
            n++;
        });
        if (any) {
            let w = (v.warn || []).filter((x) => x !== AUTO_MSG);
            if (v.gaps.every((g) => g.a)) w = w.filter((x) => !/^Lücke ohne erkannte Nummer/.test(x));   // Lösung kommt aus dem Stichwort
            if (unsure) w.push(AUTO_MSG);
            v.warn = w.length ? w : undefined;
        }
    });
    if (n) savePool();
    return n;
}

// Erlaubte Endungen je Person: [Pronomen, muss passen, darf nicht passen]
const PERSON_FORMS = [
    [/^(je|j')$/, /(e|ai|ais|is|s|x)$/, /(ons|ez|ions|iez|ées|és)$/],
    [/^tu$/, /(es|as|ais|is|s|x)$/, /(ons|ez|ions|iez)$/],
    [/^(il|elle|on|qui|ce|c'|qu')$/, /(e|a|ait|it|t|d)$/, /(ons|ez|ions|iez|ent|aient|ont|ant)$/],
    [/^nous$/, /(ons|ions|sommes)$/, null],
    [/^vous$/, /(ez|iez|êtes|faites|dites)$/, null],
    [/^(ils|elles)$/, /(ent|aient|ont)$/, null]
];
/** Weitere zur Umgebung passende Formen des Stichworts (nur wenn die Buchlösung selbst eine Form des Stichworts ist) */
function frAcceptForms(item, idx, answer) {
    if (item.lang !== 'fr') return [];
    const core = coreWord(item.term);
    if (core.length < 3) return [];
    let forms = frForms(core);
    if (hasDict('fr')) forms = forms.filter((f) => wordKnown(f, 'fr'));
    if (!forms.includes(normAns(answer))) return [];
    const prev = gapPrevWord(item.sentence, idx);
    const ranked = rankForms(forms, core, prev);
    const top = ranked[0].s;
    let list = ranked.filter((r) => top > 0 ? r.s > 0 : true).map((r) => r.f);
    const pf = PERSON_FORMS.find(([re]) => re.test(prev));
    if (pf) list = list.filter((f) => pf[1].test(f) && !(pf[2] && pf[2].test(f)));
    return list;
}

/* ---- Geteilte Wendungen: "avoir qc en poche" steht im Satz als "j'ai (mon bac) en poche" ---- */
const PLACEHOLDER = '(?<![\\p{L}])(?:sb|sth|qn|qc|jdn|jdm|jmdn|jmdm|jmd|etw)(?![\\p{L}])';
/** Feste Teile eines Stichworts, getrennt durch Platzhalter: "avoir qc en poche" ergibt [["avoir"], ["en", "poche"]] */
function termSegments(term) {
    const t = String(term).toLowerCase().replace(/’/g, "'").replace(/\([^)]*\)?/g, ' ')
        .replace(new RegExp(`${PLACEHOLDER}(?:\\s*/\\s*${PLACEHOLDER})*`, 'gu'), '|');
    const segs = t.split('|').map((x) => (x.split('/')[0].match(/\p{L}+/gu) || [])).filter((w) => w.length);
    if (segs.length) {   // führende Wörter, die nicht zum Verb gehören (to, se, Artikel)
        while (segs[0].length > 1 && /^(?:to|se|s|le|la|les|l|un|une|a|an|the)$/.test(segs[0][0])) segs[0].shift();
    }
    return segs;
}
/** Findet die (gebeugte, evtl. geteilte) Wendung im Satz; liefert Wort-Positionen und die zugehörigen Treffer */
function findPhrase(item) {
    if (!item.sentence || (item.lang !== 'en' && item.lang !== 'fr')) return null;
    const segs = termSegments(item.term);
    if (!segs.length) return null;
    const core = segs[0][0];
    const isFrVerb = item.lang === 'fr' && /(er|ir|re|oir)$/.test(core) && core.length > 3;
    if (segs.length < 2 && (core.length < 4 || (item.lang === 'en'))) return null;   // Einzelwörter: Englisch macht makeGap
    const forms = new Set(item.lang === 'en' ? enForms(core, /^\s*\*?to\s/i.test(item.term)) : (isFrVerb || FR_IRREG[core] ? frForms(core) : [core, core + 's', core + 'x', core + 'e', core + 'es']));
    const toks = [...item.sentence.matchAll(/\p{L}+/gu)].map((m) => ({ w: m[0].toLowerCase(), s: m.index, e: m.index + m[0].length }));
    const at = (words, j) => words.every((w, k) => toks[j + k] && toks[j + k].w === w);
    const MAXGAP = 5;
    for (let i = 0; i < toks.length; i++) {
        if (!forms.has(toks[i].w)) continue;
        const matched = new Set([i]);
        let end = i;
        if (segs[0].length > 1) {
            if (segs.length < 2) { if (!at(segs[0].slice(1), i + 1)) continue; }   // Rest des Verbteils muss direkt folgen
            else { if (!at(segs[0].slice(1), i + 1)) continue; segs[0].slice(1).forEach((_, k) => matched.add(i + 1 + k)); end = i + segs[0].length - 1; }
        }
        let ok = true;
        for (let si = 1; si < segs.length && ok; si++) {
            let found = -1;
            for (let j = end + 1; j <= end + 1 + MAXGAP && j < toks.length; j++) if (at(segs[si], j)) { found = j; break; }
            if (found < 0) { ok = false; break; }
            segs[si].forEach((_, k) => matched.add(found + k));
            end = found + segs[si].length - 1;
        }
        if (ok) return { from: i, to: segs.length < 2 ? i : end, toks, matched, core, forms: [...forms] };
    }
    return null;
}
/** Lückentext für Wendungen: Verb und feste Teile werden zur Lücke, Eingeschobenes steht in der Lösung in Klammern (optional) */
function makePhraseGap(item) {
    const r = findPhrase(item);
    if (!r) return null;
    const { from, to, toks, matched, core } = r;
    const s = item.sentence;
    let ans = '';
    let i = from;
    while (i <= to) {
        const isM = matched.has(i);
        let j = i;
        while (j + 1 <= to && matched.has(j + 1) === isM) j++;
        const piece = s.slice(toks[i].s, toks[j].e);
        ans += (ans ? ' ' : '') + (isM ? piece : `(${piece})`);
        i = j + 1;
    }
    const text = s.slice(0, toks[from].s) + GAP + s.slice(toks[to].e);
    const verbLen = toks[from].e - toks[from].s;
    // Auch ein davorstehendes Pronomen darf mit eingegeben werden (j'ai ...)
    const prevTok = from > 0 ? toks[from - 1] : null;
    const sep = prevTok ? s.slice(prevTok.e, toks[from].s) : '';
    const pre = prevTok && /^[’']?$/.test(sep) && prevTok.w.length <= 4 ? s.slice(prevTok.s, toks[from].s) : '';
    const answers = [ans];
    const alts = pre ? parenVariants(pre + ans) : [];
    // andere zur Person passende Formen des Verbs
    let forms = r.forms.filter((f) => f !== toks[from].w);
    if (item.lang === 'fr') {
        const prev = prevTok ? prevTok.w + (/^[’']$/.test(sep) ? "'" : '') : '';
        const ctx = frFormsForContext(core, prev);
        forms = forms.filter((f) => ctx.includes(f));
    }
    const formAnswers = forms.flatMap((f) => parenVariants(f + ans.slice(verbLen)));
    return { text, answers, alts: [alts], forms: [formAnswers], blanks: 1, auto: false };
}
/** Zur Umgebung (davorstehendes Pronomen, Artikel, Hilfsverb) passende französische Formen */
function frFormsForContext(core, prev) {
    let forms = frForms(core);
    if (hasDict('fr')) { const known = forms.filter((f) => wordKnown(f, 'fr')); if (known.length) forms = known; }
    const ranked = rankForms(forms, core, prev);
    const top = ranked[0].s;
    let list = ranked.filter((r) => top > 0 ? r.s > 0 : true).map((r) => r.f);
    const pf = PERSON_FORMS.find(([re]) => re.test(prev));
    if (pf) list = list.filter((f) => pf[1].test(f) && !(pf[2] && pf[2].test(f)));
    return list;
}

function gapInfo(item) {
    const cnt = countGaps(item.sentence);
    if (cnt && item.gaps.length === cnt && item.gaps.every((g) => g.a)) {
        return {
            text: numberGaps(item.sentence, cnt),
            answers: item.gaps.map((g) => g.a),
            alts: item.gaps.map((g) => g.alts || []),
            forms: item.gaps.map((g, i) => frAcceptForms(item, i, g.a)),
            blanks: cnt,
            auto: item.gaps.some((g) => g.auto)
        };
    }
    if (!cnt) {
        const ph = makePhraseGap(item);
        if (ph) return ph;
        const g = makeGap(item);
        if (g) return { text: g.text, answers: [g.match], alts: [[]], forms: [enFormsOf(item)], blanks: 1, auto: false };
    }
    return null;
}
/** Satz zur Anzeige: Lücken mit den Lösungen gefüllt, falls bekannt */
function displaySentence(item) {
    const cnt = countGaps(item.sentence);
    if (cnt && item.gaps.length === cnt && item.gaps.every((g) => g.a)) {
        return fillGaps(item.sentence, item.gaps.map((g) => altList(g.a)[0]));
    }
    return item.sentence;
}

/* ---- Hilfen für die Antwortprüfung ---- */
/** Teilt an Trennzeichen außerhalb von Klammern */
function splitTop(str, sepRe) {
    const out = [];
    let depth = 0, cur = '';
    for (const ch of String(str)) {
        if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
        if (!depth && sepRe.test(ch)) { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur);
    return out.map((x) => x.trim()).filter(Boolean);
}
/** Klammerinhalt ist optional: ohne Klammer-Teil und mit Klammer-Teil */
function parenVariants(s) {
    if (!/[()]/.test(s)) return [s];
    const without = s.replace(/\([^)]*\)?/g, ' ').replace(/\s+/g, ' ').trim();
    const withIt = s.replace(/\(([^)]*)\)?/g, '$1').replace(/\s+/g, ' ').trim();
    return [...new Set([without, withIt].filter(Boolean))];
}
/** "a / b": jede Seite ist eine Antwort; bei kürzerer rechter Seite ersetzt sie die letzten Wörter ("be happy / glad" ergibt "be glad") */
function slashAlts(s) {
    if (!s.includes('/')) return [s];
    const parts = s.split('/').map((p) => p.trim()).filter(Boolean);
    const out = [...parts];
    const left = (parts[0] || '').split(' ');
    for (let i = 1; i < parts.length; i++) {
        const right = parts[i].split(' ');
        if (left.length > right.length) out.push([...left.slice(0, left.length - right.length), ...right].join(' '));
    }
    return out;
}
/** Sehr tolerante Vergleichsform: nur Buchstaben und Ziffern (Leerzeichen, Apostroph, Bindestrich, Satzzeichen egal) */
const squash = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Alle akzeptierten Schreibweisen eines Stichworts */
function alts(item) {
    const raw = String(item.term);
    const set = new Set();
    const add = (v) => {
        const n = normAns(v);
        if (!n) return;
        set.add(n);
        if (item.lang === 'fr') { const b = stripArticle(n); if (b) set.add(b); }
    };
    const base = norm(raw);                                   // ohne "to" und sb/sth/qn/qc
    parenVariants(base).forEach((v) => {
        add(v.replace(/\//g, ' '));                           // beide Alternativen hintereinander
        slashAlts(v).forEach(add);
    });
    if (item.lang === 'en') { const c = coreWord(raw); if (c) set.add(c); }
    return [...set];
}

function matchTargets(input, targets) {
    const a = normAns(input);
    const sa = squash(a);
    if (!sa) return null;
    const T = targets.map((t) => squash(t)).filter(Boolean);
    if (T.includes(sa)) return 'exact';
    const ss = strip(sa);
    if (T.some((t) => strip(t) === ss)) return 'accent';
    if (T.some((t) => t.length >= 5 && levenshtein(strip(t), ss) <= 1)) return 'typo';
    return null;
}
const judgeTerm = (answer, item) => matchTargets(answer, alts(item));

function judgeGap(input, info) {
    const parts = info.blanks > 1 ? input.split(/[;,]/) : [input];
    if (parts.length < info.blanks) return null;
    let worst = 'exact';
    for (let i = 0; i < info.blanks; i++) {
        const targets = [...altList(info.answers[i]).flatMap(parenVariants), ...((info.alts && info.alts[i]) || [])].map(normAns);
        let r = matchTargets(parts[i] || '', targets);
        if (!r && info.forms && info.forms[i] && info.forms[i].length) {
            // andere passende Beugungsform des Stichworts: richtig, aber mit Hinweis
            const f = matchTargets(parts[i] || '', info.forms[i].map(normAns));
            r = f === 'exact' || f === 'accent' ? 'form' : null;
        }
        if (!r) return null;
        if (r === 'typo') worst = 'typo';
        else if (r === 'accent' && worst === 'exact') worst = 'accent';
        else if (r === 'form' && worst === 'exact') worst = 'form';
    }
    return worst;
}

/* ---- Deutsch (Abfrage "Fremdsprache zeigen, Deutsch eingeben") ---- */
const cleanDe = (s) => s.toLowerCase().replace(/[.,;:!?"“”„()]/g, ' ').replace(/\s+/g, ' ').trim();
const DE_PLACEHOLDER = /(?<![\p{L}])(?:jmdn|jdn|jmd|jmdm|jdm|jmds|etw)(?![\p{L}])/gu;
const deUmlaut = (s) => s.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss');
/** Alle akzeptierten deutschen Antworten: mehrere Bedeutungen (; ,), Klammern optional, a/b, Artikel und jmd/etw optional */
const PH_WORDS = 'jmdn|jdn|jmd|jmdm|jdm|jmds|etw';
const PH_GROUP = new RegExp(`(?<![\\p{L}])(?:${PH_WORDS})\\.?(?:\\s*/\\s*(?:${PH_WORDS})\\.?)*(?![\\p{L}])`, 'iu');
const DE_PREP = new Set(['von', 'an', 'auf', 'für', 'mit', 'über', 'um', 'zu', 'bei', 'nach', 'aus', 'in', 'vor', 'gegen', 'unter', 'durch', 'zwischen']);
/** "jdn/etw. verwechseln": ohne Platzhalter oder mit einem davon ist alles richtig */
function placeholderVariants(s) {
    const m = s.match(PH_GROUP);
    if (!m) return [s];
    const alts = m[0].split('/').map((a) => a.replace(/\./g, '').trim());
    return [s.replace(m[0], ' '), ...alts.map((a) => s.replace(m[0], a))].map((x) => x.replace(/\s+/g, ' ').trim());
}
function deTargets(de) {
    const out = new Set();
    const add = (v) => {
        const raw = cleanDe(v).replace(/\s+/g, ' ').trim();
        const t = raw.replace(DE_PLACEHOLDER, ' ').replace(/\s+/g, ' ').trim();
        if (raw && raw !== t) out.add(raw.replace(/^(?:der|die|das|ein|eine|einen|einem|sich)\s+/, '').trim());     // mit eingetipptem jdn/etw
        if (!t) return;
        const words = t.split(' ');
        const forms = [t];
        if (words.length >= 2 && DE_PREP.has(words[words.length - 1])) forms.push(words.slice(0, -1).join(' '));   // "abstammen von": die Präposition am Ende darf fehlen
        forms.forEach((f) => {
            out.add(f);
            const b = f.replace(/^(?:der|die|das|ein|eine|einen|einem|sich)\s+/, '').trim();       // Artikel und "sich" sind nicht nötig
            if (b) out.add(b);
        });
    };
    splitTop(de, /[;,]/).forEach((part0) => {
        const hier = /^\s*hier\s*:/i.test(part0);
        const part = part0.replace(/^\s*hier\s*:\s*/i, '');          // "hier:" ist ein Hinweis, kein Teil der Antwort
        parenVariants(part).forEach((v) => {
            placeholderVariants(v).forEach((pv) => {
                slashAlts(cleanDe(pv)).forEach((x) => { add(x); if (hier) add(`hier ${x}`); });
            });
        });
    });
    return [...out];
}
function judgeDeOne(a, targets) {
    const sa = squash(a);
    if (!sa) return null;
    const T = targets.map(squash).filter(Boolean);
    if (T.includes(sa)) return 'exact';
    // ä/ö/ü auch als ae/oe/ue oder a/o/u, ß auch als ss: richtig mit Hinweis
    if (T.some((t) => deUmlaut(t) === sa || strip(deUmlaut(t)) === strip(sa) || strip(t) === strip(sa))) return 'accent';
    if (T.some((t) => t.length >= 5 && levenshtein(strip(deUmlaut(t)), strip(deUmlaut(sa))) <= 1)) return 'typo';
    return null;
}
function judgeDe(answer, item) {
    const targets = deTargets(item.de);
    const whole = judgeDeOne(answer, targets);
    if (whole) return whole;
    // mehrere Bedeutungen eingegeben (a; b): jede muss stimmen
    const pieces = splitTop(answer, /[;,]/);
    if (pieces.length < 2) return null;
    let worst = 'exact';
    for (const p of pieces) {
        const r = judgeDeOne(p, targets);
        if (!r) return null;
        if (r === 'typo') worst = 'typo';
        else if (r === 'accent' && worst === 'exact') worst = 'accent';
    }
    return worst;
}

/* ================= Phasen-System ================= */
const isNew = (v) => v.ok + v.bad === 0;

/** Tägliche Übung wie bei Phase 6: alle neuen Vokabeln plus alle, deren Intervall abgelaufen ist */
function dueList(pool) {
    const now = Date.now();
    const review = pool.filter((v) => !isNew(v) && v.due <= now).sort((a, b) => a.due - b.due || a.phase - b.phase);
    const fresh = pool.filter(isNew);
    return { review, fresh };
}
const troubleList = (pool) => pool
    .filter((v) => v.bad >= 2 && v.streak < 3)
    .sort((a, b) => b.bad - a.bad || a.streak - b.streak);

function nextDueText(pool) {
    const now = Date.now();
    const future = pool.filter((v) => !isNew(v) && v.due > now).map((v) => v.due);
    if (!future.length) return 'keine geplant';
    const rel = relDay(Math.min(...future));
    const n = future.filter((t) => relDay(t) === rel).length;
    return `${rel} (${n} Vokabeln)`;
}

function schedule(item, correct) {
    if (correct) {
        if (item.phase < 6) { item.phase++; promoted++; }
        item.due = dueTs(settings.intervals[item.phase - 1]);
    } else {
        const np = settings.onWrong === 'back' ? Math.max(1, item.phase - 1) : 1;
        if (np < item.phase) demoted++;
        item.phase = np;
        item.due = Date.now();
    }
}

/** Antwort verbuchen: Zähler, Serie, Tagesstatistik, bei der täglichen Übung auch die Phase */
function recordAnswer(item, correct) {
    const first = !sessionDone.has(item);
    const exam = sessionKind === 'exam' ? sessionExam : null;
    const global = !exam || exam.affect;                 // Prüfungsübung ändert die Phasen nur, wenn das gewählt wurde
    const wasNew = isNew(item);
    if (global) { if (correct) { item.ok++; item.streak++; } else { item.bad++; item.streak = 0; } }
    if (!first) return;                                  // Wiederholungen derselben Vokabel ändern Phase und Statistik nicht
    sessionDone.add(item);
    answeredCount++;
    if (!correct) mistakeCount++;
    const t = touchToday();
    t.n++;
    if (correct) t.ok++;
    if (wasNew && global) t.nw++;
    if (exam) examSchedule(exam, item, correct);
    if (global && (sessionKind === 'daily' || exam)) schedule(item, correct);
}

/** Frageart pro Vokabel. Standard: Deutsch zeigen, Fremdsprache eingeben */
function questionMode(item) {
    if (sessionKind === 'free') return mode;                 // freie Übung läuft in Runden
    const hasGap = !!gapInfo(item);
    if (qChoice === 'translate') return 'translate';
    if (qChoice === 'reverse') return 'reverse';
    if (qChoice === 'gap') return hasGap ? 'gap' : 'translate';
    // gemischt
    if (sessionKind === 'trouble' || sessionKind === 'exam') {
        const opts = ['translate', 'reverse'];
        if (hasGap) opts.push('gap');
        return opts[Math.floor(Math.random() * opts.length)];
    }
    if (item.phase <= 2) return 'reverse';                   // tägliche Übung: leicht nach schwer
    if (item.phase <= 4) return 'translate';
    return hasGap ? 'gap' : 'translate';
}

/* ================= Üben-Ansicht ================= */
function updateModeLabels() {
    const n = LANGS[currentLang].name;
    const set = (id, t) => { const el = $(id); if (el) el.textContent = t; };
    set('mo-translate', `Deutsch zeigen, ${n} eingeben (Standard)`);
    set('mo-reverse', `${n} zeigen, Deutsch eingeben`);
    set('mo-gap', 'Lückentext (Satz ergänzen)');
    set('mo-mixed', 'Gemischt (tägliche Übung: leicht nach schwer je Phase)');
}
function selectedItems() {
    return langPool().filter((v) => !deselected.has(groupKey(v)));
}

function renderPhaseBars(pool) {
    const box = $('phase-bars');
    box.replaceChildren();
    const c = [0, 0, 0, 0, 0, 0];
    pool.forEach((v) => { c[v.phase - 1]++; });
    const max = Math.max(1, ...c);
    c.forEach((n, i) => {
        const row = document.createElement('div');
        row.className = 'phase-row';
        const label = document.createElement('span');
        label.textContent = i === 5 ? 'Phase 6 (gelernt)' : `Phase ${i + 1}`;
        const bar = document.createElement('span');
        bar.className = 'phase-bar';
        const fill = document.createElement('span');
        fill.style.width = `${(n / max) * 100}%`;
        bar.append(fill);
        const cnt = document.createElement('span');
        cnt.className = 'phase-count';
        cnt.textContent = String(n);
        row.append(label, bar, cnt);
        box.append(row);
    });
}

function renderToday() {
    const pool = selectedItems();
    const { review, fresh } = dueList(pool);
    const total = review.length + fresh.length;
    const t = todayStats();

    $('today-summary').textContent = total
        ? `${total} Vokabeln warten: ${review.length} Wiederholungen und ${fresh.length} neue.`
        : `Heute ist nichts mehr fällig. Nächste Wiederholung: ${nextDueText(pool)}.`;
    const bar = $('goal-bar');
    bar.max = settings.dailyGoal;
    bar.value = Math.min(t.n, settings.dailyGoal);
    $('goal-text').textContent = `${t.n} von ${settings.dailyGoal} Abfragen heute${t.n ? `, davon ${t.ok} richtig` : ''}`;
    const s = streakDays();
    $('streak-text').textContent = `Serie: ${s} ${s === 1 ? 'Tag' : 'Tage'} in Folge`;
    $('daily-btn').disabled = total === 0;

    const trouble = troubleList(pool);
    const tb = $('trouble-btn');
    tb.textContent = trouble.length ? `Problem-Vokabeln (${trouble.length})` : 'Problem-Vokabeln';
    tb.disabled = trouble.length === 0;
}

function updateSelCount() {
    const sel = selectedItems();
    const gapN = sel.filter((v) => gapInfo(v)).length;
    $('sel-count').textContent = `${sel.length} von ${langPool().length} ausgewählt, ${gapN} mit Lückentext`;
    renderToday();
}
function renderLearn() {
    const pool = langPool();
    $('learn-empty').hidden = pool.length > 0;
    $('learn-body').hidden = pool.length === 0;
    updateModeLabels();
    const groups = new Map();
    pool.forEach((v) => { const k = groupKey(v); groups.set(k, (groups.get(k) || 0) + 1); });
    const box = $('group-list');
    box.replaceChildren();
    [...groups.keys()].forEach((k) => {      // Reihenfolge wie im Buch (so, wie die Bereiche importiert wurden)
        const label = document.createElement('label');
        label.className = 'check-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !deselected.has(k);
        cb.addEventListener('change', () => {
            if (cb.checked) deselected.delete(k); else deselected.add(k);
            updateSelCount();
        });
        const txt = document.createElement('span');
        txt.textContent = `${k} (${groups.get(k)})`;
        label.append(cb, txt);
        box.append(label);
    });
    renderPhaseBars(pool);
    renderExams();
    updateSelCount();
}

/* Einstellungen */
function syncSettingsUI() {
    settings.intervals.forEach((n, i) => setVal(`iv-${i + 1}`, n));
    setVal('set-wrong', settings.onWrong);
    setVal('set-goal', settings.dailyGoal);
    setVal('set-time', settings.reminderTime);
    refreshPushUI();
}
function readSettingsUI() {
    const get = (id, fallback) => { const el = $(id); return el ? el.value : fallback; };
    settings = sanitizeSettings({
        intervals: [1, 2, 3, 4, 5, 6].map((i) => get(`iv-${i}`, settings.intervals[i - 1])),
        onWrong: get('set-wrong', settings.onWrong),
        dailyGoal: get('set-goal', settings.dailyGoal),
        reminderTime: get('set-time', settings.reminderTime)
    });
    savePool();
    renderToday();
    refreshPushUI();
    ensurePushRow();
}

/* ================= Prüfungen: Anzeige ================= */
function renderExams() {
    const box = $('exam-list');
    if (!box) return;
    box.replaceChildren();
    const list = [...exams].sort((a, b) => a.date.localeCompare(b.date));
    $('exam-empty').hidden = list.length > 0;
    list.forEach((ex) => {
        const days = examDays(ex);
        const items = examItems(ex);
        const due = days >= 0 ? examDueItems(ex).length : 0;
        const when = days < 0 ? 'vorbei' : days === 0 ? 'heute' : days === 1 ? 'morgen' : `in ${days} Tagen`;
        const row = document.createElement('div');
        row.className = 'exam-row';
        const info = document.createElement('div');
        info.className = 'exam-info';
        const name = document.createElement('strong');
        name.textContent = ex.name;
        const sub = document.createElement('div');
        sub.className = 'item-meta';
        sub.textContent = `${fmtDate(ex.date)} (${when}) · ${items.length} Vokabeln${days >= 0 ? ` · heute fällig: ${due}` : ''}`;
        info.append(name, sub);
        const acts = document.createElement('div');
        acts.className = 'item-actions';
        const go = document.createElement('button');
        go.type = 'button';
        go.className = 'mini nav-btn';
        go.textContent = 'Üben';
        go.disabled = due === 0 || days < 0;
        go.addEventListener('click', () => requestSession('exam', ex.id));
        acts.append(
            go,
            iconButton('Bearbeiten', `${ex.name} bearbeiten`, () => openExamDialog(ex.id)),
            iconButton('Löschen', `${ex.name} löschen`, () => {
                if (!confirm(`Prüfung „${ex.name}“ löschen? Die Vokabeln selbst bleiben erhalten.`)) return;
                exams = exams.filter((x) => x.id !== ex.id);
                savePool();
                renderExams();
            })
        );
        row.append(info, acts);
        box.append(row);
    });
}

function openExamDialog(id) {
    editingExamId = id || null;
    const ex = id ? exams.find((e) => e.id === id) : null;
    $('exam-title').textContent = ex ? 'Prüfung bearbeiten' : 'Neue Prüfung';
    setVal('ex-name', ex ? ex.name : '');
    const d = new Date();
    d.setDate(d.getDate() + 7);
    setVal('ex-date', ex ? ex.date : dateKey(d));
    $('ex-affect').checked = ex ? ex.affect : false;
    $('ex-msg').hidden = true;
    const have = new Set(ex ? ex.ids : []);
    const groups = new Map();
    vocabularyPool.forEach((v) => {
        const k = `${v.lang}|${groupKey(v)}`;
        if (!groups.has(k)) groups.set(k, { label: `${LANGS[v.lang].name}: ${groupKey(v)}`, ids: [] });
        groups.get(k).ids.push(v.id);
    });
    const box = $('ex-cats');
    box.replaceChildren();
    exCatState = [];
    groups.forEach((g) => {
        const label = document.createElement('label');
        label.className = 'check-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        const was = g.ids.every((i) => have.has(i));
        cb.checked = was;
        const txt = document.createElement('span');
        txt.textContent = `${g.label} (${g.ids.length})`;
        label.append(cb, txt);
        box.append(label);
        exCatState.push({ ids: g.ids, cb, was });
    });
    $('exam-dialog').showModal();
}
function saveExam() {
    const name = $('ex-name').value.trim();
    const date = $('ex-date').value;
    const msg = (t) => { const el = $('ex-msg'); el.textContent = t; el.hidden = !t; };
    if (!name) return msg('Bitte einen Namen eingeben.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return msg('Bitte ein Datum wählen.');
    if (examDays({ date }) < 0) return msg('Das Datum liegt in der Vergangenheit.');
    const old = editingExamId ? exams.find((e) => e.id === editingExamId) : null;
    const ids = new Set(old ? old.ids : []);
    exCatState.forEach(({ ids: gids, cb, was }) => {
        if (cb.checked) gids.forEach((i) => ids.add(i));
        else if (was) gids.forEach((i) => ids.delete(i));
    });
    if (!ids.size) return msg('Bitte mindestens eine Kategorie wählen.');
    const affect = $('ex-affect').checked;
    if (old) Object.assign(old, { name, date, ids: [...ids], affect });
    else exams.push({ id: uid(), name, date, ids: [...ids], affect, progress: {} });
    savePool();
    $('exam-dialog').close();
    renderExams();
}

/* ================= Trainer ================= */
function loadPrefs() {
    try {
        const p = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
        return { q: QMODES.includes(p.q) ? p.q : 'translate', practice: !!p.practice };
    } catch (e) {
        return { q: 'translate', practice: false };
    }
}
function savePrefs(q, practice) {
    try { localStorage.setItem(PREF_KEY, JSON.stringify({ q, practice })); } catch (e) { /* egal */ }
}

function resetCounters() {
    sessionDone = new Set();
    mistakeCount = 0;
    answeredCount = 0;
    promoted = 0;
    demoted = 0;
}

function buildList(kind) {
    if (kind === 'daily') {
        const { review, fresh } = dueList(selectedItems());
        return [...review, ...fresh];
    }
    if (kind === 'trouble') return troubleList(selectedItems()).slice(0, 20);
    if (kind === 'exam') {
        const ex = exams.find((e) => e.id === pendingExamId);
        return ex && examDays(ex) >= 0 ? examDueItems(ex) : [];
    }
    return selectedItems();
}

/** Prüft, ob es etwas zu üben gibt, und fragt dann nach der Frageart (und dem Übungsmodus) */
/** Prüft, ob es etwas zu üben gibt, und fragt dann kurz nach Frageart und Übungsmodus */
function requestSession(kind, examId) {
    pendingExamId = examId || null;
    const list = buildList(kind);
    if (!list.length) {
        if (kind === 'daily') setStatus(`Heute ist nichts mehr fällig. Nächste Wiederholung: ${nextDueText(selectedItems())}.`, 'ok');
        else if (kind === 'trouble') setStatus('Keine Problem-Vokabeln vorhanden.', 'ok');
        else if (kind === 'exam') setStatus('Für diese Prüfung ist heute nichts mehr fällig.', 'ok');
        else setStatus('Bitte mindestens einen Bereich auswählen.', 'error');
        return;
    }
    setStatus('');
    pendingKind = kind;
    const prefs = loadPrefs();
    const radio = document.querySelector(`input[name="qmode"][value="${prefs.q}"]`);
    if (radio) radio.checked = true;
    $('mode-practice').checked = prefs.practice;
    const ex = kind === 'exam' ? exams.find((e) => e.id === examId) : null;
    const titles = { daily: 'Tägliche Übung', trouble: 'Problem-Vokabeln', free: 'Freies Üben', exam: ex ? `Prüfung: ${ex.name}` : 'Prüfung' };
    $('mode-title').textContent = titles[kind];
    $('mode-count').textContent = `${list.length} Vokabeln`;
    updateModeLabels();
    const dlg = $('mode-dialog');
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else launchSession(kind, prefs.q, prefs.practice);
}

function launchSession(kind, q, practice) {
    const list = buildList(kind);
    if (!list.length) { backToMain(); return; }
    if (kind === 'free' && q === 'gap' && !list.some((v) => gapInfo(v))) {
        setStatus('In den gewählten Bereichen gibt es keine Lückentexte (Satz mit Lücke und bekannter Lösung). Ergänze Lösungen unter „Listen“ oder wähle eine andere Frageart.', 'error');
        return;
    }
    qChoice = q;
    practiceMode = practice;
    sessionKind = kind;
    sessionExam = kind === 'exam' ? (exams.find((e) => e.id === pendingExamId) || null) : null;
    savePrefs(q, practice);
    resetCounters();
    setStatus('');
    const start = () => {
        if (kind === 'free') {
            sessionPool = list;
            roundQueue = q === 'mixed' ? ['translate', 'gap'] : [q];
            if (roundQueue.includes('gap') && !list.some((v) => gapInfo(v))) roundQueue = ['translate'];
            nextRound('');
        } else {
            beginSession(kind, list);
        }
    };
    // Übungsmodus: zuerst Karteikarten für alle Vokabeln in Phase 1, danach die normale Abfrage
    const cards = practice ? list.filter((v) => v.phase === 1) : [];
    if (cards.length) startCards(cards, start); else start();
}

function nextRound(notice) {
    while (roundQueue.length) {
        mode = roundQueue.shift();
        const items = sessionPool.filter((v) => mode !== 'gap' || gapInfo(v));
        if (!items.length) continue;
        activeList = shuffle([...items]);
        wrongAnswers = [];
        currentIndex = 0;
        isRetry = false;
        showScreen('trainer');
        showQuestion(notice);
        return;
    }
    finish();
}

function beginSession(kind, list) {
    sessionKind = kind;
    sessionPool = list;
    activeList = shuffle([...list]);
    wrongAnswers = [];
    roundQueue = [];
    currentIndex = 0;
    isRetry = false;
    showScreen('trainer');
    showQuestion('');
}

/* ---- Karteikarten (Übungsmodus): Karte umdrehen (Tippen oder Enter), dann weiter (Tippen, Button oder Enter) ---- */
function cardSides(item) {
    const sentence = item.sentence ? displaySentence(item) : '';
    if (qChoice === 'reverse') return { q: item.term, a: item.de, s: sentence };
    const info = gapInfo(item);
    if (qChoice === 'gap' && info) return { q: info.text, a: info.answers.join('; '), s: '' };
    return { q: item.de, a: item.term, s: sentence };
}
function startCards(list, next) {
    cardList = shuffle([...list]);
    cardIndex = 0;
    afterCards = next;
    showScreen('card');
    showCard();
}
function showCard() {
    const item = cardList[cardIndex];
    cardFlipped = false;
    const card = $('flashcard');
    card.dataset.flipped = '0';
    card.setAttribute('aria-pressed', 'false');
    $('fc-label').textContent = CARD_TEXT.front;
    $('fc-text').textContent = cardSides(item).q;
    $('card-progress').textContent = `Karte ${cardIndex + 1} von ${cardList.length}`;
    $('card-next').hidden = true;
    card.focus();
}
function flipOrNext() {
    const item = cardList[cardIndex];
    const card = $('flashcard');
    if (!cardFlipped) {
        cardFlipped = true;
        const s = cardSides(item);
        card.dataset.flipped = '1';
        card.setAttribute('aria-pressed', 'true');
        $('fc-label').textContent = CARD_TEXT.back;
        $('fc-text').textContent = s.s ? `${s.a}\n${s.s}` : s.a;
        $('card-next').hidden = false;
        card.classList.remove('flip');
        void card.offsetWidth;
        card.classList.add('flip');
        card.focus();
        return;
    }
    cardIndex++;
    if (cardIndex < cardList.length) { showCard(); return; }
    const next = afterCards;
    afterCards = null;
    if (next) next(); else backToMain();
}

function restartSession() {
    pendingExamId = sessionExam ? sessionExam.id : null;
    launchSession(sessionKind, qChoice, practiceMode);
}

function phaseTitle(item) {
    const n = LANGS[item.lang].name;
    const titles = { translate: `Deutsch → ${n}`, reverse: `${n} → Deutsch`, gap: 'Lückentext' };
    const retry = isRetry ? ', Wiederholung' : '';
    if (sessionKind === 'daily') return `Tägliche Übung, Phase ${item.phase}${retry}`;
    if (sessionKind === 'trouble') return `Problem-Vokabeln${retry}`;
    if (sessionKind === 'exam') return `Prüfung: ${sessionExam ? sessionExam.name : ''}${retry}`;
    return `${titles[qMode]}${retry}`;
}

/* Karteikarte (Übungsmodus, nur Vokabeln in Phase 1) */
function showQuestion(notice = '') {
    isShowingResolution = false;
    const item = activeList[currentIndex];
    const input = $('user-input');
    const sentenceBox = $('sentence-box');
    qMode = questionMode(item);

    input.value = '';
    input.readOnly = false;
    $('feedback-display').className = 'feedback';
    $('feedback-display').textContent = notice;
    $('action-btn').textContent = 'Antwort prüfen';
    $('stats-display').textContent = `Vokabel ${currentIndex + 1} von ${activeList.length}`;
    $('phase-title').textContent = phaseTitle(item);
    sentenceBox.hidden = true;

    if (qMode === 'translate') {
        $('question-display').textContent = item.de;
        input.placeholder = item.lang === 'fr' ? 'Französische Übersetzung...' : 'Englische Übersetzung...';
    } else if (qMode === 'reverse') {
        $('question-display').textContent = item.term;
        input.placeholder = 'Deutsche Übersetzung...';
    } else {
        // Lückentext: bewusst ohne Hinweis
        const info = gapInfo(item);
        $('question-display').textContent = 'Ergänze das fehlende Wort:';
        input.placeholder = info.blanks > 1 ? 'Antworten mit Komma trennen...' : 'Fehlendes Wort...';
        sentenceBox.textContent = info.text;
        sentenceBox.hidden = false;
    }
    input.focus();
}

function checkAnswer() {
    if (isShowingResolution) return advance();

    const item = activeList[currentIndex];
    const value = $('user-input').value;
    const feedback = $('feedback-display');
    let result;
    let solution = item.term;

    if (qMode === 'reverse') {
        result = judgeDe(value, item);
        solution = item.de;
    } else if (qMode === 'gap') {
        const info = gapInfo(item);
        result = judgeGap(value, info);
        if (!result && item.lang === 'en') result = judgeTerm(value, item);
        solution = info.answers.join('; ') + (item.lang === 'en' ? ` (${item.term})` : '') + (info.auto ? ' (Vorschlag)' : '');
    } else {
        result = judgeTerm(value, item);
    }

    recordAnswer(item, !!result);
    if (result) {
        feedback.className = 'feedback correct';
        if (result === 'typo') feedback.textContent = `Richtig (kleiner Tippfehler). Schreibweise: ${solution}`;
        else if (result === 'accent') feedback.textContent = qMode === 'reverse' ? `Richtig, aber achte auf Umlaute und ß: ${solution}` : `Richtig, aber achte auf die Akzente: ${solution}`;
        else if (result === 'form') feedback.textContent = `Richtig (andere Form). Im Satz passt: ${solution}`;
        else feedback.textContent = 'Richtig!';
    } else {
        feedback.className = 'feedback wrong';
        feedback.textContent = `Falsch. Lösung: ${solution}`;
        if (!wrongAnswers.includes(item)) wrongAnswers.push(item);
    }
    savePool();

    if (item.sentence) {
        $('sentence-box').textContent = displaySentence(item);
        $('sentence-box').hidden = false;
    }
    $('user-input').readOnly = true;
    $('action-btn').textContent = 'Weiter';
    isShowingResolution = true;
}

function advance() {
    currentIndex++;
    if (currentIndex < activeList.length) return showQuestion();

    if (wrongAnswers.length) {
        activeList = shuffle([...wrongAnswers]);
        wrongAnswers = [];
        currentIndex = 0;
        isRetry = true;
        return showQuestion(`Noch ${activeList.length} Vokabeln zum Wiederholen.`);
    }
    nextRound(roundQueue.length ? 'Super! Nächste Runde: Lückentext.' : '');
}

function finish() {
    let text = `${answeredCount} Vokabeln abgefragt, ${answeredCount - mistakeCount} davon beim ersten Mal richtig.`;
    if (sessionKind === 'daily') {
        text += ` ${promoted} in eine höhere Phase, ${demoted} zurückgestuft. Nächste Wiederholung: ${nextDueText(langPool())}.`;
    }
    if (sessionKind === 'exam' && sessionExam) {
        const days = examDays(sessionExam);
        text += ` Prüfung ${days <= 0 ? 'heute' : days === 1 ? 'morgen' : `in ${days} Tagen`}, heute noch fällig: ${examDueItems(sessionExam).length}.`;
    }
    const s = streakDays();
    if (s > 0) text += ` Serie: ${s} ${s === 1 ? 'Tag' : 'Tage'}.`;
    $('end-text').textContent = text;
    showScreen('end');
    $('restart-btn').focus();
}
function backToMain() {
    showScreen('main');
    showTab(currentTab);
}
