// Pruebas de los cortes de conexión con la base:  npm run test:servidor
//
// Un PostgreSQL de mentira acepta la conexión y la corta cuando la prueba quiere. Sin el manejador
// de errores de db.js, el corte sale como excepción no capturada y estas pruebas fallan.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { setTimeout as esperar } from 'node:timers/promises';

const mensaje = (tipo, cuerpo) => {
  const largo = Buffer.alloc(4);
  largo.writeInt32BE(cuerpo.length + 4);
  return Buffer.concat([Buffer.from(tipo), largo, cuerpo]);
};
const AUTENTICADO = mensaje('R', Buffer.alloc(4));
const LISTO = mensaje('Z', Buffer.from('I'));
// Lo que envía PostgreSQL al apagarse o al terminar una conexión
const APAGADO = mensaje('E', Buffer.from('SFATAL\0C57P01\0Mterminating connection due to administrator command\0\0'));

let conexiones = [];
let alConsultar = () => {};
const postgres = net.createServer((socket) => {
  conexiones.push(socket);
  socket.on('error', () => {});
  socket.once('data', () => {
    socket.write(Buffer.concat([AUTENTICADO, LISTO]));
    socket.on('data', (d) => { if (d[0] === 0x51) alConsultar(socket); }); // 'Q': una consulta
  });
});
await new Promise(ok => postgres.listen(0, '127.0.0.1', ok));

// Se fija ANTES de importar db.js, que de lo contrario leería la base real del .env
process.env.DATABASE_URL = `postgres://nadie:nada@127.0.0.1:${postgres.address().port}/mentira`;
process.env.DATABASE_SSL = 'false';
mock.method(console, 'log', () => {});
const registro = mock.method(console, 'error', () => {});
const cortesRegistrados = () => registro.mock.calls.filter(c => String(c.arguments[0]).startsWith('[DB]')).length;
const { getDbClient } = await import('../config/db.js');

after(() => { conexiones.forEach(s => s.destroy()); postgres.close(); });

for (const [caso, cortar] of [
  ['avisando', (s) => s.end(APAGADO)],
  ['sin avisar', (s) => s.destroy()]
]) {
  test(`corte ${caso} de una conexión inactiva: se registra y la siguiente consulta reconecta`, async () => {
    conexiones = [];
    registro.mock.resetCalls();
    (await getDbClient()).release();
    cortar(conexiones[0]);
    await esperar(100);
    assert.equal(cortesRegistrados(), 1);

    const cliente = await getDbClient();
    assert.ok(cliente, 'debe abrir una conexión nueva');
    assert.equal(conexiones.length, 2);
    cliente.release(true);
  });

  test(`corte ${caso} en plena consulta: falla la consulta, no el proceso`, async () => {
    conexiones = [];
    registro.mock.resetCalls();
    alConsultar = cortar;
    const cliente = await getDbClient();
    await assert.rejects(cliente.query('SELECT 1'));
    await esperar(100);
    assert.equal(cortesRegistrados(), 1);
    cliente.release();

    alConsultar = () => {};
    const otro = await getDbClient();
    assert.ok(otro, 'debe abrir una conexión nueva');
    assert.notEqual(otro, cliente);
    otro.release(true);
  });
}
