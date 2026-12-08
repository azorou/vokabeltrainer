'use strict';

/* js/sync.js: Konto (Supabase Auth), Speichern, Cloud-Abgleich, Konfliktlösung, Sicherung als Datei.
   Ladereihenfolge in index.html: core, sync, dict, ocr, parser, learn, lists, app (alles teilt einen gemeinsamen globalen Namensraum). */

/* ================= Konten & Speicherung (Supabase) ================= */
const SUPABASE_URL = 'https://tjdgptcdlaaonuiogbzn.supabase.co';
const SUPABASE_KEY = 'sb_publishable_3qPEGh16ss9PzCWpJjuAeQ_zxwTPupX';
const AUTH_DOMAIN = 'vokabeltrainer.app';   // nur für die interne Pseudo-E-Mail, es wird nie eine Mail versendet
// Öffentlicher VAPID-Schlüssel für Erinnerungen (87 Zeichen, beginnt mit B). Er gehört zum privaten Schlüssel im Supabase-Secret VAPID_PRIVATE_JWK.
const VAPID_PUBLIC_KEY = 'BK95iNp0UlKjdo4rd3JeZDbudKwgFD3Mka5SJ1bKObFW1zPRw2D9rcu3IKpqsnsvtJ1yuwj29HEHphJRYr0gf3Y';
const sb = (window.supabase && window.supabase.createClient)
    ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY)
    : null;

let syncMeta = { base: null, dirty: false };
let changeSeq = 0;
let saveTimer = null;
let saving = false;
let syncBlocked = false;

const SYNC_TEXT = {
    saved: 'Gespeichert',
    saving: 'Speichert...',
    dirty: 'Nicht gespeichert',
    offline: 'Offline, wird später gespeichert',
    conflict: 'Konflikt',
    none: ''
};
function setSync(state) {
    const el = $('sync-state');
    if (el) el.textContent = SYNC_TEXT[state] ?? '';
}

const dataKey = () => `vokabeltrainer.data.v2.${account.guest ? 'guest' : account.id}`;
const payload = () => ({ v: 5, pool: vocabularyPool, confirmed: [...confirmedWords], settings, stats, exams, areas, order: sectionOrder });

function applyPayloadExtras(data) {
    settings = sanitizeSettings(data && data.settings);
    stats = sanitizeStats(data && data.stats);
    exams = sanitizeExams(data && data.exams);
    areas = sanitizeAreas(data && data.areas);
    sectionOrder = sanitizeOrder(data && data.order);
}

function writeCache() {
    try {
        localStorage.setItem(dataKey(), JSON.stringify({ ...payload(), base: syncMeta.base, dirty: syncMeta.dirty }));
    } catch (e) {
        setStatus('Lokales Speichern nicht möglich (Speicher voll oder privater Modus).', 'error');
    }
}
function loadLocal() {
    vocabularyPool = [];
    confirmedWords.clear();
    applyPayloadExtras(null);
    syncMeta = { base: null, dirty: false };
    try {
        let data = JSON.parse(localStorage.getItem(dataKey()) || 'null');
        if (!data && account.guest) {   // Übernahme aus älteren Versionen (nur Gast)
            data = JSON.parse(localStorage.getItem('vokabeltrainer.data.v1.guest') || 'null');
            if (!data) data = { pool: JSON.parse(localStorage.getItem(OLD_POOL_KEY) || '[]') };
        }
        if (data) {
            vocabularyPool = sanitizePool(data.pool);
            (data.confirmed || []).forEach((w) => confirmedWords.add(String(w)));
            applyPayloadExtras(data);
            if (!account.guest) syncMeta = { base: data.base || null, dirty: !!data.dirty };
        }
    } catch (e) { /* leer starten */ }
    rebuildProtected();
}

function savePool() {
    if (!account) return;
    changeSeq++;
    if (!account.guest) syncMeta.dirty = true;
    writeCache();
    if (account.guest) return;
    setSync('dirty');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(pushToCloud, 1500);
}

function applyRemote(row) {
    const d = row.data || {};
    vocabularyPool = sanitizePool(d.pool);
    confirmedWords.clear();
    (d.confirmed || []).forEach((w) => confirmedWords.add(String(w)));
    applyPayloadExtras(d);
    syncMeta = { base: row.updated_at, dirty: false };
    rebuildProtected();
    writeCache();
    syncSettingsUI();
    refreshAll();
    setSync('saved');
}

