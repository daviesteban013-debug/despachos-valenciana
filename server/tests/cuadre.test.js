// Pruebas del cuadre de inventario:  npm run test:cuadre
//
// La mayoría usa funciones puras y no necesita base de datos. Las que sí la necesitan solo
// corren con TEST_DATABASE_URL definida (un PostgreSQL de pruebas, nunca el de producción).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';

// db.js carga el .env al importarse. Se fija DATABASE_URL ANTES de importar el servicio para
// que las pruebas no puedan llegar a la base real: sin base de pruebas apunta a un puerto muerto.
const BASE_PRUEBAS = process.env.TEST_DATABASE_URL || '';
process.env.DATABASE_URL = BASE_PRUEBAS || 'postgres://nadie:nada@127.0.0.1:1/sin_base';
const cuadre = await import('../services/cuadreService.js');

const excel = (filas) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(filas), 'Hoja1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const costos = (lista) => Object.fromEntries(lista.map(a => [a.codigo, a.costo]));

// Cliente de mentira: devuelve las filas que entregaría la consulta del cuadre
const clienteCon = (filas) => ({ query: async () => ({ rows: filas }) });
const fila = (articulo, bodega, sistema, conteo, costo) => ({
  articulo_codigo: articulo, bodega_codigo: bodega, descripcion: `Artículo ${articulo}`, unidad: 'UND',
  costo: String(costo), sistema: String(sistema), conteo: conteo === null ? null : String(conteo),
  reconteo: null, marcado_reconteo: false
});

test('costo: se lee de la columna y acepta formato colombiano', () => {
  const r = cuadre.leerArticulos(excel([
    ['Código', 'Descripción', 'Costo'],
    ['A1', 'Alambre', 1500.25],
    ['A2', 'Puntilla', '1.234,5'],
    ['A3', 'Regalo', 0]
  ]));
  assert.equal(r.columna_costo, 'Costo');
  assert.deepEqual(costos(r.lista), { A1: 1500.25, A2: 1234.5, A3: 0 });
});

test('costo: sin la columna queda en null (conservar), no en 0', () => {
  const r = cuadre.leerArticulos(excel([['Código', 'Descripción'], ['A1', 'Alambre']]));
  assert.equal(r.columna_costo, null);
  assert.deepEqual(costos(r.lista), { A1: null });
});

test('costo: celdas vacías, con texto o negativas también se conservan', () => {
  const r = cuadre.leerArticulos(excel([
    ['Código', 'Descripción', 'Costo'], ['A1', 'Vacío', ''], ['A2', 'Texto', 'N/A'], ['A3', 'Negativo', -10]
  ]));
  assert.deepEqual(costos(r.lista), { A1: null, A2: null, A3: null });
});

test('costo: si vienen promedio, último y el calculado, manda el calculado', () => {
  const r = cuadre.leerArticulos(excel([
    ['Código', 'Descripción', 'Costo promedio', 'Último costo', 'Costo'], ['A1', 'Alambre', 100, 120, 120]
  ]));
  assert.equal(r.columna_costo, 'Costo');
  assert.deepEqual(costos(r.lista), { A1: 120 });
});

test('diferencias valorizadas por bodega y en el resumen', async () => {
  const filas = await cuadre.calcularFilasCuadre(clienteCon([
    fila('A', '00', 10, 8, 1000.5),     // faltan 2
    fila('A', '01', 5, 6, 1000.5),      // sobra 1
    fila('B', '00', 4, 1, 0),           // faltan 3 pero no tiene costo
    fila('C', '00', 7, null, 500)       // sin contar
  ]), 1);
  assert.deepEqual(filas.map(f => f.valor_diferencia), [-2001, 1000.5, 0, null]);

  const { total, por_bodega } = cuadre.resumir(filas);
  assert.equal(total.valor_faltante, 2001);
  assert.equal(total.valor_sobrante, 1000.5);
  assert.equal(total.diferencias_sin_costo, 1);
  assert.equal(por_bodega['01'].valor_faltante, 0);
  assert.equal(por_bodega['01'].valor_sobrante, 1000.5);
});

test('por artículo se valoriza la diferencia neta, no la bruta', async () => {
  const filas = await cuadre.calcularFilasCuadre(clienteCon([
    fila('A', '00', 10, 8, 1000), fila('A', '01', 5, 6, 1000),   // neto −1
    fila('B', '00', 2, 5, 200),                                  // neto +3
    fila('C', '00', 7, null, 500)                                // sin contar
  ]), 1);
  const articulos = cuadre.consolidarPorArticulo(filas);
  assert.deepEqual(articulos.map(a => a.valor_diferencia_neta), [-1000, 600, null]);

  const r = cuadre.resumirArticulos(articulos);
  assert.equal(r.valor_faltante, 1000);
  assert.equal(r.valor_sobrante, 600);
  assert.equal(r.diferencias_sin_costo, 0);
});

