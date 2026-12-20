'use strict';
// Pruebas de Cuadre: alta de un cliente nuevo, cierre, mes, fin de la prueba, pago con Stripe (falso) y back office.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const datos = require('../datos');
const stripe = require('../stripe');

process.env.ADMIN_PASSWORD = 'admin-de-prueba-123';
process.env.CORREO_PRUEBA = '1';
process.env.STRIPE_SECRET_KEY = 'sk_test_x';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_prueba';
process.env.STRIPE_PRECIO_MES = 'price_mes';
process.env.STRIPE_PRECIO_ANO = 'price_ano';

// Stripe falso: apunta lo que le piden y responde como Stripe
const pedidos = [];
let subFalsa = null;
const falso = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
    pedidos.push({ ruta: req.url, cuerpo: new URLSearchParams(b) });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/customers') return res.end(JSON.stringify({ id: 'cus_1' }));
    if (req.url === '/v1/checkout/sessions') return res.end(JSON.stringify({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' }));
    if (req.url === '/v1/billing_portal/sessions') return res.end(JSON.stringify({ url: 'https://billing.stripe.com/p/1' }));
    if (req.url.startsWith('/v1/subscriptions/')) return res.end(JSON.stringify(subFalsa));
    res.statusCode = 404; res.end('{}');
  });
});

let base, srv;
test.before(async () => {
  await new Promise((r) => falso.listen(0, r));
  process.env.STRIPE_API = 'http://127.0.0.1:' + falso.address().port;
  datos.abrir(':memory:');
  const { crearApp } = require('../server');
  srv = crearApp().listen(0);
  await new Promise((r) => srv.on('listening', r));
  base = 'http://127.0.0.1:' + srv.address().port;
});
test.after(() => { srv.close(); falso.close(); });

function cliente() {
  let cookie = '';
  return async (ruta, cuerpo, extra = {}) => {
    const r = await fetch(base + ruta, {
      method: cuerpo !== undefined ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', cookie, ...extra },
      body: cuerpo !== undefined ? (typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo)) : undefined,
      redirect: 'manual',
    });
    const sc = r.headers.getSetCookie?.() || [];
    for (const c of sc) { const kv = c.split(';')[0]; if (kv.endsWith('=')) continue; cookie = cookie.split('; ').filter((x) => x && !x.startsWith(kv.split('=')[0] + '=')).concat(kv).join('; '); }
    let j = null; const t = await r.text(); try { j = JSON.parse(t); } catch { j = t; }
    return { status: r.status, j, location: r.headers.get('location') };
  };
}

const ALTA = { nombre: 'Tono', bar: 'Bar Tono', ciudad: 'Donostia', cajas: '1', email: 'tono@bartono.es', clave: 'clave-segura-1', acepto: true };

test('un cliente nuevo se da de alta y entra directo con 14 días de prueba', async () => {
  const c = cliente();
  const r = await c('/api/alta', ALTA);
  assert.equal(r.status, 200);
  const yo = await c('/api/yo');
  assert.equal(yo.j.bar, 'Bar Tono');
  assert.equal(yo.j.acceso.puede, true);
  assert.equal(yo.j.acceso.enPrueba, true);
  assert.equal(yo.j.acceso.diasPrueba, 14);
  assert.equal((await c('/app')).status, 200);
});

test('no deja dos cuentas con el mismo email ni datos malos', async () => {
  const c = cliente();
  assert.equal((await c('/api/alta', { ...ALTA, email: 'TONO@bartono.es' })).status, 409);
  assert.equal((await c('/api/alta', { ...ALTA, email: 'otro@x.es', clave: 'corta' })).status, 400);
  assert.equal((await c('/api/alta', { ...ALTA, email: 'otro@x.es', acepto: false })).status, 400);
  assert.equal((await c('/api/yo')).status, 401);
});

test('entrar y salir', async () => {
  const c = cliente();
  assert.equal((await c('/api/entrar', { email: 'tono@bartono.es', clave: 'mala-clave-xx' })).status, 401);
  assert.equal((await c('/api/entrar', { email: 'Tono@BarTono.es', clave: 'clave-segura-1' })).status, 200);
  assert.equal((await c('/api/yo')).status, 200);
  await c('/api/salir', {});
  assert.equal((await c('/api/yo')).status, 401);
});

