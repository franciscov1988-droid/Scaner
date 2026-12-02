/* app.js — Escáner de Libros (PWA)
   Captura continua con detección en vivo → perspectiva, enderezado,
   normalización de luz y binarización → PDF/PNG listos para OCR. */

import {
  rgbaToGray, grayToRGBA, detectQuad, processPage,
  detectGutter, splitSpread, pageQuality,
} from './imaging.js';
import { buildPDF } from './pdfwriter.js';
import { buildZIP } from './zipwriter.js';

const $ = (s) => document.querySelector(s);
// Conviene que sobre resolución: una página impresa necesita ~1800 px de
// ancho para llegar a los 300 ppp que pide el OCR.
const MAX_WORK = 3600;
const OUT_MAX = 3000;
const LIVE_W = 320;          // ancho del análisis en vivo
const LIVE_MS = 170;         // cada cuánto se analiza un cuadro
const STEADY_HITS = 4;       // cuadros seguidos quieto antes de disparar

const state = {
  stream: null, track: null, torchOn: false, photoRes: null,
  shotMode: 'single', auto: true,
  live: { timer: null, quad: null, prev: null, hits: 0, busy: false, cooldown: 0 },
  edit: null, pages: [], drag: null, view: 'capture',
};

/* ===================== IndexedDB ===================== */
const DB_NAME = 'escaner-libros', STORE = 'pages';
let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(STORE))
        r.result.createObjectStore(STORE, { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
const tx = (mode, fn) => db().then(d => new Promise((res, rej) => {
  const t = d.transaction(STORE, mode);
  const out = fn(t.objectStore(STORE));
  t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
  t.onerror = () => rej(t.error);
}));
const dbAll = () => tx('readonly', s => s.getAll()).then(r => (r || []).sort((a, b) => a.order - b.order));
const dbPut = (rec) => tx('readwrite', s => s.put(rec));
const dbDel = (id) => tx('readwrite', s => s.delete(id));
const dbClear = () => tx('readwrite', s => s.clear());

/* ===================== interfaz ===================== */
function go(view) {
  state.view = view;
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  $('#view-' + view).classList.add('active');
  document.querySelectorAll('.nav button').forEach(b =>
    b.classList.toggle('active', b.dataset.go === view));
  document.querySelector('.nav').hidden = (view === 'edit');
  document.body.classList.toggle('editing', view === 'edit');
  if (view !== 'capture') { stopLive(); stopCam(); }
}
let toastT = null;
function toast(msg, ms = 2400) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => { t.hidden = true; }, ms);
}
function busy(on, txt) {
  $('#busyTxt').textContent = txt || 'Procesando…';
  $('#busy').hidden = !on;
}
const nextFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));

function setStatus(txt, cls) {
  const el = $('#status');
  if (!el) return;
  el.hidden = !txt;
  if (txt) { $('#statusTxt').textContent = txt; el.className = 'status' + (cls ? ' ' + cls : ''); }
}

/* ===================== cámara ===================== */
async function startCam() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 4096 } },
      audio: false,
    });
    state.stream = stream;
    state.track = stream.getVideoTracks()[0];
    // Pedir "ideal" no alcanza: hay que leer las capacidades y exigir el máximo.
    try {
      const caps = state.track.getCapabilities ? state.track.getCapabilities() : {};
      if (caps.width && caps.width.max) {
        await state.track.applyConstraints({
          width: { ideal: caps.width.max },
          height: { ideal: caps.height ? caps.height.max : undefined },
        });
      }
    } catch { /* se sigue con lo que haya */ }
    const v = $('#video');
    v.srcObject = stream;
    await v.play();
    $('#camMsg').hidden = true;
    $('#btnShot').disabled = false;
    $('#level').hidden = false;
    showCaptureRes();
    drawGuide();
    const caps = state.track.getCapabilities ? state.track.getCapabilities() : {};
    $('#btnTorch').hidden = !('torch' in caps);
    startLevel();
    startLive();
  } catch (e) {
    $('#camMsg').hidden = false;
    $('#camErr').hidden = false;
    $('#camErr').innerHTML = e && e.name === 'NotAllowedError'
      ? 'No se pudo abrir la cámara: dale permiso al sitio y volvé a intentar.'
      : 'No se pudo abrir la cámara. Fuera de HTTPS el navegador la bloquea; usá <b>Importar</b> mientras tanto.';
  }
}
function stopCam() {
  if (state.stream) { state.stream.getTracks().forEach(t => t.stop()); state.stream = null; state.track = null; }
  $('#btnShot').disabled = true;
  setStatus('');
}
async function toggleTorch() {
  if (!state.track) return;
  try {
    state.torchOn = !state.torchOn;
    await state.track.applyConstraints({ advanced: [{ torch: state.torchOn }] });
    $('#btnTorch').classList.toggle('primary', state.torchOn);
  } catch { toast('Este equipo no deja controlar la luz'); }
}

