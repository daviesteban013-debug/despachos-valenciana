// Pruebas del cuadre de inventario:  npm run test:cuadre
//
// La mayoría usa funciones puras y no necesita base de datos. Las que sí la necesitan solo
// corren con TEST_DATABASE_URL definida (un PostgreSQL de pruebas, nunca el de producción).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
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
const primeraHoja = (buffer) => { const wb = XLSX.read(buffer, { type: 'buffer' }); return wb.Sheets[wb.SheetNames[0]]; };
const celdas = (buffer) => XLSX.utils.sheet_to_json(primeraHoja(buffer), { header: 1 });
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

test('bodega Y: lo contado no suma ni resta, y no genera traslados', async () => {
  const filas = await cuadre.calcularFilasCuadre(clienteCon([
    fila('A', '00', 10, 8, 1000), fila('A', '01', 5, 5, 1000), fila('A', 'Y', 0, 2, 1000),   // faltan 2 de verdad
    fila('B', '00', 8, 8, 1000), fila('B', 'Y', 0, 2, 1000),                                 // sano: facturado y por salir
    fila('C', 'Y', 0, 4, 1000),                                                              // solo está en despachos
    fila('D', '00', 6, null, 1000), fila('D', 'Y', 0, 1, 1000)                               // contado en Y no es contado en 00
  ]), 1);
  const enY = filas.filter(f => f.bodega_codigo === 'Y');
  assert.ok(enY.every(f => f.tipo_bodega === 'DESPACHOS' && f.estado === 'VENDIDO_EN_BODEGA'));
  assert.ok(enY.every(f => f.diferencia === null && f.valor_diferencia === null));

  const articulos = cuadre.consolidarPorArticulo(filas);
  assert.deepEqual(
    articulos.map(a => [a.articulo_codigo, a.sistema_total, a.contado_total, a.diferencia_neta, a.en_despachos, a.estado]),
    [['A', 15, 13, -2, 2, 'FALTANTE'], ['B', 8, 8, 0, 2, 'CUADRA'], ['C', 0, null, null, 4, 'VENDIDO_EN_BODEGA'], ['D', 6, null, null, 1, 'SIN_CONTAR']]
  );
  const porArticulo = cuadre.resumirArticulos(articulos);
  assert.deepEqual([porArticulo.cuadran, porArticulo.con_faltante, porArticulo.con_sobrante, porArticulo.sin_contar], [1, 1, 0, 1]);
  assert.deepEqual([porArticulo.faltante_neto_total, porArticulo.sobrante_neto_total, porArticulo.unidades_en_despachos], [2, 0, 9]);

  // Antes de esta regla A proponía trasladar 2 unidades de 00 a Y
  assert.deepEqual(cuadre.sugerirTraslados(filas).traslados, []);

  const { total, por_bodega, despachos } = cuadre.resumir(filas);
  assert.deepEqual([total.articulos, total.contados, total.cuadran, total.con_diferencia, total.sin_contar], [4, 3, 2, 1, 1]);
  assert.deepEqual([total.sobrante_unidades, total.faltante_unidades, total.valor_sobrante], [0, 2, 0]);
  assert.deepEqual(Object.keys(por_bodega), ['00', '01']);
  assert.deepEqual(despachos, { Y: { articulos: 4, unidades: 9, articulos_tns: 0, existencia_tns: 0 } });
});

test('bodega Y: si el TNS trae existencias ahí se informan, pero no entran en el cuadre', async () => {
  const filas = await cuadre.calcularFilasCuadre(clienteCon([
    fila('A', '00', 8, 8, 1000), fila('A', 'Y', 3, 2, 1000),
    fila('B', '00', 4, 4, 1000), fila('B', 'Y', 5, null, 1000)   // el TNS la tiene en Y y nadie la contó
  ]), 1);
  const { total, despachos } = cuadre.resumir(filas);
  assert.deepEqual(despachos, { Y: { articulos: 1, unidades: 2, articulos_tns: 2, existencia_tns: 8 } });
  assert.deepEqual([total.exactitud_pct, total.sin_contar], [100, 0]);

  const articulos = cuadre.consolidarPorArticulo(filas);
  assert.deepEqual(articulos.map(a => [a.estado, a.sistema_total, a.en_despachos]), [['CUADRA', 8, 2], ['CUADRA', 4, 0]]);
  assert.deepEqual(articulos.flatMap(a => a.bodegas_sin_contar), []);
});

