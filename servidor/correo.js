'use strict';
// Cuadre — correo.js: manda los correos de la web (de momento, solo el de «He olvidado la contraseña»).
// Va por SMTP con las variables de entorno; sin ellas, `configurado()` es false y no se manda nada.
//   CORREO_SMTP_HOST, CORREO_SMTP_PUERTO (465 o 587), CORREO_USUARIO, CORREO_CLAVE, CORREO_DE («Cuadre <hola@...>»)
// En las pruebas (CORREO_PRUEBA=1) no sale nada: los correos se quedan en `enviados`.
const nodemailer = require('nodemailer');

const enviados = [];
let transporte = null;

function prueba() { return process.env.CORREO_PRUEBA === '1' && process.env.NODE_ENV !== 'production'; }
function configurado() {
  if (prueba()) return true;
  return !!(process.env.CORREO_SMTP_HOST && process.env.CORREO_USUARIO && process.env.CORREO_CLAVE);
}
function remitente() { return process.env.CORREO_DE || `Cuadre <${process.env.CORREO_USUARIO || 'no-responder@cuadre'}>`; }

function elTransporte() {
  if (transporte) return transporte;
  const puerto = Number(process.env.CORREO_SMTP_PUERTO) || 587;
  transporte = nodemailer.createTransport({
    host: process.env.CORREO_SMTP_HOST,
    port: puerto,
    secure: puerto === 465,
    requireTLS: puerto !== 465,
    auth: { user: process.env.CORREO_USUARIO, pass: process.env.CORREO_CLAVE },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
  });
  return transporte;
}

async function enviar({ para, asunto, texto, html }) {
  if (/[\r\n]/.test(String(para) + String(asunto))) throw new Error('Cabecera no válida');
  if (prueba()) { enviados.push({ para, asunto, texto, html }); return { ok: true }; }
  if (!configurado()) throw new Error('El correo no está configurado');
  await elTransporte().sendMail({ from: remitente(), to: para, subject: asunto, text: texto, html });
  return { ok: true };
}

module.exports = { configurado, enviar, enviados };
