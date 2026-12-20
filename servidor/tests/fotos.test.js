'use strict';
// Foto a la Z y a los tickets, con una IA de mentira
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const datos = require('../datos');

let respuesta = null, pedidos = 0;
const ia = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
    pedidos++;
    const j = JSON.parse(b);
    assert.equal(j.tool_choice.type, 'tool');
    assert.equal(j.messages[0].content[0].type, 'image');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ content: [{ type: 'tool_use', name: j.tool_choice.name, input: respuesta }] }));
  });
});
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
let base, srv, cookie = '';
async function pedir(ruta, cuerpo, tipo = 'application/json') {
  const r = await fetch(base + ruta, { method: cuerpo ? 'POST' : 'GET', headers: { 'Content-Type': tipo, cookie }, body: cuerpo });
  for (const c of r.headers.getSetCookie?.() || []) if (!c.split(';')[0].endsWith('=')) cookie = c.split(';')[0];
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, j, tipo: r.headers.get('content-type') };
}
test.before(async () => {
  await new Promise((r) => ia.listen(0, r));
  process.env.ANTHROPIC_API = 'http://127.0.0.1:' + ia.address().port;
  process.env.ANTHROPIC_API_KEY = 'clave-de-prueba';
  datos.abrir(':memory:');
  srv = require('../server').crearApp().listen(0); await new Promise((r) => srv.on('listening', r));
  base = 'http://127.0.0.1:' + srv.address().port;
  await pedir('/api/alta', JSON.stringify({ nombre: 'Tono', bar: 'Bar Tono', email: 'fotos@bartono.es', telefono: '600111222', clave: 'clave-segura-1', acepto: true }));
});
test.after(() => { srv.close(); ia.close(); });

test('foto a la Z: rellena total y tarjeta y guarda la foto', async () => {
  respuesta = { es_z: true, total: 1452.3, tarjeta: 893.8, efectivo: 558.5, fecha: '2026-12-19', dudas: '' };
  const r = await pedir('/api/fotos/z', JPG, 'image/jpeg');
  assert.equal(r.status, 200);
  assert.equal(r.j.lectura.total, 1452.3);
  assert.equal(r.j.lectura.tarjeta, 893.8);
  const f = await pedir('/api/fotos/' + r.j.foto);
  assert.equal(f.status, 200); assert.match(f.tipo, /image\/jpeg/);
  const c = await pedir('/api/cierres', JSON.stringify({ zTotal: 1452.3, zTarjeta: 893.8, zFoto: r.j.foto, recuento: { 10: 1 } }));
  assert.equal(c.status, 200);
  const mes = await pedir('/api/cierres');
  assert.equal(mes.j.cierres[0].zFoto, r.j.foto);
});

test('foto a un ticket: lee proveedor e importe; la IA no puede colar cifras raras', async () => {
  respuesta = { es_ticket: true, proveedor: 'Panadería Ezeiza', importe: 40, tipo: 'prov', concepto: 'pan', fecha: null, dudas: '' };
  const r = await pedir('/api/fotos/ticket', JPG, 'image/jpeg');
  assert.equal(r.j.lectura.proveedor, 'Panadería Ezeiza'); assert.equal(r.j.lectura.importe, 40);
  respuesta = { es_ticket: true, proveedor: 'x', importe: -5, tipo: 'raro', concepto: null, fecha: 'ayer', dudas: '' };
  const m = await pedir('/api/fotos/ticket', JPG, 'image/jpeg');
  assert.equal(m.j.lectura.importe, null); assert.equal(m.j.lectura.tipo, 'prov'); assert.equal(m.j.lectura.fecha, null);
});

test('no acepta lo que no es una foto ni enseña fotos de otro bar', async () => {
  assert.equal((await pedir('/api/fotos/z', Buffer.from('hola'), 'image/jpeg')).status, 400);
  respuesta = { es_z: true, total: 1, tarjeta: 0, efectivo: 1, fecha: null, dudas: '' };
  const r = await pedir('/api/fotos/z', JPG, 'image/jpeg');
  const mio = cookie; cookie = '';
  await pedir('/api/alta', JSON.stringify({ nombre: 'Otro', bar: 'Otro bar', email: 'otro@bar.es', telefono: '600111333', clave: 'clave-segura-2', acepto: true }));
  assert.equal((await pedir('/api/fotos/' + r.j.foto)).status, 404);
  cookie = mio;
});

test('sin clave de IA guarda la foto y pide escribir a mano', async () => {
  const k = process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_API_KEY;
  const antes = pedidos;
  const r = await pedir('/api/fotos/ticket', JPG, 'image/jpeg');
  assert.equal(r.status, 200); assert.equal(r.j.lectura, null); assert.ok(r.j.foto); assert.match(r.j.motivo, /a mano/);
  assert.equal(pedidos, antes);
  process.env.ANTHROPIC_API_KEY = k;
});
