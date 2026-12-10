'use strict';

/* js/app.js: Push-Benachrichtigungen, PWA-Installation, Hilfetexte (i), Start (init).
   Ladereihenfolge in index.html: core, sync, dict, ocr, parser, learn, lists, app (alles teilt einen gemeinsamen globalen Namensraum). */

/* ================= Benachrichtigungen (Web Push) ================= */
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
/** Öffentlicher VAPID-Schlüssel als Bytes; null, wenn er kein unkomprimierter P-256-Punkt ist (65 Bytes, erstes Byte 4) */
function vapidBytes() {
    try {
        const k = b64urlToBytes(String(VAPID_PUBLIC_KEY).trim());
        return k.length === 65 && k[0] === 4 ? k : null;
    } catch (e) { return null; }
}
const pushConfigured = () => !!vapidBytes();
const userTimeZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin'; } catch (e) { return 'Europe/Berlin'; } };

function b64urlToBytes(s) {
    const pad = '='.repeat((4 - (s.length % 4)) % 4);
    const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
const withTimeout = (promise, ms, msg) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(msg)), ms))
]);

async function getPushSub() {
    if (!pushSupported()) return null;
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? reg.pushManager.getSubscription() : null;
}
function setPushInfo(text, type = 'busy') {
    const el = $('push-info');
    if (!el) return;
    el.textContent = text;
    el.style.color = { busy: '#4a5568', ok: '#1e8449', error: '#c0392b' }[type];
}

async function refreshPushUI() {
    try {
        const onBtn = $('push-toggle');
        const test = $('push-test');
        if (!onBtn || !test) return;
        onBtn.disabled = false;
        test.disabled = true;
        onBtn.dataset.state = 'off';
        onBtn.textContent = 'Benachrichtigungen einschalten';
        if (!account || account.guest) { onBtn.disabled = true; setPushInfo('Erinnerungen brauchen ein Konto (nicht im Gast-Modus).'); return; }
        if (!pushConfigured()) {
            onBtn.disabled = true;
            const looksSet = /^[A-Za-z0-9_-]{60,}$/.test(String(VAPID_PUBLIC_KEY).trim());
            setPushInfo(looksSet
                ? 'Der VAPID-Schlüssel in js/sync.js ist ungültig (er muss 87 Zeichen lang sein und mit B beginnen). Bitte noch einmal vollständig kopieren.'
                : 'Noch nicht eingerichtet: Der öffentliche VAPID-Schlüssel fehlt in js/sync.js.', 'error');
            return;
        }
        if (!pushSupported()) {
            onBtn.disabled = true;
            setPushInfo(isIos()
                ? 'Auf iPhone/iPad nur in der installierten App möglich (Safari: Teilen, Zum Home-Bildschirm; ab iOS 16.4).'
                : 'Dieser Browser unterstützt keine Push-Benachrichtigungen.', 'error');
            return;
        }
        if (Notification.permission === 'denied') {
            onBtn.disabled = true;
            setPushInfo('Blockiert: Erlaube Benachrichtigungen für diese Seite in den Browser- oder Systemeinstellungen.', 'error');
            return;
        }
        const sub = await getPushSub();
        if (sub && Notification.permission === 'granted') {
            onBtn.dataset.state = 'on';
            onBtn.textContent = 'Benachrichtigungen ausschalten';
            test.disabled = false;
            setPushInfo(`Aktiv: tägliche Erinnerung um ${settings.reminderTime} Uhr, wenn Vokabeln fällig sind.`, 'ok');
        } else {
            setPushInfo('Ausgeschaltet.');
        }
    } catch (e) {
        console.warn(e);
    }
}

async function savePushRow(sub) {
    const j = sub.toJSON();
    const { error } = await sb.from('push_subscriptions').upsert({
        user_id: account.id,
        endpoint: j.endpoint,
        p256dh: j.keys.p256dh,
        auth: j.keys.auth,
        reminder_time: settings.reminderTime,
        timezone: userTimeZone(),
        enabled: true,
        user_agent: navigator.userAgent.slice(0, 200)
    }, { onConflict: 'user_id,endpoint' });
    if (error) throw error;
}
/** Hält die Serverzeile aktuell (Uhrzeit, Zeitzone) und legt sie nach einer erneuten Anmeldung wieder an */
async function ensurePushRow() {
    try {
        if (!sb || !account || account.guest || !pushConfigured() || !pushSupported() || Notification.permission !== 'granted') return;
        const sub = await getPushSub();
        if (sub) await savePushRow(sub);
    } catch (e) { console.warn('Push-Abo konnte nicht aktualisiert werden', e); }
}
async function removePushRow() {
    try {
        const sub = await getPushSub();
        if (sub && sb && account) await sb.from('push_subscriptions').delete().eq('user_id', account.id).eq('endpoint', sub.endpoint);
    } catch (e) { /* egal */ }
}