function showCaptureRes() {
  const el = $('#capRes');
  if (!el) return;
  const v = $('#video');
  let w = v.videoWidth, h = v.videoHeight, via = 'vista previa';
  if (state.photoRes) { w = state.photoRes[0]; h = state.photoRes[1]; via = 'foto'; }
  if (!w) { el.textContent = ''; return; }
  const mp = (w * h / 1e6).toFixed(1);
  let pageW = Math.round(Math.min(w, h) * 0.8);
  if (state.shotMode === 'spread') pageW = Math.round(Math.max(w, h) * 0.45);
  const dpi = Math.round(pageW / (15.5 / 2.54));
  el.textContent = `${w}×${h} (${mp} MP, ${via}) · ~${dpi} ppp`;
  el.className = 'capres' + (dpi < 240 ? ' low' : '');
}

/* ===================== detección en vivo ===================== */
let liveCanvas = null;
function liveGray() {
  const v = $('#video');
  if (!v.videoWidth) return null;
  if (!liveCanvas) liveCanvas = document.createElement('canvas');
  const w = LIVE_W, h = Math.max(1, Math.round(v.videoHeight * LIVE_W / v.videoWidth));
  liveCanvas.width = w; liveCanvas.height = h;
  const g = liveCanvas.getContext('2d', { willReadFrequently: true });
  g.drawImage(v, 0, 0, w, h);
  const id = g.getImageData(0, 0, w, h);
  return rgbaToGray(id.data, w, h);
}

function quadMoved(a, b) {
  if (!a || !b) return Infinity;
  let m = 0;
  for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]));
  return m;
}

function startLive() {
  stopLive();
  state.live.timer = setInterval(liveTick, LIVE_MS);
}
function stopLive() {
  if (state.live.timer) clearInterval(state.live.timer);
  state.live.timer = null;
  state.live.quad = null; state.live.prev = null; state.live.hits = 0;
}

function liveTick() {
  const L = state.live;
  if (L.busy || state.view !== 'capture' || !state.stream) return;
  if (L.cooldown > Date.now()) { setStatus('Guardando…'); return; }
  const g = liveGray();
  if (!g) return;
  const q = detectQuad(g);
  L.quad = q;
  drawGuide(q, g.w, g.h);

  if (!q) { L.hits = 0; L.prev = null; setStatus('Buscando la página…'); return; }
  const moved = quadMoved(q, L.prev);
  L.prev = q;
  // tolerancia proporcional al tamaño del análisis
  if (moved < g.w * 0.012) L.hits++; else L.hits = 0;

  if (!state.auto) { setStatus('Página detectada', 'ready'); return; }
  if (L.hits < STEADY_HITS) { setStatus('Sostené quieto…', 'hold'); return; }
  setStatus('Capturando', 'ready');
  L.hits = 0;
  captureNow();
}

/* guía: marco + contorno detectado */
function drawGuide(quad, aw, ah) {
  const c = $('#guide'), v = $('#video');
  if (!v.videoWidth) return;
  const r = v.getBoundingClientRect();
  if (!r.width) return;
  c.width = r.width; c.height = r.height;
  const g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);

  const m = Math.min(c.width, c.height) * 0.04;
  g.strokeStyle = '#ffffff40'; g.lineWidth = 1.5; g.setLineDash([9, 7]);
  g.strokeRect(m, m, c.width - 2 * m, c.height - 2 * m);
  g.setLineDash([]);

  if (!quad || !aw) return;
  // El vídeo se muestra con object-fit:cover: hay que replicar ese recorte.
  const sc = Math.max(c.width / aw, c.height / ah);
  const ox = (c.width - aw * sc) / 2, oy = (c.height - ah * sc) / 2;
  const pts = quad.map(p => [p[0] * sc + ox, p[1] * sc + oy]);
  g.beginPath();
  g.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < 4; i++) g.lineTo(pts[i][0], pts[i][1]);
  g.closePath();
  g.fillStyle = '#4c8dff26'; g.fill();
  g.strokeStyle = '#6fe3a0'; g.lineWidth = 3; g.stroke();
}
addEventListener('resize', () => drawGuide(state.live.quad));

