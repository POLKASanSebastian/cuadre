'use strict';
// Cuadre — datos.js: la base de datos (SQLite de Node, un solo fichero en DATA_DIR).
// Cada bar es una «cuenta». Todo lo que se guarda lleva cuenta_id y cada consulta filtra por ella.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

let db = null;
let dir = null; // carpeta de datos (las fotos van en dir/fotos)

function abrir(fichero) {
  if (db) db.close();
  if (fichero !== ':memory:') fs.mkdirSync(path.dirname(fichero), { recursive: true });
  db = new DatabaseSync(fichero);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS cuentas (
      id INTEGER PRIMARY KEY,
      bar TEXT NOT NULL,
      ciudad TEXT,
      cajas TEXT,
      telefono TEXT,
      creada TEXT NOT NULL,
      prueba_hasta TEXT NOT NULL,
      estado TEXT NOT NULL DEFAULT 'prueba',      -- prueba | activa | impago | cancelada
      plan TEXT,                                   -- mes | ano
      pagado_hasta TEXT,
      stripe_cliente TEXT,
      stripe_sub TEXT,
      cortesia INTEGER NOT NULL DEFAULT 0,       -- 1 = acceso gratis regalado desde el back office
      nota_admin TEXT
    );
    CREATE TABLE IF NOT EXISTS usuarios (
      id INTEGER PRIMARY KEY,
      cuenta_id INTEGER NOT NULL REFERENCES cuentas(id) ON DELETE CASCADE,
      nombre TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      clave TEXT NOT NULL,
      rol TEXT NOT NULL DEFAULT 'dueno',
      creado TEXT NOT NULL,
      ultimo_acceso TEXT
    );
    CREATE TABLE IF NOT EXISTS sesiones (
      huella TEXT PRIMARY KEY,
      usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
      caduca TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cierres (
      id INTEGER PRIMARY KEY,
      cuenta_id INTEGER NOT NULL REFERENCES cuentas(id) ON DELETE CASCADE,
      usuario_id INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
      fecha TEXT NOT NULL,
      quien TEXT NOT NULL,
      fondo REAL NOT NULL DEFAULT 0,
      z_total REAL NOT NULL DEFAULT 0,
      z_tarjeta REAL NOT NULL DEFAULT 0,
      gastos TEXT NOT NULL DEFAULT '[]',
      recuento TEXT NOT NULL DEFAULT '{}',
      total_gastos REAL NOT NULL DEFAULT 0,
      esperado REAL NOT NULL DEFAULT 0,
      contado REAL NOT NULL DEFAULT 0,
      descuadre REAL NOT NULL DEFAULT 0,
      fondo_siguiente REAL NOT NULL DEFAULT 0,
      nota TEXT,
      guardado TEXT NOT NULL,
      UNIQUE (cuenta_id, fecha)
    );
    CREATE TABLE IF NOT EXISTS etiquetas (           -- los proveedores y la gente del bar que más salen en «Lo que ha salido de caja»
      id INTEGER PRIMARY KEY,
      cuenta_id INTEGER NOT NULL REFERENCES cuentas(id) ON DELETE CASCADE,
      tipo TEXT NOT NULL,                          -- prov | rrhh
      nombre TEXT NOT NULL COLLATE NOCASE,
      archivada INTEGER NOT NULL DEFAULT 0,
      creada TEXT NOT NULL,
      UNIQUE (cuenta_id, tipo, nombre)
    );
    CREATE TABLE IF NOT EXISTS recuperaciones (
      huella TEXT PRIMARY KEY,                     -- sha256 del enlace: el enlace en sí no se guarda
      usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
      creada TEXT NOT NULL,
      caduca TEXT NOT NULL,
      usada TEXT
    );
    CREATE TABLE IF NOT EXISTS eventos_stripe (id TEXT PRIMARY KEY, recibido TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS fotos (
      id TEXT PRIMARY KEY,
      cuenta_id INTEGER NOT NULL REFERENCES cuentas(id) ON DELETE CASCADE,
      tipo TEXT NOT NULL,                 -- z | ticket
      archivo TEXT NOT NULL,
      tipo_mime TEXT NOT NULL,
      lectura TEXT,                       -- lo que leyó la IA (JSON)
      creada TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lecturas_dia (cuenta_id INTEGER NOT NULL, dia TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (cuenta_id, dia));
  `);
  // columnas nuevas, sin perder datos
  for (const sql of ["ALTER TABLE cierres ADD COLUMN z_foto TEXT"]) { try { db.exec(sql); } catch {} }
  dir = fichero === ':memory:' ? require('os').tmpdir() + '/cuadre-pruebas-' + process.pid : path.dirname(fichero);
  return db;
}

const q = (sql) => db.prepare(sql);
const ahora = () => new Date().toISOString();

const cuentas = {
  crear({ bar, ciudad, cajas, telefono, diasPrueba }) {
    const creada = ahora();
    const hasta = new Date(Date.now() + diasPrueba * 86400e3).toISOString();
    const r = q('INSERT INTO cuentas (bar, ciudad, cajas, telefono, creada, prueba_hasta) VALUES (?,?,?,?,?,?)')
      .run(bar, ciudad || null, cajas || null, telefono || null, creada, hasta);
    return Number(r.lastInsertRowid);
  },
  ver: (id) => q('SELECT * FROM cuentas WHERE id = ?').get(id),
  porCliente: (c) => q('SELECT * FROM cuentas WHERE stripe_cliente = ?').get(c),
  ponerCliente: (id, c) => q('UPDATE cuentas SET stripe_cliente = ? WHERE id = ? AND stripe_cliente IS NULL').run(c, id),
  ponerSuscripcion(id, { sub, estado, plan, pagadoHasta }) {
    q('UPDATE cuentas SET stripe_sub = ?, estado = ?, plan = COALESCE(?, plan), pagado_hasta = ? WHERE id = ?')
      .run(sub, estado, plan ?? null, pagadoHasta ?? null, id);
  },
  // solo para pruebas y para el panel: cambiar el final de la prueba
  ponerPruebaHasta: (id, iso) => q('UPDATE cuentas SET prueba_hasta = ? WHERE id = ?').run(iso, id),
  total: () => q("SELECT estado, COUNT(*) n FROM cuentas GROUP BY estado").all(),
  // Back office: cada bar con su dueño y su actividad (sin el detalle de sus cierres)
  listado: () => q(`
    SELECT c.*, u.nombre AS dueno, u.email, u.ultimo_acceso,
      (SELECT COUNT(*) FROM cierres x WHERE x.cuenta_id = c.id) AS n_cierres,
      (SELECT MAX(fecha) FROM cierres x WHERE x.cuenta_id = c.id) AS ultimo_cierre,
      (SELECT COUNT(*) FROM cierres x WHERE x.cuenta_id = c.id AND x.fecha >= date('now','-7 day')) AS cierres_7d
    FROM cuentas c LEFT JOIN usuarios u ON u.cuenta_id = c.id AND u.rol = 'dueno'
    GROUP BY c.id ORDER BY c.creada DESC`).all(),
  ponerEstado: (id, estado) => q('UPDATE cuentas SET estado = ? WHERE id = ?').run(estado, id),
  ponerCortesia: (id, si) => q('UPDATE cuentas SET cortesia = ? WHERE id = ?').run(si ? 1 : 0, id),
  ponerNota: (id, nota) => q('UPDATE cuentas SET nota_admin = ? WHERE id = ?').run(nota, id),
};

const usuarios = {
  crear({ cuentaId, nombre, email, clave, rol = 'dueno' }) {
    const r = q('INSERT INTO usuarios (cuenta_id, nombre, email, clave, rol, creado) VALUES (?,?,?,?,?,?)')
      .run(cuentaId, nombre, email, clave, rol, ahora());
    return Number(r.lastInsertRowid);
  },
  porEmail: (e) => q('SELECT * FROM usuarios WHERE email = ?').get(e),
  ver: (id) => q('SELECT * FROM usuarios WHERE id = ?').get(id),
  dueno: (cuentaId) => q("SELECT * FROM usuarios WHERE cuenta_id = ? AND rol = 'dueno' ORDER BY id LIMIT 1").get(cuentaId),
  ponerClave: (id, h) => q('UPDATE usuarios SET clave = ? WHERE id = ?').run(h, id),
  tocar: (id) => q('UPDATE usuarios SET ultimo_acceso = ? WHERE id = ?').run(ahora(), id),
};

const sesiones = {
  crear: (huella, usuarioId, caduca) => q('INSERT INTO sesiones (huella, usuario_id, caduca) VALUES (?,?,?)').run(huella, usuarioId, caduca),
  ver: (huella) => q('SELECT * FROM sesiones WHERE huella = ? AND caduca > ?').get(huella, ahora()),
  borrar: (huella) => q('DELETE FROM sesiones WHERE huella = ?').run(huella),
  deUsuario: (id) => q('DELETE FROM sesiones WHERE usuario_id = ?').run(id),
  limpiar: () => q('DELETE FROM sesiones WHERE caduca <= ?').run(ahora()),
};

const cierres = {
  guardar(c) {
    q(`INSERT INTO cierres (cuenta_id, usuario_id, fecha, quien, fondo, z_total, z_tarjeta, gastos, recuento,
        total_gastos, esperado, contado, descuadre, fondo_siguiente, nota, guardado, z_foto)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (cuenta_id, fecha) DO UPDATE SET usuario_id=excluded.usuario_id, quien=excluded.quien,
        fondo=excluded.fondo, z_total=excluded.z_total, z_tarjeta=excluded.z_tarjeta, gastos=excluded.gastos,
        recuento=excluded.recuento, total_gastos=excluded.total_gastos, esperado=excluded.esperado,
        contado=excluded.contado, descuadre=excluded.descuadre, fondo_siguiente=excluded.fondo_siguiente,
        nota=excluded.nota, guardado=excluded.guardado, z_foto=excluded.z_foto`)
      .run(c.cuentaId, c.usuarioId, c.fecha, c.quien, c.fondo, c.zTotal, c.zTarjeta, JSON.stringify(c.gastos),
        JSON.stringify(c.recuento), c.totalGastos, c.esperado, c.contado, c.descuadre, c.fondoSiguiente, c.nota || null, ahora(), c.zFoto || null);
  },
  delMes: (cuentaId, mes) => q("SELECT * FROM cierres WHERE cuenta_id = ? AND substr(fecha,1,7) = ? ORDER BY fecha").all(cuentaId, mes),
  ver: (cuentaId, fecha) => q('SELECT * FROM cierres WHERE cuenta_id = ? AND fecha = ?').get(cuentaId, fecha),
  ultimo: (cuentaId) => q('SELECT * FROM cierres WHERE cuenta_id = ? ORDER BY fecha DESC LIMIT 1').get(cuentaId),
};

const fotos = {
  carpeta: () => path.join(dir, 'fotos'),
  guardar: ({ id, cuentaId, tipo, archivo, mime }) => q('INSERT INTO fotos (id, cuenta_id, tipo, archivo, tipo_mime, creada) VALUES (?,?,?,?,?,?)').run(id, cuentaId, tipo, archivo, mime, ahora()),
  ponerLectura: (id, l) => q('UPDATE fotos SET lectura = ? WHERE id = ?').run(JSON.stringify(l), id),
  ver: (cuentaId, id) => q('SELECT * FROM fotos WHERE cuenta_id = ? AND id = ?').get(cuentaId, id),
};

const lecturas = {
  // suma una lectura del día y devuelve cuántas lleva
  sumar(cuentaId, dia) {
    q('INSERT INTO lecturas_dia (cuenta_id, dia, n) VALUES (?,?,1) ON CONFLICT (cuenta_id, dia) DO UPDATE SET n = n + 1').run(cuentaId, dia);
    return q('SELECT n FROM lecturas_dia WHERE cuenta_id = ? AND dia = ?').get(cuentaId, dia).n;
  },
};

const eventos = {
  // true si el evento es nuevo (Stripe puede mandar el mismo dos veces)
  borrar: (id) => q('DELETE FROM eventos_stripe WHERE id = ?').run(id),
  nuevo(id) {
    try { q('INSERT INTO eventos_stripe (id, recibido) VALUES (?,?)').run(id, ahora()); return true; }
    catch { return false; }
  },
};

function transaccion(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

// Proveedores y trabajadores de cada bar (para apuntar los gastos de caja con un toque). Nunca se borran: se archivan.
const etiquetas = {
  listar: (cuentaId) => q('SELECT id, tipo, nombre FROM etiquetas WHERE cuenta_id = ? AND archivada = 0 ORDER BY tipo, nombre COLLATE NOCASE').all(cuentaId),
  crear(cuentaId, tipo, nombre) {
    const ya = q('SELECT * FROM etiquetas WHERE cuenta_id = ? AND tipo = ? AND nombre = ?').get(cuentaId, tipo, nombre);
    if (ya) { if (ya.archivada) q('UPDATE etiquetas SET archivada = 0 WHERE id = ?').run(ya.id); return ya.id; }
    return Number(q('INSERT INTO etiquetas (cuenta_id, tipo, nombre, creada) VALUES (?,?,?,?)').run(cuentaId, tipo, nombre, ahora()).lastInsertRowid);
  },
  archivar: (cuentaId, id) => q('UPDATE etiquetas SET archivada = 1 WHERE id = ? AND cuenta_id = ?').run(id, cuentaId).changes,
  cuantas: (cuentaId) => q('SELECT COUNT(*) n FROM etiquetas WHERE cuenta_id = ? AND archivada = 0').get(cuentaId).n,
};

// «He olvidado la contraseña»: un enlace de un solo uso por correo. Solo vale el último que se pidió.
const recuperaciones = {
  crear(huella, usuarioId, caduca) {
    q('DELETE FROM recuperaciones WHERE usuario_id = ? AND usada IS NULL').run(usuarioId);
    q('INSERT INTO recuperaciones (huella, usuario_id, creada, caduca) VALUES (?,?,?,?)').run(huella, usuarioId, ahora(), caduca);
  },
  ver: (huella) => q('SELECT * FROM recuperaciones WHERE huella = ? AND usada IS NULL AND caduca > ?').get(huella, ahora()),
  usar: (huella) => q('UPDATE recuperaciones SET usada = ? WHERE huella = ?').run(ahora(), huella),
  limpiar: () => q('DELETE FROM recuperaciones WHERE caduca <= ?').run(new Date(Date.now() - 7 * 86400e3).toISOString()),
};

module.exports = { abrir, cuentas, usuarios, sesiones, cierres, eventos, recuperaciones, etiquetas, fotos, lecturas, transaccion };
