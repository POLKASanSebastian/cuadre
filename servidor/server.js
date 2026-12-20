'use strict';
// Cuadre — server.js: la web, las cuentas, los cierres y el cobro.
// Arranque: DATA_DIR (carpeta de la base), PORT, URL_BASE (https://... sin barra final), DIAS_PRUEBA (14) y las de Stripe.
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const datos = require('./datos');
const stripe = require('./stripe');
const correo = require('./correo');
const lector = require('./lector');
const fs = require('fs');

const DIAS_PRUEBA = Number(process.env.DIAS_PRUEBA) || 14;
const DIAS_SESION = 60;
const COOKIE = 'cuadre_s';
const DEN = [50, 20, 10, 5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01, 100, 200, 500];
const ZONA = process.env.ZONA_HORARIA || 'Europe/Madrid';
const CONCEPTOS = { adelanto: 'Adelanto', horas: 'Horas', otro: 'Otro' }; // salidas de caja al personal

const token = () => crypto.randomBytes(24).toString('base64url');
const huella = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const num = (v) => { const n = Number(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? n : 0; };
const texto = (v, max = 120) => String(v ?? '').trim().slice(0, max);
const hoyISO = () => new Intl.DateTimeFormat('en-CA', { timeZone: ZONA }).format(new Date());

/* ---------- contraseñas ---------- */
// scrypt asíncrono: no congela el servidor mientras comprueba contraseñas
const scrypt = require('util').promisify(crypto.scrypt);
async function hashClave(c) {
  const sal = crypto.randomBytes(12).toString('hex');
  return sal + ':' + (await scrypt(String(c), sal, 32)).toString('hex');
}
async function claveOk(c, h) {
  const [sal, k] = String(h || '').split(':');
  if (!sal || !k) return false;
  const a = await scrypt(String(c), sal, 32), b = Buffer.from(k, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const HASH_FALSO = 'f0f0f0f0f0f0f0f0f0f0f0f0:' + '00'.repeat(32);

/* ---------- freno a los intentos (en memoria, 10 minutos) ---------- */
const intentos = new Map();
function frenado(k, max) {
  const i = intentos.get(k);
  return !!i && i.n >= max && Date.now() - i.t < 10 * 60e3;
}
function apuntar(k) {
  const i = intentos.get(k);
  intentos.set(k, { n: i && Date.now() - i.t < 10 * 60e3 ? i.n + 1 : 1, t: Date.now() });
}
setInterval(() => { for (const [k, i] of intentos) if (Date.now() - i.t > 11 * 60e3) intentos.delete(k); datos.sesiones.limpiar(); datos.recuperaciones.limpiar(); }, 60e3).unref();

/* ---------- sesión ---------- */
function leerCookie(req) {
  const m = (req.headers.cookie || '').split(/;\s*/).find((x) => x.startsWith(COOKIE + '='));
  return m ? decodeURIComponent(m.slice(COOKIE.length + 1)) : null;
}
function abrirSesion(req, res, usuarioId) {
  const t = token();
  datos.sesiones.crear(huella(t), usuarioId, new Date(Date.now() + DIAS_SESION * 86400e3).toISOString());
  datos.usuarios.tocar(usuarioId);
  const seguro = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.append('Set-Cookie', `${COOKIE}=${t}; Path=/; Max-Age=${DIAS_SESION * 86400}; HttpOnly; SameSite=Lax${seguro}`);
}
function quien(req) {
  const t = leerCookie(req);
  if (!t) return null;
  const s = datos.sesiones.ver(huella(t));
  if (!s) return null;
  const u = datos.usuarios.ver(s.usuario_id);
  if (!u) return null;
  return { usuario: u, cuenta: datos.cuentas.ver(u.cuenta_id) };
}

// ¿Puede hacer cierres? Prueba en vigor o suscripción activa.
function acceso(cuenta) {
  const finPrueba = new Date(cuenta.prueba_hasta).getTime();
  const diasPrueba = Math.max(0, Math.ceil((finPrueba - Date.now()) / 86400e3));
  const enPrueba = cuenta.estado === 'prueba' && Date.now() < finPrueba;
  const puede = enPrueba || cuenta.estado === 'activa' || cuenta.cortesia === 1;
  let motivo = null;
  if (!puede) motivo = cuenta.estado === 'impago' ? 'impago' : cuenta.estado === 'cancelada' ? 'cancelada' : 'prueba_acabada';
  return { puede, enPrueba, diasPrueba, motivo, estado: cuenta.cortesia === 1 && cuenta.estado !== 'activa' ? 'cortesia' : cuenta.estado, plan: cuenta.plan, pagadoHasta: cuenta.pagado_hasta, pruebaHasta: cuenta.prueba_hasta };
}

function necesitaSesion(req, res, next) {
  const q = quien(req);
  if (!q) return res.status(401).json({ error: 'Entra con tu email y contraseña.' });
  req.u = q.usuario; req.c = q.cuenta;
  next();
}
function necesitaAcceso(req, res, next) {
  if (!acceso(req.c).puede) return res.status(402).json({ error: 'Tu prueba ha terminado. Elige un plan para seguir cerrando caja.', pago: true });
  next();
}

function urlBase(req) {
  return (process.env.URL_BASE || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`).replace(/\/$/, '');
}

/* ---------- la aplicación ---------- */
function crearApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'same-origin');
    res.set('X-Frame-Options', 'SAMEORIGIN');
    next();
  });

  // El webhook de Stripe necesita el cuerpo tal cual para comprobar la firma: va antes de express.json
  app.post('/api/stripe/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    const cuerpo = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!stripe.firmaValida(cuerpo, req.get('stripe-signature'), process.env.STRIPE_WEBHOOK_SECRET)) return res.status(400).send('firma');
    let ev;
    try { ev = JSON.parse(cuerpo); } catch { return res.status(400).send('json'); }
    if (!datos.eventos.nuevo(ev.id)) return res.json({ repetido: true });
    try {
      await tratarEvento(ev);
      res.json({ ok: true });
    } catch (e) {
      datos.eventos.borrar(ev.id); // que Stripe lo pueda reintentar
      console.error('webhook', ev.type, e.message);
      res.status(500).json({ error: 'webhook' });
    }
  });

  app.use(express.json({ limit: '200kb' }));

  app.get('/api/salud', (req, res) => res.json({ ok: true, stripe: stripe.configurado(), correo: correo.configurado() }));

  app.post('/api/alta', async (req, res) => {
    const b = req.body || {};
    const ip = req.ip;
    if (frenado('alta:' + ip, 10)) return res.status(429).json({ error: 'Demasiadas altas seguidas. Prueba en unos minutos.' });
    if (b.web) return res.json({ ok: true }); // casilla trampa para robots
    const nombre = texto(b.nombre, 80), bar = texto(b.bar, 80), email = texto(b.email, 160).toLowerCase();
    const telefono = texto(b.telefono, 30), ciudad = texto(b.ciudad, 80), cajas = texto(b.cajas, 20);
    const clave = String(b.clave ?? '');
    if (!nombre || !bar) return res.status(400).json({ error: 'Pon tu nombre y el de tu bar.' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Revisa el email.' });
    if (clave.length < 8 || clave.length > 200) return res.status(400).json({ error: 'La contraseña tiene que tener al menos 8 caracteres.' });
    if (!b.acepto) return res.status(400).json({ error: 'Acepta las condiciones para continuar.' });
    if (datos.usuarios.porEmail(email)) return res.status(409).json({ error: 'Ya hay una cuenta con ese email. Entra con tu contraseña.' });
    apuntar('alta:' + ip);
    const h = await hashClave(clave);
    if (datos.usuarios.porEmail(email)) return res.status(409).json({ error: 'Ya hay una cuenta con ese email. Entra con tu contraseña.' });
    const usuarioId = datos.transaccion(() => {
      const cuentaId = datos.cuentas.crear({ bar, ciudad, cajas, telefono, diasPrueba: DIAS_PRUEBA });
      return datos.usuarios.crear({ cuentaId, nombre, email, clave: h });
    });
    abrirSesion(req, res, usuarioId);
    console.log('alta', bar, ciudad || '');
    res.json({ ok: true });
  });

  app.post('/api/entrar', async (req, res) => {
    const email = texto(req.body?.email, 160).toLowerCase();
    const clave = String(req.body?.clave ?? '');
    if (frenado('e:' + email, 5) || frenado('ip:' + req.ip, 20)) return res.status(429).json({ error: 'Demasiados intentos. Espera 10 minutos.' });
    const u = datos.usuarios.porEmail(email);
    const ok = (await claveOk(clave, u ? u.clave : HASH_FALSO)) && !!u;
    if (!ok) {
      apuntar('e:' + email); apuntar('ip:' + req.ip);
      await new Promise((r) => setTimeout(r, 300));
      return res.status(401).json({ error: 'Email o contraseña incorrectos.' });
    }
    intentos.delete('e:' + email);
    abrirSesion(req, res, u.id);
    res.json({ ok: true });
  });

  /* ---------- «He olvidado la contraseña» ---------- */
  // Siempre la misma respuesta, exista o no la cuenta: así nadie puede averiguar qué emails están dados de alta.
  const MINUTOS_ENLACE = 60;
  app.post('/api/recuperar', async (req, res) => {
    const email = texto(req.body?.email, 160).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Revisa el email.' });
    if (!correo.configurado()) return res.status(503).json({ error: 'Ahora mismo no podemos mandar el correo. Inténtalo dentro de un rato.' });
    if (frenado('rip:' + req.ip, 10) || frenado('re:' + email, 3)) return res.status(429).json({ error: 'Ya te hemos mandado el correo. Espera 10 minutos antes de pedir otro.' });
    apuntar('rip:' + req.ip); apuntar('re:' + email);
    const u = datos.usuarios.porEmail(email);
    if (u) {
      const t = token();
      datos.recuperaciones.crear(huella(t), u.id, new Date(Date.now() + MINUTOS_ENLACE * 60e3).toISOString());
      const enlace = `${urlBase(req)}/nueva-clave?t=${t}`;
      const asunto = 'Cambia tu contraseña de Cuadre';
      const textoCorreo = `Hola ${u.nombre}:\n\nHas pedido cambiar la contraseña de Cuadre. Abre este enlace y elige una nueva:\n\n${enlace}\n\nEl enlace vale ${MINUTOS_ENLACE} minutos y solo una vez. Si no lo has pedido tú, no hagas nada: tu contraseña no cambia.\n\nCuadre`;
      const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
      const html = `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#1E2A2C;max-width:480px">
<p>Hola ${esc(u.nombre)}:</p><p>Has pedido cambiar la contraseña de Cuadre.</p>
<p><a href="${esc(enlace)}" style="display:inline-block;background:#14636D;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold">Elegir contraseña nueva</a></p>
<p style="color:#55676A;font-size:14px">El enlace vale ${MINUTOS_ENLACE} minutos y solo una vez. Si no lo has pedido tú, no hagas nada: tu contraseña no cambia.</p></div>`;
      try { await correo.enviar({ para: u.email, asunto, texto: textoCorreo, html }); }
      catch (e) { console.error('No se ha podido mandar el correo de la contraseña:', e.message); }
    }
    res.json({ ok: true });
  });
  app.get('/api/nueva-clave', (req, res) => res.json({ valido: !!datos.recuperaciones.ver(huella(texto(req.query.t, 100))) }));
  app.post('/api/nueva-clave', async (req, res) => {
    const t = texto(req.body?.t, 100), nueva = String(req.body?.clave ?? '');
    if (frenado('nip:' + req.ip, 20)) return res.status(429).json({ error: 'Demasiados intentos. Espera 10 minutos.' });
    const r = t && datos.recuperaciones.ver(huella(t));
    if (!r) { apuntar('nip:' + req.ip); return res.status(400).json({ error: 'Este enlace ya no vale. Pide otro desde «¿Has olvidado la contraseña?».', caducado: true }); }
    if (nueva.length < 8) return res.status(400).json({ error: 'La contraseña tiene que tener al menos 8 caracteres.' });
    const h = await hashClave(nueva);
    if (!datos.recuperaciones.ver(huella(t))) return res.status(400).json({ error: 'Este enlace ya no vale. Pide otro.', caducado: true });
    datos.recuperaciones.usar(huella(t));
    datos.usuarios.ponerClave(r.usuario_id, h);
    datos.sesiones.deUsuario(r.usuario_id); // fuera de todos los móviles donde estaba dentro
    abrirSesion(req, res, r.usuario_id);
    res.json({ ok: true });
  });

  app.post('/api/salir', (req, res) => {
    const t = leerCookie(req);
    if (t) datos.sesiones.borrar(huella(t));
    res.append('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    res.json({ ok: true });
  });

  app.get('/api/yo', necesitaSesion, (req, res) => {
    const ultimo = datos.cierres.ultimo(req.c.id);
    res.json({
      usuario: { nombre: req.u.nombre, email: req.u.email },
      bar: req.c.bar,
      acceso: acceso(req.c),
      pagoDisponible: stripe.configurado(),
      lecturaFotos: lector.disponible(),
      hoy: hoyISO(),
      fondoSugerido: ultimo ? ultimo.fondo_siguiente : null,
    });
  });

  app.post('/api/cierres', necesitaSesion, necesitaAcceso, (req, res) => {
    const b = req.body || {};
    const hoy = hoyISO();
    const fecha = /^\d{4}-\d{2}-\d{2}$/.test(b.fecha || '') ? b.fecha : hoy;
    const dias = (Date.parse(hoy) - Date.parse(fecha)) / 86400e3;
    if (!Number.isFinite(dias) || dias < 0 || dias > 7 || new Date(fecha + 'T00:00:00Z').toISOString().slice(0, 10) !== fecha) return res.status(400).json({ error: 'Solo se puede cerrar hoy o uno de los últimos 7 días.' });
    const gastos = (Array.isArray(b.gastos) ? b.gastos : []).slice(0, 60)
      .map((g) => {
        const tipo = ['prov', 'rrhh', 'otro'].includes(g?.tipo) ? g.tipo : 'otro';
        const x = { tipo, quien: texto(g?.quien, 60) || 'Gasto', imp: r2(Math.max(0, num(g?.imp))), nota: texto(g?.nota, 120) };
        if (g?.foto && datos.fotos.ver(req.c.id, String(g.foto))) x.foto = String(g.foto);
        if (tipo === 'rrhh') {
          x.concepto = CONCEPTOS[g?.concepto] ? g.concepto : 'otro';
          const h = r2(num(g?.horas));
          if (x.concepto === 'horas' && h > 0 && h < 200) x.horas = h;
        }
        return x;
      })
      .filter((g) => g.imp > 0);
    const recuento = {};
    for (const v of DEN) {
      const n = Math.floor(num(b.recuento?.[String(v)]));
      if (n > 0 && n < 100000) recuento[String(v)] = n;
    }
    const fondo = r2(num(b.fondo)), zTotal = r2(num(b.zTotal)), zTarjeta = r2(num(b.zTarjeta));
    if (zTarjeta > zTotal) return res.status(400).json({ error: 'La tarjeta no puede ser más que el total de la Z.' });
    const totalGastos = r2(gastos.reduce((a, g) => a + g.imp, 0));
    const esperado = r2(fondo + zTotal - zTarjeta - totalGastos);
    const contado = r2(Object.entries(recuento).reduce((a, [v, n]) => a + Number(v) * n, 0));
    const descuadre = r2(contado - esperado);
    const c = {
      cuentaId: req.c.id, usuarioId: req.u.id, fecha, quien: texto(b.quien, 60) || req.u.nombre,
      fondo, zTotal, zTarjeta, gastos, recuento, totalGastos, esperado, contado, descuadre,
      fondoSiguiente: r2(Math.max(0, num(b.fondoSiguiente))), nota: texto(b.nota, 300),
      zFoto: b.zFoto && datos.fotos.ver(req.c.id, String(b.zFoto)) ? String(b.zFoto) : null,
    };
    datos.cierres.guardar(c);
    res.json({ ok: true, fecha, esperado, contado, descuadre, totalGastos, retirar: r2(Math.max(0, contado - c.fondoSiguiente)) });
  });

  app.get('/api/cierres', necesitaSesion, (req, res) => {
    const mes = /^\d{4}-\d{2}$/.test(req.query.mes || '') ? req.query.mes : hoyISO().slice(0, 7);
    const filas = datos.cierres.delMes(req.c.id, mes).map((f) => ({
      fecha: f.fecha, quien: f.quien, fondo: f.fondo, zTotal: f.z_total, zTarjeta: f.z_tarjeta,
      gastos: JSON.parse(f.gastos), totalGastos: f.total_gastos, esperado: f.esperado, contado: f.contado,
      descuadre: f.descuadre, nota: f.nota, zFoto: f.z_foto || null,
    }));
    const porPersona = {};
    for (const f of filas) {
      const p = (porPersona[f.quien] ||= { quien: f.quien, cierres: 0, descuadre: 0, cuadrados: 0 });
      p.cierres++; p.descuadre = r2(p.descuadre + f.descuadre); if (Math.abs(f.descuadre) < 0.01) p.cuadrados++;
    }
    // Lo que ha salido de caja en el mes: por proveedor y por trabajador (adelantos y horas para la nómina)
    const porProveedor = {}, porTrabajador = {};
    let otros = 0;
    for (const f of filas) for (const g of f.gastos) {
      const k = String(g.quien).trim();
      if (g.tipo === 'prov') { const p = (porProveedor[k.toLowerCase()] ||= { quien: k, veces: 0, total: 0 }); p.veces++; p.total = r2(p.total + g.imp); }
      else if (g.tipo === 'rrhh') {
        const p = (porTrabajador[k.toLowerCase()] ||= { quien: k, adelantos: 0, horas: 0, horasImporte: 0, otros: 0, total: 0 });
        if (g.concepto === 'adelanto') p.adelantos = r2(p.adelantos + g.imp);
        else if (g.concepto === 'horas') { p.horasImporte = r2(p.horasImporte + g.imp); p.horas = r2(p.horas + (g.horas || 0)); }
        else p.otros = r2(p.otros + g.imp);
        p.total = r2(p.total + g.imp);
      } else otros = r2(otros + g.imp);
    }
    const ordenar = (o) => Object.values(o).sort((a, b) => b.total - a.total);
    res.json({
      mes, cierres: filas,
      resumen: {
        cierres: filas.length,
        descuadre: r2(filas.reduce((a, f) => a + f.descuadre, 0)),
        gastos: r2(filas.reduce((a, f) => a + f.totalGastos, 0)),
        ventas: r2(filas.reduce((a, f) => a + f.zTotal, 0)),
        cuadrados: filas.filter((f) => Math.abs(f.descuadre) < 0.01).length,
      },
      porPersona: Object.values(porPersona),
      porProveedor: ordenar(porProveedor), porTrabajador: ordenar(porTrabajador), otros,
    });
  });

  /* ---------- proveedores y equipo del bar (para apuntar gastos con un toque) ---------- */
  app.get('/api/etiquetas', necesitaSesion, (req, res) => res.json({ etiquetas: datos.etiquetas.listar(req.c.id) }));
  app.post('/api/etiquetas', necesitaSesion, (req, res) => {
    const tipo = req.body?.tipo, nombre = texto(req.body?.nombre, 60);
    if (!['prov', 'rrhh'].includes(tipo)) return res.status(400).json({ error: 'Elige si es un proveedor o alguien del equipo.' });
    if (!nombre) return res.status(400).json({ error: tipo === 'prov' ? 'Pon el nombre del proveedor.' : 'Pon el nombre de la persona.' });
    if (datos.etiquetas.cuantas(req.c.id) >= 200) return res.status(400).json({ error: 'Ya tienes 200 en la lista. Quita alguno antes.' });
    const id = datos.etiquetas.crear(req.c.id, tipo, nombre);
    res.json({ ok: true, id, etiquetas: datos.etiquetas.listar(req.c.id) });
  });
  app.post('/api/etiquetas/:id/quitar', necesitaSesion, (req, res) => {
    if (!datos.etiquetas.archivar(req.c.id, Number(req.params.id))) return res.status(404).json({ error: 'No existe.' });
    res.json({ ok: true, etiquetas: datos.etiquetas.listar(req.c.id) });
  });

  /* ---------- fotos: la Z y los tickets ---------- */
  const MAX_LECTURAS_DIA = Number(process.env.MAX_LECTURAS_DIA) || 80;
  const tipoImagen = (b) => {
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length > 8 && b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    if (b.length > 12 && b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP') return 'image/webp';
    return null;
  };
  app.post('/api/fotos/:tipo', necesitaSesion, necesitaAcceso, express.raw({ type: () => true, limit: '8mb' }), async (req, res) => {
    const tipo = req.params.tipo === 'z' ? 'z' : req.params.tipo === 'ticket' ? 'ticket' : null;
    if (!tipo) return res.status(404).json({ error: 'No existe.' });
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const mime = tipoImagen(buf);
    if (!mime) return res.status(400).json({ error: 'Eso no parece una foto. Prueba otra vez.' });
    const id = crypto.randomBytes(12).toString('base64url');
    const carpeta = path.join(datos.fotos.carpeta(), String(req.c.id));
    fs.mkdirSync(carpeta, { recursive: true });
    const archivo = id + (mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg');
    fs.writeFileSync(path.join(carpeta, archivo), buf);
    datos.fotos.guardar({ id, cuentaId: req.c.id, tipo, archivo, mime });
    if (!lector.disponible()) return res.json({ foto: id, lectura: null, motivo: 'La lectura automática aún no está activada. Escribe los números a mano.' });
    if (datos.lecturas.sumar(req.c.id, hoyISO()) > MAX_LECTURAS_DIA) return res.json({ foto: id, lectura: null, motivo: 'Has llegado al máximo de fotos leídas de hoy. Escribe los números a mano.' });
    try {
      const l = await lector.leer(tipo, buf.toString('base64'), mime);
      datos.fotos.ponerLectura(id, l);
      res.json({ foto: id, lectura: l, motivo: l.valido ? null : (tipo === 'z' ? 'No parece una Z. Revisa los números.' : 'No parece un ticket. Revisa los datos.') });
    } catch (e) {
      console.error('lectura', tipo, e.message);
      res.json({ foto: id, lectura: null, motivo: 'No he podido leer la foto. Escribe los números a mano.' });
    }
  });
  app.get('/api/fotos/:id', necesitaSesion, (req, res) => {
    const f = datos.fotos.ver(req.c.id, String(req.params.id));
    if (!f) return res.status(404).json({ error: 'No existe.' });
    res.set('Cache-Control', 'private, max-age=86400');
    res.type(f.tipo_mime).sendFile(path.join(datos.fotos.carpeta(), String(req.c.id), f.archivo));
  });

  /* ---------- cobro ---------- */
  app.post('/api/pago', necesitaSesion, async (req, res) => {
    if (!stripe.configurado()) return res.status(503).json({ error: 'El pago con tarjeta aún no está activado. Escríbenos y te damos acceso.' });
    if (['activa', 'impago'].includes(req.c.estado) && req.c.stripe_sub) return res.status(409).json({ error: 'Ya tienes una suscripción. Gestiónala desde «Gestionar pago y facturas».' });
    const plan = req.body?.plan === 'ano' ? 'ano' : 'mes';
    try {
      let cliente = req.c.stripe_cliente;
      if (!cliente) {
        cliente = (await stripe.crearCliente({ email: req.u.email, nombre: req.c.bar, cuentaId: req.c.id })).id;
        datos.cuentas.ponerCliente(req.c.id, cliente);
        cliente = datos.cuentas.ver(req.c.id).stripe_cliente; // si otro clic se adelantó, se usa el suyo
      }
      const base = urlBase(req);
      const a = acceso(req.c);
      const finPrueba = Math.floor(Date.parse(req.c.prueba_hasta) / 1000);
      const trialEnd = a.enPrueba && finPrueba - Date.now() / 1000 > 49 * 3600 ? finPrueba : undefined; // Stripe pide 48 h mínimo
      const s = await stripe.crearCheckout({ cliente, cuentaId: req.c.id, plan, trialEnd, urlOk: base + '/app?pago=ok', urlCancelar: base + '/app?pago=no' });
      res.json({ url: s.url });
    } catch (e) {
      console.error('pago', e.message);
      res.status(502).json({ error: 'No se ha podido abrir el pago. Inténtalo en un momento.' });
    }
  });

  app.post('/api/portal', necesitaSesion, async (req, res) => {
    if (!stripe.configurado() || !req.c.stripe_cliente) return res.status(400).json({ error: 'Aún no tienes ninguna suscripción.' });
    try {
      const s = await stripe.crearPortal({ cliente: req.c.stripe_cliente, urlVuelta: urlBase(req) + '/app' });
      res.json({ url: s.url });
    } catch (e) {
      console.error('portal', e.message);
      res.status(502).json({ error: 'No se ha podido abrir la gestión del pago.' });
    }
  });

  /* ---------- back office (Felix) ---------- */
  // Entra con ADMIN_PASSWORD. Ve cada bar, su contacto, su estado y su actividad; no ve el detalle de sus cierres.
  const ADMIN_COOKIE = 'cuadre_admin';
  const adminSesiones = new Map(); // huella -> caduca (ms)
  const esAdmin = (req) => {
    const m = (req.headers.cookie || '').split(/;\s*/).find((x) => x.startsWith(ADMIN_COOKIE + '='));
    const t = m && decodeURIComponent(m.slice(ADMIN_COOKIE.length + 1));
    const cad = t && adminSesiones.get(huella(t));
    return !!cad && cad > Date.now();
  };
  const soloAdmin = (req, res, next) => (esAdmin(req) ? next() : res.status(401).json({ error: 'Entra en el back office.' }));

  app.post('/api/admin/entrar', async (req, res) => {
    const clave = String(req.body?.clave ?? '');
    const buena = process.env.ADMIN_PASSWORD || '';
    if (!buena) return res.status(503).json({ error: 'Falta ADMIN_PASSWORD en el servidor.' });
    if (frenado('admin:' + req.ip, 5)) return res.status(429).json({ error: 'Demasiados intentos. Espera 10 minutos.' });
    const a = crypto.createHash('sha256').update(clave).digest(), b = crypto.createHash('sha256').update(buena).digest();
    if (!crypto.timingSafeEqual(a, b)) {
      apuntar('admin:' + req.ip);
      await new Promise((r) => setTimeout(r, 500));
      return res.status(401).json({ error: 'Contraseña incorrecta.' });
    }
    const t = token();
    adminSesiones.set(huella(t), Date.now() + 12 * 3600e3);
    const seguro = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.append('Set-Cookie', `${ADMIN_COOKIE}=${t}; Path=/; Max-Age=${12 * 3600}; HttpOnly; SameSite=Strict${seguro}`);
    res.json({ ok: true });
  });
  app.post('/api/admin/salir', (req, res) => {
    res.append('Set-Cookie', `${ADMIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
    res.json({ ok: true });
  });

  app.get('/api/admin/cuentas', soloAdmin, (req, res) => {
    const precioMes = Number(process.env.PRECIO_MES) || 9.9, precioAno = Number(process.env.PRECIO_ANO) || 99;
    const filas = datos.cuentas.listado().map((c) => ({
      id: c.id, bar: c.bar, ciudad: c.ciudad, cajas: c.cajas, telefono: c.telefono, dueno: c.dueno, email: c.email,
      creada: c.creada, ultimoAcceso: c.ultimo_acceso, nCierres: c.n_cierres, ultimoCierre: c.ultimo_cierre, cierres7d: c.cierres_7d,
      plan: c.plan, stripe: !!c.stripe_sub, nota: c.nota_admin, ...acceso(c),
    }));
    const cuenta = (e) => filas.filter((f) => f.estado === e).length;
    const activas = filas.filter((f) => f.estado === 'activa');
    res.json({
      cuentas: filas,
      resumen: {
        total: filas.length,
        enPrueba: filas.filter((f) => f.enPrueba && f.estado === 'prueba').length,
        pruebaAcabada: filas.filter((f) => f.motivo === 'prueba_acabada').length,
        activas: activas.length,
        cortesia: cuenta('cortesia'),
        impago: cuenta('impago'),
        canceladas: cuenta('cancelada'),
        ingresoMes: r2(activas.reduce((a, f) => a + (f.plan === 'ano' ? precioAno / 12 : precioMes), 0)),
        usanEstaSemana: filas.filter((f) => f.cierres7d > 0).length,
      },
    });
  });

  app.post('/api/admin/cuentas/:id', soloAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const c = datos.cuentas.ver(id);
    if (!c) return res.status(404).json({ error: 'No existe esa cuenta.' });
    const b = req.body || {};
    if (b.accion === 'alargar') {
      const dias = Math.min(90, Math.max(1, Math.floor(num(b.dias) || 7)));
      const desde = Math.max(Date.now(), Date.parse(c.prueba_hasta));
      datos.cuentas.ponerPruebaHasta(id, new Date(desde + dias * 86400e3).toISOString());
      if (c.estado !== 'activa') datos.cuentas.ponerEstado(id, 'prueba');
    } else if (b.accion === 'cortesia') {
      datos.cuentas.ponerCortesia(id, !!b.si);
    } else if (b.accion === 'bloquear') {
      datos.cuentas.ponerCortesia(id, false);
      datos.cuentas.ponerPruebaHasta(id, new Date().toISOString());
      if (c.estado === 'prueba') datos.cuentas.ponerEstado(id, 'prueba');
    } else if (b.accion === 'clave') {
      const nueva = String(b.clave ?? '');
      if (nueva.length < 8) return res.status(400).json({ error: 'La contraseña nueva necesita 8 caracteres o más.' });
      const u = datos.usuarios.dueno(id);
      if (!u) return res.status(404).json({ error: 'Esa cuenta no tiene dueño.' });
      datos.usuarios.ponerClave(u.id, await hashClave(nueva));
      datos.sesiones.deUsuario(u.id); // le saca de los móviles donde estaba dentro
    } else if (b.accion === 'nota') {
      datos.cuentas.ponerNota(id, texto(b.nota, 500));
    } else return res.status(400).json({ error: 'Acción desconocida.' });
    console.log('admin', b.accion, id);
    res.json({ ok: true });
  });

  /* ---------- páginas ---------- */
  const PUB = path.join(__dirname, 'publico');
  app.get('/privacidad', (req, res) => res.sendFile(path.join(PUB, 'privacidad.html')));
  app.get('/condiciones', (req, res) => res.sendFile(path.join(PUB, 'condiciones.html')));
  app.use('/fuentes', express.static(path.join(__dirname, '..', 'fuentes'), { maxAge: '30d' }));
  app.get('/admin', (req, res) => { res.set('X-Robots-Tag', 'noindex'); res.sendFile(path.join(PUB, 'admin.html')); });
  app.get('/app', (req, res) => (quien(req) ? res.sendFile(path.join(PUB, 'app.html')) : res.redirect('/entrar')));
  app.get('/entrar', (req, res) => (quien(req) ? res.redirect('/app') : res.sendFile(path.join(PUB, 'entrar.html'))));
  app.get('/recuperar', (req, res) => res.sendFile(path.join(PUB, 'recuperar.html')));
  app.get('/nueva-clave', (req, res) => { res.set('Referrer-Policy', 'no-referrer'); res.sendFile(path.join(PUB, 'nueva-clave.html')); });
  app.get(['/alta', '/alta.html'], (req, res) => (quien(req) ? res.redirect('/app') : res.sendFile(path.join(PUB, 'alta.html'))));
  app.use(express.static(PUB, { index: false }));
  // la web de presentación (la misma que GitHub Pages), en la raíz
  // Solo los ficheros sueltos de la raíz (index.html, imágenes, vídeo). Nunca la carpeta del servidor ni sus datos.
  const RAIZ = path.join(__dirname, '..');
  app.get(/^\/([a-z0-9-]+\.(?:html|jpg|png|mp4|svg|ico))?$/i, (req, res, next) => {
    const f = req.params[0] || 'index.html';
    if (f === 'alta.html') return next();
    res.set('Cache-Control', 'public, max-age=300');
    res.sendFile(path.join(RAIZ, f), (e) => e && next());
  });
  app.use('/api', (req, res) => res.status(404).json({ error: 'No existe.' }));
  app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Algo ha fallado. Inténtalo otra vez.' }); });
  return app;
}

// Lo que nos cuenta Stripe cambia el estado de la cuenta
async function tratarEvento(ev) {
  const o = ev.data?.object || {};
  if (ev.type === 'checkout.session.completed' && o.mode === 'subscription' && o.subscription) {
    const sub = await stripe.verSuscripcion(o.subscription);
    aplicarSuscripcion(sub, o.client_reference_id || o.metadata?.cuenta_id);
  } else if (ev.type.startsWith('customer.subscription.')) {
    // no nos fiamos del orden de llegada: pedimos a Stripe cómo está ahora
    aplicarSuscripcion(await stripe.verSuscripcion(o.id), o.metadata?.cuenta_id);
  } else if (ev.type === 'invoice.payment_failed' && o.subscription) {
    const sub = await stripe.verSuscripcion(o.subscription);
    aplicarSuscripcion(sub);
  }
}
function aplicarSuscripcion(sub, cuentaIdPista) {
  const cuenta = datos.cuentas.porCliente(sub.customer) || (cuentaIdPista && datos.cuentas.ver(Number(cuentaIdPista))) || (sub.metadata?.cuenta_id && datos.cuentas.ver(Number(sub.metadata.cuenta_id)));
  if (!cuenta) { console.error('suscripción sin cuenta', sub.id); return; }
  // solo suscripciones de Cuadre (en la misma cuenta de Stripe puede haber otras apps)
  const precio = sub.items?.data?.[0]?.price?.id;
  const precios = [process.env.STRIPE_PRECIO_MES, process.env.STRIPE_PRECIO_ANO];
  if (precio && !precios.includes(precio)) return;
  const estado = stripe.estadoDe(sub);
  if (!estado) return;
  // un evento de una suscripción antigua no pisa a la que está en vigor
  if (cuenta.stripe_sub && cuenta.stripe_sub !== sub.id && estado !== 'activa') return;
  if (!cuenta.stripe_cliente && sub.customer) datos.cuentas.ponerCliente(cuenta.id, sub.customer);
  const fin = sub.current_period_end || sub.items?.data?.[0]?.current_period_end;
  const plan = precio === process.env.STRIPE_PRECIO_ANO ? 'ano' : precio === process.env.STRIPE_PRECIO_MES ? 'mes' : sub.metadata?.plan || null;
  datos.cuentas.ponerSuscripcion(cuenta.id, {
    sub: sub.id,
    estado,
    plan,
    pagadoHasta: fin ? new Date(fin * 1000).toISOString() : null,
  });
}

if (require.main === module) {
  datos.abrir(path.join(process.env.DATA_DIR || path.join(__dirname, 'datos'), 'cuadre.db'));
  const puerto = Number(process.env.PORT) || 3000;
  crearApp().listen(puerto, () => console.log(`Cuadre en http://localhost:${puerto} · Stripe ${stripe.configurado() ? 'activo' : 'sin configurar'}`));
}

module.exports = { crearApp, acceso, hashClave, claveOk };
