// Pruebas de la preparación de las tablas cuando la base no responde al arrancar:
//   npm run test:servidor
//
// Cada caso arranca server.js contra una base simulada. El reloj de los reintentos también es simulado.
import test, { after, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { clienteEnMemoria, levantar } from './apoyoSesion.js';

// Una consulta propia de cada preparación
const PREPARACIONES = {
  vehiculos: /CREATE TABLE IF NOT EXISTS vehiculos/,
  usuario_perfil: /CREATE TABLE IF NOT EXISTS usuario_perfil/,
  despachos: /ALTER TABLE despachos/,
  cuadre: /CREATE TABLE IF NOT EXISTS cuadre_bodegas/
};
const UNA_VEZ = { vehiculos: 1, usuario_perfil: 1, despachos: 1, cuadre: 1 };

let consultas = [];
const veces = () => Object.fromEntries(
  Object.entries(PREPARACIONES).map(([tabla, sql]) => [tabla, consultas.filter(c => sql.test(c)).length])
);

/** Base que responde; `fallar(sql)` puede devolver un error para esa consulta. */
const responde = (fallar = () => null) => async () => ({
  query: async (consulta, parametros) => {
    const sql = consulta.text ?? consulta;
    consultas.push(sql);
    const error = fallar(sql);
    if (error) throw error;
    if (/COUNT\(\*\) as count FROM vehiculos/.test(sql)) return { rows: [{ count: '4' }] };
    return clienteEnMemoria.query(sql, parametros);
  },
  release() {}
});
const caida = async () => { throw new Error('timeout exceeded when trying to connect'); };

const errorSql = (code, mensaje) => Object.assign(new pg.DatabaseError(mensaje, mensaje.length, 'error'), { code });
const avisos = (nivel) => console[nivel].mock.calls.map(c => c.arguments.join(' ')).filter(t => t.startsWith('[TABLAS]'));

let conectar = caida;
let cerrar;
before(async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  ({ cerrar } = await levantar({ secreto: randomBytes(48).toString('base64url'), conectar: () => conectar() }));
});
after(() => { cerrar(); mock.timers.reset(); });

async function pasan(segundos) {
  mock.timers.tick(segundos * 1000);
  await new Promise(ok => setImmediate(ok));
}

/** Arranca otra vez el servidor, desde cero, con la base que se le indique. */
async function arrancar(caso, base) {
  conectar = base;
  consultas = [];
  console.warn.mock.resetCalls();
  console.error.mock.resetCalls();
  await import(`../server.js?caso=${caso}`);
  await pasan(0);
}

test('si la base no responde al arrancar, las tablas se preparan cuando vuelve y no se repiten', async () => {
  for (let i = 0; i < 20; i++) await pasan(5);
  assert.equal(consultas.length, 0);
  assert.equal(avisos('warn').length, 1, 'se avisa una vez, no en cada intento');
  assert.match(avisos('warn')[0], /vehiculos, usuario_perfil, columnas de despachos, cuadre_\*: la base de datos no responde/);

  conectar = responde();
  await pasan(5);
  assert.deepEqual(veces(), UNA_VEZ);

  for (let i = 0; i < 20; i++) await pasan(60);
  assert.deepEqual(veces(), UNA_VEZ);
  assert.equal(avisos('error').length, 0);
});

test('si la base responde al arrancar, cada preparación corre una sola vez', async () => {
  await arrancar('normal', responde());
  for (let i = 0; i < 5; i++) await pasan(60);
  assert.deepEqual(veces(), UNA_VEZ);
  assert.deepEqual([avisos('warn').length, avisos('error').length], [0, 0]);
});

for (const [caso, error] of [
  ['la conexión se corta', new Error('Connection terminated unexpectedly')],
  ['la base se apaga', errorSql('57P01', 'terminating connection due to administrator command')],
  ['choca con otra transacción', errorSql('40P01', 'deadlock detected')]
]) {
  test(`si ${caso} a mitad de una preparación, solo se repite esa`, async () => {
    let fallando = true;
    // Falla al final, con el resto de la preparación del cuadre ya hecha
    await arrancar(encodeURIComponent(caso), responde(
      sql => (fallando && /INSERT INTO cuadre_bodegas/.test(sql) ? error : null)
    ));
    await pasan(5);
    assert.deepEqual(veces(), { ...UNA_VEZ, cuadre: 2 });
    assert.equal(avisos('warn').length, 1);
    assert.ok(avisos('warn')[0].includes(`Falta preparar cuadre_*: ${error.message}`));

    fallando = false;
    for (let i = 0; i < 5; i++) await pasan(60);
    assert.deepEqual(veces(), { ...UNA_VEZ, cuadre: 3 });
    assert.equal(consultas.filter(c => c === 'COMMIT').length, 1);
  });
}

test('si la base se cae entre una preparación y otra, sigue con las que faltan', async () => {
  const base = responde();
  await arrancar('a-medias', () => (veces().vehiculos === 0 ? base() : caida()));
  assert.deepEqual(veces(), { vehiculos: 1, usuario_perfil: 0, despachos: 0, cuadre: 0 });

  conectar = base;
  await pasan(5);
  assert.deepEqual(veces(), UNA_VEZ);
});

for (const [caso, error] of [
  ['de SQL', errorSql('42P01', 'relation "despachos" does not exist')],
  ['del código', new TypeError("Cannot read properties of undefined (reading 'count')")]
]) {
  test(`un error permanente ${caso} se registra una vez, no se reintenta y no detiene a las demás`, async () => {
    await arrancar(encodeURIComponent(caso), responde(sql => (PREPARACIONES.despachos.test(sql) ? error : null)));
    for (let i = 0; i < 20; i++) await pasan(5);
    assert.deepEqual(veces(), UNA_VEZ);
    assert.equal(avisos('warn').length, 0);
    assert.equal(avisos('error').length, 1);
    assert.ok(avisos('error')[0].includes('columnas de despachos'));
    assert.ok(avisos('error')[0].includes(error.message));
  });
}
