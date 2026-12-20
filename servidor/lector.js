'use strict';
// Cuadre — lector.js: lee con IA la foto de la Z y la de un ticket de gasto.
// Usa la API de Anthropic con una herramienta forzada, así la respuesta siempre tiene la misma forma.
// Variables: ANTHROPIC_API_KEY (sin ella no lee), CUADRE_MODELO (de serie claude-haiku-5-5),
// ANTHROPIC_API (solo en las pruebas, para un servidor falso).
const API = () => (process.env.ANTHROPIC_API || 'https://api.anthropic.com').replace(/\/$/, '');
const MODELO = () => process.env.CUADRE_MODELO || 'claude-haiku-5-5';
const disponible = () => !!process.env.ANTHROPIC_API_KEY;

const HERRAMIENTAS = {
  z: {
    name: 'cierre_z',
    description: 'Datos leídos del informe Z (cierre de caja) de una caja registradora o TPV.',
    input_schema: {
      type: 'object',
      properties: {
        es_z: { type: 'boolean', description: 'true si la foto es un cierre Z o informe de caja' },
        total: { type: ['number', 'null'], description: 'Ventas totales del día, con IVA, en euros' },
        tarjeta: { type: ['number', 'null'], description: 'Cobrado con tarjeta (o datáfono), en euros' },
        efectivo: { type: ['number', 'null'], description: 'Cobrado en efectivo, en euros' },
        fecha: { type: ['string', 'null'], description: 'Fecha del cierre en formato AAAA-MM-DD' },
        dudas: { type: 'string', description: 'Lo que no se lee bien, en castellano y muy corto. Vacío si todo está claro.' },
      },
      required: ['es_z', 'total', 'tarjeta', 'efectivo', 'fecha', 'dudas'],
    },
    texto: 'Lee este cierre Z de un bar en España. Los importes usan coma decimal (1.452,30 = 1452.30). ' +
      'Si hay varias formas de pago, «tarjeta» es la suma de tarjeta/datáfono/TPV y «efectivo» la de metálico. ' +
      'Si algo no aparece, pon null. No inventes cifras.',
  },
  ticket: {
    name: 'ticket_gasto',
    description: 'Datos leídos de un ticket, factura simplificada o vale de un pago hecho con dinero de la caja.',
    input_schema: {
      type: 'object',
      properties: {
        es_ticket: { type: 'boolean', description: 'true si la foto es un ticket, factura o vale' },
        proveedor: { type: ['string', 'null'], description: 'A quién se pagó (nombre del comercio o persona), corto' },
        importe: { type: ['number', 'null'], description: 'Total pagado, en euros' },
        tipo: { type: 'string', enum: ['prov', 'rrhh', 'otro'], description: 'prov = proveedor o tienda; rrhh = pago a un trabajador (adelanto, extra); otro = lo demás' },
        concepto: { type: ['string', 'null'], description: 'Qué se compró, en 2-4 palabras' },
        fecha: { type: ['string', 'null'], description: 'Fecha en formato AAAA-MM-DD' },
        dudas: { type: 'string', description: 'Lo que no se lee bien, corto. Vacío si todo está claro.' },
      },
      required: ['es_ticket', 'proveedor', 'importe', 'tipo', 'concepto', 'fecha', 'dudas'],
    },
    texto: 'Lee este ticket o vale de un bar en España. Los importes usan coma decimal. ' +
      '«importe» es el TOTAL pagado (con IVA). Si es un vale a mano de un adelanto o pago a un empleado, tipo = rrhh. No inventes cifras.',
  },
};

// Precio aproximado (para el tope de gasto): Haiku, ~1.600 tokens de imagen + 300 de salida
const EUROS_POR_LECTURA = Number(process.env.CUADRE_EUROS_LECTURA) || 0.003;

async function leer(tipo, imagenBase64, mediaType) {
  const h = HERRAMIENTAS[tipo];
  if (!h) throw new Error('tipo');
  const r = await fetch(API() + '/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: MODELO(),
      max_tokens: 400,
      tools: [{ name: h.name, description: h.description, input_schema: h.input_schema }],
      tool_choice: { type: 'tool', name: h.name },
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: imagenBase64 } },
          { type: 'text', text: h.texto },
        ],
      }],
    }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('IA ' + r.status + ' ' + (j.error?.message || ''));
  const uso = (j.content || []).find((c) => c.type === 'tool_use');
  if (!uso) throw new Error('IA sin respuesta');
  return limpiar(tipo, uso.input || {});
}

const dinero = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 1e6 ? Math.round(n * 100) / 100 : null;
};
const fecha = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null);
const corto = (v, n) => (v == null ? null : String(v).trim().slice(0, n) || null);

// Nunca nos fiamos del todo de lo que devuelve la IA: se comprueba aquí
function limpiar(tipo, x) {
  if (tipo === 'z') {
    const out = { valido: !!x.es_z, total: dinero(x.total), tarjeta: dinero(x.tarjeta), efectivo: dinero(x.efectivo), fecha: fecha(x.fecha), dudas: corto(x.dudas, 200) || '' };
    if (out.tarjeta == null && out.total != null && out.efectivo != null && out.efectivo <= out.total) out.tarjeta = Math.round((out.total - out.efectivo) * 100) / 100;
    if (out.total != null && out.tarjeta != null && out.tarjeta > out.total) { out.dudas = (out.dudas + ' La tarjeta sale mayor que el total: revísalo.').trim(); }
    return out;
  }
  return {
    valido: !!x.es_ticket, proveedor: corto(x.proveedor, 60), importe: dinero(x.importe),
    tipo: ['prov', 'rrhh', 'otro'].includes(x.tipo) ? x.tipo : 'prov', concepto: corto(x.concepto, 60), fecha: fecha(x.fecha), dudas: corto(x.dudas, 200) || '',
  };
}

module.exports = { disponible, leer, limpiar, EUROS_POR_LECTURA };
