'use strict';

/* js/ocr.js: Bildaufbereitung (Doppelseiten, Kopfzeilen, Flaggen, Kontrast, Schräglage), Upload, Tesseract-Ablauf, Kamera.
   Ladereihenfolge in index.html: core, sync, dict, ocr, parser, learn, lists, app (alles teilt einen gemeinsamen globalen Namensraum). */

/* ================= Bilder vorbereiten ================= */
const lumOf = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

function showPreviews(files) {
    previewUrls.forEach((u) => URL.revokeObjectURL(u));
    previewUrls = [];
    const box = $('preview-box');
    box.replaceChildren();
    files.forEach((f) => {
        const url = URL.createObjectURL(f);
        previewUrls.push(url);
        const img = new Image();
        img.src = url;
        img.alt = '';
        img.className = 'preview-img';
        box.append(img);
    });
}

function canvasFromBitmap(bmp, sx, sy, sw, sh, targetW) {
    const scale = Math.min(4, Math.max(0.3, targetW / sw));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(sw * scale));
    c.height = Math.max(1, Math.round(sh * scale));
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, c.width, c.height);
    return c;
}

/** Doppelseite: Spalte mit der geringsten "Tinte" nahe der Mitte (Anteil 0..1) */
function findSplitX(bmp) {
    const c = canvasFromBitmap(bmp, 0, 0, bmp.width, bmp.height, 800);
    const W = c.width, H = c.height;
    const { data } = c.getContext('2d').getImageData(0, 0, W, H);
    const hist = new Uint32Array(256);
    for (let i = 0; i < data.length; i += 16) hist[Math.round(lumOf(data[i], data[i + 1], data[i + 2]))]++;
    let bg = 0;
    for (let v = 1; v < 256; v++) if (hist[v] > hist[bg]) bg = v;
    const ink = new Float32Array(W);
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const o = (y * W + x) * 4;
            if (lumOf(data[o], data[o + 1], data[o + 2]) < bg - 60) ink[x]++;
        }
    }
    let bestX = Math.round(W / 2);
    let bestV = Infinity;
    for (let x = Math.round(W * 0.44); x <= Math.round(W * 0.56); x++) {
        const v = ink[x] + Math.abs(x - W / 2) * 0.02;
        if (v < bestV) { bestV = v; bestX = x; }
    }
    return bestX / W;
}

/** Blauer Seitenkopf (weißer Text auf blauem Balken): Balken finden, separat lesbar machen, danach übermalen */
function extractHeader(canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const w = canvas.width, h = canvas.height;
    const rows = Math.round(h * 0.18);
    const d = ctx.getImageData(0, 0, w, rows).data;
    const runs = [];
    let run = null;
    for (let y = 0; y < rows; y++) {
        let c = 0;
        for (let x = 0, o = y * w * 4; x < w; x += 2, o += 8) {
            const r = d[o], g = d[o + 1], b = d[o + 2];
            if (b > 110 && b - r > 70 && lumOf(r, g, b) < 150) c++;
        }
        if (c > (w / 2) * 0.5) {
            if (!run) run = { y0: y, y1: y }; else run.y1 = y;
        } else if (run) { runs.push(run); run = null; }
    }
    if (run) runs.push(run);
    const band = runs.filter((r) => r.y1 - r.y0 >= h * 0.012).sort((a, b) => a.y0 - b.y0)[0];
    if (!band) return null;

    const y0 = band.y0 + 2;
    const hh = Math.max(1, band.y1 - band.y0 - 3);
    const img = ctx.getImageData(0, y0, w, hh);
    const px = img.data;
    for (let o = 0; o < px.length; o += 4) {
        const v = lumOf(px[o], px[o + 1], px[o + 2]) > 170 ? 0 : 255;   // heller Text wird schwarz
        px[o] = px[o + 1] = px[o + 2] = v;
        px[o + 3] = 255;
    }
    const hc = document.createElement('canvas');
    hc.width = w;
    hc.height = hh + 40;
    const hctx = hc.getContext('2d');
    hctx.fillStyle = '#fff';
    hctx.fillRect(0, 0, hc.width, hc.height);
    hctx.putImageData(img, 0, 20);

    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, band.y1 + 3);      // Balken im Seitenbild entfernen
    return hc;
}

/** Grüne Kästen (grüner Rahmen oben + unten) finden und weiß übermalen */
function maskGreenBoxes(ctx, w, h) {
    const d = ctx.getImageData(0, 0, w, h).data;
    const onRow = new Array(h).fill(false);
    for (let y = 0; y < h; y++) {
        let c = 0;
        let o = y * w * 4;
        for (let x = 0; x < w; x++, o += 4) {
            const r = d[o], g = d[o + 1], b = d[o + 2];
            if (g > 120 && g - r > 35 && g - b > 45) c++;
        }
        onRow[y] = c > w * 0.45;
    }
    const lines = [];
    const gap = Math.max(3, Math.round(h * 0.002));
    for (let y = 0; y < h; y++) {
        if (!onRow[y]) continue;
        const last = lines[lines.length - 1];
        if (last && y - last.y1 <= gap) last.y1 = y;
        else lines.push({ y0: y, y1: y });
    }
    let boxes = 0;
    const margin = Math.round(w * 0.012);
    ctx.fillStyle = '#ffffff';
    for (let i = 0; i + 1 < lines.length; i += 2) {
        const y0 = Math.max(0, lines[i].y0 - margin);
        const y1 = Math.min(h - 1, lines[i + 1].y1 + 2);
        if (y1 - y0 < 40 || y1 - y0 > h * 0.7) continue;
        ctx.fillRect(0, y0, w, y1 - y0 + 1);
        boxes++;
    }
    return boxes;
}