/* nivel */
function startLevel() {
  if (!window.DeviceOrientationEvent) { $('#levelTxt').textContent = 'sin sensor'; return; }
  const handler = (e) => {
    const tilt = Math.max(Math.abs(e.beta || 0), Math.abs(e.gamma || 0));
    const ok = tilt < 6;
    $('#levelDot').classList.toggle('ok', ok);
    $('#levelTxt').textContent = ok ? 'nivelado' : `inclinado ${tilt.toFixed(0)}°`;
  };
  if (DeviceOrientationEvent.requestPermission) {
    DeviceOrientationEvent.requestPermission()
      .then(p => { if (p === 'granted') addEventListener('deviceorientation', handler); })
      .catch(() => {});
  } else addEventListener('deviceorientation', handler);
}

/* ===================== captura ===================== */
async function grabBlob() {
  const v = $('#video');
  if (!v.videoWidth || !state.track) return null;
  if (typeof ImageCapture !== 'undefined') {
    try {
      const ic = new ImageCapture(state.track);
      let photo = {};
      try {
        const caps = await ic.getPhotoCapabilities();
        if (caps && caps.imageWidth && caps.imageWidth.max)
          photo = { imageWidth: caps.imageWidth.max, imageHeight: caps.imageHeight.max };
      } catch { /* valores por defecto */ }
      const b = await ic.takePhoto(photo);
      if (b) return b;
    } catch { /* se usa el respaldo */ }
  }
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  return await new Promise(r => c.toBlob(r, 'image/jpeg', 0.95));
}

async function captureNow() {
  const L = state.live;
  if (L.busy) return;
  L.busy = true;
  setStatus('Capturando', 'ready');
  try {
    const blob = await grabBlob();
    if (!blob) return;
    const bm = await createImageBitmap(blob);
    state.photoRes = [bm.width, bm.height];
    showCaptureRes();
    const added = await intake(bm, blob);
    bm.close && bm.close();
    await refreshPages();
    if (added.length) {
      showFlash(added[added.length - 1].procBlob);
      const bad = added.filter(a => (a.quality || {}).level === 'bad');
      if (bad.length) toast('⚠ ' + (bad[0].quality.msg || 'Página floja'), 5000);
      else toast(`${added.length === 2 ? '2 páginas' : 'Página'} · ~${added[0].quality.dpi} ppp`, 1600);
    }
  } catch (e) {
    toast('No se pudo capturar: ' + (e && e.message ? e.message : e), 4000);
  } finally {
    L.busy = false;
    L.cooldown = Date.now() + 1200;   // evita disparar dos veces la misma página
    L.prev = null; L.hits = 0;
  }
}

function showFlash(blob) {
  const img = $('#flash');
  if (!img) return;
  if (img.src) URL.revokeObjectURL(img.src);
  img.src = URL.createObjectURL(blob);
  img.hidden = false;
}

/* De una foto a una o dos páginas guardadas. */
async function intake(bitmap, origBlob) {
  const { full: gray, scale } = bitmapToGray(bitmap, MAX_WORK);
  const out = [];
  if (state.shotMode === 'spread') {
    const gut = detectGutter(gray);
    if (gut) {
      const [L, R] = splitSpread(gray, gut.x);
      out.push(await storeFromGray(L, 'izquierda'));
      out.push(await storeFromGray(R, 'derecha'));
      return out;
    }
    toast('No encontré el lomo: se guarda como una sola página', 3500);
  }
  const quad = detectQuad(gray);
  out.push(await storeFromGray(gray, null, quad, origBlob));
  return out;
}

/* ===================== procesar y guardar ===================== */
function bitmapToGray(bitmap, maxSide) {
  const s = Math.min(1, (maxSide || MAX_WORK) / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * s));
  const h = Math.max(1, Math.round(bitmap.height * s));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(bitmap, 0, 0, w, h);
  return { full: rgbaToGray(g.getImageData(0, 0, w, h).data, w, h), scale: s };
}