async function pushToCloud() {
    if (!sb || !account || account.guest || saving || syncBlocked) return;
    clearTimeout(saveTimer);
    saving = true;
    setSync('saving');
    const seq = changeSeq;
    const data = payload();
    const now = new Date().toISOString();
    let outcome = 'ok';
    try {
        let res;
        if (syncMeta.base) {
            res = await sb.from('vocab_data').update({ data, updated_at: now })
                .eq('user_id', account.id).eq('updated_at', syncMeta.base).select('updated_at');
        } else {
            res = await sb.from('vocab_data').insert({ user_id: account.id, data, updated_at: now }).select('updated_at');
        }
        if (res.error) {
            if (res.error.code === '23505') outcome = 'conflict';
            else throw res.error;
        } else if (!res.data || !res.data.length) {
            outcome = 'conflict';
        } else {
            syncMeta.base = res.data[0].updated_at;
            syncMeta.dirty = changeSeq !== seq;
            writeCache();
            setSync(syncMeta.dirty ? 'dirty' : 'saved');
        }
    } catch (err) {
        console.warn('Cloud-Speichern fehlgeschlagen', err);
        outcome = 'error';
        setSync('offline');
    } finally {
        saving = false;
    }
    if (outcome === 'conflict') return resolveConflict();
    if (syncMeta.dirty) saveTimer = setTimeout(pushToCloud, outcome === 'error' ? 15000 : 800);
}

function askConflict(remoteCount) {
    return new Promise((resolve) => {
        const box = $('conflict-box');
        $('conflict-text').textContent = `Cloud: ${remoteCount} Vokabeln · Dieses Gerät: ${vocabularyPool.length} Vokabeln.`;
        box.hidden = false;
        box.focus();
        const done = (choice) => { box.hidden = true; resolve(choice); };
        $('cf-merge').onclick = () => done('merge');
        $('cf-cloud').onclick = () => done('cloud');
        $('cf-local').onclick = () => done('local');
    });
}

async function resolveConflict() {
    syncBlocked = true;
    setSync('conflict');
    let proceed = false;
    try {
        const { data: row, error } = await sb.from('vocab_data').select('data, updated_at').eq('user_id', account.id).maybeSingle();
        if (error) throw error;
        if (!row) {
            syncMeta.base = null;
            proceed = true;
        } else {
            const d = row.data || {};
            const remotePool = sanitizePool(d.pool);
            const choice = await askConflict(remotePool.length);
            if (choice === 'cloud') {
                applyRemote(row);
            } else {
                if (choice === 'merge') {
                    remotePool.forEach((v) => {
                        if (!vocabularyPool.some((x) => sameVocab(x, v))) vocabularyPool.push(v);
                    });
                    (d.confirmed || []).forEach((w) => confirmedWords.add(String(w)));
                    stats = mergeStats(stats, sanitizeStats(d.stats));
                    sanitizeExams(d.exams).forEach((x) => { if (!exams.some((e) => e.id === x.id)) exams.push(x); });
                    areas = sanitizeAreas([...areas, ...(Array.isArray(d.areas) ? d.areas : [])]);
                    Object.entries(sanitizeOrder(d.order)).forEach(([k, v]) => { if (!sectionOrder[k]) sectionOrder[k] = v; });
                }
                syncMeta.base = row.updated_at;
                syncMeta.dirty = true;
                proceed = true;
            }
        }
    } catch (err) {
        console.warn('Konfliktprüfung fehlgeschlagen', err);
        setSync('offline');
        saveTimer = setTimeout(pushToCloud, 15000);
    } finally {
        syncBlocked = false;
    }
    if (proceed) {
        rebuildProtected();
        changeSeq++;
        writeCache();
        refreshAll();
        await pushToCloud();
    }
}

async function syncOnLogin() {
    if (!sb || !account || account.guest || saving || syncBlocked) return;
    setSync('saving');
    try {
        const { data: row, error } = await sb.from('vocab_data').select('data, updated_at').eq('user_id', account.id).maybeSingle();
        if (error) throw error;
        if (!row) {
            syncMeta.base = null;
            if (vocabularyPool.length) { syncMeta.dirty = true; return pushToCloud(); }
            return setSync('saved');
        }
        if (row.updated_at === syncMeta.base) {
            if (syncMeta.dirty) return pushToCloud();
            return setSync('saved');
        }
        if (!syncMeta.dirty) return applyRemote(row);
        return resolveConflict();
    } catch (err) {
        console.warn('Cloud-Abgleich fehlgeschlagen', err);
        setSync('offline');
        if (syncMeta.dirty) saveTimer = setTimeout(pushToCloud, 15000);
    }
}

async function enterAccount(acc) {
    account = acc;
    if (acc.guest) sessionStorage.setItem(SESSION_KEY, 'guest');
    else sessionStorage.removeItem(SESSION_KEY);
    loadLocal();
    $('account-name').textContent = acc.guest ? 'Gast (nur dieses Gerät)' : acc.name;
    $('login-pass').value = '';
    setStatus('');
    setSync(acc.guest ? 'none' : (syncMeta.dirty ? 'dirty' : 'saved'));
    syncSettingsUI();

    let lang = null;
    try { const s = localStorage.getItem(LANG_KEY); if (s === 'fr' || s === 'en') lang = s; } catch (e) { /* egal */ }
    if (!lang) {
        const fr = vocabularyPool.filter((v) => v.lang === 'fr').length;
        const en = vocabularyPool.filter((v) => v.lang === 'en').length;
        lang = en > fr ? 'en' : 'fr';
    }
    showScreen('main');
    setLang(lang);
    showTab('learn');
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    if (!acc.guest) {
        await syncOnLogin();
        ensurePushRow();
    }
}

