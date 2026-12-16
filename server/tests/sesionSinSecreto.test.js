// Sin SESSION_SECRET el servidor arranca y funciona solo con el token de Google:  npm run test:servidor
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { b64, levantar, tokenGoogle } from './apoyoSesion.js';

const RUTA = '/api/cuadre/permisos';
let pedir;
let cerrar;
before(async () => { ({ pedir, cerrar } = await levantar({ secreto: '' })); });
after(() => cerrar());

const avisos = () => console.warn.mock.calls.map(c => String(c.arguments[0])).filter(t => t.includes('SESSION_SECRET'));

test('arranca con un aviso y el token de Google sirve igual que antes', async () => {
  assert.equal(avisos().length, 1);
  const r = await pedir('/api/auth/verify', tokenGoogle('ana@prueba.co'));
  assert.deepEqual([r.estado, r.cuerpo.user.email, r.cuerpo.sesion], [200, 'ana@prueba.co', null]);
  assert.equal((await pedir(RUTA, tokenGoogle('ana@prueba.co'))).estado, 200);
});

test('no hay secreto por defecto: ninguna sesión propia pasa', async () => {
  const datos = { iss: 'wms-la-valenciana', sub: 'x', email: 'jefa@prueba.co' };
  for (const secreto of ['undefined', 'null', 'secret', ' ']) {
    const token = jwt.sign(datos, secreto, { expiresIn: 3600 });
    assert.equal((await pedir(RUTA, token)).estado, 401, `secreto "${secreto}"`);
  }
  for (const alg of ['none', 'HS256']) {
    const ahora = Math.floor(Date.now() / 1000);
    const sinFirma = `${b64({ alg, typ: 'JWT' })}.${b64({ ...datos, iat: ahora, exp: ahora + 3600 })}.`;
    assert.equal((await pedir(RUTA, sinFirma)).estado, 401, `sin firma, alg ${alg}`);
  }
});

test('un secreto corto se trata como si no estuviera', async () => {
  process.env.SESSION_SECRET = 'a'.repeat(31);
  const corto = await import('../services/sesionService.js?secreto=corto');
  assert.equal(corto.crearSesion({ sub: '1', email: 'ana@prueba.co' }), null);
  assert.match(avisos().at(-1), /menos de 32 caracteres/);

  process.env.SESSION_SECRET = 'a'.repeat(32);
  const justo = await import('../services/sesionService.js?secreto=justo');
  assert.ok(justo.crearSesion({ sub: '1', email: 'ana@prueba.co' }));
});
