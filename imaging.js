/* imaging.js — núcleo de procesamiento de imagen del Escáner de Libros.
   Funciones puras, sin dependencias y sin DOM: se pueden probar en Node.
   Una imagen en gris se representa como { d: Uint8ClampedArray, w, h }. */

export function rgbaToGray(rgba, w, h) {
  const d = new Uint8ClampedArray(w * h);
  for (let i = 0, p = 0; i < d.length; i++, p += 4) {
    // Luma Rec. 601: la que mejor conserva el contraste del texto impreso.
    d[i] = (rgba[p] * 299 + rgba[p + 1] * 587 + rgba[p + 2] * 114) / 1000;
  }
  return { d, w, h };
}

export function grayToRGBA(g) {
  const out = new Uint8ClampedArray(g.w * g.h * 4);
  for (let i = 0, p = 0; i < g.d.length; i++, p += 4) {
    const v = g.d[i];
    out[p] = out[p + 1] = out[p + 2] = v;
    out[p + 3] = 255;
  }
  return out;
}

/* ---------- reducción rápida (para análisis, no para salida) ---------- */

export function downscale(g, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(g.w, g.h));
  if (scale >= 1) return { g, scale: 1 };
  const w = Math.max(1, Math.round(g.w * scale));
  const h = Math.max(1, Math.round(g.h * scale));
  const d = new Uint8ClampedArray(w * h);
  const bx = g.w / w, by = g.h / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * by), y1 = Math.min(g.h, Math.floor((y + 1) * by) || y0 + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * bx), x1 = Math.min(g.w, Math.floor((x + 1) * bx) || x0 + 1);
      let s = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        const row = yy * g.w;
        for (let xx = x0; xx < x1; xx++) { s += g.d[row + xx]; n++; }
      }
      d[y * w + x] = n ? s / n : 0;
    }
  }
  return { g: { d, w, h }, scale };
}

/* ---------- imagen integral y media de ventana ---------- */

function integral(g) {
  const { d, w, h } = g;
  const ii = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rs = 0;
    for (let x = 0; x < w; x++) {
      rs += d[y * w + x];
      ii[(y + 1) * (w + 1) + (x + 1)] = ii[y * (w + 1) + (x + 1)] + rs;
    }
  }
  return ii;
}

function integralSq(g) {
  const { d, w, h } = g;
  const ii = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rs = 0;
    for (let x = 0; x < w; x++) {
      const v = d[y * w + x];
      rs += v * v;
      ii[(y + 1) * (w + 1) + (x + 1)] = ii[y * (w + 1) + (x + 1)] + rs;
    }
  }
  return ii;
}

function boxSum(ii, w, x0, y0, x1, y1) {
  const W = w + 1;
  return ii[y1 * W + x1] - ii[y0 * W + x1] - ii[y1 * W + x0] + ii[y0 * W + x0];
}

/* ---------- normalización de iluminación ----------
   Divide la imagen por su propio fondo (media de ventana grande).
   Quita sombras, viñeteo y el degradado del lomo. */

export function normalizeIllumination(g, radius) {
  const { w, h } = g;
  const r = radius || Math.max(12, Math.round(Math.max(w, h) / 24));
  const ii = integral(g);
  const out = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const area = (y1 - y0) * (x1 - x0);
      const bg = boxSum(ii, w, x0, y0, x1, y1) / area;
      out[y * w + x] = Math.min(255, (g.d[y * w + x] / Math.max(bg, 1)) * 200);
    }
  }
  return { d: out, w, h };
}

/* ---------- binarización adaptativa de Sauvola ----------
   Umbral local por media y desviación: resiste luz despareja
   mucho mejor que un umbral global tipo Otsu. */

export function sauvola(g, radius, k) {
  const { w, h } = g;
  const r = radius || Math.max(8, Math.round(Math.max(w, h) / 90));
  const K = k === undefined ? 0.25 : k;
  const R = 128;
  const ii = integral(g), ii2 = integralSq(g);
  const out = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const area = (y1 - y0) * (x1 - x0);
      const m = boxSum(ii, w, x0, y0, x1, y1) / area;
      const m2 = boxSum(ii2, w, x0, y0, x1, y1) / area;
      const s = Math.sqrt(Math.max(m2 - m * m, 0));
      const th = m * (1 + K * (s / R - 1));
      out[y * w + x] = g.d[y * w + x] > th ? 255 : 0;
    }
  }
  return { d: out, w, h };
}

