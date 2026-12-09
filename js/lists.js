'use strict';

/* js/lists.js: Listen-Ansicht: Kategorien, Auswahl, Verschieben, Bearbeiten.
   Ladereihenfolge in index.html: core, sync, dict, ocr, parser, learn, lists, app (alles teilt einen gemeinsamen globalen Namensraum). */

/* ================= Listen-Ansicht ================= */
function updatePathSuggest() {
    for (let i = 0; i < 3; i++) {
        const set = new Set();
        langPool().forEach((v) => { if (v.path[i]) set.add(v.path[i]); });
        areas.forEach((a) => { if (a.lang === currentLang && a.path[i]) set.add(a.path[i]); });
        const dl = $(`dl-${i + 1}`);
        dl.replaceChildren();
        [...set].sort(naturalCompare).forEach((p) => {
            const o = document.createElement('option');
            o.value = p;
            dl.append(o);
        });
    }
}

/* ---- Reihenfolge der Bereiche (Ziehen) ---- */
const orderKey = (path) => `${currentLang}|${path.join('>')}`;
/** Gespeicherte Reihenfolge anwenden; nicht aufgeführte Bereiche folgen in Importreihenfolge */
function orderTree(node, path) {
    const list = sectionOrder[orderKey(path)];
    if (list && node.children.size > 1) {
        const rank = (n) => { const i = list.indexOf(n); return i < 0 ? 1e6 : i; };
        node.children = new Map([...node.children.entries()].sort((a, b) => rank(a[0]) - rank(b[0])));
    }
    node.children.forEach((c, name) => orderTree(c, [...path, name]));
}
/** Namen der Unterbereiche eines Bereichs in angezeigter Reihenfolge */
function childNames(path) {
    let node = buildTree(langPool(), areas.filter((a) => a.lang === currentLang).map((a) => a.path));
    for (const seg of path) { node = node.children.get(seg); if (!node) return []; }
    return [...node.children.keys()];
}
/** Listen-Schlüssel eines Bereichs (und darunter) auf einen neuen Pfad umschreiben */
function remapOrder(from, to) {
    const fk = orderKey(from);
    const tk = orderKey(to);
    if (fk === tk) return;
    Object.keys(sectionOrder).forEach((k) => {
        if (k === fk || k.startsWith(`${fk}>`)) { sectionOrder[tk + k.slice(fk.length)] = sectionOrder[k]; delete sectionOrder[k]; }
    });
}
function dropFromOrder(path) {
    const k = orderKey(path.slice(0, -1));
    const name = path[path.length - 1];
    if (!sectionOrder[k]) return;
    sectionOrder[k] = sectionOrder[k].filter((n) => n !== name);
    if (!sectionOrder[k].length) delete sectionOrder[k];
}
/** Bereich per Ziehen: vor oder nach einen anderen, oder hinein. Gibt eine Fehlermeldung zurück oder '' */
function reorderSection(prefix, target, where) {
    if (target.length >= prefix.length && prefix.every((p, i) => target[i] === p)) return 'Eine Kategorie kann nicht in sich selbst verschoben werden.';
    if (where === 'into') return moveSection(prefix, target);          // landet am Ende des Zielbereichs
    const parent = target.slice(0, -1);
    const name = prefix[prefix.length - 1];
    if (prefix.slice(0, -1).join('>') !== parent.join('>')) {
        const err = moveSection(prefix, parent);
        if (err) return err;
    }
    const names = childNames(parent).filter((n) => n !== name);
    const ti = names.indexOf(target[target.length - 1]);
    names.splice(ti < 0 ? names.length : ti + (where === 'after' ? 1 : 0), 0, name);
    sectionOrder[orderKey(parent)] = names;
    return '';
}

/** Baum aus Vokabeln; extraPaths (leere Bereiche) legen zusätzlich Knoten ohne Vokabeln an */
function buildTree(items, extraPaths = []) {
    const root = { name: '', children: new Map(), items: [] };
    items.forEach((v) => {
        let node = root;
        v.path.forEach((seg) => {
            if (!node.children.has(seg)) node.children.set(seg, { name: seg, children: new Map(), items: [] });
            node = node.children.get(seg);
        });
        node.items.push(v);
    });
    extraPaths.forEach((path) => {
        let node = root;
        path.forEach((seg) => {
            if (!node.children.has(seg)) node.children.set(seg, { name: seg, children: new Map(), items: [] });
            node = node.children.get(seg);
        });
    });
    orderTree(root, []);
    return root;
}
const countItems = (n) => n.items.length + [...n.children.values()].reduce((s, c) => s + countItems(c), 0);
const matchesPrefix = (v, prefix) => prefix.every((p, i) => v.path[i] === p);