/** Hintergrund auf Weiß ziehen, Kontrast erhöhen (farbiger Buchhintergrund, feine Tabellenlinien verschwinden) */
function normalizeCanvas(canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = img.data;
    const hist = new Uint32Array(256);
    for (let o = 0; o < d.length; o += 16) hist[Math.round(lumOf(d[o], d[o + 1], d[o + 2]))]++;
    let bg = 0;
    for (let v = 1; v < 256; v++) if (hist[v] > hist[bg]) bg = v;
    const gain = 255 / Math.max(bg, 120);
    const lo = 90, hi = 200;
    for (let o = 0; o < d.length; o += 4) {
        let v = lumOf(d[o], d[o + 1], d[o + 2]) * gain;
        v = ((v - lo) * 255) / (hi - lo);
        v = v < 0 ? 0 : v > 255 ? 255 : v;
        d[o] = d[o + 1] = d[o + 2] = v;
        d[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
}

/** Für Fotos mit Schatten oder ungleichmäßigem Licht: jeden Bereich auf seinen eigenen Hintergrund beziehen */
/** Karte des Papier-Hintergrunds (hellster Wert der Umgebung, Text ist dunkler als das Papier) */
function bgMap(canvas) {
    const w = canvas.width, h = canvas.height;
    const tw = Math.max(8, Math.round(w / 24)), th = Math.max(8, Math.round(h / 24));
    const small = document.createElement('canvas');
    small.width = tw;
    small.height = th;
    const sctx = small.getContext('2d', { willReadFrequently: true });
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(canvas, 0, 0, tw, th);
    const sd = sctx.getImageData(0, 0, tw, th).data;
    const lum = new Float32Array(tw * th);
    for (let i = 0; i < lum.length; i++) lum[i] = lumOf(sd[i * 4], sd[i * 4 + 1], sd[i * 4 + 2]);
    const R = 3;
    const bgS = new Float32Array(tw * th);
    for (let y = 0; y < th; y++) {
        for (let x = 0; x < tw; x++) {
            let m = 0;
            for (let yy = Math.max(0, y - R); yy <= Math.min(th - 1, y + R); yy++) {
                for (let xx = Math.max(0, x - R); xx <= Math.min(tw - 1, x + R); xx++) {
                    const v = lum[yy * tw + xx];
                    if (v > m) m = v;
                }
            }
            bgS[y * tw + x] = m;
        }
    }
    return { bgS, tw, th, small, sctx };
}
/** Ungleichmäßiges Licht (Schatten, Verlauf): Format spielt keine Rolle, es wird das Bild selbst gemessen */
function isUneven(canvas) {
    const { bgS } = bgMap(canvas);
    const vals = Array.from(bgS).sort((a, b) => a - b);
    const lo = vals[Math.floor(vals.length * 0.05)];
    const hi = vals[Math.floor(vals.length * 0.95)];
    return hi - lo > 32;
}
/** Jeden Bereich auf seinen eigenen Hintergrund beziehen */
function normalizeLocal(canvas) {
    const w = canvas.width, h = canvas.height;
    const { bgS, tw, th, small, sctx } = bgMap(canvas);
    const bgImg = sctx.createImageData(tw, th);
    for (let i = 0; i < bgS.length; i++) {
        bgImg.data[i * 4] = bgImg.data[i * 4 + 1] = bgImg.data[i * 4 + 2] = bgS[i];
        bgImg.data[i * 4 + 3] = 255;
    }
    sctx.putImageData(bgImg, 0, 0);
    const big = document.createElement('canvas');
    big.width = w;
    big.height = h;
    const bctx = big.getContext('2d', { willReadFrequently: true });
    bctx.imageSmoothingEnabled = true;
    bctx.imageSmoothingQuality = 'high';
    bctx.drawImage(small, 0, 0, w, h);
    const bd = bctx.getImageData(0, 0, w, h).data;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const src = ctx.getImageData(0, 0, w, h);
    const d = src.data;
    const lo = 90, hi = 200;
    for (let o = 0; o < d.length; o += 4) {
        const bgv = Math.max(60, bd[o]);
        let v = (lumOf(d[o], d[o + 1], d[o + 2]) / bgv) * 255;
        v = ((v - lo) * 255) / (hi - lo);
        v = v < 0 ? 0 : v > 255 ? 255 : v;
        d[o] = d[o + 1] = d[o + 2] = v;
        d[o + 3] = 255;
    }
    ctx.putImageData(src, 0, 0);
}

/** UK-Flaggen (französische Seiten) finden: kleine Fenster mit viel Marineblau und etwas Rot. Gibt Rechtecke {x, y, w, h} zurück */
function findFlags(d, w, h, refW = w) {
    const W1 = w + 1;
    const red = new Uint32Array(W1 * (h + 1));
    const navy = new Uint32Array(W1 * (h + 1));
    for (let y = 0; y < h; y++) {
        let rr = 0, nn = 0;
        for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 4;
            const r = d[o], g = d[o + 1], b = d[o + 2];
            if (r > 150 && g < 90 && b < 100 && r - g > 80) rr++;
            else if (b > 70 && b < 175 && r < 60 && g < 85 && b - r > 50) nn++;
            const i = (y + 1) * W1 + (x + 1);
            red[i] = red[i - W1] + rr;
            navy[i] = navy[i - W1] + nn;
        }
    }
    const fw = Math.max(16, Math.round(refW * 0.03));        // Flaggenbreite relativ zur Seitenbreite
    const fh = Math.max(10, Math.round(fw * 0.6));
    const step = Math.max(2, Math.floor(fh / 3));
    const area = fw * fh;
    const sum = (arr, x, y) => arr[(y + fh) * W1 + (x + fw)] - arr[y * W1 + (x + fw)] - arr[(y + fh) * W1 + x] + arr[y * W1 + x];
    const rects = [];
    for (let y = 0; y + fh <= h; y += step) {
        for (let x = 0; x + fw <= w; x += step) {
            if (sum(navy, x, y) < area * 0.22 || sum(red, x, y) < area * 0.05) continue;
            const hit = { x, y, w: fw, h: fh };
            const near = rects.find((r) => hit.x < r.x + r.w + fw / 2 && hit.x + hit.w > r.x - fw / 2 && hit.y < r.y + r.h + fh / 2 && hit.y + hit.h > r.y - fh / 2);
            if (near) {
                const x0 = Math.min(near.x, hit.x), y0 = Math.min(near.y, hit.y);
                const x1 = Math.max(near.x + near.w, hit.x + hit.w), y1 = Math.max(near.y + near.h, hit.y + hit.h);
                near.x = x0; near.y = y0; near.w = x1 - x0; near.h = y1 - y0;
            } else rects.push(hit);
        }
    }
    return rects;
}
/** Flagge und das daneben stehende englische Wort übermalen */
function maskFlags(ctx, w, h) {
    const rw = Math.round(w * 0.45);                           // Flaggen stehen links neben den Stichwörtern
    const d = ctx.getImageData(0, 0, rw, h).data;
    const flags = findFlags(d, rw, h, w);
    ctx.fillStyle = '#ffffff';
    flags.forEach((f) => {
        const x0 = Math.max(0, f.x - 4);
        const y0 = Math.max(0, f.y - Math.round(f.h * 0.3));
        const x1 = Math.min(w, f.x + f.w + Math.round(f.w * 6.5));
        const y1 = Math.min(h, f.y + Math.round(f.h * 1.3));
        ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    });
    return flags.length;
}

/** Bild laden; Formate, die createImageBitmap nicht kennt, werden über ein Bildelement geladen und intern in ein Canvas umgewandelt */
async function loadBitmap(file) {
    try {
        return await createImageBitmap(file);
    } catch (e) { /* weiter mit Bildelement */ }
    const url = URL.createObjectURL(file);
    try {
        const img = await new Promise((resolve, reject) => {
            const i = new Image();
            i.onload = () => resolve(i);
            i.onerror = () => reject(new Error('Dieses Bildformat wird vom Browser nicht unterstützt. Bitte als PNG oder JPEG speichern.'));
            i.src = url;
        });
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        c.getContext('2d').drawImage(img, 0, 0);
        return await createImageBitmap(c);
    } finally {
        URL.revokeObjectURL(url);
    }
}

/** Leichtes Nachschärfen nach dem Hochskalieren (macht Buchstabenkanten klarer) */
function sharpenCanvas(canvas, amount) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const w = canvas.width, h = canvas.height;
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const g = new Uint8ClampedArray(w * h);
    for (let i = 0, o = 0; i < g.length; i++, o += 4) g[i] = d[o];
    for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
            const i = y * w + x;
            const avg = (g[i - 1] + g[i + 1] + g[i - w] + g[i + w]) / 4;
            const v = g[i] + amount * (g[i] - avg);
            const o = i * 4;
            d[o] = d[o + 1] = d[o + 2] = v < 0 ? 0 : v > 255 ? 255 : v;
        }
    }
    ctx.putImageData(img, 0, 0);
}