async function enablePush() {
    if (!account || account.guest || !sb) return;
    const btn = $('push-toggle');
    btn.disabled = true;
    try {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') { setPushInfo('Die Erlaubnis wurde nicht erteilt.', 'error'); return; }
        const reg = await withTimeout(navigator.serviceWorker.ready, 8000, 'Der Service Worker ist nicht aktiv. Seite neu laden und noch einmal versuchen.');
        const key = vapidBytes();
        if (!key) throw new Error('Der VAPID-Schlüssel in js/sync.js ist ungültig.');
        let sub = await reg.pushManager.getSubscription();
        if (sub) {   // Abo, das mit einem anderen Schlüssel erstellt wurde, erneuern
            const cur = sub.options && sub.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
            if (!cur || cur.length !== key.length || cur.some((b, i) => b !== key[i])) { await sub.unsubscribe(); sub = null; }
        }
        if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        await savePushRow(sub);
    } catch (e) {
        console.warn(e);
        const bad = /applicationServerKey/i.test(String(e && e.message));
        setPushInfo(bad ? 'Der VAPID-Schlüssel in js/sync.js wird vom Browser abgelehnt (kein gültiger Schlüssel). Bitte neu kopieren.' : `Fehler: ${e.message || e}`, 'error');
    } finally {
        btn.disabled = false;
        refreshPushUI();
    }
}
async function disablePush() {
    try {
        const sub = await getPushSub();
        if (sub) {
            await sb.from('push_subscriptions').delete().eq('user_id', account.id).eq('endpoint', sub.endpoint);
            await sub.unsubscribe();
        }
    } catch (e) { console.warn(e); }
    refreshPushUI();
}
async function sendTestPush() {
    setPushInfo('Sende Testnachricht...');
    try {
        const { data, error } = await sb.functions.invoke('send-reminders', { body: { action: 'test' } });
        if (error) {
            let detail = error.message || String(error);
            if (error.context && typeof error.context.json === 'function') {
                try {
                    const j = await error.context.json();
                    detail = j.error || j.message || JSON.stringify(j);
                } catch (e) { /* Antwort war kein JSON */ }
            } else if (error.name === 'FunctionsFetchError') {
                detail = 'Die Funktion ist nicht erreichbar. Mögliche Ursachen: nicht bereitgestellt, Name stimmt nicht, "Verify JWT" ist noch an oder die Funktion startet nicht.';
            }
            throw new Error(detail);
        }
        if (data && data.sent) {
            setPushInfo('Testnachricht gesendet. Sie sollte gleich erscheinen.', 'ok');
        } else {
            const why = data && data.errors && data.errors.length
                ? data.errors[0]
                : (data && data.subscriptions === 0
                    ? 'Auf dem Server ist kein Abo gespeichert. Schalte die Benachrichtigungen aus und wieder ein.'
                    : 'Unbekannter Grund (siehe Funktions-Logs im Dashboard).');
            setPushInfo(`Nichts gesendet: ${why}`, 'error');
        }
    } catch (e) {
        setPushInfo(`Fehler: ${e.message || e}`, 'error');
    }
}

/* ================= PWA ================= */
let installPrompt = null;
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function imageSize(url) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve([img.naturalWidth, img.naturalHeight]);
        img.onerror = reject;
        img.src = `${url}${url.includes('?') ? '&' : '?'}check=${Date.now()}`;
    });
}