async function renderGray(gray) {
  const c = document.createElement('canvas');
  c.width = gray.w; c.height = gray.h;
  c.getContext('2d').putImageData(new ImageData(grayToRGBA(gray), gray.w, gray.h), 0, 0);
  return await new Promise(r => c.toBlob(r, 'image/png'));
}

async function storeFromGray(gray, side, quad, origBlob) {
  const q = quad !== undefined ? quad : detectQuad(gray);
  const report = {};
  const outImg = processPage(gray, q, { mode: 'bw', k: 0.25, maxSide: OUT_MAX, report });
  const procBlob = await renderGray(outImg);
  const keep = origBlob || await renderGray(gray);
  const rec = {
    id: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    order: state.pages.length + (side === 'derecha' ? 0.5 : 0),
    origBlob: keep, procBlob, quad: q, mode: 'bw', k: 0.25, rotation: 0,
    w: outImg.w, h: outImg.h, at: Date.now(), quality: report, side: side || null,
  };
  await dbPut(rec);
  state.pages.push(rec);
  return rec;
}

/* reprocesa una página existente con los ajustes del editor */
async function reprocess(e) {
  const bitmap = await createImageBitmap(e.blob);
  let { full: gray } = bitmapToGray(bitmap, MAX_WORK);
  const sx = gray.w / bitmap.width;
  let q = e.quad ? e.quad.map(([x, y]) => [x * sx, y * sx]) : null;
  if (e.rotation) {
    const swap = e.rotation % 180 !== 0;
    const c = document.createElement('canvas');
    c.width = swap ? gray.h : gray.w; c.height = swap ? gray.w : gray.h;
    const g = c.getContext('2d', { willReadFrequently: true });
    const tmp = document.createElement('canvas');
    tmp.width = gray.w; tmp.height = gray.h;
    tmp.getContext('2d').putImageData(new ImageData(grayToRGBA(gray), gray.w, gray.h), 0, 0);
    g.translate(c.width / 2, c.height / 2);
    g.rotate(e.rotation * Math.PI / 180);
    g.drawImage(tmp, -gray.w / 2, -gray.h / 2);
    gray = rgbaToGray(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height);
    q = null;
  }
  const report = {};
  const outImg = processPage(gray, q, { mode: e.mode, k: e.k, maxSide: OUT_MAX, report });
  const procBlob = await renderGray(outImg);
  const old = state.pages.find(p => p.id === e.editingId);
  const rec = Object.assign({}, old, {
    procBlob, quad: e.quad, mode: e.mode, k: e.k, rotation: e.rotation,
    w: outImg.w, h: outImg.h, quality: report,
  });
  bitmap.close && bitmap.close();
  await dbPut(rec);
  return rec;
}

/* ===================== importar ===================== */
async function importFiles(files) {
  const list = [...files];
  if (!list.length) return;
  busy(true, `Procesando 1 de ${list.length}…`);
  let ok = 0;
  for (let i = 0; i < list.length; i++) {
    $('#busyTxt').textContent = `Procesando ${i + 1} de ${list.length}…`;
    await nextFrame();
    try {
      const bm = await createImageBitmap(list[i]);
      await intake(bm, list[i]);
      bm.close && bm.close();
      ok++;
    } catch { /* se sigue con las demás */ }
  }
  busy(false);
  await refreshPages();
  go('pages');
  toast(`${ok} de ${list.length} fotos procesadas`);
}