/** Schräglage eines Fotos schätzen (Grad, 0 = gerade): Textzeilen sind gerade, wenn die Zeilenprofile am schärfsten sind */
function estimateSkew(canvas) {
    const scale = Math.min(1, 700 / canvas.width);
    const w = Math.max(8, Math.round(canvas.width * scale));
    const h = Math.max(8, Math.round(canvas.height * scale));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const cx = c.getContext('2d', { willReadFrequently: true });
    cx.drawImage(canvas, 0, 0, w, h);
    const d = cx.getImageData(0, 0, w, h).data;
    const hist = new Uint32Array(256);
    for (let o = 0; o < d.length; o += 16) hist[Math.round(lumOf(d[o], d[o + 1], d[o + 2]))]++;
    let bg = 0;
    for (let v = 1; v < 256; v++) if (hist[v] > hist[bg]) bg = v;
    const pts = [];
    const step = Math.max(1, Math.floor((w * h) / 90000));
    for (let i = 0; i < w * h; i += step) {
        const o = i * 4;
        if (lumOf(d[o], d[o + 1], d[o + 2]) < bg - 70) pts.push(i % w, Math.floor(i / w));
    }
    if (pts.length < 400) return 0;
    const score = (deg) => {
        const t = (deg * Math.PI) / 180;
        const s = Math.sin(t), co = Math.cos(t);
        const bins = new Float32Array(h + w + 2);
        for (let k = 0; k < pts.length; k += 2) bins[Math.round(pts[k + 1] * co - pts[k] * s + w)]++;
        let ss = 0;
        for (let b = 0; b < bins.length; b++) ss += bins[b] * bins[b];
        return ss;
    };
    const base = score(0);
    let best = 0;
    let bestS = base;
    for (let a = -4; a <= 4.001; a += 0.5) { const s2 = score(a); if (s2 > bestS) { bestS = s2; best = a; } }
    const center = best;
    for (let a = center - 0.4; a <= center + 0.41; a += 0.1) { const s2 = score(a); if (s2 > bestS) { bestS = s2; best = a; } }
    return Math.abs(best) >= 0.4 && bestS > base * 1.03 ? best : 0;
}
function rotateCanvas(canvas, deg) {
    const out = document.createElement('canvas');
    out.width = canvas.width;
    out.height = canvas.height;
    const ctx = out.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate((-deg * Math.PI) / 180);
    ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    return out;
}

