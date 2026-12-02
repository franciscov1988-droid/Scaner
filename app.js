/* app.js — Escáner de Libros (PWA)
   Captura guiada → ajuste de esquinas → perspectiva, enderezado,
   normalización de luz y binarización → PDF/PNG listos para OCR. */

import { rgbaToGray, grayToRGBA, detectQuad, processPage } from './imaging.js';
import { buildPDF } from './pdfwriter.js';
import { buildZIP } from './zipwriter.js';

const $ = (s) => document.querySelector(s);
// Lado máximo con el que se procesa. Conviene que sobre resolución: una página
// impresa necesita ~1800 px de ancho para llegar a 300 ppp, que es lo que pide el OCR.
const MAX_WORK = 3600;
const OUT_MAX = 3000;

/* ===================== estado ===================== */
const state = {
  stream: null, track: null, torchOn: false,
  edit: null,              // { bitmap, w, h, quad, mode, k, rotation, editingId }
  pages: [],               // { id, quad, mode, k, rotation, origBlob, procBlob, w, h }
  drag: null,
  view: 'capture',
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
async function dbAll() {
  const d = await db();
  return new Promise((res, rej) => {
    const rq = d.transaction(STORE).objectStore(STORE).getAll();
    rq.onsuccess = () => res(rq.result.sort((a, b) => a.order - b.order));
    rq.onerror = () => rej(rq.error);
  });
}
async function dbPut(rec) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(rec);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}
async function dbDel(id) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}
async function dbClear() {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}

/* ===================== utilidades de interfaz ===================== */
function go(view) {
  state.view = view;
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  $('#view-' + view).classList.add('active');
  document.querySelectorAll('.nav button').forEach(b =>
    b.classList.toggle('active', b.dataset.go === view));
  document.querySelector('.nav').hidden = (view === 'edit');
  document.body.classList.toggle('editing', view === 'edit');
  if (view !== 'capture') stopCam();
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

/* ===================== cámara ===================== */
async function startCam() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 4096 }, height: { ideal: 4096 },
      },
      audio: false,
    });
    state.stream = stream;
    state.track = stream.getVideoTracks()[0];
    // Pedir "ideal" no alcanza: muchos navegadores entregan 1280×720 igual.
    // Se consultan las capacidades reales y se exige el máximo.
    try {
      const caps = state.track.getCapabilities ? state.track.getCapabilities() : {};
      if (caps.width && caps.width.max) {
        await state.track.applyConstraints({
          width: { ideal: caps.width.max },
          height: { ideal: caps.height ? caps.height.max : undefined },
        });
      }
    } catch { /* se sigue con lo que haya dado */ }
    const v = $('#video');
    v.srcObject = stream;
    await v.play();
    showCaptureRes();
    $('#camMsg').hidden = true;
    $('#btnShot').disabled = false;
    $('#level').hidden = false;
    drawGuide();
    const caps = state.track.getCapabilities ? state.track.getCapabilities() : {};
    $('#btnTorch').hidden = !('torch' in caps);
    startLevel();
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
}
async function toggleTorch() {
  if (!state.track) return;
  try {
    state.torchOn = !state.torchOn;
    await state.track.applyConstraints({ advanced: [{ torch: state.torchOn }] });
    $('#btnTorch').classList.toggle('primary', state.torchOn);
  } catch { toast('Este equipo no deja controlar la luz'); }
}

/* guía visual: marco con margen para que la página no quede al ras */
function drawGuide() {
  const c = $('#guide'), v = $('#video');
  if (!v.videoWidth) return;
  const r = v.getBoundingClientRect();
  c.width = r.width; c.height = r.height;
  const g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);
  const m = Math.min(c.width, c.height) * 0.055;
  g.strokeStyle = '#ffffff66'; g.lineWidth = 2; g.setLineDash([10, 8]);
  g.strokeRect(m, m, c.width - 2 * m, c.height - 2 * m);
  g.setLineDash([]);
  g.strokeStyle = '#ffffff2e'; g.lineWidth = 1;
  for (let i = 1; i < 3; i++) {
    g.beginPath(); g.moveTo(c.width * i / 3, m); g.lineTo(c.width * i / 3, c.height - m); g.stroke();
    g.beginPath(); g.moveTo(m, c.height * i / 3); g.lineTo(c.width - m, c.height * i / 3); g.stroke();
  }
}
addEventListener('resize', drawGuide);