async function logout() {
    clearTimeout(saveTimer);
    if (account && !account.guest) {
        if (syncMeta.dirty) await pushToCloud();
        if (syncMeta.dirty && !confirm('Es gibt Änderungen, die noch nicht in der Cloud gespeichert sind. Trotzdem abmelden? Diese Änderungen gehen verloren.')) return;
        await removePushRow();   // auf gemeinsam genutzten Geräten keine fremden Erinnerungen
        try { localStorage.removeItem(dataKey()); } catch (e) { /* egal */ }
        if (sb) { try { await sb.auth.signOut(); } catch (e) { /* egal */ } }
    }
    sessionStorage.removeItem(SESSION_KEY);
    account = null;
    vocabularyPool = [];
    confirmedWords.clear();
    exams = [];
    areas = [];
    sectionOrder = {};
    syncMeta = { base: null, dirty: false };
    $('conflict-box').hidden = true;
    showScreen('login');
}

function authErrorText(err) {
    const code = err.code || '';
    const m = (err.message || '').toLowerCase();
    if (code === 'user_already_exists' || m.includes('already registered')) return 'Diesen Benutzernamen gibt es schon.';
    if (code === 'invalid_credentials' || m.includes('invalid login')) return 'Benutzername oder Passwort stimmt nicht.';
    if (code === 'weak_password') return 'Das Passwort ist zu schwach (mindestens 6 Zeichen).';
    if (code === 'email_address_invalid') return 'Der Benutzername wurde vom Server abgelehnt. (Hinweis für den Betreiber: AUTH_DOMAIN in app.js ändern.)';
    if (code.startsWith('over_') || err.status === 429) return 'Zu viele Versuche. Bitte kurz warten.';
    return `Fehler: ${err.message || 'unbekannt'}`;
}

async function authSubmit(kind) {
    const msg = (t) => { const el = $('login-msg'); el.textContent = t; el.hidden = !t; };
    if (!sb) return msg('Der Konto-Dienst konnte nicht geladen werden (Internet prüfen und Seite neu laden).');
    const name = $('login-user').value.trim().toLowerCase();
    const pw = $('login-pass').value;
    if (!/^[a-z0-9_.-]{3,24}$/.test(name)) return msg('Benutzername: 3 bis 24 Zeichen (Buchstaben, Zahlen, _ . -).');
    if (pw.length < 6) return msg('Das Passwort braucht mindestens 6 Zeichen.');

    const buttons = $('login-form').querySelectorAll('button');
    const setBusy = (b) => buttons.forEach((x) => { x.disabled = b; });
    setBusy(true);
    msg('');

    // 1) Anmeldung beim Konto-Dienst
    let res;
    try {
        const email = `${name}@${AUTH_DOMAIN}`;
        res = kind === 'register'
            ? await sb.auth.signUp({ email, password: pw })
            : await sb.auth.signInWithPassword({ email, password: pw });
    } catch (e) {
        setBusy(false);
        return msg('Verbindung zum Konto-Dienst fehlgeschlagen. Bitte Internetverbindung prüfen.');
    }

    // 2) Ergebnis auswerten und App starten
    try {
        if (res.error) return msg(authErrorText(res.error));
        const user = res.data.user;
        if (kind === 'register' && user && user.identities && !user.identities.length) return msg('Diesen Benutzernamen gibt es schon.');
        if (!res.data.session) return msg('Konto angelegt, aber keine Anmeldung möglich: In Supabase muss „Confirm email“ ausgeschaltet sein.');
        await enterAccount({ id: user.id, name, guest: false });
    } catch (e) {
        console.error(e);
        msg(`Die Anmeldung war erfolgreich, aber die App konnte nicht starten: ${e.message || e}`);
    } finally {
        setBusy(false);
    }
}

/* Sicherung als Datei */
function exportBackup() {
    const blob = new Blob([JSON.stringify({ app: 'vokabeltrainer', ...payload() }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `vokabeltrainer-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
async function importBackup(file) {
    try {
        const data = JSON.parse(await file.text());
        let added = 0;
        sanitizePool(data.pool).forEach((v) => {
            if (!vocabularyPool.some((x) => sameVocab(x, v))) { vocabularyPool.push(v); added++; }
        });
        (data.confirmed || []).forEach((w) => confirmedWords.add(String(w)));
        if (data.settings) settings = sanitizeSettings(data.settings);
        if (data.stats) stats = mergeStats(stats, sanitizeStats(data.stats));
        sanitizeExams(data.exams).forEach((x) => { if (!exams.some((e) => e.id === x.id)) exams.push(x); });
        areas = sanitizeAreas([...areas, ...(Array.isArray(data.areas) ? data.areas : [])]);
        Object.entries(sanitizeOrder(data.order)).forEach(([k, v]) => { if (!sectionOrder[k]) sectionOrder[k] = v; });
        rebuildProtected();
        savePool();
        syncSettingsUI();
        refreshAll();
        setStatus(`Sicherung geladen: ${added} neue Vokabeln.`, 'ok');
    } catch (e) {
        setStatus('Die Datei konnte nicht gelesen werden.', 'error');
    }
}