export function otsuThreshold(g) {
  const hist = new Float64Array(256);
  for (let i = 0; i < g.d.length; i++) hist[g.d[i]]++;
  const total = g.d.length;
  let sum1 = 0;
  for (let i = 0; i < 256; i++) sum1 += i * hist[i];
  let sumB = 0, wB = 0, max = -1, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum1 - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > max) { max = between; t = i; }
  }
  return t;
}

/* ---------- homografía y corrección de perspectiva ---------- */

function solve(A, b, n) {
  // Eliminación gaussiana con pivoteo parcial.
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++)
      if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (Math.abs(A[piv][col]) < 1e-12) return null;
    [A[col], A[piv]] = [A[piv], A[col]];
    [b[col], b[piv]] = [b[piv], b[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = A[r][col] / A[col][col];
      if (!f) continue;
      for (let c = col; c < n; c++) A[r][c] -= f * A[col][c];
      b[r] -= f * b[col];
    }
  }
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = b[i] / A[i][i];
  return x;
}

/* Homografía que lleva el rectángulo destino (0,0)-(W,H) a las 4 esquinas
   de la página en la foto. Se usa para muestrear el origen por cada píxel. */
export function homographyDstToSrc(quad, W, H) {
  const dst = [[0, 0], [W, 0], [W, H], [0, H]];
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = dst[i], [x, y] = quad[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y);
  }
  const s = solve(A, b, 8);
  if (!s) return null;
  return [s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], 1];
}

function bilinear(g, x, y) {
  const { d, w, h } = g;
  if (x < 0 || y < 0 || x > w - 1 || y > h - 1) return 255;
  const x0 = x | 0, y0 = y | 0;
  const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
  const fx = x - x0, fy = y - y0;
  const a = d[y0 * w + x0], bb = d[y0 * w + x1];
  const c = d[y1 * w + x0], e = d[y1 * w + x1];
  return a * (1 - fx) * (1 - fy) + bb * fx * (1 - fy) + c * (1 - fx) * fy + e * fx * fy;
}

export function warpPerspective(g, quad, W, H) {
  const Hm = homographyDstToSrc(quad, W, H);
  if (!Hm) return null;
  const out = new Uint8ClampedArray(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const den = Hm[6] * x + Hm[7] * y + Hm[8];
      const sx = (Hm[0] * x + Hm[1] * y + Hm[2]) / den;
      const sy = (Hm[3] * x + Hm[4] * y + Hm[5]) / den;
      out[y * W + x] = bilinear(g, sx, sy);
    }
  }
  return { d: out, w: W, h: H };
}

/* Tamaño de salida que conserva la escala real de la página. */
export function outputSize(quad, maxSide) {
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const wTop = dist(quad[0], quad[1]), wBot = dist(quad[3], quad[2]);
  const hL = dist(quad[0], quad[3]), hR = dist(quad[1], quad[2]);
  let W = Math.round(Math.max(wTop, wBot));
  let H = Math.round(Math.max(hL, hR));
  const cap = maxSide || 2600;
  const s = Math.min(1, cap / Math.max(W, H));
  return { W: Math.max(32, Math.round(W * s)), H: Math.max(32, Math.round(H * s)) };
}

/* ---------- detección automática de las esquinas de la página ---------- */