/** Ein Bild ergibt 1 oder 2 Seiten (Doppelseiten werden geteilt) */
/** Ein Bild ergibt 1 oder 2 Seiten (Doppelseiten werden geteilt). Alle Formate (PNG, JPEG, WebP ...) werden gleich behandelt. */
async function preparePages(file, lang) {
    const bmp = await loadBitmap(file);
    try {
        const splitEl = $('autosplit');
        const allowSplit = !splitEl || splitEl.checked;
        let rects = [[0, bmp.width]];
        if (allowSplit && bmp.width / bmp.height > 1.25) {
            const sx = Math.round(findSplitX(bmp) * bmp.width);
            rects = [[0, sx], [sx, bmp.width - sx]];
        }
        const pages = [];
        let boxes = 0;
        let flags = 0;
        for (const [x, w] of rects) {
            let canvas = canvasFromBitmap(bmp, x, 0, w, bmp.height, 2200);
            const skew = estimateSkew(canvas);
            if (skew) canvas = rotateCanvas(canvas, skew);
            const header = extractHeader(canvas);
            const cctx = canvas.getContext('2d', { willReadFrequently: true });
            boxes += maskGreenBoxes(cctx, canvas.width, canvas.height);
            if (lang === 'fr') flags += maskFlags(cctx, canvas.width, canvas.height);
            if (isUneven(canvas)) normalizeLocal(canvas); else normalizeCanvas(canvas);
            sharpenCanvas(canvas, 0.55);
            pages.push({ canvas, header });
        }
        return { pages, boxes, flags };
    } finally {
        bmp.close();
    }
}

/* ================= Upload & OCR ================= */
function readPathFields() { return [1, 2, 3].map((i) => $(`path-${i}`).value.trim()); }
const deuPassOn = () => { const el = $('deu-pass'); return !el || el.checked; };
function makeContext() {
    const l = readPathFields();
    return { l, manual: l.some(Boolean), auto: $('autodetect').checked, seen: new Set() };
}