const ADMIN = { email: 'admin@example.com', esAdmin: true };
const DIGITADOR = { email: 'digitador@example.com', esAdmin: false };

test('borrar planilla: sin ser admin da 403, antes de tocar la base', async () => {
  await assert.rejects(cuadre.eliminarPlanilla(1, DIGITADOR), { statusCode: 403 });
  await assert.rejects(cuadre.eliminarPlanilla(1, undefined), { statusCode: 403 });
});

// ── Con base de datos de pruebas ────────────────────────────────────────────
const conBase = { skip: BASE_PRUEBAS ? false : 'define TEST_DATABASE_URL para correrla' };
const CODIGO = 'ZZ-PRUEBA-COSTO';
const JORNADA = 'ZZ-PRUEBA jornada';

async function consultar(sql, params) {
  const { getDbClient } = await import('../config/db.js');
  const c = await getDbClient();
  assert.ok(c, 'no hay conexión con TEST_DATABASE_URL');
  try { return (await c.query(sql, params)).rows; } finally { c.release(); }
}

test('importar sin la columna costo conserva el costo guardado', conBase, async () => {
  await cuadre.inicializarTablasCuadre();
  const importar = (...filas) => cuadre.importarArticulos(excel(filas));
  const guardado = async () => Number((await consultar('SELECT costo FROM cuadre_articulos WHERE codigo = $1', [CODIGO]))[0].costo);

  await importar(['Código', 'Descripción'], [CODIGO, 'Nuevo sin costo']);
  assert.equal(await guardado(), 0);
  await importar(['Código', 'Descripción', 'Costo'], [CODIGO, 'Con costo', '1.234,5']);
  assert.equal(await guardado(), 1234.5);
  await importar(['Código', 'Descripción'], [CODIGO, 'Otra vez sin la columna']);
  assert.equal(await guardado(), 1234.5);
  await importar(['Código', 'Descripción', 'Costo'], [CODIGO, 'Celda vacía', '']);
  assert.equal(await guardado(), 1234.5);
  await importar(['Código', 'Descripción', 'Costo'], [CODIGO, 'Costo en cero', 0]);
  assert.equal(await guardado(), 0);
});

test('la búsqueda dice si el artículo tiene existencias en la bodega, en otra o en ninguna', conBase, async () => {
  await cuadre.inicializarTablasCuadre();
  const [NINGUNA, OTRA, AQUI, FUERA] = ['ZZ-PRUEBA-EX', 'ZZ-PRUEBA-EX1', 'ZZ-PRUEBA-EX2', 'ZZ-PRUEBA-EX3'];
  await cuadre.importarArticulos(excel([
    ['Código', 'Descripción'], [NINGUNA, 'Sin existencias'], [OTRA, 'En otra bodega'], [AQUI, 'En esta bodega'], [FUERA, 'Fuera de la jornada']
  ]));
  const { id } = await cuadre.crearJornada({ nombre: JORNADA, fecha_corte: '2026-12-31', bodegas: ['00', '01'] }, 'prueba@example.com');
  const cargar = (...filas) => cuadre.importarExistencias(id, excel([['Código', 'Bodega', 'Cantidad'], ...filas]), 'prueba.xlsx');
  const buscar = async (q, opciones, limite) => (await cuadre.buscarArticulos(q, limite, opciones))
    .map(a => [a.codigo, a.existencia_bodega, a.existencia_total]);
  const en01 = { jornadaId: id, bodega: '1' };   // "1" se normaliza a "01"

  // Sin cargas no hay con qué comparar: null, que no es lo mismo que "no tiene"
  assert.ok((await buscar('ZZ-PRUEBA-EX', en01)).every(([, aqui, total]) => aqui === null && total === null));

  await cargar([NINGUNA, '01', 99]);                                        // carga vieja: no se usa
  await cargar([AQUI, '01', 7], [AQUI, '00', 3], [OTRA, '00', 5], [FUERA, '02', 8]);   // 02 no está en la jornada

  // Primero el que está en la bodega, luego el que está en otra, luego el resto
  assert.deepEqual(await buscar('zz-prueba-e', en01), [[AQUI, 7, 10], [OTRA, null, 5], [NINGUNA, null, 0], [FUERA, null, 0]]);
  // El código exacto no se pierde por el límite aunque no tenga existencias
  assert.deepEqual(await buscar(NINGUNA, en01, 1), [[NINGUNA, null, 0]]);
  // Sin jornada la búsqueda sigue como antes
  assert.deepEqual(await buscar('ZZ-PRUEBA-E', undefined, 2), [[NINGUNA, null, null], [OTRA, null, null]]);
});