/* ===================== editor de esquinas ===================== */
function autoQuad(bitmap) {
  const { full, scale } = bitmapToGray(bitmap, 900);
  const q = detectQuad(full);
  return q ? q.map(([x, y]) => [x / scale, y / scale]) : null;
}
function fullQuad(w, h) {
  const m = 0.02;
  return [[w * m, h * m], [w * (1 - m), h * m], [w * (1 - m), h * (1 - m)], [w * m, h * (1 - m)]];
}
async function openEditor(rec) {
  busy(true, 'Abriendo…');
  await nextFrame();
  const bitmap = await createImageBitmap(rec.origBlob);
  let quad = rec.quad || autoQuad(bitmap) || fullQuad(bitmap.width, bitmap.height);
  state.edit = {
    blob: rec.origBlob, bitmap, w: bitmap.width, h: bitmap.height, quad,
    mode: rec.mode || 'bw', k: rec.k == null ? 0.25 : rec.k,
    rotation: rec.rotation || 0, editingId: rec.id,
  };
  $('#kSlider').value = Math.round(state.edit.k * 100);
  $('#kOut').textContent = state.edit.k.toFixed(2);
  document.querySelectorAll('.modes .chip[data-mode]').forEach(ch =>
    ch.classList.toggle('active', ch.dataset.mode === state.edit.mode));
  busy(false);
  go('edit');
  requestAnimationFrame(drawEditor);
}
function editLayout() {
  const e = state.edit, r = $('.edit-wrap').getBoundingClientRect();
  const s = Math.min(r.width / e.w, r.height / e.h) * 0.94;
  return { s, dispW: Math.round(e.w * s), dispH: Math.round(e.h * s) };
}
function drawEditor() {
  const e = state.edit;
  if (!e) return;
  const { s, dispW, dispH } = editLayout();
  const c = $('#editCanvas');
  const dpr = Math.min(devicePixelRatio || 1, 2);
  c.width = dispW * dpr; c.height = dispH * dpr;
  c.style.width = dispW + 'px'; c.style.height = dispH + 'px';
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, dispW, dispH);
  g.drawImage(e.bitmap, 0, 0, dispW, dispH);
  const pts = e.quad.map(p => [p[0] * s, p[1] * s]);
  g.beginPath();
  g.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < 4; i++) g.lineTo(pts[i][0], pts[i][1]);
  g.closePath();
  g.fillStyle = '#4c8dff22'; g.fill();
  g.strokeStyle = '#4c8dff'; g.lineWidth = 2; g.stroke();
  for (const p of pts) {
    g.beginPath(); g.arc(p[0], p[1], 11, 0, Math.PI * 2);
    g.fillStyle = '#4c8dff'; g.fill();
    g.strokeStyle = '#fff'; g.lineWidth = 2.5; g.stroke();
  }
}
function canvasPoint(ev) {
  const r = $('#editCanvas').getBoundingClientRect();
  const { s } = editLayout();
  return [(ev.clientX - r.left) / s, (ev.clientY - r.top) / s];
}
function onDown(ev) {
  if (!state.edit) return;
  const p = canvasPoint(ev), { s } = editLayout();
  let best = -1, bestD = Infinity;
  state.edit.quad.forEach((q, i) => {
    const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (d < bestD) { bestD = d; best = i; }
  });
  if (bestD * s > 44) return;
  state.drag = best;
  $('#editCanvas').setPointerCapture(ev.pointerId);
  moveTo(p);
}
function onMove(ev) { if (state.drag != null) { ev.preventDefault(); moveTo(canvasPoint(ev)); } }
function onUp(ev) {
  if (state.drag == null) return;
  state.drag = null;
  $('#loupe').hidden = true;
  try { $('#editCanvas').releasePointerCapture(ev.pointerId); } catch {}
}
function moveTo(p) {
  const e = state.edit;
  e.quad[state.drag] = [Math.max(0, Math.min(e.w, p[0])), Math.max(0, Math.min(e.h, p[1]))];
  drawEditor();
  drawLoupe(e.quad[state.drag]);
}
function drawLoupe(pt) {
  const l = $('#loupe');
  l.hidden = false;
  const size = 128, zoom = 3;
  l.width = size; l.height = size;
  const g = l.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, size, size);
  const src = size / zoom;
  g.drawImage(state.edit.bitmap, pt[0] - src / 2, pt[1] - src / 2, src, src, 0, 0, size, size);
  g.strokeStyle = '#4c8dff'; g.lineWidth = 1.5;
  g.beginPath(); g.moveTo(size / 2, 0); g.lineTo(size / 2, size); g.stroke();
  g.beginPath(); g.moveTo(0, size / 2); g.lineTo(size, size / 2); g.stroke();
  const left = pt[0] * editLayout().s > $('.edit-wrap').clientWidth / 2;
  l.style.left = left ? '10px' : 'auto';
  l.style.right = left ? 'auto' : '10px';
}
async function savePage() {
  busy(true, 'Procesando página…');
  await nextFrame();
  try {
    const rec = await reprocess(state.edit);
    await refreshPages();
    busy(false);
    state.edit = null;
    go('pages');
    const q = rec.quality || {};
    if (q.level === 'bad') toast('⚠ ' + q.msg, 6000);
    else toast(`Listo · ${rec.w}×${rec.h} (~${q.dpi || '?'} ppp)`);
  } catch (err) {
    busy(false);
    toast('No se pudo procesar: ' + (err && err.message ? err.message : err), 4000);
  }
}