/** Zeigt an, welche Voraussetzung für die Installation fehlt */
async function diagnosePwa() {
    const list = $('install-report');
    const rows = [];
    const ok = (t) => rows.push(`OK: ${t}`);
    const bad = (t) => rows.push(`Fehler: ${t}`);
    list.hidden = false;
    list.replaceChildren();
    const li = document.createElement('li');
    li.textContent = 'Prüfe...';
    list.append(li);

    (window.isSecureContext ? ok : bad)('Sichere Verbindung (https)');

    const link = document.querySelector('link[rel="manifest"]');
    if (!link) {
        bad('In der index.html fehlt <link rel="manifest" href="manifest.json">.');
    } else {
        try {
            const res = await fetch(link.href, { cache: 'no-store' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const m = await res.json();
            ok('manifest.json gefunden und lesbar');
            (m.display === 'standalone' || m.display === 'fullscreen' || m.display === 'minimal-ui' ? ok : bad)(`display = ${m.display || 'nicht gesetzt'}`);
            (m.name || m.short_name ? ok : bad)('Name im Manifest');
            let has192 = false;
            let has512 = false;
            for (const icon of m.icons || []) {
                const url = new URL(icon.src, link.href).href;
                try {
                    const [w, h] = await imageSize(url);
                    ok(`${icon.src} geladen (${w}x${h})`);
                    if (w >= 192 && h >= 192) has192 = true;
                    if (w >= 512 && h >= 512) has512 = true;
                } catch (e) {
                    bad(`${icon.src} lässt sich nicht laden (Datei fehlt oder ist kein Bild)`);
                }
            }
            if (!has192) bad('Kein gültiges Icon mit mindestens 192x192 Pixeln.');
            if (!has512) bad('Kein gültiges Icon mit mindestens 512x512 Pixeln.');
        } catch (e) {
            bad(`manifest.json lässt sich nicht laden (${e.message})`);
        }
    }

    if (!('serviceWorker' in navigator)) {
        bad('Dieser Browser unterstützt keinen Service Worker.');
    } else {
        try {
            const reg = await navigator.serviceWorker.getRegistration();
            if (!reg) bad('Service Worker ist nicht registriert (liegt sw.js neben der index.html?).');
            else if (reg.active) ok('Service Worker aktiv');
            else bad('Service Worker ist registriert, aber noch nicht aktiv. Seite neu laden.');
        } catch (e) {
            bad('Service Worker konnte nicht geprüft werden.');
        }
    }

    (installPrompt ? ok : bad)(installPrompt
        ? 'Der Browser bietet die Installation an'
        : 'Der Browser hat die Installation noch nicht angeboten (nur Chrome und Edge; bei Safari über Teilen, Zum Home-Bildschirm)');

    list.replaceChildren();
    rows.forEach((t) => {
        const item = document.createElement('li');
        item.textContent = t;
        list.append(item);
    });
}

function setupPwa() {
    if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Service Worker fehlgeschlagen', err));
        });
    }
    const DISMISS_KEY = 'vokabeltrainer.installDismissed';
    const bar = $('install-bar');
    const btn = $('install-btn');
    const info = $('install-info');
    let dismissed = false;
    try { dismissed = localStorage.getItem(DISMISS_KEY) === '1'; } catch (e) { /* egal */ }
    if (isStandalone() || dismissed) return;

    info.textContent = isIos()
        ? 'iPhone/iPad: In Safari auf Teilen tippen, dann „Zum Home-Bildschirm“.'
        : 'Wenn kein Button erscheint: Browser-Menü öffnen und „App installieren“ bzw. „Zum Startbildschirm hinzufügen“ wählen.';
    bar.hidden = false;

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        installPrompt = e;
        btn.hidden = false;
        info.textContent = 'Diese App lässt sich auf dem Gerät installieren.';
    });
    window.addEventListener('appinstalled', () => { installPrompt = null; bar.hidden = true; });
    btn.addEventListener('click', async () => {
        if (!installPrompt) return;
        installPrompt.prompt();
        await installPrompt.userChoice.catch(() => {});
        installPrompt = null;
        bar.hidden = true;
    });
    $('install-check').addEventListener('click', diagnosePwa);
    $('install-dismiss').addEventListener('click', () => {
        bar.hidden = true;
        try { localStorage.setItem(DISMISS_KEY, '1'); } catch (e) { /* egal */ }
    });
}