function iconButton(text, label, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'icon-btn';
    b.textContent = text;
    b.setAttribute('aria-label', label);
    b.title = label;
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onClick(); });
    return b;
}

function renameSection(prefix) {
    const old = prefix[prefix.length - 1];
    const input = prompt(`Neuer Name für „${old}“:`, old);
    if (input === null) return;
    const name = input.trim();
    if (!name || name === old) return;
    langPool().forEach((v) => { if (matchesPrefix(v, prefix)) v.path[prefix.length - 1] = name; });
    areas.forEach((a) => { if (a.lang === currentLang && matchesPrefix(a, prefix)) a.path[prefix.length - 1] = name; });
    areas = sanitizeAreas(areas);
    const pk = orderKey(prefix.slice(0, -1));
    if (sectionOrder[pk]) sectionOrder[pk] = sectionOrder[pk].map((n) => (n === old ? name : n));
    remapOrder(prefix, [...prefix.slice(0, -1), name]);
    savePool();
    refreshAll();
}
function deleteSection(prefix) {
    const hit = langPool().filter((v) => matchesPrefix(v, prefix));
    const aHit = areas.filter((a) => a.lang === currentLang && matchesPrefix(a, prefix));
    if (!hit.length && !aHit.length) return;
    const ask = hit.length ? `„${prefix.join(' › ')}“ mit ${hit.length} Vokabeln löschen?` : `Den leeren Bereich „${prefix.join(' › ')}“ löschen?`;
    if (!confirm(ask)) return;
    vocabularyPool = vocabularyPool.filter((v) => !hit.includes(v));
    areas = areas.filter((a) => !aHit.includes(a));
    dropFromOrder(prefix);
    const dk = orderKey(prefix);
    Object.keys(sectionOrder).forEach((k) => { if (k === dk || k.startsWith(`${dk}>`)) delete sectionOrder[k]; });
    rebuildProtected();
    savePool();
    refreshAll();
}

/** Text schreiben und unsicher gelesene Wörter hervorheben */
function appendMarked(el, text, marks) {
    if (!marks || !marks.length) { el.append(document.createTextNode(text)); return; }
    const set = new Set(marks);
    const re = /\p{L}+/gu;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
        if (!set.has(m[0].toLowerCase())) continue;
        if (m.index > last) el.append(document.createTextNode(text.slice(last, m.index)));
        const mk = document.createElement('mark');
        mk.className = 'lowconf';
        mk.title = 'Unsicher gelesen';
        mk.textContent = m[0];
        el.append(mk);
        last = m.index + m[0].length;
    }
    if (last < text.length) el.append(document.createTextNode(text.slice(last)));
}

/* ---- Auswahlmodus ---- */
function updateSelectBar() {
    const bar = $('select-bar');
    if (!bar) return;
    bar.hidden = !selectMode;
    $('select-count').textContent = `${selectedIds.size} ausgewählt`;
    ['sel-move', 'sel-exam', 'sel-delete'].forEach((id) => { $(id).disabled = selectedIds.size === 0; });
    $('select-btn').textContent = selectMode ? 'Auswahl beenden' : 'Auswählen';
}
function setSelectMode(on) {
    selectMode = on;
    if (!on) { selectedIds.clear(); lastSelectedId = null; }
    renderLists();
}
function collectNodeItems(node) {
    return [...node.items, ...[...node.children.values()].flatMap(collectNodeItems)];
}
function toggleSelectNode(node) {
    const items = collectNodeItems(node);
    const all = items.every((v) => selectedIds.has(v.id));
    items.forEach((v) => { if (all) selectedIds.delete(v.id); else selectedIds.add(v.id); });
    renderLists();
}
function deleteSelected() {
    const n = selectedIds.size;
    if (!n || !confirm(`${n} Vokabeln löschen?`)) return;
    vocabularyPool = vocabularyPool.filter((v) => !selectedIds.has(v.id));
    rebuildProtected();
    savePool();
    selectMode = false;
    selectedIds.clear();
    refreshAll();
}