/* ===================== lista de páginas ===================== */
async function refreshPages() {
  state.pages = await dbAll();
  // renumerar para que el orden quede entero y estable
  state.pages.forEach((p, i) => { if (p.order !== i) { p.order = i; dbPut(p); } });
  const n = state.pages.length;
  $('#count').textContent = n ? `(${n})` : '';
  $('#navCount').hidden = !n;
  $('#navCount').textContent = n;
  $('#empty').hidden = n > 0;
  $('#exportBox').hidden = n === 0;
  const ul = $('#pageList');
  ul.innerHTML = '';
  state.pages.forEach((p, i) => {
    const li = document.createElement('li');
    li.className = 'page-item';
    const img = document.createElement('img');
    img.src = URL.createObjectURL(p.procBlob);
    img.onload = () => URL.revokeObjectURL(img.src);
    const meta = document.createElement('div');
    meta.className = 'page-meta';
    const q = p.quality || {};
    const flag = q.level === 'bad' ? ' · <b style="color:#ff9b9b">revisar</b>'
               : q.level === 'warn' ? ' · <b style="color:#ffd79a">justa</b>' : '';
    meta.innerHTML = `<div class="nm">Página ${i + 1}${p.side ? ' (' + p.side + ')' : ''}</div>
      <div class="sub">${p.w}×${p.h}${q.dpi ? ` · ~${q.dpi} ppp` : ''}${flag}</div>`;
    const acts = document.createElement('div');
    acts.className = 'page-acts';
    acts.append(
      iconBtn('↑', 'Subir', () => reorder(i, -1), i === 0),
      iconBtn('↓', 'Bajar', () => reorder(i, +1), i === n - 1),
      iconBtn('✎', 'Reencuadrar', () => openEditor(p)),
      iconBtn('🗑', 'Borrar', async () => {
        if (!confirm(`¿Borrar la página ${i + 1}?`)) return;
        await dbDel(p.id); await refreshPages();
      }, false, true),
    );
    li.append(img, meta, acts);
    ul.append(li);
  });
}
function iconBtn(txt, title, fn, disabled, danger) {
  const b = document.createElement('button');
  b.className = 'icon-btn' + (danger ? ' danger' : '');
  b.textContent = txt; b.title = title; b.disabled = !!disabled; b.onclick = fn;
  return b;
}
async function reorder(i, dir) {
  const j = i + dir;
  if (j < 0 || j >= state.pages.length) return;
  const a = state.pages[i], b = state.pages[j];
  const ao = a.order; a.order = b.order; b.order = ao;
  await dbPut(a); await dbPut(b);
  await refreshPages();
}

