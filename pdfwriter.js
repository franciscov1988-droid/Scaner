/* pdfwriter.js — generador mínimo de PDF multipágina, sin librerías.
   Cada página lleva una imagen en escala de grises comprimida con Flate
   (sin pérdida), a 300 ppp. */

const enc = new TextEncoder();

async function deflate(bytes) {
  if (typeof CompressionStream === 'undefined') return null;
  const cs = new CompressionStream('deflate'); // formato zlib = /FlateDecode
  const stream = new Blob([bytes]).stream().pipeThrough(cs);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

function concat(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/* pages: [{ d: Uint8ClampedArray (gris 8 bits), w, h }]  dpi: 300 */
export async function buildPDF(pages, opts) {
  const o = Object.assign({ dpi: 300, title: 'Escaneo' }, opts || {});
  const chunks = [];
  let pos = 0;
  const offsets = [0];
  const push = (bytes) => { chunks.push(bytes); pos += bytes.length; };
  const pushStr = (s) => push(enc.encode(s));
  const obj = (num, body) => { offsets[num] = pos; pushStr(`${num} 0 obj\n${body}\nendobj\n`); };

  pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  // 1 = catálogo, 2 = páginas; luego por cada página: page, contents, image
  const n = pages.length;
  const pageIds = [], contentIds = [], imageIds = [];
  for (let i = 0; i < n; i++) {
    pageIds.push(3 + i * 3);
    contentIds.push(4 + i * 3);
    imageIds.push(5 + i * 3);
  }

  obj(1, `<< /Type /Catalog /Pages 2 0 R >>`);
  obj(2, `<< /Type /Pages /Kids [${pageIds.map(i => `${i} 0 R`).join(' ')}] /Count ${n} >>`);

  for (let i = 0; i < n; i++) {
    const p = pages[i];
    const wpt = (p.w / o.dpi) * 72;
    const hpt = (p.h / o.dpi) * 72;
    obj(pageIds[i],
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${wpt.toFixed(2)} ${hpt.toFixed(2)}] ` +
      `/Resources << /XObject << /Im0 ${imageIds[i]} 0 R >> >> /Contents ${contentIds[i]} 0 R >>`);

    const content = `q\n${wpt.toFixed(2)} 0 0 ${hpt.toFixed(2)} 0 0 cm\n/Im0 Do\nQ\n`;
    const cb = enc.encode(content);
    offsets[contentIds[i]] = pos;
    pushStr(`${contentIds[i]} 0 obj\n<< /Length ${cb.length} >>\nstream\n`);
    push(cb);
    pushStr(`\nendstream\nendobj\n`);

    const raw = new Uint8Array(p.d.buffer ? p.d.buffer.slice(p.d.byteOffset, p.d.byteOffset + p.d.length) : p.d);
    const comp = await deflate(raw);
    const data = comp || raw;
    const filter = comp ? '/Filter /FlateDecode ' : '';
    offsets[imageIds[i]] = pos;
    pushStr(
      `${imageIds[i]} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} ` +
      `/ColorSpace /DeviceGray /BitsPerComponent 8 ${filter}/Length ${data.length} >>\nstream\n`);
    push(data);
    pushStr(`\nendstream\nendobj\n`);
  }

  const infoId = 3 + n * 3;
  const esc = String(o.title).replace(/[\\()]/g, '\\$&');
  obj(infoId, `<< /Title (${esc}) /Producer (Escaner de Libros) >>`);

  const xrefPos = pos;
  const total = infoId + 1;
  let xref = `xref\n0 ${total}\n0000000000 65535 f \n`;
  for (let i = 1; i < total; i++) {
    xref += String(offsets[i] || 0).padStart(10, '0') + ' 00000 n \n';
  }
  xref += `trailer\n<< /Size ${total} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  pushStr(xref);

  return new Blob([concat(chunks)], { type: 'application/pdf' });
}