/* nivel: avisa si el celular no está paralelo a la página */
function startLevel() {
  if (!window.DeviceOrientationEvent) { $('#levelTxt').textContent = 'sin sensor'; return; }
  const handler = (e) => {
    const beta = e.beta == null ? 0 : e.beta;    // inclinación adelante/atrás
    const gamma = e.gamma == null ? 0 : e.gamma; // inclinación izquierda/derecha
    // Al apuntar hacia abajo, beta ronda 0 si el celular está horizontal.
    const tilt = Math.max(Math.abs(beta), Math.abs(gamma));
    const ok = tilt < 4;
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
/* Muestra la resolución con la que se va a capturar, para no descubrir
   recién al final que las fotos salieron chicas. */
function showCaptureRes() {
  const el = $('#capRes');
  if (!el) return;
  const v = $('#video');
  let w = v.videoWidth, h = v.videoHeight, via = 'vista previa';
  if (state.photoRes) { w = state.photoRes[0]; h = state.photoRes[1]; via = 'foto'; }
  if (!w) { el.textContent = ''; return; }
  const mp = (w * h / 1e6).toFixed(1);
  // La página suele ocupar ~80% del alto del cuadro.
  const pageW = Math.round(Math.min(w, h) * 0.8);
  const dpi = Math.round(pageW / (15.5 / 2.54));
  el.textContent = `${w}×${h} (${mp} MP, ${via}) · ~${dpi} ppp`;
  el.className = 'capres' + (dpi < 240 ? ' low' : '');
}

/* Captura a resolución plena. Tomar el cuadro del <video> daba la resolución
   de la VISTA PREVIA (a veces 720p), no la de la cámara: por eso las páginas
   salían con pocos píxeles. ImageCapture usa el sensor completo. */
async function shoot() {
  const v = $('#video');
  if (!v.videoWidth || !state.track) return;
  let blob = null;

  if (typeof ImageCapture !== 'undefined') {
    try {
      const ic = new ImageCapture(state.track);
      let photo = {};
      try {
        const caps = await ic.getPhotoCapabilities();
        if (caps && caps.imageWidth && caps.imageWidth.max) {
          photo = { imageWidth: caps.imageWidth.max, imageHeight: caps.imageHeight.max };
        }
      } catch { /* se toma con los valores por defecto */ }
      blob = await ic.takePhoto(photo);
    } catch { blob = null; }
  }

  if (!blob) {   // respaldo: cuadro de la vista previa
    const c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.95));
  }

  try {
    const bm = await createImageBitmap(blob);
    state.photoRes = [bm.width, bm.height];
    showCaptureRes();
    bm.close && bm.close();
  } catch { /* no es crítico */ }

  await openEditor(blob);
}

async function importFiles(files) {
  const list = [...files];
  if (!list.length) return;
  if (list.length === 1) { await openEditor(list[0]); return; }
  // Varias fotos: se procesan en lote con detección automática.
  busy(true, `Procesando 1 de ${list.length}…`);
  let okCount = 0;
  for (let i = 0; i < list.length; i++) {
    $('#busyTxt').textContent = `Procesando ${i + 1} de ${list.length}…`;
    await nextFrame();
    try { await addPageFromBlob(list[i], null, 'bw', 0.25, 0); okCount++; }
    catch { /* seguimos con las demás */ }
  }
  busy(false);
  await refreshPages();
  go('pages');
  toast(`${okCount} de ${list.length} páginas agregadas`);
}