/* ================= Hilfetexte: kleines i mit Popup (Hover, Fokus oder Tippen) ================= */
function setupInfo() {
    const pop = $('info-pop');
    if (!pop) return;
    let current = null;
    let sticky = false;
    const hide = () => {
        pop.hidden = true;
        if (current) { current.setAttribute('aria-expanded', 'false'); current.removeAttribute('aria-describedby'); }
        current = null;
        sticky = false;
    };
    const show = (btn) => {
        if (current && current !== btn) current.setAttribute('aria-expanded', 'false');
        current = btn;
        const host = (btn.closest && btn.closest('dialog')) || document.body;   // in Dialogen im Dialog anzeigen, sonst liegt es dahinter
        if (pop.parentNode !== host) host.append(pop);
        pop.textContent = btn.dataset.info || '';
        pop.hidden = false;
        btn.setAttribute('aria-expanded', 'true');
        btn.setAttribute('aria-describedby', 'info-pop');
        const r = btn.getBoundingClientRect();
        pop.style.maxWidth = `${Math.min(300, window.innerWidth - 24)}px`;
        const w = pop.offsetWidth, h = pop.offsetHeight;
        const left = Math.max(12, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 12));
        let top = r.top - h - 8;
        if (top < 8) top = r.bottom + 8;
        pop.style.left = `${left}px`;
        pop.style.top = `${top}px`;
    };
    const infoBtn = (e) => (e.target && e.target.closest ? e.target.closest('.info-btn') : null);
    document.addEventListener('click', (e) => {
        const b = infoBtn(e);
        if (b) {
            e.preventDefault();
            e.stopPropagation();
            if (current === b && sticky) hide(); else { show(b); sticky = true; }
        } else if (current) hide();
    });
    document.addEventListener('pointerover', (e) => { const b = infoBtn(e); if (b && e.pointerType === 'mouse' && !sticky) show(b); });
    document.addEventListener('pointerout', (e) => { const b = infoBtn(e); if (b && e.pointerType === 'mouse' && !sticky && current === b) hide(); });
    document.addEventListener('focusin', (e) => { const b = infoBtn(e); if (b && !sticky) show(b); });
    document.addEventListener('focusout', () => { if (current && !sticky) hide(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && current) hide(); });
    window.addEventListener('scroll', () => { if (current) hide(); }, true);
}

/** Fehlende französische Lücken-Lösungen mit dem Wörterbuch vorschlagen */
async function fillGapsClick() {
    setStatus('Lade das französische Wörterbuch...');
    const st = await ensureDicts(['fr']);
    if (!st.fr) setStatus('Das französische Wörterbuch konnte nicht geladen werden, die Lösungen kommen nur aus dem Stichwort.', 'error');
    const n = fillGapSuggestions('fr');
    refreshAll();
    setStatus(n ? `${n} Lücken-Lösungen vorgeschlagen (als „Bitte prüfen“ markiert, alle passenden Formen gelten als richtig).` : 'Es gibt keine fehlenden Lücken-Lösungen, die sich vorschlagen lassen.', n ? 'ok' : 'busy');
}

/* ================= Init ================= */
function showError(text) {
    if (!$('main-screen').hidden) setStatus(text, 'error');
    else { const el = $('login-msg'); el.textContent = text; el.hidden = false; }
}