/* ---- Kategorien verschieben, Vokabeln in Kategorien eintragen ---- */
function moveSection(prefix, parent) {
    if (parent.length >= prefix.length && prefix.every((p, i) => parent[i] === p)) return 'Eine Kategorie kann nicht in sich selbst verschoben werden.';
    const hits = [...langPool().filter((v) => matchesPrefix(v, prefix)), ...areas.filter((a) => a.lang === currentLang && matchesPrefix(a, prefix))];
    if (!hits.length) return 'In dieser Kategorie sind keine Vokabeln.';
    const newPaths = hits.map((v) => [...parent, ...v.path.slice(prefix.length - 1)]);
    if (newPaths.some((p) => p.length > 3)) return 'Zu tief verschachtelt: Es sind höchstens 3 Ebenen möglich.';
    hits.forEach((v, i) => { v.path = newPaths[i]; });
    areas = sanitizeAreas(areas);
    dropFromOrder(prefix);
    remapOrder(prefix, [...parent, prefix[prefix.length - 1]]);
    return '';
}
function openMoveDialog(kind, info = {}) {
    moveCtx = { kind, ...info };
    const sel = $('mv-existing');
    sel.replaceChildren();
    const first = document.createElement('option');
    first.value = '';
    first.textContent = 'Bestehende Kategorie wählen...';
    sel.append(first);
    const seen = new Set();
    [...langPool(), ...areas.filter((a) => a.lang === currentLang)].forEach((v) => v.path.forEach((_, i) => {
        const p = v.path.slice(0, i + 1);
        const k = p.join(' › ');
        if (seen.has(k)) return;
        seen.add(k);
        const o = document.createElement('option');
        o.value = JSON.stringify(p);
        o.textContent = k;
        sel.append(o);
    }));
    [1, 2, 3].forEach((i) => setVal(`mv-${i}`, ''));
    $('mv-msg').hidden = true;
    if (kind === 'section') {
        const name = info.prefix[info.prefix.length - 1];
        $('mv-title').textContent = `Kategorie „${name}“ verschieben`;
        $('mv-info').dataset.info = `Wähle die übergeordnete Kategorie, unter der „${name}“ künftig stehen soll. Leer lassen = oberste Ebene. Gibt es dort schon eine Kategorie mit demselben Namen, werden beide zusammengeführt.`;
    } else {
        $('mv-title').textContent = `${selectedIds.size} Vokabeln verschieben`;
        $('mv-info').dataset.info = 'Wähle eine bestehende Kategorie oder tippe einen neuen Namen ein. Bis zu 3 Ebenen sind möglich (z. B. Unité 1, Volet 2, Module A).';
    }
    $('move-dialog').showModal();
}
function confirmMove() {
    if (!moveCtx) return;
    const path = [1, 2, 3].map((i) => $(`mv-${i}`).value.trim()).filter(Boolean);
    const msg = (t) => { const el = $('mv-msg'); el.textContent = t; el.hidden = !t; };
    if (moveCtx.kind === 'items') {
        vocabularyPool.forEach((v) => { if (selectedIds.has(v.id)) v.path = [...path]; });
    } else {
        const err = moveSection(moveCtx.prefix, path);
        if (err) return msg(err);
    }
    moveCtx = null;
    $('move-dialog').close();
    rebuildProtected();
    savePool();
    selectMode = false;
    selectedIds.clear();
    refreshAll();
}
/* ---- "Ohne Bereich" verhält sich wie ein normaler Bereich ---- */
const rootItems = () => langPool().filter((v) => !v.path.length);
function nameRootItems(name) {
    const n = String(name || '').trim().slice(0, 60);
    if (!n) return 0;
    const items = rootItems();
    items.forEach((v) => { v.path = [n]; });
    return items.length;
}
function moveRootItems(target) {
    const items = rootItems();
    items.forEach((v) => { v.path = [...target].slice(0, 3); });
    return items.length;
}
function deleteRootItems() {
    const set = new Set(rootItems());
    vocabularyPool = vocabularyPool.filter((v) => !set.has(v));
    return set.size;
}
function nameNoneSection() {
    const n = rootItems().length;
    const name = prompt(`Wie soll der neue Bereich für diese ${n} Vokabeln heißen?`);
    if (!name || !name.trim()) return;
    nameRootItems(name);
    openSections.add(name.trim().slice(0, 60));
    savePool();
    refreshAll();
}
function deleteNoneSection() {
    const n = rootItems().length;
    if (!n || !confirm(`Alle ${n} Vokabeln ohne Bereich löschen?`)) return;
    deleteRootItems();
    rebuildProtected();
    savePool();
    refreshAll();
}