/* ===================== exportación ===================== */
async function blobToGray(blob) {
  const bm = await createImageBitmap(blob);
  const c = document.createElement('canvas');
  c.width = bm.width; c.height = bm.height;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(bm, 0, 0);
  const id = g.getImageData(0, 0, bm.width, bm.height);
  bm.close && bm.close();
  return rgbaToGray(id.data, c.width, c.height);
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function safeName() {
  const v = ($('#docName').value || 'escaneo').trim().replace(/[^\w\-. áéíóúñÁÉÍÓÚÑ]/g, '');
  return v || 'escaneo';
}
function badPagesOk() {
  const bad = state.pages.map((p, i) => ({ n: i + 1, lvl: (p.quality || {}).level }))
                         .filter(p => p.lvl === 'bad');
  if (!bad.length) return true;
  return confirm(
    `Hay ${bad.length} página(s) con problemas de nitidez o resolución: ${bad.map(b => b.n).join(', ')}.\n\n` +
    `El OCR va a fallar en esas páginas. ¿Exportar igual?`);
}
async function exportPDF() {
  if (!state.pages.length || !badPagesOk()) return;
  busy(true, 'Armando el PDF…');
  await nextFrame();
  try {
    const imgs = [];
    for (let i = 0; i < state.pages.length; i++) {
      $('#busyTxt').textContent = `Armando el PDF… ${i + 1}/${state.pages.length}`;
      await nextFrame();
      imgs.push(await blobToGray(state.pages[i].procBlob));
    }
    download(await buildPDF(imgs, { dpi: 300, title: safeName() }), safeName() + '.pdf');
    toast('PDF listo');
  } catch (e) { toast('Falló la exportación: ' + (e && e.message ? e.message : e), 4000); }
  finally { busy(false); }
}
async function exportZIP() {
  if (!state.pages.length || !badPagesOk()) return;
  busy(true, 'Armando el .zip…');
  await nextFrame();
  try {
    const files = [];
    for (let i = 0; i < state.pages.length; i++) {
      const buf = new Uint8Array(await state.pages[i].procBlob.arrayBuffer());
      files.push({ name: `${safeName()}-${String(i + 1).padStart(3, '0')}.png`, bytes: buf });
    }
    download(buildZIP(files), safeName() + '.zip');
    toast('Archivo .zip listo');
  } catch (e) { toast('Falló la exportación: ' + (e && e.message ? e.message : e), 4000); }
  finally { busy(false); }
}

/* ===================== eventos ===================== */
$('#btnStart').onclick = startCam;
$('#btnShot').onclick = () => captureNow();
$('#btnTorch').onclick = toggleTorch;
$('#btnImport').onclick = () => $('#filePick').click();
$('#filePick').onchange = (e) => { importFiles(e.target.files); e.target.value = ''; };
$('#tipsX').onclick = () => { $('#tips').hidden = true; };

document.querySelectorAll('.chip[data-shot]').forEach(ch => {
  ch.onclick = () => {
    document.querySelectorAll('.chip[data-shot]').forEach(o => o.classList.remove('active'));
    ch.classList.add('active');
    state.shotMode = ch.dataset.shot;
    showCaptureRes();
    toast(state.shotMode === 'spread'
      ? 'Modo libro: fotografiá las dos páginas juntas y las separo'
      : 'Modo de una página por foto');
  };
});
$('#btnAuto2').onclick = () => {
  state.auto = !state.auto;
  $('#btnAuto2').classList.toggle('active', state.auto);
  toast(state.auto ? 'Disparo automático activado' : 'Disparo manual');
};

const ec = $('#editCanvas');
ec.addEventListener('pointerdown', onDown);
ec.addEventListener('pointermove', onMove);
ec.addEventListener('pointerup', onUp);
ec.addEventListener('pointercancel', onUp);

$('#btnAuto').onclick = () => {
  const q = autoQuad(state.edit.bitmap);
  if (q) { state.edit.quad = q; drawEditor(); toast('Bordes detectados'); }
  else toast('No encontré los bordes: ajustá las esquinas a mano');
};
$('#btnFull').onclick = () => { state.edit.quad = fullQuad(state.edit.w, state.edit.h); drawEditor(); };
$('#btnRot').onclick = () => {
  state.edit.rotation = (state.edit.rotation + 90) % 360;
  toast('Se girará 90° al guardar');
};
document.querySelectorAll('.chip[data-mode]').forEach(ch => {
  ch.onclick = () => {
    document.querySelectorAll('.chip[data-mode]').forEach(o => o.classList.remove('active'));
    ch.classList.add('active');
    state.edit.mode = ch.dataset.mode;
  };
});
$('#kSlider').oninput = (e) => {
  state.edit.k = +e.target.value / 100;
  $('#kOut').textContent = state.edit.k.toFixed(2);
};
$('#btnSavePage').onclick = savePage;
$('#btnCancelEdit').onclick = () => { state.edit = null; go('pages'); };

$('#btnPDF').onclick = exportPDF;
$('#btnZIP').onclick = exportZIP;
$('#btnClear').onclick = async () => {
  if (!state.pages.length || !confirm('¿Borrar todas las páginas escaneadas?')) return;
  await dbClear(); await refreshPages(); toast('Listo, no quedan páginas');
};
document.querySelectorAll('[data-go]').forEach(b => {
  b.onclick = () => {
    const v = b.dataset.go;
    go(v);
    if (v === 'capture' && !state.stream) startCam();
  };
});
addEventListener('resize', () => { if (state.view === 'edit') drawEditor(); });

/* ===================== arranque ===================== */
refreshPages();
if ('serviceWorker' in navigator) {
  addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('sw.js');
      let reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloaded) return;
        reloaded = true;
        location.reload();
      });
      reg.update().catch(() => {});
    } catch { /* sin service worker la app igual funciona en línea */ }
  });
}