test('guarda el cierre y calcula el descuadre en el servidor', async () => {
  const c = cliente();
  await c('/api/entrar', { email: 'tono@bartono.es', clave: 'clave-segura-1' });
  const r = await c('/api/cierres', {
    fondo: 200, zTotal: 1452.3, zTarjeta: 893.8, fondoSiguiente: 200,
    gastos: [{ tipo: 'prov', quien: 'Panadería', imp: 40 }, { tipo: 'prov', quien: 'Hielo', imp: 12 }],
    recuento: { 50: 10, 20: 9, 5: 4, 0.5: 1 }, // 500+180+20+0,50 = 700,50
  });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  // esperado = 200 + 1452,30 − 893,80 − 52 = 706,50 · contado 700,50 · falta 6
  assert.equal(r.j.esperado, 706.5);
  assert.equal(r.j.contado, 700.5);
  assert.equal(r.j.descuadre, -6);
  const mes = await c('/api/cierres');
  assert.equal(mes.j.resumen.cierres, 1);
  assert.equal(mes.j.porPersona[0].quien, 'Tono');
  assert.equal((await c('/api/yo')).j.fondoSugerido, 200);
});

test('al acabar la prueba no deja cerrar y pide pagar', async () => {
  const c = cliente();
  await c('/api/entrar', { email: 'tono@bartono.es', clave: 'clave-segura-1' });
  const id = datos.usuarios.porEmail('tono@bartono.es').cuenta_id;
  datos.cuentas.ponerPruebaHasta(id, new Date(Date.now() - 1000).toISOString());
  const yo = await c('/api/yo');
  assert.equal(yo.j.acceso.puede, false);
  assert.equal(yo.j.acceso.motivo, 'prueba_acabada');
  const r = await c('/api/cierres', { zTotal: 10 });
  assert.equal(r.status, 402);
  assert.equal((await c('/api/cierres')).status, 200); // el historial se sigue viendo
});

test('pago con Stripe: abre el pago y al cobrar se activa la cuenta', async () => {
  const c = cliente();
  await c('/api/entrar', { email: 'tono@bartono.es', clave: 'clave-segura-1' });
  const r = await c('/api/pago', { plan: 'ano' });
  assert.equal(r.status, 200);
  assert.match(r.j.url, /checkout\.stripe\.com/);
  const cs = pedidos.find((p) => p.ruta === '/v1/checkout/sessions').cuerpo;
  assert.equal(cs.get('mode'), 'subscription');
  assert.equal(cs.get('line_items[0][price]'), 'price_ano');
  assert.equal(cs.get('customer'), 'cus_1');

  const id = datos.usuarios.porEmail('tono@bartono.es').cuenta_id;
  subFalsa = { id: 'sub_1', customer: 'cus_1', status: 'active', current_period_end: Math.floor(Date.now() / 1000) + 365 * 86400, metadata: { plan: 'ano', cuenta_id: String(id) } };
  const ev = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed', data: { object: { mode: 'subscription', subscription: 'sub_1', client_reference_id: String(id) } } });
  // sin firma buena: fuera
  assert.equal((await c('/api/stripe/webhook', ev, { 'stripe-signature': 't=1,v1=mala' })).status, 400);
  const ok = await c('/api/stripe/webhook', ev, { 'stripe-signature': stripe.firmar(ev, 'whsec_prueba') });
  assert.equal(ok.status, 200);
  // repetido: no hace nada
  assert.equal((await c('/api/stripe/webhook', ev, { 'stripe-signature': stripe.firmar(ev, 'whsec_prueba') })).j.repetido, true);
  const yo = await c('/api/yo');
  assert.equal(yo.j.acceso.puede, true);
  assert.equal(yo.j.acceso.estado, 'activa');
  assert.equal(yo.j.acceso.plan, 'ano');
  assert.equal((await c('/api/cierres', { zTotal: 10, recuento: { 10: 1 } })).status, 200);
  assert.equal((await c('/api/portal', {})).status, 200);
});

test('si deja de pagar, se corta', async () => {
  const c = cliente();
  await c('/api/entrar', { email: 'tono@bartono.es', clave: 'clave-segura-1' });
  subFalsa = { ...subFalsa, status: 'past_due' };
  const ev = JSON.stringify({ id: 'evt_2', type: 'customer.subscription.updated', data: { object: subFalsa } });
  await c('/api/stripe/webhook', ev, { 'stripe-signature': stripe.firmar(ev, 'whsec_prueba') });
  const yo = await c('/api/yo');
  assert.equal(yo.j.acceso.puede, false);
  assert.equal(yo.j.acceso.motivo, 'impago');
});