/* ===================== editor de esquinas ===================== */
async function openEditor(blob, existing) {
  busy(true, 'Abriendo…');
  await nextFrame();
  const bitmap = await createImageBitmap(blob);
  let quad = existing ? existing.quad : autoQuad(bitmap);
  if (!quad) quad = fullQuad(bitmap.width, bitmap.height);
  state.edit = {
    blob, bitmap, w: bitmap.width, h: bitmap.height, quad,
    mode: existing ? existing.mode : 'bw',
    k: existing ? existing.k : 0.25,
    rotation: existing ? existing.rotation : 0,
    editingId: existing ? existing.id : null,
  };
  $('#kSlider').value = Math.round(state.edit.k * 100);
  $('#kOut').textContent = state.edit.k.toFixed(2);
  document.querySelectorAll('.chip').forEach(ch =>
    ch.classList.toggle('active', ch.dataset.mode === state.edit.mode));
  busy(false);
  go('edit');
  requestAnimationFrame(drawEditor);
}

/* Detecta las esquinas y devuelve el resultado en coordenadas de la
   imagen original (detectQuad trabaja sobre una copia reducida). */
function autoQuad(bitmap) {
  const { full, scale } = bitmapToGray(bitmap, 900);
  const q = detectQuad(full);
  return q ? q.map(([x, y]) => [x / scale, y / scale]) : null;
}

function fullQuad(w, h) {
  const m = 0.02;
  return [[w * m, h * m], [w * (1 - m), h * m], [w * (1 - m), h * (1 - m)], [w * m, h * (1 - m)]];
}

function bitmapToGray(bitmap, maxSide) {
  const s = Math.min(1, (maxSide || MAX_WORK) / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * s));
  const h = Math.max(1, Math.round(bitmap.height * s));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(bitmap, 0, 0, w, h);
  const id = g.getImageData(0, 0, w, h);
  const gray = rgbaToGray(id.data, w, h);
  // `full` queda en coordenadas de la imagen original gracias a la escala.
  return { full: { d: gray.d, w, h }, scale: s };
}

function editLayout() {
  const e = state.edit, wrap = $('.edit-wrap');
  const r = wrap.getBoundingClientRect();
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
  g.save();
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
  g.restore();
}

function canvasPoint(ev) {
  const c = $('#editCanvas'), r = c.getBoundingClientRect();
  const { s } = editLayout();
  return [(ev.clientX - r.left) / s, (ev.clientY - r.top) / s];
}

function onDown(ev) {
  if (!state.edit) return;
  const p = canvasPoint(ev);
  const { s } = editLayout();
  let best = -1, bestD = Infinity;
  state.edit.quad.forEach((q, i) => {
    const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (d < bestD) { bestD = d; best = i; }
  });
  if (bestD * s > 44) return;           // tocó lejos de toda esquina
  state.drag = best;
  $('#editCanvas').setPointerCapture(ev.pointerId);
  moveTo(p);
}
function onMove(ev) {
  if (state.drag == null) return;
  ev.preventDefault();
  moveTo(canvasPoint(ev));
}
function onUp(ev) {
  if (state.drag == null) return;
  state.drag = null;
  $('#loupe').hidden = true;
  try { $('#editCanvas').releasePointerCapture(ev.pointerId); } catch {}
}
function moveTo(p) {
  const e = state.edit;
  e.quad[state.drag] = [
    Math.max(0, Math.min(e.w, p[0])),
    Math.max(0, Math.min(e.h, p[1])),
  ];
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
  // La lupa salta de lado para no quedar debajo del dedo.
  l.style.left = pt[0] * editLayout().s > $('.edit-wrap').clientWidth / 2 ? '10px' : 'auto';
  l.style.right = l.style.left === '10px' ? 'auto' : '10px';
}

