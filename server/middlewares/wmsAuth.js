import { OAuth2Client } from 'google-auth-library';
import dotenv from 'dotenv';
import { getDbClient } from '../config/db.js';
import { esSesionPropia, verificarSesionPropia } from '../services/sesionService.js';
dotenv.config();

const cleanVal = (v) => (v || '').trim().replace(/^["']|["']$/g, '');
const GOOGLE_CLIENT_ID = cleanVal(process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID);

const client = new OAuth2Client(GOOGLE_CLIENT_ID);

// ─── Whitelist de autorización ─────────────────────────────────────────────
// ALLOWED_EMAIL_DOMAIN: si está definida, el email debe terminar en @<dominio>
// ALLOWED_EMAILS: lista separada por comas de correos individuales permitidos
//   (útil para contratistas externos sin dominio corporativo)
// En producción, si NINGUNA está configurada el servidor aborta el arranque.

const ALLOWED_DOMAIN = (process.env.ALLOWED_EMAIL_DOMAIN || '').trim().toLowerCase().replace(/^@/, '');
const ALLOWED_EMAILS = (process.env.ALLOWED_EMAILS || '')
  .split(',')
  .map(e => e.trim().toLowerCase())
  .filter(Boolean);

const hayRestriccion = ALLOWED_DOMAIN || ALLOWED_EMAILS.length > 0;

// Administradores y usuarios autorizados. Dos fuentes que se suman:
//   - Variables de entorno: ALLOWED_EMAILS / ALLOWED_EMAIL_DOMAIN (acceso) y ADMIN_EMAILS (admin)
//   - Tabla usuarios_autorizados en la base, gestionada por los admins desde la app
//     (pestaña Usuarios del Cuadre de Inventario), con rol DIGITADOR o ADMIN.
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
  .split(',')
  .map(e => e.trim().toLowerCase())
  .filter(Boolean);

export const ROLES_USUARIO = ['DIGITADOR', 'ADMIN'];

let usuariosBaseDatos = new Map(); // email → rol
let listaLeida = false;      // si la lista se ha leído alguna vez desde que arrancó el servidor
let tablaPreparada = false;
const REFRESCO_USUARIOS_MS = 60 * 1000;
const REINTENTO_ARRANQUE_MS = 3 * 1000; // mientras la lista no se haya leído ninguna vez
const LIMITE_CONSULTA_MS = 10 * 1000;   // una consulta sin respuesta no puede detener los reintentos

/**
 * Presta a `fn` una conexión para consultar usuarios_autorizados. Nunca lanza: si falla, avisa,
 * descarta la conexión (una consulta sin respuesta la deja ocupada) y devuelve false.
 */
async function conConexion(tarea, fn) {
  const db = await getDbClient();
  if (!db) return false;
  let fallo;
  try {
    await fn((text) => db.query({ text, query_timeout: LIMITE_CONSULTA_MS }));
  } catch (err) {
    fallo = err;
    console.error(`[wmsAuth] No se pudo ${tarea} usuarios_autorizados:`, err.message);
  } finally {
    db.release(fallo);
  }
  return !fallo;
}

/** Relee la tabla usuarios_autorizados (también se llama tras cada cambio desde la app). */
export async function recargarUsuariosAutorizados() {
  await conConexion('leer', async (consultar) => {
    const { rows } = await consultar('SELECT LOWER(email) AS email, rol FROM usuarios_autorizados');
    usuariosBaseDatos = new Map(rows.map(r => [r.email, r.rol]));
    if (listaLeida) return;
    listaLeida = true;
    const admins = rows.filter(r => r.rol === 'ADMIN').length;
    console.log(`✅ Usuarios en la base: ${rows.length} (${admins} admin). ADMIN_EMAILS: ${ADMIN_EMAILS.length}.`);
  });
}

/**
 * Crea la tabla usuarios_autorizados si no existe y pasa a ella los admins de la tabla anterior
 * usuarios_admin (si existe). Devuelve si quedó lista.
 */
const prepararTabla = () => conConexion('preparar', async (consultar) => {
  await consultar(`
    CREATE TABLE IF NOT EXISTS usuarios_autorizados (
      email VARCHAR(255) PRIMARY KEY,
      rol VARCHAR(10) NOT NULL DEFAULT 'DIGITADOR',
      agregado_por VARCHAR(255),
      agregado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      actualizado_por VARCHAR(255),
      actualizado_en TIMESTAMPTZ
    )
  `);
  // El rol CONTADOR pasó a llamarse DIGITADOR (quien registra en la app)
  await consultar(`
    ALTER TABLE usuarios_autorizados DROP CONSTRAINT IF EXISTS usuarios_autorizados_rol_check;
    UPDATE usuarios_autorizados SET rol = 'DIGITADOR' WHERE rol = 'CONTADOR';
    ALTER TABLE usuarios_autorizados ALTER COLUMN rol SET DEFAULT 'DIGITADOR';
    ALTER TABLE usuarios_autorizados ADD CONSTRAINT usuarios_autorizados_rol_check CHECK (rol IN ('DIGITADOR', 'ADMIN'));
  `);
  const { rows } = await consultar("SELECT to_regclass('public.usuarios_admin') IS NOT NULL AS existe");
  if (rows[0]?.existe) {
    const { rowCount } = await consultar(`
      INSERT INTO usuarios_autorizados (email, rol, agregado_por, agregado_en)
      SELECT LOWER(email), 'ADMIN', 'migración usuarios_admin', agregado_en FROM usuarios_admin
      ON CONFLICT (email) DO NOTHING
    `);
    if (rowCount > 0) console.log(`[wmsAuth] ${rowCount} admin(s) pasados de usuarios_admin a usuarios_autorizados.`);
  }
});

/**
 * Prepara la tabla, lee la lista y queda repitiéndose: cada minuto o, mientras la lista no se haya
 * leído ninguna vez (base dormida o caída al arrancar), cada pocos segundos.
 */
export async function inicializarUsuariosAutorizados() {
  if (!tablaPreparada) tablaPreparada = await prepararTabla();
  await recargarUsuariosAutorizados();
  if (!listaLeida) {
    console.warn('[wmsAuth] Aún sin la lista de usuarios: solo entran las cuentas de las variables de entorno. Se reintenta.');
  }
  setTimeout(inicializarUsuariosAutorizados, listaLeida ? REFRESCO_USUARIOS_MS : REINTENTO_ARRANQUE_MS).unref();
}

export const adminEmailsConfigurados = () => new Set([
  ...ADMIN_EMAILS,
  ...[...usuariosBaseDatos].filter(([, rol]) => rol === 'ADMIN').map(([email]) => email)
]).size;

/**
 * Indica si el email pertenece a un administrador (ADMIN_EMAILS o rol ADMIN en la base).
 * Sin ninguna de las dos configurada nadie es administrador.
 */
export function esAdmin(email) {
  const e = (email || '').toLowerCase();
  return Boolean(e) && (ADMIN_EMAILS.includes(e) || usuariosBaseDatos.get(e) === 'ADMIN');
}

/** Correos y dominio autorizados por variables de entorno (solo lectura desde la app). */
export function accesosDeEntorno() {
  return { correos: [...ALLOWED_EMAILS], admins: [...ADMIN_EMAILS], dominio: ALLOWED_DOMAIN || null };
}

// Fallo de arranque en producción si no hay ninguna restricción configurada.
// En desarrollo/test solo emite advertencia para no bloquear el onboarding.
if (!hayRestriccion) {
  if (process.env.NODE_ENV === 'production') {
    console.error(
      '\n🚨 [wmsAuth] ARRANQUE ABORTADO: NODE_ENV=production pero ALLOWED_EMAILS y ' +
      'ALLOWED_EMAIL_DOMAIN no están definidas.\n' +
      '   Define al menos una de ellas en las variables de entorno de Railway antes de desplegar.\n'
    );
    process.exit(1);
  } else {
    console.warn(
      '\n⚠️  [wmsAuth] MODO INSEGURO (desarrollo): No hay restricción de dominio ni whitelist configurada.\n' +
      '   Cualquier cuenta de Google puede acceder al panel de logística.\n' +
      '   Define ALLOWED_EMAIL_DOMAIN y/o ALLOWED_EMAILS en el archivo .env para restringir el acceso.\n'
    );
  }
}

/**
 * Evalúa si un email está autorizado: tabla usuarios_autorizados o variables de entorno.
 * @param {string} email - Email verificado por Google (ya lowercase)
 * @returns {boolean}
 */
function emailAutorizado(email) {
  // Criterio 0: autorizado desde la app (tabla usuarios_autorizados) o admin por entorno
  if (usuariosBaseDatos.has(email) || ADMIN_EMAILS.includes(email)) return true;

  if (!hayRestriccion) return true; // sin configuración → acceso abierto (solo en desarrollo)

  // Criterio 1: whitelist individual de correos
  if (ALLOWED_EMAILS.includes(email)) return true;

  // Criterio 2: dominio corporativo
  if (ALLOWED_DOMAIN && email.endsWith(`@${ALLOWED_DOMAIN}`)) return true;

  return false;
}

/** Valida un ID token con Google (firma + audiencia) y devuelve los datos de la cuenta. */
async function verificarTokenGoogle(token) {
  const audienceList = [
    GOOGLE_CLIENT_ID,
    cleanVal(process.env.VITE_GOOGLE_CLIENT_ID),
    cleanVal(process.env.GOOGLE_CLIENT_ID)
  ].filter(Boolean);

  const ticket = await client.verifyIdToken({
    idToken: token,
    audience: audienceList.length > 0 ? (audienceList.length === 1 ? audienceList[0] : audienceList) : undefined,
  });

  return ticket.getPayload();
}

/**
 * Verifica la sesión de la petición sin responder ni registrar nada. Acepta la sesión propia que
 * entrega /api/auth/verify y el ID token de Google.
 * @returns {Promise<{user: object, conGoogle: boolean} | {status: number, body: object, registrar?: () => void}>}
 *   el usuario (token verificado y correo autorizado) o el rechazo que corresponde.
 */
async function verificarSesion(req) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return {
        status: 401,
        body: { error: 'Acceso Denegado. Token requerido.' },
        registrar: () => console.warn('Bloqueado acceso a WMS: No se proporcionó Token Bearer')
      };
    }

    const token = authHeader.split(' ')[1];

    // 1. Validar quién es: sesión propia o token de Google
    const conGoogle = !esSesionPropia(token);
    const payload = conGoogle ? await verificarTokenGoogle(token) : verificarSesionPropia(token);

    // La sesión propia solo se entrega a cuentas que ya pasaron esta revisión
    if (!payload || (conGoogle && !payload.email_verified)) {
      return { status: 401, body: { error: 'Cuenta de Google no verificada.' } };
    }

    const email = (payload.email || '').toLowerCase();

    // 2. Validar autorización (dominio/whitelist) en cada petición: quitar a alguien de la lista le
    //    corta el acceso aunque su sesión siga vigente
    if (!emailAutorizado(email)) {
      // Sin haber leído la lista no se sabe si está en ella: ni se le da acceso ni se le dice que no lo tiene
      if (!listaLeida) {
        return {
          status: 503,
          body: {
            error:
              'El servidor está arrancando y todavía no puede comprobar tu cuenta. ' +
              'Espera unos segundos e intenta de nuevo.',
            codigo: 'ARRANCANDO' // la app lo usa para reintentar sola (cuadreApi.js)
          },
          registrar: () => console.warn(`[wmsAuth] Lista de usuarios sin leer (503) a: ${email}`)
        };
      }
      return {
        status: 403,
        body: {
          error:
            'Tu cuenta de Google no está autorizada para acceder al panel de logística de La Valenciana. ' +
            'Contacta al administrador si crees que esto es un error.'
        },
        registrar: () => console.warn(`[wmsAuth] Acceso denegado (403) a: ${email}`)
      };
    }

    return { user: payload, conGoogle };
  } catch (error) {
    return {
      status: 401,
      body: { error: 'Token inválido o expirado.', details: error.message },
      registrar: () => console.error('Error verificando el token en Backend:', error.message)
    };
  }
}

/**
 * Identifica al usuario sin exigir sesión: deja req.user solo si el token es válido y el correo
 * está autorizado. Va ANTES del límite de peticiones, que solo aplica a quien no tiene sesión.
 * Quien rechaza es requireWmsAuth, después del límite.
 */
export const identificarUsuario = async (req, res, next) => {
  req.sesionWms = await verificarSesion(req);
  req.user = req.sesionWms.user;
  next();
};

/** Exige sesión. Reutiliza lo que verificó identificarUsuario o, si no corrió, verifica aquí. */
export const requireWmsAuth = async (req, res, next) => {
  const sesion = req.sesionWms || await verificarSesion(req);
  if (!sesion.user) {
    sesion.registrar?.();
    return res.status(sesion.status).json(sesion.body);
  }
  req.user = sesion.user;
  next();
};
