// Pruebas del límite de peticiones:  npm run test:servidor
//
// Levantan la app real en un puerto libre y llaman a sus rutas. Los tokens se firman con una llave
// propia que se hace pasar por la de Google, así que la firma se verifica de verdad.
import test, { after, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, randomInt, sign } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';

// Se fija el entorno ANTES de importar el servidor: el .env no reemplaza lo ya definido, así que
// las pruebas no pueden llegar a la base real (la URL apunta a un puerto muerto).
Object.assign(process.env, {
  DATABASE_URL: 'postgres://nadie:nada@127.0.0.1:1/sin_base',
  NODE_ENV: 'test',
  GOOGLE_CLIENT_ID: 'cliente-de-prueba',
  VITE_GOOGLE_CLIENT_ID: '',
  ALLOWED_EMAIL_DOMAIN: 'prueba.co',
  ALLOWED_EMAILS: '',
  ADMIN_EMAILS: ''
});
for (const m of ['log', 'warn', 'error']) mock.method(console, m, () => {});

const LIMITE_POR_USUARIO = 3000;
const LIMITE_POR_IP = 1500;
const RUTA = '/api/cuadre/permisos'; // exige sesión y no usa la base

const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
const impostor = generateKeyPairSync('rsa', { modulusLength: 2048 });
mock.method(OAuth2Client.prototype, 'getFederatedSignonCertsAsync', async () => ({
  certs: { k1: google.publicKey.export({ type: 'spki', format: 'pem' }) }
}));