/* ---- Lösungskasten von Hand eingeben (Französisch) ---- */
/** "1 ai 2 es 3 portraits" oder je Zeile "1. ai" in Nummer und Lösung zerlegen */
function parseSolutionText(text) {
    const t = String(text).replace(/[\r\n;]+/g, ' ').replace(/(^|\s)(\d{1,2})\s*[.):]\s*/g, '$1$2 ');
    return parseSolutions(t.split(/\s+/).filter(Boolean));
}
function openSolutionDialog(prefix = []) {
    [0, 1, 2].forEach((i) => setVal(`sol-${i + 1}`, prefix[i] || ''));
    setVal('sol-text', '');
    $('sol-msg').hidden = true;
    $('sol-dialog').showModal();
    $('sol-text').focus();
}
function confirmSolutions() {
    const path = [1, 2, 3].map((i) => $(`sol-${i}`).value.trim()).filter(Boolean);
    const map = parseSolutionText($('sol-text').value);
    const msg = (t) => { const el = $('sol-msg'); el.textContent = t; el.hidden = !t; };
    if (!path.length) return msg('Bitte den Bereich angeben, in dem die Vokabeln stehen (z. B. Unité 1 › Mots en contexte).');
    if (!Object.keys(map).length) return msg('Keine Lösungen erkannt. Schreibe zum Beispiel: 1 ai 2 portraits 3 sommes en couple');
    const n = applySolutions([{ key: path.join(' › '), map }], currentLang);
    if (!n) return msg('In diesem Bereich gibt es keine Lücke mit diesen Nummern. Stimmen Bereich und Nummern?');
    $('sol-dialog').close();
    savePool();
    refreshAll();
    setStatus(`${n} Lücken-Lösungen zugeordnet.`, 'ok');
}

/* ---- Bereiche ohne Vokabeln anlegen ---- */
function openAreaDialog(prefix = []) {
    [0, 1, 2].forEach((i) => setVal(`area-${i + 1}`, prefix[i] || ''));
    $('area-msg').hidden = true;
    $('area-title').textContent = prefix.length ? `Unterbereich in „${prefix.join(' › ')}“ anlegen` : 'Bereich anlegen';
    $('area-dialog').showModal();
    $(`area-${Math.min(prefix.length, 2) + 1}`).focus();
}
function confirmArea() {
    const path = [1, 2, 3].map((i) => $(`area-${i}`).value.trim()).filter(Boolean);
    const msg = (t) => { const el = $('area-msg'); el.textContent = t; el.hidden = !t; };
    if (!path.length) return msg('Bitte mindestens die erste Ebene ausfüllen.');
    const exists = areas.some((a) => a.lang === currentLang && a.path.join('>') === path.join('>'))
        || langPool().some((v) => path.every((p, i) => v.path[i] === p));
    if (exists) return msg('Diesen Bereich gibt es schon.');
    areas.push({ lang: currentLang, path });
    areas = sanitizeAreas(areas);
    $('area-dialog').close();
    path.forEach((_, i) => openSections.add(path.slice(0, i + 1).join(' › ')));   // Eltern öffnen, damit der neue Bereich sichtbar ist
    savePool();
    refreshAll();
    setStatus(`Bereich „${path.join(' › ')}“ angelegt. Mit „+ Vokabel“ trägst du Vokabeln ein.`, 'ok');
}
function addToSection(prefix) {
    showTab('add');
    [0, 1, 2].forEach((i) => setVal(`path-${i + 1}`, prefix[i] || ''));
    const d = $('manual-box');
    if (d) d.open = true;
    $('m-term').focus();
    setStatus(`Neue Vokabeln werden in „${prefix.join(' › ')}“ eingetragen. Für Screenshots die automatische Erkennung der Bereiche abschalten, wenn alles in diese Kategorie soll.`, 'ok');
}

/* ---- Vokabeln zu einer Prüfung hinzufügen ---- */
function openPickExam() {
    if (!selectedIds.size) return;
    const open = exams.filter((e) => examDays(e) >= 0);
    if (!open.length) { setStatus('Lege zuerst im Tab „Üben“ eine Prüfung an.', 'error'); return; }
    const sel = $('pick-exam');
    sel.replaceChildren();
    open.forEach((e) => {
        const o = document.createElement('option');
        o.value = e.id;
        o.textContent = `${e.name} (${fmtDate(e.date)})`;
        sel.append(o);
    });
    $('pick-dialog').showModal();
}
function confirmPick() {
    const ex = exams.find((e) => e.id === $('pick-exam').value);
    const n = selectedIds.size;
    if (ex) {
        const set = new Set(ex.ids);
        selectedIds.forEach((id) => set.add(id));
        ex.ids = [...set];
        savePool();
        setStatus(`${n} Vokabeln zur Prüfung „${ex.name}“ hinzugefügt.`, 'ok');
    }
    $('pick-dialog').close();
    setSelectMode(false);
    renderExams();
}