function init() {
    // Fehler sichtbar machen statt still zu scheitern
    window.addEventListener('error', (ev) => showError(`Skriptfehler: ${ev.message}`));
    window.addEventListener('unhandledrejection', (ev) => showError(`Fehler: ${(ev.reason && ev.reason.message) || ev.reason}`));

    // Login
    $('login-form').addEventListener('submit', (e) => { e.preventDefault(); authSubmit('login'); });
    $('register-btn').addEventListener('click', () => authSubmit('register'));
    $('guest-btn').addEventListener('click', () => {
        enterAccount({ name: '', guest: true }).catch((e) => { console.error(e); showError(`Start fehlgeschlagen: ${e.message || e}`); });
    });
    $('logout-btn').addEventListener('click', logout);

    // Sprache & Tabs
    document.querySelectorAll('.lang-btn').forEach((b) => b.addEventListener('click', () => setLang(b.dataset.lang)));
    document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

    // Üben: jede Art von Übung fragt kurz nach Frageart und Übungsmodus
    $('daily-btn').addEventListener('click', () => requestSession('daily'));
    $('trouble-btn').addEventListener('click', () => requestSession('trouble'));
    $('start-btn').addEventListener('click', () => requestSession('free'));
    $('sel-all').addEventListener('click', () => { deselected.clear(); renderLearn(); });
    $('sel-none').addEventListener('click', () => {
        langPool().forEach((v) => deselected.add(groupKey(v)));
        renderLearn();
    });
    $('mode-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const checked = document.querySelector('input[name="qmode"]:checked');
        const q = checked ? checked.value : 'translate';
        const practice = $('mode-practice').checked;
        const kind = pendingKind;
        pendingKind = null;
        $('mode-dialog').close();
        if (kind) launchSession(kind, q, practice);
    });
    $('mode-cancel').addEventListener('click', () => { pendingKind = null; $('mode-dialog').close(); });
    // Karteikarten (Übungsmodus)
    $('flashcard').addEventListener('click', flipOrNext);
    $('card-next').addEventListener('click', flipOrNext);
    $('card-quit').addEventListener('click', () => { afterCards = null; backToMain(); });

    // Prüfungen
    $('exam-new').addEventListener('click', () => openExamDialog(null));
    $('exam-form').addEventListener('submit', (e) => { e.preventDefault(); saveExam(); });
    $('ex-cancel').addEventListener('click', () => $('exam-dialog').close());
    $('pick-form').addEventListener('submit', (e) => { e.preventDefault(); confirmPick(); });
    $('pick-cancel').addEventListener('click', () => $('pick-dialog').close());

    // Kategorien und Auswahl in den Listen
    $('select-btn').addEventListener('click', () => setSelectMode(!selectMode));
    $('sel-cancel').addEventListener('click', () => setSelectMode(false));
    $('sel-move').addEventListener('click', () => openMoveDialog('items'));
    $('sel-exam').addEventListener('click', openPickExam);
    $('sel-delete').addEventListener('click', deleteSelected);
    $('move-form').addEventListener('submit', (e) => { e.preventDefault(); confirmMove(); });
    $('area-btn').addEventListener('click', () => openAreaDialog([]));
    $('sol-btn').addEventListener('click', () => openSolutionDialog([]));
    $('col-add-btn').addEventListener('click', addStaged);
    $('col-run-btn').addEventListener('click', runStaged);
    $('col-clear-btn').addEventListener('click', () => { staged.length = 0; renderStaged(); });
    $('col-kasten-img-btn').addEventListener('click', () => $('col-kasten-img').click());
    $('col-kasten-img').addEventListener('change', async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) await readSolutionImage(f, 'col-kasten', 'col-msg'); });
    $('sol-form').addEventListener('submit', (e) => { e.preventDefault(); confirmSolutions(); });
    $('sol-cancel').addEventListener('click', () => $('sol-dialog').close());
    $('sol-img-btn').addEventListener('click', () => $('sol-img').click());
    $('sol-img').addEventListener('change', async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) await readSolutionImage(f); });
    $('txt-import-btn').addEventListener('click', importTextClick);
    $('txt-file-btn').addEventListener('click', () => $('txt-file').click());
    $('txt-file').addEventListener('change', async (e) => {
        const f = e.target.files[0];
        if (f) { $('txt-input').value = await f.text(); setStatus(`„${f.name}“ geladen. Mit „Text übernehmen“ werden die Vokabeln angelegt.`, 'ok'); }
        e.target.value = '';
    });
    $('pdf-btn').addEventListener('click', () => $('pdf-file').click());
    $('pdf-file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; handlePdfUpload(f); });
    $('area-form').addEventListener('submit', (e) => { e.preventDefault(); confirmArea(); });
    $('area-cancel').addEventListener('click', () => $('area-dialog').close());
    $('mv-cancel').addEventListener('click', () => { moveCtx = null; $('move-dialog').close(); });
    $('mv-existing').addEventListener('change', (e) => {
        if (!e.target.value) return;
        let p = [];
        try { p = JSON.parse(e.target.value); } catch (err) { /* egal */ }
        [0, 1, 2].forEach((i) => setVal(`mv-${i + 1}`, p[i] || ''));
    });
    on('gaps-fill-btn', 'click', fillGapsClick);
    setupInfo();

    // Einstellungen und Erinnerungen
    ['iv-1', 'iv-2', 'iv-3', 'iv-4', 'iv-5', 'iv-6', 'set-wrong', 'set-goal', 'set-time']
        .forEach((id) => on(id, 'change', readSettingsUI));
    on('settings-reset', 'click', () => {
        settings = sanitizeSettings(DEFAULT_SETTINGS);
        syncSettingsUI();
        savePool();
        renderToday();
        ensurePushRow();
    });
    on('push-toggle', 'click', () => ($('push-toggle').dataset.state === 'on' ? disablePush() : enablePush()));
    on('push-test', 'click', sendTestPush);

    // Listen
    let searchTimer = null;
    $('list-search').addEventListener('input', (e) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { listQuery = e.target.value; renderLists(); }, 200);
    });
    on('only-warn', 'change', (e) => { onlyWarn = e.target.checked; renderLists(); });
    $('expand-btn').addEventListener('click', () => document.querySelectorAll('#list-tree details').forEach((d) => { d.open = true; }));
    $('collapse-btn').addEventListener('click', () => document.querySelectorAll('#list-tree details').forEach((d) => { d.open = false; }));
    $('export-btn').addEventListener('click', exportBackup);
    $('import-btn').addEventListener('click', () => $('import-input').click());
    $('import-input').addEventListener('change', (e) => {
        const f = e.target.files[0];
        e.target.value = '';
        if (f) importBackup(f);
    });
    $('clear-btn').addEventListener('click', () => {
        const btn = $('clear-btn');
        if (!clearTimer) {
            btn.textContent = 'Wirklich alles löschen? Nochmal klicken';
            clearTimer = setTimeout(() => { clearTimer = null; updateAddLabels(); }, 4000);
            return;
        }
        clearTimeout(clearTimer);
        clearTimer = null;
        vocabularyPool = vocabularyPool.filter((v) => v.lang !== currentLang);
        areas = areas.filter((a) => a.lang !== currentLang);
        Object.keys(sectionOrder).forEach((k) => { if (k.startsWith(`${currentLang}|`)) delete sectionOrder[k]; });
        rebuildProtected();
        savePool();
        refreshAll();
        setStatus('Liste geleert.', 'ok');
    });

    // Hinzufügen: Upload, Kamera, manuell
    const fileInput = $('file-input');
    const zone = $('upload-zone');
    fileInput.addEventListener('change', () => {
        const files = [...fileInput.files];
        fileInput.value = '';
        handleBatchUpload(files);
    });
    zone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
    });
    zone.addEventListener('dragover', (e) => e.preventDefault());
    zone.addEventListener('drop', (e) => { e.preventDefault(); handleBatchUpload(e.dataTransfer.files); });
    $('camera-btn').addEventListener('click', openCamera);
    $('cam-input').addEventListener('change', (e) => {
        const files = [...e.target.files];
        e.target.value = '';
        handleBatchUpload(files);
    });
    $('cam-shot').addEventListener('click', takeShot);
    $('cam-done').addEventListener('click', () => {
        const shots = camShots;
        camShots = [];
        $('camera-dialog').close();
        if (shots.length) handleBatchUpload(shots);
    });
    $('cam-cancel').addEventListener('click', () => { camShots = []; $('camera-dialog').close(); });
    $('camera-dialog').addEventListener('close', stopCamera);

    $('manual-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const term = $('m-term').value.trim();
        const de = $('m-de').value.trim();
        const sentence = normGapMarks($('m-sent').value.trim());
        if (!term || !de) return;
        const cnt = countGaps(sentence);
        const ans = $('m-gaps').value.split(';').map((s) => s.trim());
        const item = makeItem({
            term, de, sentence,
            gaps: Array.from({ length: cnt }, (_, i) => ({ n: null, a: ans[i] || '' })),
            path: readPathFields().filter(Boolean)
        }, currentLang);
        if (!item) return;
        if (vocabularyPool.some((v) => sameVocab(v, item))) { setStatus('Diese Vokabel gibt es schon.', 'busy'); return; }
        vocabularyPool.push(item);
        addConfirmed(`${term} ${de} ${sentence}`);
        rebuildProtected();
        savePool();
        refreshAll();
        $('manual-form').reset();
        $('m-term').focus();
        setStatus(`„${term}“ hinzugefügt.`, 'ok');
    });

    // Trainer
    $('action-btn').addEventListener('click', checkAnswer);
    $('user-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); checkAnswer(); }
    });
    $('quit-btn').addEventListener('click', backToMain);
    $('restart-btn').addEventListener('click', restartSession);
    $('back-btn').addEventListener('click', backToMain);

    // Beim Zurückkehren in den Tab Änderungen anderer Geräte holen, beim Verlassen speichern
    document.addEventListener('visibilitychange', () => {
        if (!account || account.guest) return;
        if (document.hidden) {
            if (syncMeta.dirty) { clearTimeout(saveTimer); pushToCloud(); }
        } else if (!syncMeta.dirty && !saving && !isScanning && !$('main-screen').hidden) {
            syncOnLogin();
        }
    });

    // Sitzung wiederherstellen
    showScreen('login');
    if (sessionStorage.getItem(SESSION_KEY) === 'guest') {
        enterAccount({ name: '', guest: true }).catch((e) => showError(`Start fehlgeschlagen: ${e.message || e}`));
        return;
    }
    if (sb) {
        sb.auth.getSession().then(({ data }) => {
            const u = data && data.session && data.session.user;
            if (u) return enterAccount({ id: u.id, name: (u.email || '').split('@')[0], guest: false });
        }).catch((e) => console.warn('Sitzung konnte nicht wiederhergestellt werden', e));
    }
}

setupPwa();
init();