async function handleBatchUpload(files, opts = {}) {
    files = [...files].filter((f) => (f.type || '').startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|heic|heif|tiff?)$/i.test(f.name || ''));
    if (!files.length || isScanning) return;
    if (typeof Tesseract === 'undefined') {
        setStatus('Fehler: Texterkennung konnte nicht geladen werden (Internet prüfen).', 'error');
        return;
    }

    isScanning = true;
    showPreviews(files);
    const lang = currentLang;
    const L = LANGS[lang];
    let dictState = {};
    if (autofixOn()) {
        setStatus('Lade Wörterbücher (einmalig, einige MB)...');
        dictState = await ensureDicts(L.dict);
    }
    setStatus('Initialisiere Texterkennung (beim ersten Mal ein größerer Download)...');

    const ctx = makeContext();
    if (opts.path) { ctx.l = [0, 1, 2].map((k) => opts.path[k] || ''); ctx.manual = opts.path.length > 0; }
    const pageWords = [];
    let step = '';
    let failed = 0, added = 0, solved = 0, boxes = 0, flags = 0, suggested = 0, italics = 0;
    let worker;
    let deuWorker = null;
    const getDeuWorker = async () => {
        if (!deuWorker) {
            deuWorker = await Tesseract.createWorker('deu', 1, { logger: () => {} });
            try { await deuWorker.setParameters({ preserve_interword_spaces: '1', user_defined_dpi: '300' }); } catch (e) { /* optional */ }
        }
        return deuWorker;
    };
    try {
        worker = await Tesseract.createWorker(L.ocr, 1, {
            logger: (m) => {
                if (m.status === 'recognizing text') setStatus(`${step}: ${Math.round(m.progress * 100)} %`);
            }
        });
        try { await worker.setParameters({ preserve_interword_spaces: '1', user_defined_dpi: '300' }); } catch (e) { /* optional */ }
        for (let i = 0; i < files.length; i++) {
            step = `Bild ${i + 1}/${files.length}`;
            setStatus(`Bereite ${step} vor...`);
            try {
                const prep = await preparePages(files[i], lang);
                boxes += prep.boxes;
                flags += prep.flags;
                for (let p = 0; p < prep.pages.length; p++) {
                    const page = prep.pages[p];
                    step = `Bild ${i + 1}/${files.length}${prep.pages.length > 1 ? `, Seite ${p + 1}/${prep.pages.length}` : ''}`;
                    const { data } = await worker.recognize(page.canvas);
                    let headerText = '';
                    if (page.header) {
                        try { headerText = (await worker.recognize(page.header)).data.text || ''; } catch (e) { /* ohne Seitenkopf weiter */ }
                    }
                    let words = data.words || [];
                    if (deuPassOn()) {      // deutsche Spalte noch einmal nur mit dem deutschen Modell lesen (Umlaute, ß)
                        try {
                            setStatus(`${step}: deutsche Spalte...`);
                            words = await mergeColumnPass(words, page.canvas.width, async (x0, w) => {
                                const pad = 12;
                                const cw = Math.round(w);
                                const c = document.createElement('canvas');
                                c.width = cw + pad * 2;
                                c.height = page.canvas.height;
                                const g = c.getContext('2d');
                                g.fillStyle = '#ffffff';
                                g.fillRect(0, 0, c.width, c.height);
                                g.drawImage(page.canvas, Math.round(x0), 0, cw, page.canvas.height, pad, 0, cw, page.canvas.height);
                                const dw = await getDeuWorker();
                                const out = await dw.recognize(c);
                                return (out.data.words || []).map((wd) => ({ ...wd, bbox: { x0: wd.bbox.x0 - pad, x1: wd.bbox.x1 - pad, y0: wd.bbox.y0, y1: wd.bbox.y1 } }));
                            });
                        } catch (err) { console.warn('Deutsch-Durchgang übersprungen:', err); }
                    }
                    try { italics += markItalicWords(words, page.canvas, secondColumnRange(words, page.canvas.width)); } catch (err) { console.warn('Kursiv-Erkennung übersprungen:', err); }
                    if (opts.text) { pageWords.push({ words, width: page.canvas.width }); continue; }     // Text liefert die Wörter, das Bild die Spalten
                    const res = parsePage(words, page.canvas.width, headerText, ctx, lang, page.canvas.height);
                    added += addEntries(res.entries, lang);
                    solved += applySolutions(res.solutions, lang);
                }
            } catch (err) {
                failed++;
                console.error(`Fehler bei Bild ${i + 1}:`, err);
            }
        }
    } catch (err) {
        console.error(err);
        setStatus('Fehler: Die Texterkennung konnte nicht gestartet werden.', 'error');
        isScanning = false;
        return;
    } finally {
        if (worker) await worker.terminate();
        if (deuWorker) { try { await deuWorker.terminate(); } catch (e) { /* egal */ } }
    }

    if (opts.text) {
        const entries = parseFlowText(opts.text, lang, ctx.l.filter(Boolean), pageWords);
        added += addEntries(entries, lang);
        entries.forEach((e) => ctx.seen.add(e.path.join(' › ') || 'Ohne Bereich'));
    }
    if (lang === 'fr' && autofixOn()) suggested = fillGapSuggestions('fr');
    isScanning = false;
    refreshAll();
    const dictNote = (autofixOn() && L.dict.some((l) => !dictState[l]) ? ' Wörterbuch nicht vollständig geladen, Korrektur eingeschränkt.' : '')
        + (autofixOn() && !hunDisabled() && L.dict.some((l) => !hun[l]) ? ' Erweitertes Wörterbuch (Hunspell) nicht verfügbar, es gelten die einfachen Wortlisten.' : '');
    const warnN = vocabularyPool.filter((v) => v.lang === lang && v.warn && v.warn.length).length;
    if (added) {
        const areas = [...ctx.seen].slice(0, 6).join(', ') || 'keine erkannt';
        setStatus(`${added} neue Vokabeln erkannt${solved ? `, ${solved} Lücken-Lösungen zugeordnet` : ''}${boxes ? `, ${boxes} Kasten entfernt` : ''}${flags ? `, ${flags} Flaggen entfernt` : ''}${italics ? `, ${italics} kursive Wörter zum Prüfen markiert` : ''}${suggested ? `, ${suggested} Lücken-Lösungen vorgeschlagen` : ''}${failed ? `, ${failed} Bild(er) fehlgeschlagen` : ''}. Bereiche: ${areas}.${dictNote}${warnN ? ` ${warnN} Einträge sind als „Bitte prüfen“ markiert (unter „Listen“ filterbar).` : ''}`, 'ok');
    } else {
        setStatus(`Keine neuen Vokabeln erkannt${failed ? ` (${failed} Bild(er) fehlgeschlagen)` : ''}. Prüfe, ob die richtige Sprache oben gewählt ist, und nutze gut lesbare Seiten mit 3 Spalten.`, 'error');
    }
    return { added, solved, paths: [...ctx.seen] };
}

/* ================= Kursive Wörter erkennen (Neigung der senkrechten Striche) ================= */
/** Neigung eines Wortbildes: 0 = aufrecht, etwa -0,2 = kursiv (Grauwerte 0 bis 255, Zeile für Zeile) */
function slantOf(gray, w, h) {
    let mn = 255;
    let mx = 0;
    for (let i = 0; i < gray.length; i++) { if (gray[i] < mn) mn = gray[i]; if (gray[i] > mx) mx = gray[i]; }
    if (mx - mn < 60) return 0;
    const thr = (mn + mx) / 2;
    let best = -1;
    let bs = 0;
    for (let k = -18; k <= 7; k++) {
        const s = k * 0.025;
        const cols = new Float64Array(w + 2 * h + 2);
        for (let y = 0; y < h; y++) {
            const off = Math.round(s * (h / 2 - y)) + h;
            for (let x = 0; x < w; x++) if (gray[y * w + x] < thr) cols[off + x] += 1;
        }
        let sc = 0;
        for (let i = 0; i < cols.length; i++) sc += cols[i] * cols[i];
        if (sc > best) { best = sc; bs = s; }
    }
    return bs;
}
const isItalicSlant = (s) => s <= -0.125;
/** Kursiv gedruckte Wörter der deutschen Spalte als unsicher markieren (zum Prüfen). Ist fast die ganze Spalte kursiv, ist das nur der Stil. */
function markItalicWords(words, canvas, range) {
    if (!range) return 0;
    const g = canvas.getContext('2d');
    const cand = words.filter((w) => w.text && w.bbox.x0 >= range.x0 && w.bbox.x0 < range.x1 && (w.text.match(/\p{L}/gu) || []).length >= 5);
    const res = cand.map((w) => {
        const x = Math.max(0, Math.floor(w.bbox.x0));
        const y = Math.max(0, Math.floor(w.bbox.y0));
        const ww = Math.min(canvas.width - x, Math.ceil(w.bbox.x1 - w.bbox.x0));
        const hh = Math.min(canvas.height - y, Math.ceil(w.bbox.y1 - w.bbox.y0));
        if (ww < 12 || hh < 8) return [w, false];
        const d = g.getImageData(x, y, ww, hh).data;
        const gray = new Uint8Array(ww * hh);
        for (let i = 0; i < gray.length; i++) gray[i] = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
        return [w, isItalicSlant(slantOf(gray, ww, hh))];
    });
    const it = res.filter((r) => r[1]);
    if (!res.length || it.length > res.length * 0.6) return 0;
    it.forEach(([w]) => { w.confidence = Math.min(w.confidence == null ? 100 : w.confidence, 45); w.ital = true; });
    return it.length;
}