/* ===================== procesamiento y guardado ===================== */
function rotQuad(quad, w, h, times) {
  let q = quad.map(p => p.slice()), W = w, H = h;
  for (let t = 0; t < times; t++) {
    q = q.map(([x, y]) => [H - y, x]);
    [W, H] = [H, W];
  }
  // reordenar para que siga siendo [sup-izq, sup-der, inf-der, inf-izq]
  const cx = q.reduce((s, p) => s + p[0], 0) / 4;
  const cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const byAngle = q.slice().sort((a, b) =>
    Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  return { quad: byAngle, w: W, h: H };
}

async function renderGray(gray) {
  const c = document.createElement('canvas');
  c.width = gray.w; c.height = gray.h;
  const g = c.getContext('2d');
  const id = new ImageData(grayToRGBA(gray), gray.w, gray.h);
  g.putImageData(id, 0, 0);
  return await new Promise(r => c.toBlob(r, 'image/png'));
}

async function addPageFromBlob(blob, quad, mode, k, rotation, id) {
  const bitmap = await createImageBitmap(blob);
  let { full: gray } = bitmapToGray(bitmap, MAX_WORK);
  const sx = gray.w / bitmap.width;
  let q = quad ? quad.map(([x, y]) => [x * sx, y * sx]) : detectQuad(gray);

  if (rotation) {
    const canvas = document.createElement('canvas');
    const swap = rotation % 180 !== 0;
    canvas.width = swap ? gray.h : gray.w;
    canvas.height = swap ? gray.w : gray.h;
    const g = canvas.getContext('2d', { willReadFrequently: true });
    g.translate(canvas.width / 2, canvas.height / 2);
    g.rotate(rotation * Math.PI / 180);
    const tmp = document.createElement('canvas');
    tmp.width = gray.w; tmp.height = gray.h;
    tmp.getContext('2d').putImageData(new ImageData(grayToRGBA(gray), gray.w, gray.h), 0, 0);
    g.drawImage(tmp, -gray.w / 2, -gray.h / 2);
    const idd = g.getImageData(0, 0, canvas.width, canvas.height);
    if (q) q = rotQuad(q, gray.w, gray.h, ((rotation / 90) % 4 + 4) % 4).quad;
    gray = rgbaToGray(idd.data, canvas.width, canvas.height);
  }

  const report = {};
  const out = processPage(gray, q, { mode, k, maxSide: OUT_MAX, report });
  const procBlob = await renderGray(out);
  const rec = {
    id: id || (Date.now() + '-' + Math.random().toString(36).slice(2, 7)),
    order: id ? (state.pages.find(p => p.id === id)?.order ?? state.pages.length) : state.pages.length,
    origBlob: blob, procBlob, quad, mode, k, rotation,
    w: out.w, h: out.h, at: Date.now(), quality: report,
  };
  await dbPut(rec);
  bitmap.close && bitmap.close();
  return rec;
}

async function savePage() {
  const e = state.edit;
  busy(true, 'Procesando página…');
  await nextFrame();
  try {
    const rec = await addPageFromBlob(e.blob, e.quad, e.mode, e.k, e.rotation, e.editingId);
    await refreshPages();
    busy(false);
    state.edit = null;
    go('capture');
    startCam();
    const q = rec.quality || {};
    if (q.level === 'bad') toast('⚠ ' + q.msg, 7000);
    else if (q.level === 'warn') toast('⚠ ' + q.msg, 5000);
    else toast(`Página guardada · ${rec.w}×${rec.h} (~${q.dpi || '?'} ppp)`);
  } catch (err) {
    busy(false);
    toast('No se pudo procesar: ' + (err && err.message ? err.message : err), 4000);
  }
}

/* ===================== lista de páginas ===================== */
async function refreshPages() {
  state.pages = await dbAll();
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
    const modeTxt = { bw: 'Blanco y negro', gray: 'Gris', photo: 'Foto' }[p.mode] || p.mode;
    const q = p.quality || {};
    const flag = q.level === 'bad' ? ' · <b style="color:#ff9b9b">revisar</b>'
               : q.level === 'warn' ? ' · <b style="color:#ffd79a">justa</b>' : '';
    meta.innerHTML = `<div class="nm">Página ${i + 1}</div>
      <div class="sub">${p.w}×${p.h}${q.dpi ? ` · ~${q.dpi} ppp` : ''} · ${modeTxt}${flag}</div>`;
    const acts = document.createElement('div');
    acts.className = 'page-acts';
    acts.append(
      iconBtn('↑', 'Subir', () => reorder(i, -1), i === 0),
      iconBtn('↓', 'Bajar', () => reorder(i, +1), i === n - 1),
      iconBtn('✎', 'Reencuadrar', () => openEditor(p.origBlob, p)),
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
  b.textContent = txt; b.title = title; b.disabled = !!disabled;
  b.onclick = fn;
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
/* Avisa antes de exportar si quedaron páginas flojas, para no descubrirlo
   recién cuando el OCR devuelve texto roto. */
function badPagesOk() {
  const bad = state.pages
    .map((p, i) => ({ n: i + 1, lvl: (p.quality || {}).level }))
    .filter(p => p.lvl === 'bad');
  if (!bad.length) return true;
  const lista = bad.map(b => b.n).join(', ');
  return confirm(
    `Hay ${bad.length} página(s) con problemas de nitidez o resolución: ${lista}.\n\n` +
    `El OCR va a fallar en esas páginas. ¿Exportar igual?`
  );
}

async function exportPDF() {
  if (!state.pages.length) return;
  if (!badPagesOk()) return;
  busy(true, 'Armando el PDF…');
  await nextFrame();
  try {
    const imgs = [];
    for (let i = 0; i < state.pages.length; i++) {
      $('#busyTxt').textContent = `Armando el PDF… ${i + 1}/${state.pages.length}`;
      await nextFrame();
      imgs.push(await blobToGray(state.pages[i].procBlob));
    }
    const pdf = await buildPDF(imgs, { dpi: 300, title: safeName() });
    download(pdf, safeName() + '.pdf');
    toast('PDF listo');
  } catch (e) {
    toast('Falló la exportación: ' + (e && e.message ? e.message : e), 4000);
  } finally { busy(false); }
}
async function exportZIP() {
  if (!state.pages.length) return;
  if (!badPagesOk()) return;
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
  } catch (e) {
    toast('Falló la exportación: ' + (e && e.message ? e.message : e), 4000);
  } finally { busy(false); }
}

/* ===================== eventos ===================== */
$('#btnStart').onclick = startCam;
$('#btnShot').onclick = shoot;
$('#btnTorch').onclick = toggleTorch;
$('#btnImport').onclick = () => $('#filePick').click();
$('#filePick').onchange = (e) => { importFiles(e.target.files); e.target.value = ''; };
$('#tipsX').onclick = () => { $('#tips').hidden = true; };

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
$('#btnFull').onclick = () => {
  state.edit.quad = fullQuad(state.edit.w, state.edit.h);
  drawEditor();
};
$('#btnRot').onclick = () => {
  state.edit.rotation = (state.edit.rotation + 90) % 360;
  toast('Se girará 90° al guardar');
};
document.querySelectorAll('.chip').forEach(ch => {
  ch.onclick = () => {
    document.querySelectorAll('.chip').forEach(o => o.classList.remove('active'));
    ch.classList.add('active');
    state.edit.mode = ch.dataset.mode;
  };
});
$('#kSlider').oninput = (e) => {
  state.edit.k = +e.target.value / 100;
  $('#kOut').textContent = state.edit.k.toFixed(2);
};
$('#btnSavePage').onclick = savePage;
$('#btnCancelEdit').onclick = () => { state.edit = null; go('capture'); startCam(); };

$('#btnPDF').onclick = exportPDF;
$('#btnZIP').onclick = exportZIP;
$('#btnClear').onclick = async () => {
  if (!state.pages.length) return;
  if (!confirm('¿Borrar todas las páginas escaneadas?')) return;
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
      // Cuando entra una versión nueva, la página se recarga una sola vez
      // para no quedarse mostrando la anterior.
      let reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloaded) return;
        reloaded = true;
        location.reload();
      });
      reg.update().catch(() => {});
    } catch { /* sin service worker la app igual funciona, solo que en línea */ }
  });
}