function itemMeta(v) {
    const parts = [`Phase ${v.phase}`];
    if (isNew(v)) parts.push('neu');
    else parts.push(v.due <= Date.now() ? 'fällig' : `fällig ${relDay(v.due)}`);
    if (v.bad) parts.push(`${v.bad} Fehler`);
    if (v.bad >= 2 && v.streak < 3) parts.push('Problem-Vokabel');
    return parts.join(' · ');
}

/** Alles, was nur unsicher gelesen oder automatisch geändert wurde, kann als geprüft markiert werden */
const hasLow = (v) => !!(v.lowc && ['term', 'de', 'sentence'].some((k) => v.lowc[k] && v.lowc[k].length));
const needsCheck = (v) => !!((v.warn && v.warn.length) || (v.fix && v.fix.length) || hasLow(v));
let lastSelectedId = null;

function updateWarnCount() {
    const n = langPool().filter(needsCheck).length;
    const el = $('warn-count');
    if (el) el.textContent = n ? `(${n})` : '';
}

function buildItemRow(v) {
    const row = document.createElement('div');
    row.className = 'item';
    if (selectMode) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'row-check';
        cb.checked = selectedIds.has(v.id);
        cb.setAttribute('aria-label', `${v.term} auswählen`);
        cb.vid = v.id;
        cb.addEventListener('click', (e) => {                 // Umschalt gedrückt: alles dazwischen mit auswählen
            if (e.shiftKey && lastSelectedId != null && lastSelectedId !== v.id) {
                const boxes = [...document.querySelectorAll('#list-tree .row-check')];
                const a = boxes.findIndex((b) => b.vid === lastSelectedId);
                const z = boxes.indexOf(cb);
                if (a >= 0 && z >= 0) {
                    for (let k = Math.min(a, z); k <= Math.max(a, z); k++) {
                        boxes[k].checked = cb.checked;
                        if (cb.checked) selectedIds.add(boxes[k].vid); else selectedIds.delete(boxes[k].vid);
                    }
                }
            }
            lastSelectedId = v.id;
            updateSelectBar();
        });
        cb.addEventListener('change', () => {
            if (cb.checked) selectedIds.add(v.id); else selectedIds.delete(v.id);
            updateSelectBar();
        });
        row.append(cb);
    }
    const main = document.createElement('div');
    main.className = 'item-main';
    const t = document.createElement('strong');
    appendMarked(t, v.term, v.lowc && v.lowc.term);
    const d = document.createElement('span');
    d.append(document.createTextNode(' – '));
    appendMarked(d, v.de, v.lowc && v.lowc.de);
    main.append(t, d);
    if (v.sentence) {
        const s = document.createElement('div');
        s.className = 'item-sent';
        appendMarked(s, displaySentence(v), v.lowc && v.lowc.sentence);
        main.append(s);
    }
    const meta = document.createElement('div');
    meta.className = 'item-meta';
    meta.textContent = itemMeta(v);
    main.append(meta);
    if (v.warn && v.warn.length) {
        const w = document.createElement('div');
        w.className = 'warn-note';
        w.textContent = `Bitte prüfen: ${v.warn.join(' · ')}`;
        main.append(w);
    }
    if (v.fix && v.fix.length) {
        const note = document.createElement('div');
        note.className = 'fix-note';
        note.textContent = `Automatisch korrigiert: ${v.fix.join(' · ')}`;
        main.append(note);
    }
    const acts = document.createElement('div');
    acts.className = 'item-actions';
    if (needsCheck(v)) {
        acts.append(iconButton('Geprüft', `${v.term} als geprüft markieren`, () => {
            v.warn = undefined;
            v.lowc = undefined;
            v.fix = undefined;
            savePool();
            if (onlyWarn) row.remove(); else row.replaceWith(buildItemRow(v));
            updateWarnCount();
        }));
    }
    acts.append(
        iconButton('Bearbeiten', `${v.term} bearbeiten`, () => row.replaceWith(buildEditor(v))),
        iconButton('Löschen', `${v.term} löschen`, () => {
            vocabularyPool = vocabularyPool.filter((x) => x !== v);
            rebuildProtected();
            savePool();
            refreshAll();
        })
    );
    row.append(main, acts);
    return row;
}