/** Bild eines Lösungskastens lesen und den Text ins Feld der Eingabe schreiben (zum Prüfen) */
async function readSolutionImage(file, textId = 'sol-text', msgId = 'sol-msg') {
    const msg = (t, ok) => { const el = $(msgId); el.textContent = t; el.style.color = ok ? '#2c6e2f' : '#c0392b'; el.hidden = !t; };
    if (typeof Tesseract === 'undefined') { msg('Die Texterkennung ist nicht geladen (Internet nötig).'); return; }
    msg('Lese den Kasten...', true);
    let worker;
    try {
        const bmp = await createImageBitmap(file);
        const canvas = canvasFromBitmap(bmp, 0, 0, bmp.width, bmp.height, 1800);
        worker = await Tesseract.createWorker(LANGS[currentLang].ocr, 1, { logger: () => {} });
        try { await worker.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' }); } catch (e) { /* optional */ }
        const { data } = await worker.recognize(canvas);
        const text = (data.text || '').replace(/[|¦]/g, ' ').trim();
        $(textId).value = text;
        const n = Object.keys(parseSolutionText(text)).length;
        msg(n ? `${n} Lösungen gelesen. Bitte kurz prüfen, dann „Zuordnen“ drücken.` : 'Keine Lösungen erkannt. Bitte den Text im Feld von Hand ergänzen.', !!n);
    } catch (err) {
        console.error(err);
        msg('Das Bild konnte nicht gelesen werden.');
    } finally {
        if (worker) { try { await worker.terminate(); } catch (e) { /* egal */ } }
    }
}

/* ================= Import ohne Foto: Text, Tabelle (CSV/Excel/Quizlet) und PDF mit Textebene ================= */
/* ================= Seiten sammeln: Foto, Text und Lösungskasten, erst am Ende gemeinsam einlesen ================= */
const staged = [];
let stagedRunning = false;
function renderStaged() {
    const ul = $('col-list');
    ul.textContent = '';
    staged.forEach((sp, k) => {
        const li = document.createElement('li');
        const parts = [];
        if (sp.files.length) parts.push(`${sp.files.length} Foto${sp.files.length > 1 ? 's' : ''}`);
        if (sp.text) parts.push(`Text (${sp.text.split(/\s+/).length} Wörter)`);
        if (sp.kasten) parts.push('Lösungskasten');
        li.append(`${k + 1}. ${parts.join(' + ')} · ${sp.path.join(' › ') || 'Bereich automatisch'} `);
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'mini secondary';
        rm.textContent = 'Entfernen';
        rm.setAttribute('aria-label', `Seite ${k + 1} entfernen`);
        rm.addEventListener('click', () => { staged.splice(k, 1); renderStaged(); });
        li.append(rm);
        ul.append(li);
    });
    $('col-run-btn').hidden = !staged.length;
    $('col-clear-btn').hidden = !staged.length;
}
function addStaged() {
    const files = [...$('col-img').files].filter((f) => (f.type || '').startsWith('image/'));
    const text = $('col-text').value.trim();
    const kasten = $('col-kasten').value.trim();
    if (!files.length && !text && !kasten) { setStatus('Bitte ein Foto, Text oder einen Lösungskasten angeben.', 'error'); return; }
    staged.push({ files, text, kasten, path: readPathFields().filter(Boolean) });
    $('col-img').value = '';
    $('col-text').value = '';
    $('col-kasten').value = '';
    renderStaged();
    setStatus(`Seite ${staged.length} zur Liste hinzugefügt. Weitere Seiten hinzufügen oder „Alle Seiten einlesen“ drücken.`, 'ok');
}
function applyKastenText(text, keys) {
    const map = parseSolutionText(text);
    if (!Object.keys(map).length) return 0;
    return keys.reduce((n, key) => n + applySolutions([{ key, map }], currentLang), 0);
}
async function runStaged() {
    if (!staged.length || stagedRunning || isScanning) return;
    stagedRunning = true;
    let added = 0, solved = 0;
    try {
        for (let k = 0; k < staged.length; k++) {
            const sp = staged[k];
            setStatus(`Seite ${k + 1} von ${staged.length} wird eingelesen...`);
            let paths = sp.path.length ? [sp.path.join(' › ')] : [];
            if (sp.files.length) {
                const res = (await handleBatchUpload(sp.files, { text: sp.text, path: sp.path })) || {};
                added += res.added || 0;
                solved += res.solved || 0;
                if (!paths.length) paths = res.paths || [];
            } else if (sp.text) {
                const res = await importTextCore(sp.text, sp.path);
                added += res.added;
                if (!paths.length) paths = res.paths;
            }
            if (sp.kasten) solved += applyKastenText(sp.kasten, paths);
        }
        staged.length = 0;
        renderStaged();
        refreshAll();
        setStatus(`Alle Seiten eingelesen: ${added} neue Vokabeln${solved ? `, ${solved} Lücken-Lösungen zugeordnet` : ''}.`, added || solved ? 'ok' : 'error');
    } finally {
        stagedRunning = false;
    }
}

/** Text in Vokabeln umwandeln. Pro Zeile: Stichwort, Deutsch, optional Satz, optional Bereich.
    Trenner: Tab (Quizlet, Excel), Semikolon (CSV) oder " - " bzw. " = ". Zeilen mit # setzen den Bereich ("# Unité 1 > Volet 2"). */
function parseTextVocab(text, lang, basePath) {
    const lines = String(text).replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
    const body = lines.filter((l) => !l.startsWith('#'));
    const many = (re) => body.length && body.filter((l) => re.test(l)).length >= body.length * 0.6;
    const SEP = body.some((l) => l.includes('\t')) ? '\t' : many(/;/) ? ';' : many(/\s[–—-]\s/) ? /\s[–—-]\s/ : many(/\s=\s/) ? /\s=\s/ : null;
    if (!SEP) return (String(text).match(/\[[^\]\n]{2,}\]/g) || []).length >= 2 ? parseFlowText(text, lang, basePath) : [];     // aus dem Buch kopierter Fließtext
    const clean = (c) => String(c || '').trim().replace(/^"([\s\S]*)"$/, '$1').replace(/""/g, '"').trim();
    const pathOf = (s) => s.split(/[>›/]/).map((x) => x.trim()).filter(Boolean).slice(0, 3);
    let path = [...(basePath || [])];
    const out = [];
    lines.forEach((line) => {
        if (line.startsWith('#')) { const p = pathOf(line.replace(/^#+/, '')); path = p.length ? p : [...(basePath || [])]; return; }
        let parts = line.split(SEP).map(clean);
        if (parts.length > 4) parts = [parts[0], parts[1], parts.slice(2, -1).join(' - '), parts[parts.length - 1]];
        const term = (parts[0] || '').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
        const de = parts[1] || '';
        if (!term || !de) return;
        const sentence = parts[2] || '';
        const own = parts[3] ? pathOf(parts[3]) : null;
        const conv = lang === 'fr' ? convertGaps(sentence) : { text: sentence, gaps: [] };
        out.push({ term, de, sentence: conv.text, gaps: conv.gaps, path: own && own.length ? own : [...path] });
    });
    return out;
}
/** Text in Vokabeln umwandeln und anlegen (gemeinsam für den Einzelimport und die Sammelliste) */
async function importTextCore(text, path) {
    if (/\[[^\]\n]{2,}\]/.test(text) && autofixOn()) {      // Wörterbücher helfen, Deutsch und Satz zu trennen
        setStatus('Lade Wörterbücher...');
        try { await ensureDicts([currentLang === 'fr' ? 'fr' : 'en', 'de']); } catch (e) { /* ohne weiter */ }
    }
    const entries = parseTextVocab(text, currentLang, path);
    const added = entries.length ? addEntries(entries, currentLang) : 0;
    const sug = currentLang === 'fr' && entries.length ? fillGapSuggestions('fr') : 0;
    return { entries, added, sug, paths: [...new Set(entries.map((e) => e.path.join(' › ')))] };
}
async function importTextClick() {
    const text = $('txt-input').value;
    if (!text.trim()) { setStatus('Bitte zuerst Text einfügen oder eine Datei laden.', 'error'); return; }
    const { entries, added, sug } = await importTextCore(text, makeContext().l.filter(Boolean));
    if (!entries.length) { setStatus('Keine Vokabeln erkannt. Pro Zeile: Stichwort, dann Tab oder Semikolon, dann Deutsch (optional: Satz).', 'error'); return; }
    $('txt-input').value = '';
    refreshAll();
    setStatus(`${added} Vokabeln übernommen${entries.length - added ? `, ${entries.length - added} waren schon vorhanden` : ''}${sug ? `, ${sug} Lücken-Lösungen aus dem Stichwort abgeleitet` : ''}.`, 'ok');
}

const PDFJS_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js';
const PDFJS_WORKER = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
function loadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = PDFJS_URL;
        s.onload = () => { try { window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER; resolve(window.pdfjsLib); } catch (e) { reject(e); } };
        s.onerror = () => reject(new Error('PDF-Leser konnte nicht geladen werden'));
        document.head.append(s);
    });
}
/** Textstücke einer PDF-Seite als Wörter mit Rahmen, genau wie die Texterkennung sie liefert (Sicherheit 100) */
function pdfItemsToWords(items, pageH) {
    const words = [];
    items.forEach((it) => {
        const str = it.str || '';
        if (!str.trim() || !it.transform) return;
        const h = Math.abs(it.height || it.transform[3] || 10) || 10;
        const x = it.transform[4];
        const base = pageH - it.transform[5];
        const total = Math.max(1, str.length);
        const width = it.width || total * h * 0.5;
        const re = /\S+/g;
        let m;
        while ((m = re.exec(str))) {
            words.push({
                text: m[0],
                confidence: 100,
                bbox: { x0: x + (m.index / total) * width, x1: x + ((m.index + m[0].length) / total) * width, y0: base - h * 0.8, y1: base + h * 0.2 }
            });
        }
    });
    return words;
}
async function handlePdfUpload(file) {
    if (!file || isScanning) return;
    isScanning = true;
    const lang = currentLang;
    let added = 0, solved = 0, noText = 0, pages = 0;
    try {
        setStatus('Lade PDF-Leser (einmalig)...');
        const pdfjs = await loadPdfJs();
        const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
        const ctx = makeContext();
        pages = pdf.numPages;
        for (let p = 1; p <= pages; p++) {
            setStatus(`PDF: Seite ${p} von ${pages}...`);
            const page = await pdf.getPage(p);
            const vp = page.getViewport({ scale: 1 });
            const content = await page.getTextContent();
            const words = pdfItemsToWords(content.items, vp.height);
            if (words.length < 12) { noText++; continue; }
            const res = parsePage(words, vp.width, '', ctx, lang, vp.height);
            added += addEntries(res.entries, lang);
            solved += applySolutions(res.solutions, lang);
            await new Promise((r) => setTimeout(r));
        }
    } catch (err) {
        console.error(err);
        isScanning = false;
        setStatus('Fehler: Das PDF konnte nicht gelesen werden (Internet für den PDF-Leser nötig, Datei nicht geschützt?).', 'error');
        return;
    }
    const sug = lang === 'fr' ? fillGapSuggestions('fr') : 0;
    isScanning = false;
    refreshAll();
    const note = noText ? ` ${noText} von ${pages} Seiten haben keinen Text (Scan): die bitte als Bild importieren.` : '';
    setStatus(`${added} neue Vokabeln aus dem PDF${solved ? `, ${solved} Lücken-Lösungen zugeordnet` : ''}${sug ? `, ${sug} Lösungen abgeleitet` : ''}.${note}`, added ? 'ok' : 'error');
}

