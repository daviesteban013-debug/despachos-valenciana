// Apoyo para las pruebas de sesión: levanta la app real en un puerto libre, con una llave propia que
// se hace pasar por la de Google y la tabla usuarios_autorizados en memoria. Nunca toca la base real.
import { mock } from 'node:test';
import http from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import pg from 'pg';
import { OAuth2Client } from 'google-auth-library';

const google = generateKeyPairSync('rsa', { modulusLength: 2048 });

export const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
export const ahora = () => Math.floor(Date.now() / 1000);

/** ID token como los de Google: firmado con RS256 y válido por una hora. */
export function tokenGoogle(email, datos = {}) {
  const contenido = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({
    iss: 'https://accounts.google.com', aud: 'cliente-de-prueba', iat: ahora(), exp: ahora() + 3600,
    sub: `id-${email}`, email, email_verified: true, name: email, ...datos
  })}`;
  return `${contenido}.${sign('RSA-SHA256', Buffer.from(contenido), google.privateKey).toString('base64url')}`;
}

/** Contenido de la tabla usuarios_autorizados: email → rol */
export const usuarios = new Map();
export const clienteEnMemoria = {
  async query(consulta, parametros = []) {
    const sql = consulta.text ?? consulta;
    if (/SELECT LOWER\(email\)/.test(sql)) {
      return { rows: [...usuarios].map(([email, rol]) => ({ email, rol })) };
    }
    if (/DELETE FROM usuarios_autorizados/.test(sql)) {
      return { rows: [], rowCount: usuarios.delete(parametros[0]) ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  },
  release() {}
};

/**
 * Fija el entorno, importa el servidor y lo deja escuchando. El .env no reemplaza lo ya definido.
 * `conectar` hace de base de datos: entrega un cliente, falla o no responde.
 */
export async function levantar({ secreto, conectar = async () => clienteEnMemoria }) {
  Object.assign(process.env, {
    DATABASE_URL: 'postgres://nadie:nada@127.0.0.1:1/sin_base',
    NODE_ENV: 'test',
    GOOGLE_CLIENT_ID: 'cliente-de-prueba',
    VITE_GOOGLE_CLIENT_ID: '',
    ALLOWED_EMAIL_DOMAIN: 'prueba.co',
    ALLOWED_EMAILS: '',
    ADMIN_EMAILS: 'jefa@prueba.co',
    SESSION_SECRET: secreto
  });
  for (const m of ['log', 'info', 'warn', 'error']) mock.method(console, m, () => {});
  mock.method(pg.Pool.prototype, 'connect', conectar);
  mock.method(OAuth2Client.prototype, 'getFederatedSignonCertsAsync', async () => ({
    certs: { k1: google.publicKey.export({ type: 'spki', format: 'pem' }) }
  }));

  const { default: app } = await import('../server.js');
  const servidor = app.listen(0, '127.0.0.1');
  await new Promise(ok => servidor.once('listening', ok));

  const pedir = (ruta, token, method = 'GET') => new Promise((ok, falla) => {
    const req = http.request({
      port: servidor.address().port, host: '127.0.0.1', path: ruta, method, agent: false,
      headers: token ? { authorization: `Bearer ${token}` } : {}
    }, (res) => {
      let texto = '';
      res.on('data', d => { texto += d; });
      res.on('end', () => ok({ estado: res.statusCode, cabeceras: res.headers, cuerpo: JSON.parse(texto) }));
    });
    req.on('error', falla);
    req.end();
  });
  return { pedir, cerrar: () => servidor.close() };
}