function buildEditor(v) {
    const form = document.createElement('div');
    form.className = 'editor';
    if (v.lowc) {
        const words = [...new Set([...(v.lowc.term || []), ...(v.lowc.de || []), ...(v.lowc.sentence || [])])];
        if (words.length) {
            const n = document.createElement('div');
            n.className = 'warn-note';
            n.textContent = `Unsicher gelesen: ${words.join(', ')}`;
            form.append(n);
        }
    }
    const mk = (label, value, list) => {
        const wrap = document.createElement('label');
        wrap.className = 'field';
        const sp = document.createElement('span');
        sp.textContent = label;
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.value = value;
        inp.autocomplete = 'off';
        if (list) inp.setAttribute('list', list);
        wrap.append(sp, inp);
        form.append(wrap);
        return inp;
    };
    const mkSelect = (label, entries, value) => {
        const wrap = document.createElement('label');
        wrap.className = 'field';
        const sp = document.createElement('span');
        sp.textContent = label;
        const sel = document.createElement('select');
        entries.forEach(([val, text]) => {
            const o = document.createElement('option');
            o.value = val;
            o.textContent = text;
            sel.append(o);
        });
        sel.value = value;
        wrap.append(sp, sel);
        form.append(wrap);
        return sel;
    };

    const langSel = mkSelect('Sprache', Object.entries(LANGS).map(([k, val]) => [k, val.name]), v.lang);
    const iTerm = mk(`${LANGS[v.lang].name} (Stichwort)`, v.term);
    const iDe = mk('Deutsch', v.de);
    const iSent = mk('Beispielsatz (Lücke = _____)', v.sentence);
    const iGaps = mk('Lücken-Lösung(en), mit ; trennen', v.gaps.map((g) => g.a).join('; '));
    const p1 = mk('Kategorie, Ebene 1', v.path[0] || '', 'dl-1');
    const p2 = mk('Kategorie, Ebene 2', v.path[1] || '', 'dl-2');
    const p3 = mk('Kategorie, Ebene 3', v.path[2] || '', 'dl-3');
    const phSel = mkSelect('Phase', [1, 2, 3, 4, 5, 6].map((n) => [String(n), `Phase ${n}`]), String(v.phase));

    const actions = document.createElement('div');
    actions.className = 'actions';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'nav-btn';
    save.textContent = 'Speichern';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'secondary';
    cancel.textContent = 'Abbrechen';
    actions.append(save, cancel);
    form.append(actions);

    cancel.addEventListener('click', () => form.replaceWith(buildItemRow(v)));
    save.addEventListener('click', () => {
        const term = iTerm.value.trim();
        const de = iDe.value.trim();
        if (!term || !de) { iTerm.focus(); return; }
        const oldKey = `${v.lang}|${v.path.join('>')}`;
        v.lang = langSel.value;
        v.term = term;
        v.de = de;
        v.sentence = normGapMarks(iSent.value.trim());
        const cnt = countGaps(v.sentence);
        const ans = iGaps.value.split(';').map((s) => s.trim());
        v.gaps = Array.from({ length: cnt }, (_, i) => ({ n: v.gaps[i] ? v.gaps[i].n : null, a: ans[i] || '', auto: false, alts: [] }));
        v.path = [p1.value, p2.value, p3.value].map((s) => s.trim()).filter(Boolean);
        const np = Number(phSel.value);
        if (np !== v.phase) {
            v.phase = np;
            v.due = np === 1 ? 0 : dueTs(settings.intervals[np - 1]);
        }
        v.fix = undefined;                                   // von Hand bestätigt
        v.warn = undefined;
        v.lowc = undefined;
        addConfirmed(`${term} ${de} ${v.sentence}`);
        rebuildProtected();
        savePool();
        if (oldKey !== `${v.lang}|${v.path.join('>')}`) refreshAll();
        else { form.replaceWith(buildItemRow(v)); updatePathSuggest(); updateWarnCount(); }
    });
    return form;
}

