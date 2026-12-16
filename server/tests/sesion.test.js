// Pruebas de la sesión propia de 12 horas:  npm run test:servidor
import test, { after, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { ahora, b64, levantar, tokenGoogle, usuarios } from './apoyoSesion.js';

const SECRETO = randomBytes(48).toString('base64url');
const RUTA = '/api/cuadre/permisos'; // exige sesión y no usa la base
const HORA = 3600;

let pedir;
let cerrar;
before(async () => { ({ pedir, cerrar } = await levantar({ secreto: SECRETO })); });
after(() => cerrar());

const entrar = async (email, datos) => (await pedir('/api/auth/verify', tokenGoogle(email, datos))).cuerpo.sesion;
const estadoCon = async (token) => (await pedir(RUTA, token)).estado;

/** Sesión como las del servidor, con lo que cada prueba quiera cambiar. */
const firmar = (cambios = {}, { secreto = SECRETO, algorithm = 'HS256' } = {}) => jwt.sign({
  iss: 'wms-la-valenciana', sub: 'id-ana', email: 'ana@prueba.co', name: 'Ana',
  iat: ahora(), exp: ahora() + 12 * HORA, ...cambios
}, secreto, { algorithm });

test('entrar con Google entrega una sesión de 12 horas que conserva los datos de la cuenta', async () => {
  const datos = { sub: '1234567890', name: 'Begoña Ñáñez', picture: 'https://ejemplo.co/foto?x=~1' };
  const r = await pedir('/api/auth/verify', tokenGoogle('begona@prueba.co', datos));
  assert.equal(r.estado, 200);
  assert.equal(r.cabeceras['cache-control'], 'no-store');

  const { iat, exp } = jwt.decode(r.cuerpo.sesion);
  assert.equal(exp - iat, 12 * HORA);

  const { identificarUsuario } = await import('../middlewares/wmsAuth.js');
  const req = { headers: { authorization: `Bearer ${r.cuerpo.sesion}` } };
  await identificarUsuario(req, {}, () => {});
  const { sub, email, name, picture } = req.user;
  assert.deepEqual({ sub, email, name, picture }, { ...datos, email: 'begona@prueba.co' });
});

test('la sesión sigue sirviendo cuando el token de Google ya venció, y termina a las 12 horas', async () => {
  const deGoogle = tokenGoogle('ana@prueba.co');
  const sesion = await entrar('ana@prueba.co');
  const inicio = Date.now();
  mock.timers.enable({ apis: ['Date'], now: inicio });
  try {
    assert.deepEqual([await estadoCon(deGoogle), await estadoCon(sesion)], [200, 200]);
    // Google acepta hasta 5 minutos de diferencia de reloj
    mock.timers.setTime(inicio + 1.1 * HORA * 1000);
    assert.deepEqual([await estadoCon(deGoogle), await estadoCon(sesion)], [401, 200]);
    mock.timers.setTime(inicio + 11.9 * HORA * 1000);
    assert.equal(await estadoCon(sesion), 200);
    mock.timers.setTime(inicio + 12.1 * HORA * 1000);
    assert.equal(await estadoCon(sesion), 401);
  } finally {
    mock.timers.reset();
  }
});

test('una sesión no sirve para pedir otra: después de 12 horas hay que pasar por Google', async () => {
  const r = await pedir('/api/auth/verify', await entrar('ana@prueba.co'));
  assert.deepEqual([r.estado, r.cuerpo.user.email, r.cuerpo.sesion], [200, 'ana@prueba.co', null]);
});

test('se rechaza cualquier sesión que no haya firmado este servidor', async () => {
  assert.equal(await estadoCon(firmar()), 200, 'la de control sí pasa');

  const [cabecera, , firma] = firmar().split('.');
  const datos = { iss: 'wms-la-valenciana', sub: 'x', email: 'jefa@prueba.co', iat: ahora(), exp: ahora() + HORA };
  const sinAlgoritmo = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(datos)}`;
  const casos = {
    'firmada con otro secreto': firmar({}, { secreto: randomBytes(48).toString('base64url') }),
    'alg none': `${sinAlgoritmo}.`,
    'alg none con una firma cualquiera': `${sinAlgoritmo}.${firma}`,
    'sin firma': `${cabecera}.${b64(datos)}.`,
    'datos cambiados con la firma de otra': `${cabecera}.${b64(datos)}.${firma}`,
    'otro algoritmo con el secreto correcto': firmar({}, { algorithm: 'HS512' }),
    'otro emisor con el secreto correcto': firmar({ iss: 'otro' }),
    'emisor de Google con el secreto de la app': firmar({ iss: 'https://accounts.google.com', aud: 'cliente-de-prueba', email_verified: true }),
    'vencida': firmar({ iat: ahora() - 12 * HORA - 60, exp: ahora() - 60 }),
    'con vencimiento lejano pero emitida hace más de 12 horas': firmar({ iat: ahora() - 13 * HORA, exp: ahora() + 999 * HORA }),
    'ilegible': 'a.b.c'
  };
  for (const [caso, token] of Object.entries(casos)) assert.equal(await estadoCon(token), 401, caso);
});

test('quitar a alguien de usuarios_autorizados le corta el acceso de inmediato', async () => {
  const { recargarUsuariosAutorizados } = await import('../middlewares/wmsAuth.js');
  usuarios.set('digitador@externo.co', 'DIGITADOR');
  await recargarUsuariosAutorizados();

  const sesion = await entrar('digitador@externo.co');
  assert.equal(await estadoCon(sesion), 200);

  const baja = await pedir('/api/usuarios-autorizados/digitador@externo.co', await entrar('jefa@prueba.co'), 'DELETE');
  assert.equal(baja.estado, 200);
  assert.equal(await estadoCon(sesion), 403, 'la sesión no ha vencido, pero ya no está en la lista');
  assert.equal((await pedir('/api/auth/verify', tokenGoogle('digitador@externo.co'))).cuerpo.sesion, undefined);
});

test('el límite de operaciones destructivas es el mismo con el token de Google y con la sesión', async () => {
  const borrar = (token) => pedir('/api/usuarios-autorizados/nadie@prueba.co', token, 'DELETE');
  const sesion = await entrar('rosa@prueba.co');
  for (let i = 0; i < 20; i++) assert.equal((await borrar(tokenGoogle('rosa@prueba.co'))).estado, 403);
  assert.equal((await borrar(sesion)).estado, 429);
});