test('no deja pagar dos veces ni fechas raras', async () => {
  const c = cliente();
  await c('/api/entrar', { email: 'tono@bartono.es', clave: 'clave-segura-1' });
  assert.equal((await c('/api/pago', { plan: 'mes' })).status, 409);
  const id = datos.usuarios.porEmail('tono@bartono.es').cuenta_id;
  datos.cuentas.ponerSuscripcion(id, { sub: 'sub_1', estado: 'activa', plan: 'ano', pagadoHasta: null });
  for (const fecha of ['2026-13-01', '2026-02-31', '1999-01-01']) assert.equal((await c('/api/cierres', { fecha, zTotal: 1 })).status, 400, fecha);
  // un pago que no llegó a empezar no cambia nada
  subFalsa = { id: 'sub_9', customer: 'cus_1', status: 'incomplete_expired', metadata: {} };
  const ev = JSON.stringify({ id: 'evt_9', type: 'customer.subscription.updated', data: { object: subFalsa } });
  await c('/api/stripe/webhook', ev, { 'stripe-signature': stripe.firmar(ev, 'whsec_prueba') });
  assert.equal((await c('/api/yo')).j.acceso.estado, 'activa');
});

test('back office: contraseña, listado y acciones', async () => {
  const c = cliente();
  assert.equal((await c('/api/admin/cuentas')).status, 401);
  assert.equal((await c('/api/admin/entrar', { clave: 'mala' })).status, 401);
  assert.equal((await c('/api/admin/entrar', { clave: 'admin-de-prueba-123' })).status, 200);
  const otro = cliente();
  await otro('/api/alta', { ...ALTA, email: 'leire@barleire.es', bar: 'Bar Leire' });
  const l = await c('/api/admin/cuentas');
  assert.equal(l.status, 200);
  assert.equal(l.j.resumen.total, 2);
  assert.equal(l.j.resumen.enPrueba, 1);
  assert.equal(l.j.resumen.activas, 1);
  const leire = l.j.cuentas.find((x) => x.bar === 'Bar Leire');
  assert.equal(leire.email, 'leire@barleire.es');
  assert.equal(leire.clave, undefined);
  // cortar la prueba, regalar acceso, alargar
  await c('/api/admin/cuentas/' + leire.id, { accion: 'bloquear' });
  assert.equal((await otro('/api/yo')).j.acceso.puede, false);
  await c('/api/admin/cuentas/' + leire.id, { accion: 'cortesia', si: true });
  assert.equal((await otro('/api/yo')).j.acceso.estado, 'cortesia');
  await c('/api/admin/cuentas/' + leire.id, { accion: 'cortesia', si: false });
  await c('/api/admin/cuentas/' + leire.id, { accion: 'alargar', dias: 7 });
  assert.equal((await otro('/api/yo')).j.acceso.diasPrueba, 7);
  // nueva contraseña: la saca y entra con la nueva
  await c('/api/admin/cuentas/' + leire.id, { accion: 'clave', clave: 'nueva-clave-99' });
  assert.equal((await otro('/api/yo')).status, 401);
  const n = cliente();
  assert.equal((await n('/api/entrar', { email: 'leire@barleire.es', clave: 'nueva-clave-99' })).status, 200);
});

test('un bar no ve los cierres de otro y la web no deja bajar ficheros del servidor', async () => {
  const c = cliente();
  await c('/api/entrar', { email: 'leire@barleire.es', clave: 'nueva-clave-99' });
  assert.equal((await c('/api/cierres')).j.resumen.cierres, 0);
  for (const ruta of ['/servidor/server.js', '/servidor/datos/cuadre.db', '/.git/config', '/servidor/package.json']) {
    const r = await c(ruta);
    assert.notEqual(r.status, 200, ruta);
  }
  assert.equal((await c('/')).status, 200);
  assert.equal((await c('/tono.jpg')).status, 200);
});