function makeItem(e, lang) {
    return sanitizePool([{ ...e, id: uid(), lang }])[0] || null;
}
function addEntries(entries, lang) {
    let added = 0;
    entries.forEach((e) => {
        const item = makeItem(e, lang);
        if (!item) return;
        const dup = vocabularyPool.find((v) => sameVocab(v, item));
        if (!dup) { vocabularyPool.push(item); added++; return; }
        // gleiche Vokabel zum zweiten Mal erkannt (z. B. überlappende Screenshots): die sicherere Version behalten
        if (dup.warn && dup.warn.length && !(item.warn && item.warn.length)) {
            dup.de = item.de;
            dup.sentence = item.sentence;
            if (!dup.gaps.some((g) => g.a)) dup.gaps = item.gaps;
            if (item.path.length) dup.path = item.path;
            dup.fix = item.fix;
            dup.warn = undefined;
        }
    });
    rebuildProtected();
    savePool();
    return added;
}
/** Lösungen aus den Zahlen-Kästen den Lücken zuordnen (gleicher Bereich, gleiche Nummer) */
function applySolutions(solutions, lang) {
    let n = 0;
    solutions.forEach(({ key, map }) => {
        vocabularyPool.forEach((v) => {
            if (v.lang !== lang || v.path.join(' › ') !== key) return;
            v.gaps.forEach((g) => {
                if ((g.a && !g.auto) || g.n == null || !map[g.n]) return;     // automatische Vorschläge dürfen überschrieben werden
                let a = map[g.n];
                if (lang === 'fr' && hasDict('fr')) {
                    const orig = a;
                    a = fitAnswerToTerm(dictCorrect(a, 'fr', {}, 'Lösung', [], false, ''), v);
                    if (a !== orig) v.fix = [...(v.fix || []), `Lösung: „${orig}“ → „${a}“`];
                }
                g.a = a;
                g.auto = false;
                g.alts = [];
                n++;
            });
            if (v.warn && !v.gaps.some((g) => g.auto)) {
                v.warn = v.warn.filter((x) => x !== AUTO_MSG);
                if (!v.warn.length) v.warn = undefined;
            }
        });
    });
    if (n) savePool();
    return n;
}

/* ================= Kamera ================= */
let camStream = null;
let camShots = [];

async function openCamera() {
    const dlg = $('camera-dialog');
    if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) || typeof dlg.showModal !== 'function') {
        $('cam-input').click();
        return;
    }
    try {
        camStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } },
            audio: false
        });
    } catch (e) {
        setStatus('Kamera-Zugriff nicht möglich, die Foto-App wird geöffnet.', 'busy');
        $('cam-input').click();
        return;
    }
    camShots = [];
    $('cam-count').textContent = '0 Fotos';
    $('camera-video').srcObject = camStream;
    dlg.showModal();
}
function stopCamera() {
    if (camStream) camStream.getTracks().forEach((t) => t.stop());
    camStream = null;
    $('camera-video').srcObject = null;
}
async function takeShot() {
    const v = $('camera-video');
    if (!v.videoWidth) return;
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.92));
    if (!blob) return;
    camShots.push(new File([blob], `foto-${camShots.length + 1}.jpg`, { type: 'image/jpeg' }));
    $('cam-count').textContent = `${camShots.length} Foto${camShots.length === 1 ? '' : 's'}`;
}
