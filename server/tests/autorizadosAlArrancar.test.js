// Pruebas de la lista de usuarios autorizados cuando la base no responde al arrancar:
//   npm run test:servidor
//
// Las tres primeras siguen, en orden, la vida de un mismo servidor: arranca con la base sin responder,
// la base falla, vuelve y más tarde se corta otra vez. El reloj de los reintentos es simulado.
import test, { after, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { clienteEnMemoria, levantar, tokenGoogle, usuarios } from './apoyoSesion.js';

const RUTA = '/api/cuadre/permisos'; // exige sesión y no usa la base
const DIGITADOR = 'digitador@externo.co'; // solo está en la tabla
const AJENO = 'ajeno@otro.co';            // no está en ninguna parte

const creaciones = []; // cada intento de crear usuarios_autorizados
const base = {
  query: async (consulta, parametros) => {
    const sql = consulta.text ?? consulta;
    if (/CREATE TABLE IF NOT EXISTS usuarios_autorizados/.test(sql)) creaciones.push(sql);
    return clienteEnMemoria.query(sql, parametros);
  },
  release() {}
};
const caida = async () => { throw new Error('connect ECONNREFUSED'); };
const responde = async () => base;

let fallarConexiones;
const sinResponder = () => new Promise((_, falla) => { fallarConexiones.push(falla); });
let conectar = sinResponder;

let pedir;
let cerrar;
before(async () => {
  fallarConexiones = [];
  usuarios.set(DIGITADOR, 'DIGITADOR');
  mock.timers.enable({ apis: ['setTimeout'] });
  ({ pedir, cerrar } = await levantar({ secreto: randomBytes(48).toString('base64url'), conectar: () => conectar() }));
});
after(() => { cerrar(); mock.timers.reset(); });

const asentar = () => new Promise(ok => setImmediate(ok));
async function pasan(segundos) {
  mock.timers.tick(segundos * 1000);
  await asentar();
}
const estadoDe = async (email) => (await pedir(RUTA, tokenGoogle(email))).estado;

test('antes de leer la lista se responde que el servidor está arrancando, sin dar acceso a nadie', async () => {
  for (const email of [DIGITADOR, AJENO]) {
    for (const ruta of [RUTA, '/api/auth/verify']) {
      const r = await pedir(ruta, tokenGoogle(email));
      assert.deepEqual([r.estado, r.cuerpo.codigo], [503, 'ARRANCANDO'], `${email} en ${ruta}`);
      assert.match(r.cuerpo.error, /está arrancando/);
      assert.doesNotMatch(r.cuerpo.error, /no está autorizada/);
    }
  }
  // Las variables de entorno no dependen de la base, y un token inválido sigue siendo inválido
  assert.deepEqual([await estadoDe('ana@prueba.co'), await estadoDe('jefa@prueba.co')], [200, 200]);
  assert.equal((await pedir(RUTA, 'a.b.c')).estado, 401);
});

test('si la base falla al arrancar, se reintenta cada pocos segundos hasta leer la lista', async () => {
  conectar = caida;
  fallarConexiones.forEach(falla => falla(new Error('timeout expired')));
  await asentar();
  for (let i = 0; i < 20; i++) await pasan(5);
  assert.deepEqual([await estadoDe(DIGITADOR), await estadoDe(AJENO)], [503, 503]);
  assert.equal(creaciones.length, 0);

  conectar = responde;
  await pasan(5);
  assert.equal(await estadoDe(DIGITADOR), 200);
  assert.equal(await estadoDe(AJENO), 403, 'con la lista leída ya se sabe que no está');
  assert.equal(creaciones.length, 1, 'la tabla también se prepara cuando la base vuelve');
});

test('después la lista se relee cada minuto, y un corte de la base no la borra', async () => {
  usuarios.set('nueva@externo.co', 'DIGITADOR');
  assert.equal(await estadoDe('nueva@externo.co'), 403);
  await pasan(60);
  assert.equal(await estadoDe('nueva@externo.co'), 200);

  conectar = caida;
  usuarios.delete('nueva@externo.co');
  await pasan(60);
  assert.deepEqual([await estadoDe('nueva@externo.co'), await estadoDe(AJENO)], [200, 403]);

  conectar = responde;
  await pasan(60);
  assert.deepEqual([await estadoDe('nueva@externo.co'), await estadoDe(DIGITADOR)], [403, 200]);
  assert.equal(creaciones.length, 1, 'la tabla ya preparada no se toca más');
});

test('si solo falla la preparación de la tabla, la lista se usa y la preparación se reintenta', async () => {
  let fallar = true;
  conectar = async () => ({
    ...base,
    query: async (consulta) => {
      const r = await base.query(consulta);
      if (fallar && /ALTER TABLE/.test(consulta.text)) throw new Error('lock timeout');
      return r;
    }
  });
  creaciones.length = 0;
  const { inicializarUsuariosAutorizados, esAdmin } = await import('../middlewares/wmsAuth.js?caso=preparacion');
  usuarios.set('admin@externo.co', 'ADMIN');
  await inicializarUsuariosAutorizados();
  assert.deepEqual([esAdmin('admin@externo.co'), creaciones.length], [true, 1]);

  fallar = false;
  await pasan(60);
  assert.equal(creaciones.length, 2);
  await pasan(60);
  assert.equal(creaciones.length, 2, 'ya quedó preparada');
});

test('una consulta que nunca responde no detiene los reintentos', async () => {
  const devueltas = [];
  conectar = async () => ({
    // Como pg: sin query_timeout la consulta espera para siempre
    query: ({ query_timeout: limite }) => new Promise((_, falla) => {
      if (limite) setTimeout(() => falla(new Error('Query read timeout')), limite);
    }),
    release: (err) => devueltas.push(err)
  });
  const { inicializarUsuariosAutorizados, esAdmin } = await import('../middlewares/wmsAuth.js?caso=sin-respuesta');
  usuarios.set('admin@externo.co', 'ADMIN');
  inicializarUsuariosAutorizados();
  await asentar();
  for (let i = 0; i < 6; i++) await pasan(5);
  assert.ok(devueltas.length > 0);
  assert.ok(devueltas.every(err => err instanceof Error), 'la conexión ocupada se descarta');
  assert.equal(esAdmin('admin@externo.co'), false);

  conectar = responde;
  for (let i = 0; i < 6; i++) await pasan(5);
  assert.equal(esAdmin('admin@externo.co'), true);
});