test('traslados para el TNS: un archivo por ruta, sin encabezados y con los códigos como texto', async () => {
  const filas = await cuadre.calcularFilasCuadre(clienteCon([
    fila('00123', '00', 10, 7, 1500.5), fila('00123', '01', 5, 8, 1500.5),   // 3 de 00 a 01
    fila('B', '00', 4, 2.5, 0), fila('B', '01', 0, 1.5, 0),                  // 1,5 de 00 a 01, sin costo
    fila('C', '00', 1, 3, 200), fila('C', '01', 6, 4, 200),                  // 2 de 01 a 00
    fila('D', '00', 5, 3, 900), fila('D', 'Y', 0, 2, 900)                    // lo de Y no se traslada
  ]), 1);
  const { traslados, resumen } = cuadre.sugerirTraslados(filas);
  assert.deepEqual([resumen.traslados, resumen.rutas, resumen.sin_costo], [3, 2, 1]);

  const { buffer, nombre, tipo } = await cuadre.armarTrasladosTns('Toma 2026', traslados);
  assert.deepEqual([nombre, tipo], ['Traslados_TNS_Toma_2026.zip', 'application/zip']);
  const zip = await JSZip.loadAsync(buffer);
  const leer = (n) => zip.file(n).async('nodebuffer');
  assert.deepEqual(Object.keys(zip.files).sort(), ['Resumen.xlsx', 'Traslado_00_a_01_Toma_2026.xlsx', 'Traslado_01_a_00_Toma_2026.xlsx']);

  // Código, bodega que recibe, cantidad, valor unitario, lote y centro de costo. La primera fila ya es un dato.
  const ida = await leer('Traslado_00_a_01_Toma_2026.xlsx');
  assert.deepEqual(celdas(ida), [['00123', '01', 3, 1500.5, '00', '00'], ['B', '01', 1.5, 0, '00', '00']]);
  assert.deepEqual(celdas(await leer('Traslado_01_a_00_Toma_2026.xlsx')), [['C', '00', 2, 200, '00', '00']]);
  const hoja = primeraHoja(ida);
  assert.deepEqual(['A1', 'B1', 'C1', 'D1', 'E1', 'F1'].map(c => hoja[c].t), ['s', 's', 'n', 'n', 's', 's']);

  const [encabezado, primera] = celdas(await leer('Resumen.xlsx'));
  assert.deepEqual(encabezado, ['Código', 'Descripción', 'Desde', 'Hacia', 'Cantidad', 'Unidad', 'Costo unitario', 'Valor']);
  assert.deepEqual(primera, ['00123', 'Artículo 00123', '00', '01', 3, 'UND', 1500.5, 4501.5]);
});

