'use strict';
// Cuadre — stripe.js: el cobro, hablando directamente con la API de Stripe (sin librerías).
// Variables: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRECIO_MES, STRIPE_PRECIO_ANO.
// STRIPE_API solo se cambia en las pruebas (servidor falso).
const crypto = require('crypto');

const API = () => process.env.STRIPE_API || 'https://api.stripe.com';
const configurado = () => !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PRECIO_MES && process.env.STRIPE_PRECIO_ANO);

// Stripe recibe los datos como formulario: {a:{b:1}} -> a[b]=1
function formulario(obj, pre = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const clave = pre ? `${pre}[${k}]` : k;
    if (typeof v === 'object') formulario(v, clave, out);
    else out.append(clave, String(v));
  }
  return out;
}

async function llamar(metodo, ruta, datos) {
  const r = await fetch(API() + ruta, {
    method: metodo,
    headers: {
      Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': '2024-06-20',
    },
    body: datos ? formulario(datos) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Stripe: ' + (j.error?.message || r.status));
  return j;
}

const crearCliente = ({ email, nombre, cuentaId }) =>
  llamar('POST', '/v1/customers', { email, name: nombre, metadata: { cuenta_id: cuentaId } });

function crearCheckout({ cliente, cuentaId, plan, urlOk, urlCancelar, trialEnd }) {
  const precio = plan === 'ano' ? process.env.STRIPE_PRECIO_ANO : process.env.STRIPE_PRECIO_MES;
  return llamar('POST', '/v1/checkout/sessions', {
    mode: 'subscription',
    customer: cliente,
    client_reference_id: cuentaId,
    line_items: { 0: { price: precio, quantity: 1 } },
    subscription_data: { metadata: { cuenta_id: cuentaId, plan }, trial_end: trialEnd },
    metadata: { cuenta_id: cuentaId, plan },
    allow_promotion_codes: 'true',
    locale: 'es',
    success_url: urlOk,
    cancel_url: urlCancelar,
  });
}

const crearPortal = ({ cliente, urlVuelta }) =>
  llamar('POST', '/v1/billing_portal/sessions', { customer: cliente, return_url: urlVuelta });

const verSuscripcion = (id) => llamar('GET', '/v1/subscriptions/' + encodeURIComponent(id));

// Comprueba la firma «Stripe-Signature» (t=...,v1=...) con el secreto del webhook. Tolera 5 minutos.
function firmaValida(cuerpo, cabecera, secreto, tolerancia = 300) {
  if (!cabecera || !secreto) return false;
  const partes = Object.fromEntries(String(cabecera).split(',').map((p) => p.split('=')).filter((p) => p.length === 2)
    .map(([k, v]) => [k.trim(), v.trim()]).filter(([k]) => k === 't'));
  const t = Number(partes.t);
  const firmas = String(cabecera).split(',').map((p) => p.trim()).filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  if (!t || !firmas.length || Math.abs(Date.now() / 1000 - t) > tolerancia) return false;
  const esperada = crypto.createHmac('sha256', secreto).update(`${t}.${cuerpo}`).digest('hex');
  return firmas.some((f) => /^[0-9a-f]{64}$/.test(f) && crypto.timingSafeEqual(Buffer.from(f), Buffer.from(esperada)));
}

function firmar(cuerpo, secreto, t = Math.floor(Date.now() / 1000)) { // para las pruebas
  return `t=${t},v1=` + crypto.createHmac('sha256', secreto).update(`${t}.${cuerpo}`).digest('hex');
}

// Estado de Stripe -> estado de Cuadre
function estadoDe(sub) {
  if (['active', 'trialing'].includes(sub.status)) return 'activa';
  if (['past_due', 'unpaid'].includes(sub.status)) return 'impago';
  if (['incomplete', 'incomplete_expired'].includes(sub.status)) return null; // el pago no llegó a empezar: no se toca nada
  return 'cancelada';
}

module.exports = { configurado, crearCliente, crearCheckout, crearPortal, verSuscripcion, firmaValida, firmar, estadoDe };