function tokenDe(nombre, { llave = google.privateKey, dominio = 'prueba.co' } = {}) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const ahora = Math.floor(Date.now() / 1000);
  const contenido = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({
    iss: 'https://accounts.google.com', aud: 'cliente-de-prueba', iat: ahora, exp: ahora + 3600,
    sub: `id-${nombre}`, email: `${nombre}@${dominio}`, email_verified: true, name: nombre
  })}`;
  return `${contenido}.${sign('RSA-SHA256', Buffer.from(contenido), llave).toString('base64url')}`;
}

let servidor;
const agente = new http.Agent({ keepAlive: true, maxSockets: 40 });
before(async () => {
  const { default: app } = await import('../server.js');
  servidor = app.listen(0, '127.0.0.1');
  await new Promise(ok => servidor.once('listening', ok));
});
after(() => { agente.destroy(); servidor.close(); });

// X-Forwarded-For como llega a Render: cliente, Cloudflare y balanceador interno
const desde = (ip) => `${ip}, 172.70.10.20, 10.0.3.4`;

function pedir({ token, xff = desde('203.0.113.1'), ruta = RUTA, method = 'GET', headers = {} } = {}) {
  return new Promise((ok, falla) => {
    const req = http.request({
      port: servidor.address().port, host: '127.0.0.1', path: ruta, method, agent: agente,
      headers: { 'x-forwarded-for': xff, ...(token && { authorization: `Bearer ${token}` }), ...headers }
    }, (res) => {
      let cuerpo = '';
      res.on('data', d => { cuerpo += d; });
      res.on('end', () => ok({
        estado: res.statusCode,
        limite: Number(res.headers['ratelimit-limit']),
        quedan: Number(res.headers['ratelimit-remaining']),
        cuerpo
      }));
    });
    req.on('error', falla);
    req.end();
  });
}
const repetir = (n, opciones) => Promise.all(Array.from({ length: n }, () => pedir(opciones)));

test('dos usuarios detrás de la misma IP no se gastan el cupo entre sí', async () => {
  const ana = tokenDe('ana');
  const luis = tokenDe('luis');

  const deAna = await repetir(LIMITE_POR_USUARIO, { token: ana });
  assert.ok(deAna.every(r => r.estado === 200), 'Ana no debe bloquearse antes de su límite');
  const bloqueada = await pedir({ token: ana });
  assert.equal(bloqueada.estado, 429);
  assert.match(JSON.parse(bloqueada.cuerpo).error, /Demasiadas peticiones/);

  const deLuis = await pedir({ token: luis });
  assert.equal(deLuis.estado, 200);
  assert.equal(deLuis.limite, LIMITE_POR_USUARIO);
  assert.equal(deLuis.quedan, LIMITE_POR_USUARIO - 1);
});

test('el cupo de un usuario es uno solo aunque cambie de red', async () => {
  const token = tokenDe('marta');
  await pedir({ token, xff: desde('203.0.113.2') });
  const r = await pedir({ token, xff: desde('198.51.100.2') });
  assert.equal(r.quedan, LIMITE_POR_USUARIO - 2);
});

test('sin sesión se limita por IP, sin afectar a otras IP ni a quien tiene sesión', async () => {
  const xff = desde('203.0.113.10');
  const sinSesion = await repetir(LIMITE_POR_IP, { xff });
  assert.ok(sinSesion.every(r => r.estado === 401));
  assert.equal((await pedir({ xff })).estado, 429);
  assert.equal((await pedir({ xff, ruta: '/api/health' })).estado, 429, 'las rutas públicas también cuentan');

  assert.equal((await pedir({ xff: desde('203.0.113.11') })).estado, 401);
  assert.equal((await pedir({ xff, token: tokenDe('pedro') })).estado, 200);
});

test('un token falso o una cuenta no autorizada cuentan por IP, no como el usuario que dicen ser', async () => {
  const xff = desde('203.0.113.20');
  const falso = await pedir({ xff, token: tokenDe('sofia', { llave: impostor.privateKey }) });
  assert.deepEqual([falso.estado, falso.limite, falso.quedan], [401, LIMITE_POR_IP, LIMITE_POR_IP - 1]);
  const ajena = await pedir({ xff, token: tokenDe('sofia', { dominio: 'otro.co' }) });
  assert.deepEqual([ajena.estado, ajena.quedan], [403, LIMITE_POR_IP - 2]);
  const encabezado = await pedir({ xff, headers: { 'x-user-name': 'sofia', 'x-user-role': 'ADMIN' } });
  assert.deepEqual([encabezado.estado, encabezado.quedan], [401, LIMITE_POR_IP - 3]);

  assert.equal((await pedir({ xff, token: tokenDe('sofia') })).quedan, LIMITE_POR_USUARIO - 1);
});

test('inventar X-Forwarded-For no estrena cupo', async () => {
  const inventada = () => Array.from({ length: 4 }, () => randomInt(1, 255)).join('.');
  for (let i = 1; i <= 5; i++) {
    const r = await pedir({ xff: `${inventada()}, ${desde('203.0.113.30')}` });
    assert.equal(r.quedan, LIMITE_POR_IP - i);
  }
});

test('las IPv6 de una misma red /56 comparten cupo', async () => {
  await pedir({ xff: desde('2001:db8:1:100::1') });
  assert.equal((await pedir({ xff: desde('2001:db8:1:1ff::2') })).quedan, LIMITE_POR_IP - 2);
  assert.equal((await pedir({ xff: desde('2001:db8:1:200::1') })).quedan, LIMITE_POR_IP - 1);
});

test('operaciones destructivas: 20 por usuario, aunque compartan IP', async () => {
  const borrar = { ruta: '/api/usuarios-autorizados/nadie@prueba.co', method: 'DELETE' };
  const deRosa = await repetir(20, { ...borrar, token: tokenDe('rosa') });
  assert.ok(deRosa.every(r => r.estado === 403), 'no es administradora, pero todavía tiene cupo');
  assert.equal((await pedir({ ...borrar, token: tokenDe('rosa') })).estado, 429);

  const deJuan = await pedir({ ...borrar, token: tokenDe('juan') });
  assert.deepEqual([deJuan.estado, deJuan.quedan], [403, 19]);
});

test('express-rate-limit no reporta errores de configuración', () => {
  const avisos = [...console.warn.mock.calls, ...console.error.mock.calls]
    .map(c => c.arguments.map(a => a?.code || String(a)).join(' '))
    .filter(t => t.includes('_ERL_'));
  assert.deepEqual(avisos, []);
});