export function detectQuad(gray) {
  const { g, scale } = downscale(gray, 420);
  const { d, w, h } = g;
  const t = otsuThreshold(g);
  // La página es la región clara; el fondo (mesa) suele ser más oscuro.
  const bright = new Uint8Array(w * h);
  let count = 0;
  for (let i = 0; i < d.length; i++) { if (d[i] > t) { bright[i] = 1; count++; } }
  if (count < w * h * 0.08 || count > w * h * 0.985) return null;

  // Componente conexa más grande (recorrido iterativo, sin recursión).
  const label = new Int32Array(w * h).fill(-1);
  let best = -1, bestSize = 0;
  const stack = new Int32Array(w * h);
  for (let start = 0; start < w * h; start++) {
    if (!bright[start] || label[start] >= 0) continue;
    let sp = 0, size = 0;
    stack[sp++] = start; label[start] = start;
    while (sp > 0) {
      const p = stack[--sp]; size++;
      const px = p % w, py = (p / w) | 0;
      if (px > 0 && bright[p - 1] && label[p - 1] < 0) { label[p - 1] = start; stack[sp++] = p - 1; }
      if (px < w - 1 && bright[p + 1] && label[p + 1] < 0) { label[p + 1] = start; stack[sp++] = p + 1; }
      if (py > 0 && bright[p - w] && label[p - w] < 0) { label[p - w] = start; stack[sp++] = p - w; }
      if (py < h - 1 && bright[p + w] && label[p + w] < 0) { label[p + w] = start; stack[sp++] = p + w; }
    }
    if (size > bestSize) { bestSize = size; best = start; }
  }
  if (best < 0 || bestSize < w * h * 0.10) return null;

  // Esquinas por extremos de x+y y x-y (robusto ante rotación moderada).
  let tl = null, tr = null, br = null, bl = null;
  let minSum = Infinity, maxSum = -Infinity, minDif = Infinity, maxDif = -Infinity;
  let touch = 0, edgePix = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (label[y * w + x] !== best) continue;
      const s = x + y, df = x - y;
      if (s < minSum) { minSum = s; tl = [x, y]; }
      if (s > maxSum) { maxSum = s; br = [x, y]; }
      if (df > maxDif) { maxDif = df; tr = [x, y]; }
      if (df < minDif) { minDif = df; bl = [x, y]; }
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touch++;
      edgePix++;
    }
  }
  if (!tl || !tr || !br || !bl) return null;
  // Si la mancha toca mucho el borde, probablemente la página se sale del cuadro.
  if (touch > 2 * (w + h) * 0.55) return null;
  const inv = 1 / scale;
  const quad = [tl, tr, br, bl].map(p => [p[0] * inv, p[1] * inv]);
  // Descartar cuadriláteros degenerados.
  const area = polyArea(quad);
  if (area < gray.w * gray.h * 0.08) return null;
  return quad;
}

function polyArea(q) {
  let a = 0;
  for (let i = 0; i < q.length; i++) {
    const j = (i + 1) % q.length;
    a += q[i][0] * q[j][1] - q[j][0] * q[i][1];
  }
  return Math.abs(a) / 2;
}

/* ---------- enderezado fino (deskew) ----------
   Busca el ángulo que maximiza el contraste entre renglones. */

export function estimateSkew(g, maxDeg) {
  const { g: s } = downscale(g, 700);
  const t = otsuThreshold(s);
  const { d, w, h } = s;
  const ink = new Float32Array(w * h);
  for (let i = 0; i < d.length; i++) ink[i] = d[i] < t ? 1 : 0;
  const lim = maxDeg || 4;
  let bestA = 0, bestScore = -1;
  const score = (deg) => {
    const rad = deg * Math.PI / 180, tn = Math.tan(rad);
    const prof = new Float32Array(h);
    const cx = w / 2, cy = h / 2;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!ink[y * w + x]) continue;
        const yy = Math.round(y + (x - cx) * tn - 0) ;
        if (yy >= 0 && yy < h) prof[yy] += 1;
      }
    }
    let v = 0;
    for (let y = 1; y < h; y++) { const dd = prof[y] - prof[y - 1]; v += dd * dd; }
    return v;
  };
  for (let deg = -lim; deg <= lim; deg += 0.25) {
    const v = score(deg);
    if (v > bestScore) { bestScore = v; bestA = deg; }
  }
  for (let deg = bestA - 0.25; deg <= bestA + 0.25; deg += 0.0625) {
    const v = score(deg);
    if (v > bestScore) { bestScore = v; bestA = deg; }
  }
  return bestA;
}