test('traslados para el TNS: con una sola ruta baja el Excel directo, y sin traslados avisa', async () => {
  const { traslados } = cuadre.sugerirTraslados(await cuadre.calcularFilasCuadre(clienteCon([
    fila('A', '00', 10, 8, 1000), fila('A', 'B2', 0, 2, 1000)
  ]), 1));
  const { buffer, nombre } = await cuadre.armarTrasladosTns('Toma física 2026', traslados);
  assert.equal(nombre, 'Traslado_00_a_B2_Toma_fisica_2026.xlsx');
  assert.deepEqual(celdas(buffer), [['A', 'B2', 2, 1000, '00', '00']]);
  await assert.rejects(cuadre.armarTrasladosTns('Toma 2026', []), { statusCode: 409 });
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

test('bodega Y de punta a punta: conteo, filtros, traslados y Excel', conBase, async () => {
  await cuadre.inicializarTablasCuadre();
  const A = 'ZZ-PRUEBA-Y1';
  await cuadre.importarArticulos(excel([['Código', 'Descripción', 'Costo'], [A, 'Con despachos', 1000]]));
  const { id: jornada } = await cuadre.crearJornada({ nombre: JORNADA, fecha_corte: '2026-12-31', bodegas: ['00', '01', 'Y'] }, ADMIN.email);
  await cuadre.importarExistencias(jornada, excel([['Código', 'Bodega', 'Cantidad'], [A, '00', 10], [A, '01', 5], [A, 'Y', 3]]), 'prueba.xlsx');
  for (const [bodega, cantidad] of [['00', 8], ['01', 5], ['Y', 2]]) {
    const { id } = await cuadre.crearPlanilla(jornada, { bodega, digitadores: [DIGITADOR.email] }, ADMIN);
    await cuadre.agregarLinea(id, { articulo_codigo: A, cantidad }, DIGITADOR);
  }
  assert.deepEqual((await cuadre.listarBodegas()).filter(b => b.despachos).map(b => b.codigo), ['Y']);

  const bodegasCon = async (filtro) => (await cuadre.obtenerCuadre(jornada, { filtro })).filas.map(f => f.bodega_codigo);
  assert.deepEqual(await bodegasCon('diferencias'), ['00']);
  assert.deepEqual(await bodegasCon('despachos'), ['Y']);
  assert.deepEqual(await bodegasCon('sin_contar'), []);
  const { articulos: [a] } = await cuadre.obtenerCuadrePorArticulo(jornada, { filtro: 'despachos' });
  assert.deepEqual([a.contado_total, a.diferencia_neta, a.en_despachos], [13, -2, 2]);
  assert.equal((await cuadre.obtenerTraslados(jornada)).resumen.traslados, 0);

  const { buffer } = await cuadre.exportarCuadreExcel(jornada);
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const hoja = (n) => XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '' });
  const [porArticulo] = XLSX.utils.sheet_to_json(wb.Sheets['Por artículo']);
  assert.deepEqual([porArticulo['Contado total'], porArticulo['En despachos'], porArticulo['Diferencia neta']], [13, 2, -2]);
  assert.match(porArticulo['Detalle por bodega'], /Y: 2 en despachos$/);
  assert.equal(XLSX.utils.sheet_to_json(wb.Sheets.Detalle).find(f => f.Bodega === 'Y').Estado, 'VENDIDO EN BODEGA');
  assert.deepEqual(hoja('Resumen').at(-1).slice(0, 5), ['Y', 'DESPACHOS', 1, 2, 3]);
});

test('traslados para el TNS de punta a punta: usa el costo del catálogo', conBase, async () => {
  await cuadre.inicializarTablasCuadre();
  const [A, B] = ['ZZ-PRUEBA-T1', 'ZZ-PRUEBA-T2'];
  await cuadre.importarArticulos(excel([['Código', 'Descripción', 'Costo'], [A, 'Con costo', '1.234,5'], [B, 'Sin costo', '']]));
  const { id: jornada } = await cuadre.crearJornada({ nombre: JORNADA, fecha_corte: '2026-12-31', bodegas: ['00', '01'] }, ADMIN.email);
  await cuadre.importarExistencias(jornada, excel([['Código', 'Bodega', 'Cantidad'], [A, '00', 10], [A, '01', 5], [B, '00', 1], [B, '01', 6]]), 'prueba.xlsx');
  await assert.rejects(cuadre.exportarTrasladosTns(jornada), { statusCode: 409 });   // todavía no hay nada contado

  for (const [bodega, deA, deB] of [['00', 7, 3], ['01', 8, 4]]) {
    const { id } = await cuadre.crearPlanilla(jornada, { bodega, digitadores: [DIGITADOR.email] }, ADMIN);
    await cuadre.agregarLinea(id, { articulo_codigo: A, cantidad: deA }, DIGITADOR);
    await cuadre.agregarLinea(id, { articulo_codigo: B, cantidad: deB }, DIGITADOR);
  }
  const { resumen } = await cuadre.obtenerTraslados(jornada);
  assert.deepEqual([resumen.traslados, resumen.rutas, resumen.sin_costo], [2, 2, 1]);

  const zip = await JSZip.loadAsync((await cuadre.exportarTrasladosTns(jornada)).buffer);
  const ruta = async (inicio) => celdas(await zip.file(new RegExp(`^${inicio}_`))[0].async('nodebuffer'));
  assert.deepEqual(await ruta('Traslado_00_a_01'), [[A, '01', 3, 1234.5, '00', '00']]);
  assert.deepEqual(await ruta('Traslado_01_a_00'), [[B, '00', 2, 0, '00', '00']]);
  await assert.rejects(cuadre.exportarTrasladosTns(999999999), { statusCode: 404 });
});

after(async () => {
  if (!BASE_PRUEBAS) return;
  await consultar('DELETE FROM cuadre_jornadas WHERE nombre = $1', [JORNADA]);
  await consultar(`DELETE FROM cuadre_articulos WHERE codigo LIKE 'ZZ-PRUEBA-%'`);
});