/** Griff zum Ziehen: Maus und Touch (Zeiger-Ereignisse), Tastatur mit Pfeil hoch/runter */
function makeDragHandle(path, virtual) {
    const name = path[path.length - 1];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'icon-btn drag-handle';
    b.textContent = '≡';
    b.setAttribute('aria-label', `„${name}“ verschieben: ziehen oder Pfeiltasten hoch und runter`);
    b.title = 'Ziehen zum Sortieren, auf einen anderen Bereich ziehen = hineinlegen';
    b.setAttribute('data-key', path.join(' › '));
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); });
    b.addEventListener('pointerdown', (e) => startSectionDrag(e, path, virtual));
    b.addEventListener('keydown', (e) => {
        if (virtual || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        e.preventDefault();
        const parent = path.slice(0, -1);
        const sib = childNames(parent);
        const i = sib.indexOf(name);
        const j = e.key === 'ArrowUp' ? i - 1 : i + 1;
        if (i < 0 || j < 0 || j >= sib.length) return;
        finishReorder(reorderSection(path, [...parent, sib[j]], e.key === 'ArrowUp' ? 'before' : 'after'), path.join(' › '));
    });
    return b;
}
function finishReorder(err, focusKey) {
    if (err) { setStatus(err, 'error'); return; }
    savePool();
    refreshAll();
    if (focusKey) {
        const h = [...document.querySelectorAll('.drag-handle')].find((x) => x.getAttribute('data-key') === focusKey);
        if (h) h.focus();
    }
}
function startSectionDrag(e, path, virtual) {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    try { handle.setPointerCapture(e.pointerId); } catch (err) { /* ohne Capture weiter */ }
    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.textContent = path[path.length - 1];
    document.body.append(ghost);
    let drop = null;
    const clear = () => document.querySelectorAll('summary.drop-before, summary.drop-after, summary.drop-into')
        .forEach((el) => el.classList.remove('drop-before', 'drop-after', 'drop-into'));
    const move = (ev) => {
        ghost.style.left = `${ev.clientX + 14}px`;
        ghost.style.top = `${ev.clientY + 14}px`;
        if (ev.clientY < 70) window.scrollBy(0, -14);
        else if (ev.clientY > window.innerHeight - 70) window.scrollBy(0, 14);
        clear();
        drop = null;
        const el = document.elementFromPoint(ev.clientX, ev.clientY);
        const sum = el && el.closest ? el.closest('summary[data-path]') : null;
        if (!sum) return;
        const tp = JSON.parse(sum.getAttribute('data-path'));
        if (!virtual && tp.length >= path.length && path.every((p, i) => tp[i] === p)) return;     // nicht in sich selbst
        const r = sum.getBoundingClientRect();
        const rel = (ev.clientY - r.top) / Math.max(1, r.height);
        const where = virtual ? 'into' : rel < 0.28 ? 'before' : rel > 0.72 ? 'after' : 'into';
        sum.classList.add(`drop-${where}`);
        drop = { tp, where };
    };
    const end = (ev) => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', end);
        document.removeEventListener('pointercancel', end);
        clear();
        ghost.remove();
        if (ev.type === 'pointerup' && drop) {
            const d = drop;
            if (virtual) {
                const n = moveRootItems(d.tp);
                openSections.add(d.tp.join(' › '));
                finishReorder('', null);
                setStatus(`${n} Vokabeln nach „${d.tp.join(' › ')}“ verschoben.`, 'ok');
                return;
            }
            const err = reorderSection(path, d.tp, d.where);
            if (!err && d.where === 'into') openSections.add(d.tp.join(' › '));
            finishReorder(err, null);
        }
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
    move(e);
}

