import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';

dotenv.config();

// ============================================================================
// Sesión propia de la app, firmada por este servidor.
//
// El ID token de Google vence a la hora. Para que nadie tenga que volver a entrar a mitad de un
// conteo, /api/auth/verify lo cambia por esta sesión, que dura una jornada. Solo dice quién es la
// persona: si puede entrar se decide en cada petición (emailAutorizado, en wmsAuth.js).
// ============================================================================

export const DURACION_SESION_SEG = 12 * 60 * 60;
const EMISOR = 'wms-la-valenciana';
const ALGORITMO = 'HS256';
const LARGO_MINIMO_SECRETO = 32;

/** SESSION_SECRET, o null si falta o es muy corto: sin él solo se usa el token de Google. */
function leerSecreto() {
  const secreto = (process.env.SESSION_SECRET || '').trim().replace(/^["']|["']$/g, '');
  if (secreto.length >= LARGO_MINIMO_SECRETO) return secreto;
  console.warn(
    `⚠️  [sesion] SESSION_SECRET ${secreto ? `tiene menos de ${LARGO_MINIMO_SECRETO} caracteres` : 'no está definida'}: ` +
    'se usa solo el token de Google y cada persona tendrá que volver a entrar cada hora.'
  );
  return null;
}

const SECRETO = leerSecreto();

/** Firma la sesión de un usuario ya verificado por Google. Devuelve null si no hay SESSION_SECRET. */
export function crearSesion({ sub, email, name, picture }) {
  if (!SECRETO) return null;
  return jwt.sign({ email, name, picture }, SECRETO, {
    algorithm: ALGORITMO,
    issuer: EMISOR,
    subject: sub,
    expiresIn: DURACION_SESION_SEG
  });
}

/** Indica si el token dice ser una sesión propia. No lo valida: solo decide quién debe verificarlo. */
export const esSesionPropia = (token) => jwt.decode(token)?.iss === EMISOR;

/** Verifica firma, algoritmo, emisor y vencimiento. Devuelve los datos del usuario o lanza el error. */
export function verificarSesionPropia(token) {
  if (!SECRETO) throw new Error('La sesión propia no está configurada en el servidor.');
  return jwt.verify(token, SECRETO, {
    algorithms: [ALGORITMO],
    issuer: EMISOR,
    maxAge: DURACION_SESION_SEG // aunque el token diga otra cosa, ninguna sesión pasa de una jornada
  });
}