test('«He olvidado la contraseña»: correo con enlace de un solo uso, sin decir si el email existe', async () => {
  const correo = require('../correo');
  const nuevo = cliente();
  const alta = { ...ALTA, email: 'olvido@bartono.es', bar: 'Bar Olvido' };
  assert.strictEqual((await nuevo('/api/alta', alta)).status, 200);
  const antes = correo.enviados.length;

  // un email que no existe responde igual y no manda nada
  const otro = cliente();
  const r0 = await otro('/api/recuperar', { email: 'nadie@bartono.es' });
  assert.strictEqual(r0.status, 200);
  assert.strictEqual(correo.enviados.length, antes);

  const anon = cliente();
  const r1 = await anon('/api/recuperar', { email: 'OLVIDO@bartono.es' });
  assert.strictEqual(r1.status, 200);
  assert.strictEqual(correo.enviados.length, antes + 1);
  const c = correo.enviados.at(-1);
  assert.strictEqual(c.para, 'olvido@bartono.es');
  const t = c.texto.match(/nueva-clave\?t=([\w-]+)/)[1];

  assert.strictEqual((await anon('/api/nueva-clave?t=' + t)).j.valido, true);
  assert.strictEqual((await anon('/api/nueva-clave', { t, clave: 'corta' })).status, 400);
  const ok = await anon('/api/nueva-clave', { t, clave: 'otra-clave-buena' });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual((await anon('/api/yo')).status, 200, 'entra solo tras cambiarla');
  // la sesión de antes queda cerrada
  assert.strictEqual((await nuevo('/api/yo')).status, 401);
  // el enlace no sirve dos veces
  const dos = await cliente()('/api/nueva-clave', { t, clave: 'tercera-clave-1' });
  assert.strictEqual(dos.status, 400);
  assert.strictEqual(dos.j.caducado, true);
  // con la nueva se entra; con la vieja no
  assert.strictEqual((await cliente()('/api/entrar', { email: 'olvido@bartono.es', clave: alta.clave })).status, 401);
  assert.strictEqual((await cliente()('/api/entrar', { email: 'olvido@bartono.es', clave: 'otra-clave-buena' })).status, 200);
});

test('Proveedores y equipo: lista propia de cada bar y control del mes por proveedor y por persona', async () => {
  const a = cliente(), b = cliente();
  assert.strictEqual((await a('/api/alta', { ...ALTA, email: 'eti-a@bartono.es', bar: 'Bar A' })).status, 200);
  assert.strictEqual((await b('/api/alta', { ...ALTA, email: 'eti-b@bartono.es', bar: 'Bar B' })).status, 200);
  assert.strictEqual((await a('/api/etiquetas', { tipo: 'prov', nombre: 'Panadería Ezeiza' })).status, 200);
  await a('/api/etiquetas', { tipo: 'prov', nombre: 'panadería ezeiza' }); // repetido: no se duplica
  const r = await a('/api/etiquetas', { tipo: 'rrhh', nombre: 'Ainhoa' });
  assert.deepStrictEqual(r.j.etiquetas.map((e) => e.tipo + ':' + e.nombre), ['prov:Panadería Ezeiza', 'rrhh:Ainhoa']);
  assert.strictEqual((await a('/api/etiquetas', { tipo: 'otro', nombre: 'x' })).status, 400);
  // el otro bar no ve ni quita lo de este
  assert.strictEqual((await b('/api/etiquetas')).j.etiquetas.length, 0);
  const idA = r.j.etiquetas.find((e) => e.tipo === 'rrhh').id;
  assert.strictEqual((await b('/api/etiquetas/' + idA + '/quitar', {})).status, 404);

  const yo = (await a('/api/yo')).j;
  const c = await a('/api/cierres', { fecha: yo.hoy, fondo: 100, zTotal: 500, zTarjeta: 200, recuento: { 50: 6 },
    gastos: [
      { tipo: 'prov', quien: 'Panadería Ezeiza', imp: 40 },
      { tipo: 'rrhh', quien: 'Ainhoa', concepto: 'adelanto', imp: 50 },
      { tipo: 'rrhh', quien: 'Ainhoa', concepto: 'horas', horas: 3, imp: 36 },
      { tipo: 'otro', quien: 'Farmacia', imp: 4 },
    ] });
  assert.strictEqual(c.status, 200);
  const m = (await a('/api/cierres?mes=' + yo.hoy.slice(0, 7))).j;
  assert.deepStrictEqual(m.porProveedor, [{ quien: 'Panadería Ezeiza', veces: 1, total: 40 }]);
  assert.deepStrictEqual(m.porTrabajador, [{ quien: 'Ainhoa', adelantos: 50, horas: 3, horasImporte: 36, otros: 0, total: 86 }]);
  assert.strictEqual(m.otros, 4);
  // quitar de la lista no borra lo apuntado
  assert.strictEqual((await a('/api/etiquetas/' + idA + '/quitar', {})).status, 200);
  assert.strictEqual((await a('/api/cierres?mes=' + yo.hoy.slice(0, 7))).j.porTrabajador.length, 1);
});