export function rotate(g, deg) {
  if (!deg) return g;
  const rad = -deg * Math.PI / 180;
  const { w, h } = g;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const cx = w / 2, cy = h / 2;
  const out = new Uint8ClampedArray(w * h).fill(255);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx, dy = y - cy;
      const sx = cx + dx * cos - dy * sin;
      const sy = cy + dx * sin + dy * cos;
      out[y * w + x] = bilinear(g, sx, sy);
    }
  }
  return { d: out, w, h };
}

/* ---------- modo libro: separar la doble página ----------
   El lomo se busca por FALTA DE TINTA, no por sombra: entre los dos
   bloques de texto hay una franja vertical sin letras. Esa señal
   aguanta cualquier iluminación; la sombra del lomo, en cambio,
   desaparece si la luz es pareja. */

export function detectGutter(g) {
  const { g: s, scale } = downscale(g, 900);
  const t = otsuThreshold(s);
  const { d, w, h } = s;
  const ink = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    let n = 0;
    for (let y = 0; y < h; y++) if (d[y * w + x] < t) n++;
    ink[x] = n / h;
  }
  const sm = new Float32Array(w);
  const r = Math.max(2, Math.round(w * 0.004));
  for (let x = 0; x < w; x++) {
    let acc = 0, c = 0;
    for (let k = -r; k <= r; k++) {
      const i = x + k;
      if (i >= 0 && i < w) { acc += ink[i]; c++; }
    }
    sm[x] = acc / c;
  }
  let maxInk = 0;
  for (let x = 0; x < w; x++) if (sm[x] > maxInk) maxInk = sm[x];
  if (maxInk <= 0) return null;
  const thr = maxInk * 0.10;

  // la franja sin tinta más ancha dentro del tercio central
  const xa = Math.round(w * 0.30), xb = Math.round(w * 0.70);
  let best = null, runStart = -1;
  for (let x = xa; x <= xb; x++) {
    const empty = sm[x] < thr;
    if (empty && runStart < 0) runStart = x;
    if ((!empty || x === xb) && runStart >= 0) {
      const end = empty ? x : x - 1;
      const width = end - runStart + 1;
      if (!best || width > best.width) best = { start: runStart, end, width };
      runStart = -1;
    }
  }
  if (!best) return null;
  // Una doble página deja una franja ancha; un simple margen interior no.
  const conf = best.width / w;
  if (conf < 0.035) return null;
  return { x: Math.round(((best.start + best.end) / 2) / scale), confidence: conf };
}

/* Parte la imagen en dos páginas. Devuelve [izquierda, derecha]. */
export function splitSpread(g, gutterX) {
  const cut = Math.max(1, Math.min(g.w - 1, Math.round(gutterX)));
  const mk = (x0, x1) => {
    const w = x1 - x0, d = new Uint8ClampedArray(w * g.h);
    for (let y = 0; y < g.h; y++) d.set(g.d.subarray(y * g.w + x0, y * g.w + x1), y * w);
    return { d, w, h: g.h };
  };
  return [mk(0, cut), mk(cut, g.w)];
}

/* ---------- control de calidad ----------
   Dos fallas distintas, dos medidas distintas:
   - resolución: se mide con el ancho en píxeles de la página ya enderezada.
   - desenfoque: varianza del laplaciano, SIEMPRE medida a un ancho de
     referencia fijo. Sin ese paso la medida sube al bajar la resolución
     y una foto chica parecería más nítida que una grande. */

const REF_W = 1000;

export function sharpness(g) {
  const { g: r } = downscale(g, Math.max(REF_W, Math.round(REF_W * g.h / g.w)));
  const scale = REF_W / r.w;
  const s = scale < 0.98 || scale > 1.02 ? resampleWidth(r, REF_W) : r;
  const { d, w, h } = s;
  let mean = 0;
  for (let i = 0; i < d.length; i++) mean += d[i];
  mean /= d.length;
  let varSum = 0;
  for (let i = 0; i < d.length; i++) { const t = d[i] - mean; varSum += t * t; }
  const contrast = varSum / d.length;
  let lapMean = 0, lapSq = 0, n = 0;
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const v = -4 * d[y * w + x] + d[(y - 1) * w + x] + d[(y + 1) * w + x]
                + d[y * w + x - 1] + d[y * w + x + 1];
      lapMean += v; lapSq += v * v; n++;
    }
  }
  if (!n || contrast < 1e-6) return 0;
  const m = lapMean / n;
  return (lapSq / n - m * m) / contrast;
}