test('borrar planilla: cae con sus líneas, su equipo y el reconteo que salió solo de ella', conBase, async () => {
  await cuadre.inicializarTablasCuadre();
  const [A, B] = ['ZZ-PRUEBA-B1', 'ZZ-PRUEBA-B2'];
  await cuadre.importarArticulos(excel([['Código', 'Descripción'], [A, 'Uno'], [B, 'Dos']]));
  const { id: jornada } = await cuadre.crearJornada({ nombre: JORNADA, fecha_corte: '2026-12-31', bodegas: ['00', '01'] }, ADMIN.email);

  const conteo = async (...lineas) => {
    const { id } = await cuadre.crearPlanilla(jornada, { bodega: '01', digitadores: [DIGITADOR.email] }, ADMIN);
    for (const [articulo_codigo, cantidad] of lineas) await cuadre.agregarLinea(id, { articulo_codigo, cantidad }, DIGITADOR);
    return id;
  };
  const reconteo = async (...codigos) => (await cuadre.crearReconteo(jornada, {
    items: codigos.map(c => ({ articulo_codigo: c, bodega_codigo: '01' })), digitadores: [DIGITADOR.email]
  }, ADMIN)).id;
  const borrar = (id) => cuadre.eliminarPlanilla(id, ADMIN);
  const existentes = async () => (await cuadre.listarPlanillas(jornada)).map(p => p.id).sort((x, y) => x - y);
  const restos = async (...ids) => (await consultar(`
    SELECT (SELECT COUNT(*) FROM cuadre_lineas WHERE planilla_id = ANY($1))
         + (SELECT COUNT(*) FROM cuadre_planilla_equipo WHERE planilla_id = ANY($1))
         + (SELECT COUNT(*) FROM cuadre_reconteo_items WHERE planilla_id = ANY($1)) AS n`, [ids]))[0].n;

  // #1 cuenta A y tiene su propio reconteo; #2 cuenta B
  const p1 = await conteo([A, 5], [A, 2]);
  const r1 = await reconteo(A);
  await cuadre.agregarLinea(r1, { articulo_codigo: A, bodega: '01', cantidad: 6 }, DIGITADOR);
  const p2 = await conteo([B, 3]);
  assert.deepEqual((await cuadre.listarPlanillas(jornada)).find(p => p.id === r1).conteos, [p1]);

  // Un reconteo no se borra suelto, y con la jornada cerrada no se borra nada
  await assert.rejects(borrar(r1), { statusCode: 409 });
  await cuadre.actualizarJornada(jornada, { estado: 'CERRADA' });
  await assert.rejects(borrar(p1), { statusCode: 409 });
  await cuadre.actualizarJornada(jornada, { estado: 'ABIERTA' });

  // Un reconteo con artículos de las dos protege a ambas
  const mixto = await reconteo(A, B);
  await assert.rejects(borrar(p1), (e) => e.statusCode === 409 && e.message.includes(`#${mixto}`));
  assert.deepEqual(await existentes(), [p1, r1, p2, mixto]);
  await consultar('DELETE FROM cuadre_planillas WHERE id = $1', [mixto]);

  // Borrado: se van la planilla y su reconteo sin dejar restos; la otra queda intacta
  assert.ok(Number(await restos(p1, r1)) > 0);
  assert.deepEqual(await borrar(p1), { id: p1, jornada_id: jornada, lineas: 2, reconteos: [{ id: r1, lineas: 1 }] });
  assert.equal(Number(await restos(p1, r1)), 0);
  assert.deepEqual(await existentes(), [p2]);
  await assert.rejects(borrar(p1), { statusCode: 404 });

  // Una planilla vacía también se puede borrar
  assert.deepEqual(await borrar(await conteo()).then(r => [r.lineas, r.reconteos]), [0, []]);
});

after(async () => {
  if (!BASE_PRUEBAS) return;
  await consultar('DELETE FROM cuadre_jornadas WHERE nombre = $1', [JORNADA]);
  await consultar(`DELETE FROM cuadre_articulos WHERE codigo LIKE 'ZZ-PRUEBA-%'`);
});