function renderNode(node, prefix, openAll) {
    const frag = document.createDocumentFragment();

    const makeSection = (title, key, count, fillFn, actions, dragPath, virtual) => {
        const det = document.createElement('details');
        det.className = 'sec';
        const sum = document.createElement('summary');
        if (virtual && !openAll && !selectMode) sum.append(makeDragHandle(['Ohne Bereich'], true));
        if (dragPath) {
            sum.setAttribute('data-path', JSON.stringify(dragPath));
            if (!openAll && !selectMode) sum.append(makeDragHandle(dragPath));
        }
        const label = document.createElement('span');
        label.className = 'sec-title';
        label.textContent = `${title} (${count})`;
        sum.append(label);
        if (actions) sum.append(actions);
        const body = document.createElement('div');
        body.className = 'sec-body';
        det.append(sum, body);
        let filled = false;
        const fill = () => { if (!filled) { filled = true; fillFn(body); } };   // Inhalt erst beim Öffnen aufbauen
        det.open = openAll || openSections.has(key);
        if (det.open) fill();
        det.addEventListener('toggle', () => {
            if (det.open) { fill(); if (!openAll) openSections.add(key); }
            else if (!openAll) openSections.delete(key);
        });
        return det;
    };

    if (prefix.length) node.items.forEach((v) => frag.append(buildItemRow(v)));

    [...node.children.values()].forEach((child) => {      // Reihenfolge wie importiert (= wie im Buch)
        const path = [...prefix, child.name];
        const acts = document.createElement('span');
        acts.className = 'sec-actions';
        if (selectMode) acts.append(iconButton('Alle wählen', `Alle Vokabeln in „${child.name}“ wählen`, () => toggleSelectNode(child)));
        // Häufig gebraucht sichtbar, Selteneres hinter „Mehr“
        const more = document.createElement('span');
        more.className = 'sec-actions sec-more';
        more.hidden = true;
        more.append(
            iconButton('Umbenennen', `„${child.name}“ umbenennen`, () => renameSection(path)),
            iconButton('Verschieben', `„${child.name}“ verschieben`, () => openMoveDialog('section', { prefix: path })),
            ...(path.length < 3 ? [iconButton('+ Unterbereich', `Unterbereich in „${child.name}“ anlegen`, () => openAreaDialog(path))] : []),
            iconButton('Löschen', `„${child.name}“ löschen`, () => deleteSection(path))
        );
        const moreBtn = iconButton('Mehr', `Weitere Aktionen für „${child.name}“`, () => {
            more.hidden = !more.hidden;
            moreBtn.setAttribute('aria-expanded', String(!more.hidden));
        });
        moreBtn.setAttribute('aria-expanded', 'false');
        if (currentLang === 'fr') more.append(iconButton('Lösungskasten', `Lösungskasten für „${child.name}“ eingeben`, () => openSolutionDialog(path)));
        acts.append(iconButton('+ Vokabel', `Vokabel in „${child.name}“ hinzufügen`, () => addToSection(path)), moreBtn, more);
        frag.append(makeSection(child.name, path.join(' › '), countItems(child), (body) => {
            body.append(renderNode(child, path, openAll));
            if (!child.items.length && !child.children.size) {
                const hint = document.createElement('p');
                hint.className = 'lead';
                hint.textContent = 'Noch leer. Mit „+ Vokabel“ trägst du Vokabeln ein.';
                body.append(hint);
            }
        }, acts, path));
    });

    if (!prefix.length && node.items.length) {
        const none = node.items;
        const acts = document.createElement('span');
        acts.className = 'sec-actions';
        if (selectMode) acts.append(iconButton('Alle wählen', 'Alle Vokabeln ohne Bereich wählen', () => toggleSelectNode({ items: none, children: new Map() })));
        const more = document.createElement('span');
        more.className = 'sec-actions sec-more';
        more.hidden = true;
        more.append(
            iconButton('Bereich benennen', 'Diesen Vokabeln einen Bereich geben', () => nameNoneSection()),
            iconButton('Verschieben', 'Alle Vokabeln ohne Bereich verschieben', () => { selectedIds.clear(); none.forEach((v) => selectedIds.add(v.id)); openMoveDialog('items'); }),
            iconButton('Löschen', 'Alle Vokabeln ohne Bereich löschen', () => deleteNoneSection())
        );
        const moreBtn = iconButton('Mehr', 'Weitere Aktionen für Vokabeln ohne Bereich', () => {
            more.hidden = !more.hidden;
            moreBtn.setAttribute('aria-expanded', String(!more.hidden));
        });
        moreBtn.setAttribute('aria-expanded', 'false');
        acts.append(iconButton('+ Vokabel', 'Vokabel ohne Bereich hinzufügen', () => addToSection([])), moreBtn, more);
        frag.append(makeSection('Ohne Bereich', '__none__', none.length, (body) => none.forEach((v) => body.append(buildItemRow(v))), acts, null, true));
    }
    return frag;
}

function renderLists() {
    $('sol-btn').hidden = currentLang !== 'fr';
    const q = listQuery.trim().toLowerCase();
    const all = langPool();
    const items = all.filter((v) => (!q || `${v.term} ${v.de} ${v.sentence}`.toLowerCase().includes(q)) && (!onlyWarn || needsCheck(v)));
    const tree = $('list-tree');
    tree.replaceChildren();
    const empty = $('list-empty');
    const areaPaths = !q && !onlyWarn ? areas.filter((a) => a.lang === currentLang).map((a) => a.path) : [];
    empty.hidden = items.length > 0 || areaPaths.length > 0;
    empty.textContent = all.length ? 'Keine Treffer.' : `Noch keine ${LANGS[currentLang].adj} Vokabeln. Füge sie im Tab „Hinzufügen“ hinzu.`;
    tree.append(renderNode(buildTree(items, areaPaths), [], !!q || onlyWarn));
    updateAddLabels();
    updateWarnCount();
    updateSelectBar();
}