function resampleWidth(g, targetW) {
  const w = targetW, h = Math.max(1, Math.round(g.h * targetW / g.w));
  const d = new Uint8ClampedArray(w * h);
  const sx = g.w / w, sy = g.h / h;
  for (let y = 0; y < h; y++) {
    const gy = Math.min(g.h - 1, y * sy);
    for (let x = 0; x < w; x++) d[y * w + x] = bilinear(g, Math.min(g.w - 1, x * sx), gy);
  }
  return { d, w, h };
}

/* Diagnóstico listo para mostrar: ppp estimados suponiendo una página
   impresa de unos 15.5 cm de ancho, más el nivel de nitidez. */
export function pageQuality(gray) {
  const dpi = Math.round(gray.w / (15.5 / 2.54));
  const sh = sharpness(gray);
  let level = 'ok', msg = '';
  if (gray.w < 1200) { level = 'bad'; msg = `Poca resolución (~${dpi} ppp): el OCR va a fallar. Acercate más a la página.`; }
  else if (gray.w < 1600) { level = 'warn'; msg = `Resolución justa (~${dpi} ppp). Acercate un poco más si podés.`; }
  if (sh < 0.25) { level = 'bad'; msg = 'La foto salió borrosa. Repetila: tocá la pantalla para enfocar y no te movás.'; }
  else if (sh < 0.45 && level !== 'bad') { level = 'warn'; msg = 'Se ve algo movida. Si podés, repetila enfocando antes.'; }
  return { dpi, width: gray.w, sharpness: sh, level, msg };
}

/* ---------- recorte de márgenes en blanco ---------- */

export function trimMargins(g, pad) {
  const t = otsuThreshold(g);
  const { d, w, h } = g;
  let top = h, bottom = -1, left = w, right = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (d[y * w + x] < t) {
        if (y < top) top = y;
        if (y > bottom) bottom = y;
        if (x < left) left = x;
        if (x > right) right = x;
      }
    }
  }
  if (bottom < 0) return g;
  const p = pad === undefined ? Math.round(Math.max(w, h) * 0.015) : pad;
  top = Math.max(0, top - p); left = Math.max(0, left - p);
  bottom = Math.min(h - 1, bottom + p); right = Math.min(w - 1, right + p);
  const nw = right - left + 1, nh = bottom - top + 1;
  if (nw < 32 || nh < 32) return g;
  const out = new Uint8ClampedArray(nw * nh);
  for (let y = 0; y < nh; y++)
    out.set(d.subarray((y + top) * w + left, (y + top) * w + left + nw), y * nw);
  return { d: out, w: nw, h: nh };
}

/* ---------- cadena completa ----------
   mode: 'bw' (texto, lo mejor para OCR) | 'gray' | 'photo' */

export function processPage(gray, quad, opts) {
  const o = Object.assign(
    { mode: 'bw', maxSide: 2600, deskew: true, trim: true, illum: true, k: 0.25 },
    opts || {}
  );
  let img = gray;
  if (quad) {
    const { W, H } = outputSize(quad, o.maxSide);
    const warped = warpPerspective(gray, quad, W, H);
    if (warped) img = warped;
  }
  if (o.deskew) {
    const a = estimateSkew(img);
    if (Math.abs(a) > 0.05) img = rotate(img, a);
  }
  // La calidad se mide sobre el gris ya enderezado, ANTES de binarizar:
  // sobre una imagen en blanco y negro la medida de nitidez no sirve.
  if (o.report) Object.assign(o.report, pageQuality(img));
  if (o.mode === 'photo') return img;
  if (o.illum) img = normalizeIllumination(img);
  if (o.mode === 'bw') img = sauvola(img, undefined, o.k);
  if (o.trim) img = trimMargins(img);
  return img;
}
