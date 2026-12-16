import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { getDbClient } from '../config/db.js';
import { fechaSqlAIso } from '../utils/fechas.js';

// ============================================================================
// CUADRE DE INVENTARIO (toma física anual)
//
// Reemplaza el Access "Formulario_Reconteo / inventarioReconteo_be":
//   t_Articulo + t_UndArt  → cuadre_articulos (unidad menor, mayor y factor)
//   t_Bodega               → cuadre_bodegas
//   t_Inventario           → cuadre_existencias (lo que dice el TNS, por jornada)
//   t_Conteo               → cuadre_planillas (CONTEO / RECONTEO)
//   t_ConteoPerso          → cuadre_planilla_equipo
//   t_ArtContado           → cuadre_lineas
//   t_Reconteo             → cuadre_reconteo_items
// Nuevo: cuadre_jornadas (un inventario por año en la misma base, con historial).
//
// Todas las cantidades se comparan en UNIDAD MENOR del artículo.
// ============================================================================

// Bodegas del TNS (tomadas de t_Bodega del Access)
const BODEGAS_INICIALES = [
  ['00', 'RETAIL'], ['01', 'BODEGA 01'], ['02', 'BODEGA 02'], ['03', 'BODEGA 03'],
  ['04', 'BODEGA 04'], ['05', 'PENDIENTE POR LLEGAR'], ['06', 'NO TOCAR (ANGY)'],
  ['A', 'DISTRIBUCION'], ['B', 'GARANTIA'], ['B2', 'GARANTIA PROVEEDOR'], ['C', 'FALTANTES'],
  ['D', 'MAL ESTADO'], ['E', 'CORTAS'], ['F', 'CONSTRUCCION E INDUSTRIA'], ['G', 'STOCK'],
  ['H', 'EXHIBICION'], ['P', 'PATIOS'], ['Y', 'DESPACHOS']
];

// Bodegas con mercancía YA FACTURADA que todavía no sale. El TNS la descontó al facturar, así que
// lo contado ahí no es existencia: no suma (inflaría el conteo y daría sobrantes falsos) ni resta
// (el TNS ya la restó; volver a hacerlo daría faltantes falsos). Queda fuera de diferencias,
// totales, exactitud y traslados, y se informa aparte como "en despachos".
const BODEGAS_DESPACHOS = new Set(['Y']);

export class CuadreError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function conCliente(fn) {
  const client = await getDbClient();
  if (!client) throw new CuadreError(500, 'Base de datos no disponible');
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

async function enTransaccion(fn) {
  return conCliente(async (client) => {
    await client.query('BEGIN');
    try {
      const r = await fn(client);
      await client.query('COMMIT');
      return r;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    }
  });
}

const num = (v) => (v === null || v === undefined ? null : Number(v));

// ────────────────────────────────────────────────────────────────────────────
// ESQUEMA
// ────────────────────────────────────────────────────────────────────────────
export async function inicializarTablasCuadre() {
  const client = await getDbClient();
  if (!client) return false;
  try {
    // Candado: si arrancan dos instancias a la vez, una espera a la otra
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(727001)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS cuadre_bodegas (
        codigo VARCHAR(4) PRIMARY KEY,
        nombre VARCHAR(60) NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cuadre_articulos (
        codigo VARCHAR(60) PRIMARY KEY,
        descripcion TEXT NOT NULL DEFAULT '',
        unidad_menor VARCHAR(20) NOT NULL DEFAULT 'UND',
        unidad_mayor VARCHAR(20) NOT NULL DEFAULT 'UND',
        factor NUMERIC(14,4) NOT NULL DEFAULT 1 CHECK (factor > 0),
        inactivo BOOLEAN NOT NULL DEFAULT FALSE,
        costo NUMERIC(16,4) NOT NULL DEFAULT 0 CHECK (costo >= 0),   -- por unidad menor; 0 = sin costo
        actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS cuadre_jornadas (
        id SERIAL PRIMARY KEY,
        nombre VARCHAR(120) NOT NULL,
        fecha_corte DATE NOT NULL,
        estado VARCHAR(12) NOT NULL DEFAULT 'ABIERTA' CHECK (estado IN ('ABIERTA', 'CERRADA')),
        creado_por VARCHAR(255) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        cerrada_en TIMESTAMPTZ,
        archivo_existencias TEXT,
        existencias_cargadas_en TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS cuadre_jornada_bodegas (
        jornada_id INT NOT NULL REFERENCES cuadre_jornadas(id) ON DELETE CASCADE,
        bodega_codigo VARCHAR(4) NOT NULL REFERENCES cuadre_bodegas(codigo),
        PRIMARY KEY (jornada_id, bodega_codigo)
      );

      -- Cada importación de existencias del TNS es una carga (historial).
      -- El cuadre usa siempre la última carga de la jornada.
      CREATE TABLE IF NOT EXISTS cuadre_cargas (
        id SERIAL PRIMARY KEY,
        jornada_id INT NOT NULL REFERENCES cuadre_jornadas(id) ON DELETE CASCADE,
        archivo TEXT,
        nota VARCHAR(120),
        filas INT NOT NULL DEFAULT 0,
        cargado_por VARCHAR(255),
        cargado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_cuadre_cargas_jornada ON cuadre_cargas(jornada_id);

      CREATE TABLE IF NOT EXISTS cuadre_existencias (
        carga_id INT NOT NULL REFERENCES cuadre_cargas(id) ON DELETE CASCADE,
        jornada_id INT NOT NULL REFERENCES cuadre_jornadas(id) ON DELETE CASCADE,
        articulo_codigo VARCHAR(60) NOT NULL,
        bodega_codigo VARCHAR(4) NOT NULL,
        cantidad NUMERIC(16,4) NOT NULL,            -- en unidad menor
        unidad_origen VARCHAR(20),
        cantidad_origen NUMERIC(16,4),
        PRIMARY KEY (carga_id, articulo_codigo, bodega_codigo)
      );

      CREATE TABLE IF NOT EXISTS cuadre_planillas (
        id SERIAL PRIMARY KEY,
        jornada_id INT NOT NULL REFERENCES cuadre_jornadas(id) ON DELETE CASCADE,
        tipo VARCHAR(10) NOT NULL CHECK (tipo IN ('CONTEO', 'RECONTEO')),
        planilla_padre_id INT REFERENCES cuadre_planillas(id) ON DELETE SET NULL,
        bodega_codigo VARCHAR(4) NOT NULL REFERENCES cuadre_bodegas(codigo),
        ubicacion VARCHAR(80) NOT NULL DEFAULT '',
        lider_email VARCHAR(255) NOT NULL,
        estado VARCHAR(10) NOT NULL DEFAULT 'ABIERTA' CHECK (estado IN ('ABIERTA', 'CERRADA')),
        creado_por VARCHAR(255) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        cerrada_en TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_cuadre_planillas_jornada ON cuadre_planillas(jornada_id);

      CREATE TABLE IF NOT EXISTS cuadre_planilla_equipo (
        id SERIAL PRIMARY KEY,
        planilla_id INT NOT NULL REFERENCES cuadre_planillas(id) ON DELETE CASCADE,
        nombre VARCHAR(120) NOT NULL,
        email VARCHAR(255),
        rol VARCHAR(30) NOT NULL DEFAULT 'Contador'
      );

      CREATE TABLE IF NOT EXISTS cuadre_lineas (
        id SERIAL PRIMARY KEY,
        planilla_id INT NOT NULL REFERENCES cuadre_planillas(id) ON DELETE CASCADE,
        articulo_codigo VARCHAR(60) NOT NULL,
        bodega_codigo VARCHAR(4) NOT NULL REFERENCES cuadre_bodegas(codigo),
        unidad_tipo VARCHAR(5) NOT NULL DEFAULT 'MENOR' CHECK (unidad_tipo IN ('MENOR', 'MAYOR')),
        unidad VARCHAR(20) NOT NULL,
        cantidad NUMERIC(16,4) NOT NULL CHECK (cantidad >= 0),
        cantidad_menor NUMERIC(16,4) NOT NULL CHECK (cantidad_menor >= 0),
        contado_por VARCHAR(255) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_cuadre_lineas_planilla ON cuadre_lineas(planilla_id);
      CREATE INDEX IF NOT EXISTS idx_cuadre_lineas_art_bod ON cuadre_lineas(articulo_codigo, bodega_codigo);

      CREATE TABLE IF NOT EXISTS cuadre_reconteo_items (
        planilla_id INT NOT NULL REFERENCES cuadre_planillas(id) ON DELETE CASCADE,
        articulo_codigo VARCHAR(60) NOT NULL,
        bodega_codigo VARCHAR(4) NOT NULL,
        cantidad_sistema NUMERIC(16,4),
        cantidad_conteo NUMERIC(16,4),
        PRIMARY KEY (planilla_id, articulo_codigo, bodega_codigo)
      );
    `);

    // Migración: existencias cargadas antes del historial → una carga por jornada
    await client.query(`
      ALTER TABLE cuadre_existencias ADD COLUMN IF NOT EXISTS carga_id INT REFERENCES cuadre_cargas(id) ON DELETE CASCADE;

      INSERT INTO cuadre_cargas (jornada_id, archivo, nota, filas, cargado_por, cargado_en)
      SELECT e.jornada_id, COALESCE(j.archivo_existencias, '(carga anterior)'), 'Carga previa al historial',
             COUNT(*), j.creado_por, COALESCE(j.existencias_cargadas_en, j.created_at)
      FROM cuadre_existencias e
      JOIN cuadre_jornadas j ON j.id = e.jornada_id
      WHERE e.carga_id IS NULL
      GROUP BY e.jornada_id, j.archivo_existencias, j.creado_por, j.existencias_cargadas_en, j.created_at;

      UPDATE cuadre_existencias e
      SET carga_id = (SELECT MAX(c.id) FROM cuadre_cargas c WHERE c.jornada_id = e.jornada_id)
      WHERE e.carga_id IS NULL;

      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.key_column_usage
          WHERE table_name = 'cuadre_existencias' AND constraint_name = 'cuadre_existencias_pkey' AND column_name = 'carga_id'
        ) THEN
          ALTER TABLE cuadre_existencias DROP CONSTRAINT IF EXISTS cuadre_existencias_pkey;
          ALTER TABLE cuadre_existencias ALTER COLUMN carga_id SET NOT NULL;
          ALTER TABLE cuadre_existencias ADD PRIMARY KEY (carga_id, articulo_codigo, bodega_codigo);
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_cuadre_existencias_jornada ON cuadre_existencias(jornada_id);
    `);

    // Migración: costo por artículo en catálogos creados antes de esta columna
    await client.query(`
      ALTER TABLE cuadre_articulos ADD COLUMN IF NOT EXISTS costo NUMERIC(16,4) NOT NULL DEFAULT 0 CHECK (costo >= 0);
    `);

    const valores = BODEGAS_INICIALES.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2})`).join(', ');
    await client.query(
      `INSERT INTO cuadre_bodegas (codigo, nombre) VALUES ${valores} ON CONFLICT (codigo) DO NOTHING`,
      BODEGAS_INICIALES.flat()
    );
    await client.query('COMMIT');
    console.log('✅ Tablas cuadre_* verificadas (cuadre de inventario).');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ────────────────────────────────────────────────────────────────────────────
// BODEGAS Y ARTÍCULOS
// ────────────────────────────────────────────────────────────────────────────
export function listarBodegas() {
  return conCliente(async (c) => {
    const { rows } = await c.query('SELECT codigo, nombre FROM cuadre_bodegas ORDER BY codigo');
    return rows.map(b => ({ ...b, despachos: BODEGAS_DESPACHOS.has(b.codigo) }));
  });
}

/**
 * Busca por código o descripción. Con `jornadaId` agrega lo que dice la última carga del TNS,
 * en unidad menor: `existencia_bodega` (en la bodega pedida; null si no aparece ahí) y
 * `existencia_total` (suma de las bodegas de la jornada). `existencia_total` en null significa
 * que no hay con qué comparar (sin jornada o sin cargas), que no es lo mismo que 0.
 *
 * El código exacto va siempre primero, tenga o no existencias: si no, el límite podría dejar
 * por fuera justo el artículo que se escaneó.
 */
export function buscarArticulos(q = '', limite = 20, { jornadaId = null, bodega = null } = {}) {
  const texto = String(q || '').trim();
  if (!texto) return Promise.resolve([]);
  return conCliente(async (c) => {
    const { rows } = await c.query(`
      WITH carga AS (
        SELECT MAX(id) AS id FROM cuadre_cargas WHERE jornada_id = $5::int
      ),
      exis AS (
        SELECT e.articulo_codigo,
               SUM(e.cantidad) FILTER (WHERE e.bodega_codigo = $6::varchar) AS en_bodega,
               SUM(e.cantidad) AS total
        FROM cuadre_existencias e
        JOIN cuadre_jornada_bodegas jb ON jb.jornada_id = $5::int AND jb.bodega_codigo = e.bodega_codigo
        WHERE e.carga_id = (SELECT id FROM carga)
        GROUP BY e.articulo_codigo
      )
      SELECT a.codigo, a.descripcion, a.unidad_menor, a.unidad_mayor, a.factor, a.inactivo, a.costo,
             exis.en_bodega AS existencia_bodega,
             CASE WHEN carga.id IS NOT NULL THEN COALESCE(exis.total, 0) END AS existencia_total
      FROM cuadre_articulos a
      CROSS JOIN carga
      LEFT JOIN exis ON exis.articulo_codigo = a.codigo
      WHERE a.codigo ILIKE $1 OR a.descripcion ILIKE $2
      ORDER BY (a.codigo = $3) DESC,
               CASE WHEN exis.en_bodega > 0 THEN 0 WHEN exis.total > 0 THEN 1 ELSE 2 END,
               (a.codigo ILIKE $1) DESC, a.codigo
      LIMIT $4
    `, [
      `${texto}%`, `%${texto}%`, texto.toUpperCase(), Math.min(Number(limite) || 20, 50),
      jornadaId, textoBodega(bodega) || null
    ]);
    return rows.map(r => ({
      ...r, factor: num(r.factor), costo: num(r.costo),
      existencia_bodega: num(r.existencia_bodega), existencia_total: num(r.existencia_total)
    }));
  });
}

// ────────────────────────────────────────────────────────────────────────────
// JORNADAS
// ────────────────────────────────────────────────────────────────────────────
// Fecha de corte como 'AAAA-MM-DD' (sin corrimiento por la zona horaria del servidor)
const normalizarJornada = (j) => ({ ...j, fecha_corte: fechaSqlAIso(j.fecha_corte) });

export function listarJornadas() {
  return conCliente(async (c) => {
    const { rows } = await c.query(`
      SELECT j.*,
             COALESCE(ARRAY_AGG(jb.bodega_codigo ORDER BY jb.bodega_codigo) FILTER (WHERE jb.bodega_codigo IS NOT NULL), '{}') AS bodegas,
             (SELECT COUNT(*) FROM cuadre_existencias e
               WHERE e.carga_id = (SELECT MAX(id) FROM cuadre_cargas c WHERE c.jornada_id = j.id))::int AS total_existencias,
             (SELECT COUNT(*) FROM cuadre_cargas c WHERE c.jornada_id = j.id)::int AS total_cargas,
             (SELECT COUNT(*) FROM cuadre_planillas p WHERE p.jornada_id = j.id)::int AS total_planillas
      FROM cuadre_jornadas j
      LEFT JOIN cuadre_jornada_bodegas jb ON jb.jornada_id = j.id
      GROUP BY j.id
      ORDER BY j.fecha_corte DESC, j.id DESC
    `);
    return rows.map(normalizarJornada);
  });
}

export async function obtenerJornada(id, client = null) {
  const consulta = async (c) => {
    const { rows } = await c.query(`
      SELECT j.*,
             COALESCE(ARRAY_AGG(jb.bodega_codigo ORDER BY jb.bodega_codigo) FILTER (WHERE jb.bodega_codigo IS NOT NULL), '{}') AS bodegas
      FROM cuadre_jornadas j
      LEFT JOIN cuadre_jornada_bodegas jb ON jb.jornada_id = j.id
      WHERE j.id = $1
      GROUP BY j.id
    `, [id]);
    if (rows.length === 0) throw new CuadreError(404, 'Jornada no encontrada.');
    return normalizarJornada(rows[0]);
  };
  return client ? consulta(client) : conCliente(consulta);
}

async function validarBodegas(c, bodegas) {
  const lista = [...new Set((bodegas || []).map(b => String(b).trim().toUpperCase()).filter(Boolean))];
  if (lista.length === 0) throw new CuadreError(400, 'Selecciona al menos una bodega para la jornada.');
  const { rows } = await c.query('SELECT codigo FROM cuadre_bodegas WHERE codigo = ANY($1)', [lista]);
  const validas = new Set(rows.map(r => r.codigo));
  const invalidas = lista.filter(b => !validas.has(b));
  if (invalidas.length) throw new CuadreError(400, `Bodegas inexistentes: ${invalidas.join(', ')}`);
  return lista;
}

export function crearJornada({ nombre, fecha_corte, bodegas }, email) {
  const nombreLimpio = String(nombre || '').trim();
  if (!nombreLimpio) throw new CuadreError(400, 'El nombre de la jornada es obligatorio.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fecha_corte || ''))) {
    throw new CuadreError(400, 'La fecha de corte debe tener formato AAAA-MM-DD.');
  }
  return enTransaccion(async (c) => {
    const lista = await validarBodegas(c, bodegas);
    const { rows } = await c.query(
      'INSERT INTO cuadre_jornadas (nombre, fecha_corte, creado_por) VALUES ($1, $2, $3) RETURNING id',
      [nombreLimpio.slice(0, 120), fecha_corte, email]
    );
    const id = rows[0].id;
    for (const b of lista) {
      await c.query('INSERT INTO cuadre_jornada_bodegas (jornada_id, bodega_codigo) VALUES ($1, $2)', [id, b]);
    }
    return obtenerJornada(id, c);
  });
}

export function actualizarJornada(id, { estado, bodegas, nombre }) {
  return enTransaccion(async (c) => {
    await obtenerJornada(id, c);
    if (nombre !== undefined) {
      const n = String(nombre).trim();
      if (!n) throw new CuadreError(400, 'El nombre no puede quedar vacío.');
      await c.query('UPDATE cuadre_jornadas SET nombre = $1 WHERE id = $2', [n.slice(0, 120), id]);
    }
    if (estado !== undefined) {
      if (!['ABIERTA', 'CERRADA'].includes(estado)) throw new CuadreError(400, 'Estado inválido.');
      await c.query(
        `UPDATE cuadre_jornadas SET estado = $1::text, cerrada_en = CASE WHEN $1::text = 'CERRADA' THEN NOW() ELSE NULL END WHERE id = $2`,
        [estado, id]
      );
    }
    if (bodegas !== undefined) {
      const lista = await validarBodegas(c, bodegas);
      await c.query('DELETE FROM cuadre_jornada_bodegas WHERE jornada_id = $1', [id]);
      for (const b of lista) {
        await c.query('INSERT INTO cuadre_jornada_bodegas (jornada_id, bodega_codigo) VALUES ($1, $2)', [id, b]);
      }
    }
    return obtenerJornada(id, c);
  });
}

async function exigirJornadaAbierta(c, jornadaId) {
  const j = await obtenerJornada(jornadaId, c);
  if (j.estado !== 'ABIERTA') throw new CuadreError(409, 'La jornada está cerrada: no admite cambios.');
  return j;
}

// ────────────────────────────────────────────────────────────────────────────
// IMPORTACIÓN DESDE EXCEL DEL TNS
// Acepta el export del TNS o el de las tablas del Access (t_Articulo, t_Inventario).
// ────────────────────────────────────────────────────────────────────────────
const normalizarEncabezado = (s) => String(s || '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[^a-z0-9]/g, '');

const ALIAS_ARTICULOS = {
  codigo: ['codigo', 'idart', 'cod', 'codigoarticulo', 'codarticulo', 'referencia', 'item', 'codigoproducto'],
  descripcion: ['descripcion', 'descripart', 'nombre', 'articulo', 'nombrearticulo', 'producto'],
  unidad_menor: ['unidadmenor', 'umenorart', 'undmenor', 'unidaddetal', 'unidad', 'und', 'unidadmedida'],
  unidad_mayor: ['unidadmayor', 'umayorart', 'undmayor', 'unidadempaque', 'empaque'],
  factor: ['factor', 'factart', 'conversion', 'factorconversion'],
  inactivo: ['inactivo', 'inacart'],
  // Ya viene calculado (el mayor entre promedio y último costo)
  costo: ['costo', 'costounitario', 'costounit', 'costopromedio', 'ultimocosto', 'valorunitario', 'vrunitario']
};

// Estos campos se buscan en el orden de sus alias y no por la posición en la hoja: si el
// informe trae también el promedio y el último costo, manda la columna "costo" ya calculada.
const CAMPOS_POR_PRIORIDAD = new Set(['costo']);

const ALIAS_EXISTENCIAS = {
  codigo: ['codigo', 'idartfk', 'idart', 'cod', 'codigoarticulo', 'codarticulo', 'referencia', 'item', 'codigoproducto'],
  bodega: ['bodega', 'bodinv', 'codbodega', 'codigobodega', 'idbodega'],
  cantidad: ['cantidad', 'cantinv', 'existencia', 'existencias', 'saldo', 'saldocantidad', 'stock', 'cant'],
  unidad: ['unidad', 'undinv', 'und', 'unidadmedida']
};

/** Lee la primera hoja que tenga un encabezado reconocible y devuelve filas con campos normalizados. */
function leerFilas(buffer, alias, obligatorios) {
  // raw: los CSV se leen como texto (no se pierden ceros a la izquierda en los códigos)
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false, raw: true });
  for (const nombreHoja of wb.SheetNames) {
    const filas = XLSX.utils.sheet_to_json(wb.Sheets[nombreHoja], { header: 1, defval: '', raw: true });
    for (let i = 0; i < Math.min(filas.length, 30); i++) {
      const encabezado = (filas[i] || []).map(normalizarEncabezado);
      const indices = {};
      for (const [campo, nombres] of Object.entries(alias)) {
        const idx = CAMPOS_POR_PRIORIDAD.has(campo)
          ? nombres.map(n => encabezado.indexOf(n)).find(p => p >= 0) ?? -1
          : encabezado.findIndex(h => nombres.includes(h));
        if (idx >= 0) indices[campo] = idx;
      }
      if (obligatorios.every(c => indices[c] !== undefined)) {
        const datos = filas.slice(i + 1).map(f => {
          const o = {};
          for (const [campo, idx] of Object.entries(indices)) o[campo] = f[idx];
          return o;
        });
        const titulos = Object.fromEntries(Object.entries(indices).map(([campo, idx]) => [campo, String(filas[i][idx]).trim()]));
        return { hoja: nombreHoja, columnas: Object.keys(indices), titulos, filas: datos };
      }
    }
  }
  const esperado = obligatorios.map(c => alias[c][0]).join(', ');
  throw new CuadreError(400, `No se encontró una hoja con las columnas requeridas (${esperado}).`);
}

const textoCodigo = (v) => String(v ?? '').trim().toUpperCase();
const textoBodega = (v) => {
  const b = String(v ?? '').trim().toUpperCase();
  return /^\d$/.test(b) ? b.padStart(2, '0') : b;   // 0 → "00", 1 → "01"
};
const numero = (v) => {
  if (typeof v === 'number') return v;
  const s = String(v ?? '').trim();
  if (!s) return NaN;
  // Admite "1.234,5" y "1234.5"
  const normal = s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s;
  return Number(normal);
};
const esVerdadero = (v) => ['1', 'true', 'si', 'sí', 'x', '-1', 'verdadero'].includes(String(v ?? '').trim().toLowerCase());

/**
 * Lee el Excel de artículos sin tocar la base. `costo` queda en null cuando el archivo no trae
 * la columna o la celda viene vacía o inválida: al guardar, null significa "conserva el que tenía".
 */
export function leerArticulos(buffer) {
  const { hoja, columnas, titulos, filas } = leerFilas(buffer, ALIAS_ARTICULOS, ['codigo', 'descripcion']);
  const mapa = new Map();
  for (const f of filas) {
    const codigo = textoCodigo(f.codigo);
    if (!codigo || codigo === 'CODIGO' || codigo === 'ID_ART') continue;
    const factor = numero(f.factor);
    const costo = numero(f.costo);
    mapa.set(codigo, {
      codigo: codigo.slice(0, 60),
      descripcion: String(f.descripcion ?? '').trim(),
      unidad_menor: (String(f.unidad_menor ?? '').trim().toUpperCase() || 'UND').slice(0, 20),
      unidad_mayor: (String(f.unidad_mayor ?? '').trim().toUpperCase() || String(f.unidad_menor ?? '').trim().toUpperCase() || 'UND').slice(0, 20),
      factor: Number.isFinite(factor) && factor > 0 ? factor : 1,
      inactivo: f.inactivo !== undefined ? esVerdadero(f.inactivo) : false,
      costo: Number.isFinite(costo) && costo >= 0 ? costo : null
    });
  }
  const lista = [...mapa.values()];
  if (lista.length === 0) throw new CuadreError(400, 'El archivo de artículos no tiene filas válidas.');
  return { hoja, columnas, columna_costo: titulos.costo ?? null, lista };
}

export async function importarArticulos(buffer) {
  const { hoja, columnas, columna_costo, lista } = leerArticulos(buffer);

  await enTransaccion(async (c) => {
    const LOTE = 2000;
    for (let i = 0; i < lista.length; i += LOTE) {
      const lote = lista.slice(i, i + LOTE);
      await c.query(`
        INSERT INTO cuadre_articulos (codigo, descripcion, unidad_menor, unidad_mayor, factor, inactivo, costo, actualizado_en)
        SELECT n.codigo, n.descripcion, n.unidad_menor, n.unidad_mayor, n.factor, n.inactivo,
               COALESCE(n.costo, previo.costo, 0), NOW()
        FROM UNNEST($1::varchar[], $2::text[], $3::varchar[], $4::varchar[], $5::numeric[], $6::boolean[], $7::numeric[])
          AS n(codigo, descripcion, unidad_menor, unidad_mayor, factor, inactivo, costo)
        LEFT JOIN cuadre_articulos previo ON previo.codigo = n.codigo
        ON CONFLICT (codigo) DO UPDATE SET
          descripcion = EXCLUDED.descripcion,
          unidad_menor = EXCLUDED.unidad_menor,
          unidad_mayor = EXCLUDED.unidad_mayor,
          factor = EXCLUDED.factor,
          inactivo = EXCLUDED.inactivo,
          costo = EXCLUDED.costo,
          actualizado_en = NOW()
      `, [
        lote.map(a => a.codigo), lote.map(a => a.descripcion), lote.map(a => a.unidad_menor),
        lote.map(a => a.unidad_mayor), lote.map(a => a.factor), lote.map(a => a.inactivo), lote.map(a => a.costo)
      ]);
    }
  });
  return {
    hoja, columnas,
    articulos: lista.length,
    columna_costo,
    filas_sin_costo: columna_costo === null ? null : lista.filter(a => a.costo === null).length
  };
}

export async function importarExistencias(jornadaId, buffer, nombreArchivo, { nota = '', cargadoPor = null } = {}) {
  const { hoja, columnas, filas } = leerFilas(buffer, ALIAS_EXISTENCIAS, ['codigo', 'bodega', 'cantidad']);

  return enTransaccion(async (c) => {
    await exigirJornadaAbierta(c, jornadaId);

    const { rows: arts } = await c.query('SELECT codigo, unidad_menor, unidad_mayor, factor FROM cuadre_articulos');
    if (arts.length === 0) throw new CuadreError(409, 'Primero carga el archivo de artículos del TNS.');
    const articulos = new Map(arts.map(a => [a.codigo, a]));
    const { rows: bods } = await c.query('SELECT codigo FROM cuadre_bodegas');
    const bodegasValidas = new Set(bods.map(b => b.codigo));

    const acumulado = new Map();   // codigo|bodega → { cantidad menor, unidad, cantidad origen }
    const sinArticulo = new Set();
    const bodegasDesconocidas = new Set();
    let filasInvalidas = 0;

    for (const f of filas) {
      const codigo = textoCodigo(f.codigo);
      const bodega = textoBodega(f.bodega);
      const cantidad = numero(f.cantidad);
      if (!codigo && !bodega) continue;
      if (!codigo || !bodega || !Number.isFinite(cantidad)) { filasInvalidas++; continue; }
      const art = articulos.get(codigo);
      if (!art) { sinArticulo.add(codigo); continue; }
      if (!bodegasValidas.has(bodega)) { bodegasDesconocidas.add(bodega); continue; }

      // La cantidad viene en la unidad indicada; si es la unidad mayor se convierte a menor
      const unidad = String(f.unidad ?? '').trim().toUpperCase() || art.unidad_menor;
      const factor = Number(art.factor) || 1;
      const esMayor = unidad === art.unidad_mayor && unidad !== art.unidad_menor;
      const cantidadMenor = esMayor ? cantidad * factor : cantidad;

      const clave = `${codigo}|${bodega}`;
      const previo = acumulado.get(clave);
      acumulado.set(clave, {
        codigo, bodega,
        cantidad: (previo?.cantidad || 0) + cantidadMenor,
        unidad,
        cantidad_origen: (previo?.cantidad_origen || 0) + cantidad
      });
    }

    const lista = [...acumulado.values()];
    if (lista.length === 0) throw new CuadreError(400, 'El archivo de existencias no tiene filas válidas para los artículos cargados.');

    // Cada importación queda como una carga nueva (historial); el cuadre usa la última
    const { rows: cargaRows } = await c.query(`
      INSERT INTO cuadre_cargas (jornada_id, archivo, nota, filas, cargado_por)
      VALUES ($1, $2, $3, $4, $5) RETURNING id
    `, [jornadaId, String(nombreArchivo || '').slice(0, 200), String(nota || '').trim().slice(0, 120) || null, lista.length, cargadoPor]);
    const cargaId = cargaRows[0].id;
    const LOTE = 2000;
    for (let i = 0; i < lista.length; i += LOTE) {
      const lote = lista.slice(i, i + LOTE);
      await c.query(`
        INSERT INTO cuadre_existencias (carga_id, jornada_id, articulo_codigo, bodega_codigo, cantidad, unidad_origen, cantidad_origen)
        SELECT $1, $2, * FROM UNNEST($3::varchar[], $4::varchar[], $5::numeric[], $6::varchar[], $7::numeric[])
      `, [
        cargaId, jornadaId, lote.map(e => e.codigo), lote.map(e => e.bodega), lote.map(e => e.cantidad),
        lote.map(e => e.unidad.slice(0, 20)), lote.map(e => e.cantidad_origen)
      ]);
    }
    await c.query(
      'UPDATE cuadre_jornadas SET archivo_existencias = $1, existencias_cargadas_en = NOW() WHERE id = $2',
      [String(nombreArchivo || '').slice(0, 200), jornadaId]
    );

    return {
      hoja, columnas,
      carga_id: cargaId,
      existencias: lista.length,
      filas_invalidas: filasInvalidas,
      codigos_sin_articulo: sinArticulo.size,
      ejemplos_sin_articulo: [...sinArticulo].slice(0, 10),
      bodegas_desconocidas: [...bodegasDesconocidas]
    };
  });
}

// ────────────────────────────────────────────────────────────────────────────
// HISTORIAL DE CARGAS DEL TNS
// ────────────────────────────────────────────────────────────────────────────
export function listarCargas(jornadaId) {
  return conCliente(async (c) => {
    const { rows } = await c.query(`
      SELECT c.*, ROW_NUMBER() OVER (ORDER BY c.id)::int AS numero,
             (c.id = MAX(c.id) OVER ()) AS en_uso
      FROM cuadre_cargas c
      WHERE c.jornada_id = $1
      ORDER BY c.id DESC
    `, [jornadaId]);
    return rows;
  });
}

export function eliminarCarga(cargaId) {
  return enTransaccion(async (c) => {
    const { rows } = await c.query('SELECT * FROM cuadre_cargas WHERE id = $1', [cargaId]);
    if (rows.length === 0) throw new CuadreError(404, 'Carga no encontrada.');
    await exigirJornadaAbierta(c, rows[0].jornada_id);
    await c.query('DELETE FROM cuadre_cargas WHERE id = $1', [cargaId]);
    return { id: cargaId, jornada_id: rows[0].jornada_id };
  });
}

// ────────────────────────────────────────────────────────────────────────────
// PLANILLAS DE CONTEO / RECONTEO
// El admin crea la planilla y asigna uno o varios DIGITADORES (cuentas Google
// autorizadas): solo ellos (y los admins) ven y llenan la planilla.
// Contador y auditor son nombres informativos (no entran a la app).
// ────────────────────────────────────────────────────────────────────────────
export const ROL_DIGITADOR = 'Digitador';
const ROLES_INFORMATIVOS = ['Contador', 'Auditor'];
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const SQL_EQUIPO = `COALESCE((SELECT JSON_AGG(JSON_BUILD_OBJECT('nombre', e.nombre, 'email', e.email, 'rol', e.rol) ORDER BY e.id)
                       FROM cuadre_planilla_equipo e WHERE e.planilla_id = p.id), '[]') AS equipo`;

function normalizarDigitadores(digitadores) {
  const lista = [...new Set((Array.isArray(digitadores) ? digitadores : [])
    .map(d => String(typeof d === 'string' ? d : d?.email || '').trim().toLowerCase())
    .filter(Boolean))];
  const invalidos = lista.filter(e => !EMAIL_REGEX.test(e));
  if (invalidos.length) throw new CuadreError(400, `Correos de digitador inválidos: ${invalidos.join(', ')}`);
  return lista;
}

/** Digitadores (con correo) + nombres informativos (contador / auditor). */
function armarEquipo({ digitadores, equipo }, exigirDigitador) {
  const correos = normalizarDigitadores(digitadores);
  if (exigirDigitador && correos.length === 0) throw new CuadreError(400, 'Asigna al menos un digitador a la planilla.');
  const nombres = (Array.isArray(equipo) ? equipo : [])
    .map(e => ({
      nombre: String(e?.nombre || '').trim().slice(0, 120),
      rol: ROLES_INFORMATIVOS.includes(e?.rol) ? e.rol : 'Contador'
    }))
    .filter(e => e.nombre);
  return [
    ...correos.map(email => ({ nombre: email, email, rol: ROL_DIGITADOR })),
    ...nombres.map(n => ({ ...n, email: null }))
  ];
}

async function guardarEquipo(c, planillaId, miembros) {
  await c.query('DELETE FROM cuadre_planilla_equipo WHERE planilla_id = $1', [planillaId]);
  for (const m of miembros) {
    await c.query('INSERT INTO cuadre_planilla_equipo (planilla_id, nombre, email, rol) VALUES ($1, $2, $3, $4)',
      [planillaId, m.nombre, m.email, m.rol]);
  }
}

export function esDigitadorDe(planilla, email) {
  const e = String(email || '').toLowerCase();
  return Boolean(e) && (planilla.equipo || []).some(m => m.rol === ROL_DIGITADOR && String(m.email || '').toLowerCase() === e);
}

export function puedeVerPlanilla(planilla, usuario) {
  return usuario.esAdmin || esDigitadorDe(planilla, usuario.email);
}

/** Planillas asignadas al digitador (en jornadas abiertas). */
export function misPlanillas(usuario) {
  return conCliente(async (c) => {
    const { rows } = await c.query(`
      SELECT p.*, b.nombre AS bodega_nombre, j.nombre AS jornada_nombre,
             (SELECT COUNT(*) FROM cuadre_lineas l WHERE l.planilla_id = p.id)::int AS total_lineas,
             (SELECT COUNT(*) FROM cuadre_reconteo_items r WHERE r.planilla_id = p.id)::int AS total_items_reconteo,
             ${SQL_EQUIPO}
      FROM cuadre_planillas p
      JOIN cuadre_bodegas b ON b.codigo = p.bodega_codigo
      JOIN cuadre_jornadas j ON j.id = p.jornada_id
      WHERE j.estado = 'ABIERTA'
        AND EXISTS (SELECT 1 FROM cuadre_planilla_equipo e
                    WHERE e.planilla_id = p.id AND e.rol = $2 AND LOWER(e.email) = $1)
      ORDER BY p.created_at DESC
    `, [String(usuario.email || '').toLowerCase(), ROL_DIGITADOR]);
    return rows;
  });
}

/**
 * De qué planillas de CONTEO sale cada RECONTEO de la jornada: las que contaron alguno de sus
 * artículos en la misma bodega. Se deduce de los datos porque un reconteo se arma desde el cuadre
 * y puede mezclar varias planillas; por eso nadie llena `planilla_padre_id` (solo guarda una).
 */
async function conteosPorReconteo(c, jornadaId) {
  const { rows } = await c.query(`
    WITH claves AS (
      SELECT p.id, p.tipo, l.articulo_codigo AS a, l.bodega_codigo AS b
      FROM cuadre_planillas p JOIN cuadre_lineas l ON l.planilla_id = p.id
      WHERE p.jornada_id = $1
      UNION
      SELECT p.id, p.tipo, r.articulo_codigo, r.bodega_codigo
      FROM cuadre_planillas p JOIN cuadre_reconteo_items r ON r.planilla_id = p.id
      WHERE p.jornada_id = $1
    )
    SELECT rec.id, ARRAY_AGG(DISTINCT con.id) AS conteos
    FROM claves rec
    JOIN claves con ON con.tipo = 'CONTEO' AND con.a = rec.a AND con.b = rec.b
    WHERE rec.tipo = 'RECONTEO'
    GROUP BY rec.id
    ORDER BY rec.id
  `, [jornadaId]);
  return new Map(rows.map(r => [r.id, r.conteos]));
}

export function listarPlanillas(jornadaId) {
  return conCliente(async (c) => {
    const conteos = await conteosPorReconteo(c, jornadaId);
    const { rows } = await c.query(`
      SELECT p.*, b.nombre AS bodega_nombre,
             (SELECT COUNT(*) FROM cuadre_lineas l WHERE l.planilla_id = p.id)::int AS total_lineas,
             (SELECT COUNT(*) FROM cuadre_reconteo_items r WHERE r.planilla_id = p.id)::int AS total_items_reconteo,
             ${SQL_EQUIPO}
      FROM cuadre_planillas p
      JOIN cuadre_bodegas b ON b.codigo = p.bodega_codigo
      WHERE p.jornada_id = $1
      ORDER BY p.created_at DESC
    `, [jornadaId]);
    // conteos: planillas de las que sale un reconteo (para avisar al borrar)
    return rows.map(p => (p.tipo === 'RECONTEO' ? { ...p, conteos: conteos.get(p.id) || [] } : p));
  });
}

/**
 * Borra una planilla de CONTEO con sus líneas y su equipo (ON DELETE CASCADE). Solo admin y con
 * la jornada abierta; no importa si la planilla ya estaba cerrada.
 *
 * Los reconteos no se borran sueltos, sino con su conteo:
 *   · si el reconteo sale solo de esta planilla, se borra con ella (quedaría recontando algo
 *     que ya no existe);
 *   · si también recuenta artículos de otras planillas, no se borra nada (409), para no perder
 *     un reconteo real ni dejarlo a medias.
 */
export async function eliminarPlanilla(planillaId, usuario) {
  if (!usuario?.esAdmin) throw new CuadreError(403, 'Solo un administrador puede borrar planillas.');
  return enTransaccion(async (c) => {
    const p = await obtenerPlanilla(planillaId, c);
    if (p.jornada_estado !== 'ABIERTA') throw new CuadreError(409, 'La jornada está cerrada: no admite cambios.');
    if (p.tipo !== 'CONTEO') {
      throw new CuadreError(409, 'Un reconteo no se borra solo: se borra junto con la planilla de conteo de la que salió.');
    }

    const reconteos = [...await conteosPorReconteo(c, p.jornada_id)].filter(([, conteos]) => conteos.includes(p.id));
    const compartidos = reconteos.filter(([, conteos]) => conteos.length > 1).map(([id]) => `#${id}`);
    if (compartidos.length) {
      throw new CuadreError(409, `No se puede borrar la planilla #${p.id}: el reconteo ${compartidos.join(', ')} incluye artículos de esta planilla y de otras.`);
    }

    const ids = [p.id, ...reconteos.map(([id]) => id)];
    const { rows } = await c.query(
      'SELECT planilla_id, COUNT(*)::int AS lineas FROM cuadre_lineas WHERE planilla_id = ANY($1::int[]) GROUP BY planilla_id', [ids]
    );
    const lineasDe = new Map(rows.map(r => [r.planilla_id, r.lineas]));
    await c.query('DELETE FROM cuadre_planillas WHERE id = ANY($1::int[])', [ids]);
    return {
      id: p.id,
      jornada_id: p.jornada_id,
      lineas: lineasDe.get(p.id) || 0,
      reconteos: reconteos.map(([id]) => ({ id, lineas: lineasDe.get(id) || 0 }))
    };
  });
}

export function crearPlanilla(jornadaId, { bodega, ubicacion, digitadores, equipo }, usuario) {
  return enTransaccion(async (c) => {
    const j = await exigirJornadaAbierta(c, jornadaId);
    const bod = textoBodega(bodega);
    if (!j.bodegas.includes(bod)) throw new CuadreError(400, `La bodega ${bod || '(vacía)'} no está incluida en esta jornada.`);
    const { rows } = await c.query(`
      INSERT INTO cuadre_planillas (jornada_id, tipo, bodega_codigo, ubicacion, lider_email, creado_por)
      VALUES ($1, 'CONTEO', $2, $3, $4, $4) RETURNING id
    `, [jornadaId, bod, String(ubicacion || '').trim().slice(0, 80), usuario.email]);
    await guardarEquipo(c, rows[0].id, armarEquipo({ digitadores, equipo }, true));
    return obtenerPlanilla(rows[0].id, c);
  });
}

/** El admin cambia los digitadores asignados y los nombres informativos. */
export function actualizarEquipo(planillaId, { digitadores, equipo }) {
  return enTransaccion(async (c) => {
    const p = await obtenerPlanilla(planillaId, c);
    if (p.jornada_estado !== 'ABIERTA') throw new CuadreError(409, 'La jornada está cerrada: no admite cambios.');
    await guardarEquipo(c, planillaId, armarEquipo({ digitadores, equipo }, true));
    return obtenerPlanilla(planillaId, c);
  });
}

export async function obtenerPlanilla(id, client = null) {
  const consulta = async (c) => {
    const { rows } = await c.query(`
      SELECT p.*, b.nombre AS bodega_nombre, j.estado AS jornada_estado, j.nombre AS jornada_nombre,
             (SELECT ARRAY_AGG(jb.bodega_codigo ORDER BY jb.bodega_codigo) FROM cuadre_jornada_bodegas jb
               WHERE jb.jornada_id = p.jornada_id) AS jornada_bodegas,
             ${SQL_EQUIPO}
      FROM cuadre_planillas p
      JOIN cuadre_bodegas b ON b.codigo = p.bodega_codigo
      JOIN cuadre_jornadas j ON j.id = p.jornada_id
      WHERE p.id = $1
    `, [id]);
    if (rows.length === 0) throw new CuadreError(404, 'Planilla no encontrada.');
    const planilla = rows[0];

    const { rows: lineas } = await c.query(`
      SELECT l.*, a.descripcion, a.unidad_menor, a.unidad_mayor, a.factor
      FROM cuadre_lineas l
      LEFT JOIN cuadre_articulos a ON a.codigo = l.articulo_codigo
      WHERE l.planilla_id = $1
      ORDER BY l.id
    `, [id]);
    const { rows: items } = await c.query(`
      SELECT r.*, a.descripcion, a.unidad_menor
      FROM cuadre_reconteo_items r
      LEFT JOIN cuadre_articulos a ON a.codigo = r.articulo_codigo
      WHERE r.planilla_id = $1
      ORDER BY r.bodega_codigo, r.articulo_codigo
    `, [id]);

    return {
      ...planilla,
      lineas: lineas.map((l, i) => ({
        ...l, numero: i + 1,
        cantidad: num(l.cantidad), cantidad_menor: num(l.cantidad_menor), factor: num(l.factor)
      })),
      items_reconteo: items.map(r => ({ ...r, cantidad_sistema: num(r.cantidad_sistema), cantidad_conteo: num(r.cantidad_conteo) }))
    };
  };
  return client ? consulta(client) : conCliente(consulta);
}

/** Planilla con control de acceso: admin o digitador asignado. */
export async function obtenerPlanillaPara(id, usuario) {
  const p = await obtenerPlanilla(id);
  if (!puedeVerPlanilla(p, usuario)) throw new CuadreError(403, 'Esta planilla no está asignada a tu cuenta.');
  return p;
}

export function actualizarPlanilla(id, { estado }, usuario) {
  return enTransaccion(async (c) => {
    const p = await obtenerPlanilla(id, c);
    if (p.jornada_estado !== 'ABIERTA') throw new CuadreError(409, 'La jornada está cerrada.');
    if (!['ABIERTA', 'CERRADA'].includes(estado)) throw new CuadreError(400, 'Estado inválido.');
    // El digitador puede cerrar su planilla; reabrirla es solo del admin
    const permitido = usuario.esAdmin || (estado === 'CERRADA' && esDigitadorDe(p, usuario.email));
    if (!permitido) {
      throw new CuadreError(403, estado === 'CERRADA'
        ? 'Solo los digitadores asignados o un administrador pueden cerrar la planilla.'
        : 'Solo un administrador puede reabrir la planilla.');
    }
    await c.query(
      `UPDATE cuadre_planillas SET estado = $1::text, cerrada_en = CASE WHEN $1::text = 'CERRADA' THEN NOW() ELSE NULL END WHERE id = $2`,
      [estado, id]
    );
    return obtenerPlanilla(id, c);
  });
}

async function planillaEditable(c, planillaId) {
  const p = await obtenerPlanilla(planillaId, c);
  if (p.jornada_estado !== 'ABIERTA') throw new CuadreError(409, 'La jornada está cerrada: no admite cambios.');
  if (p.estado !== 'ABIERTA') throw new CuadreError(409, 'La planilla está cerrada: pide a un administrador que la reabra.');
  return p;
}

async function prepararLinea(c, planilla, { articulo_codigo, bodega, unidad_tipo, cantidad }) {
  const codigo = textoCodigo(articulo_codigo);
  const { rows } = await c.query('SELECT * FROM cuadre_articulos WHERE codigo = $1', [codigo]);
  if (rows.length === 0) throw new CuadreError(400, `El artículo ${codigo || '(vacío)'} no existe en el catálogo cargado.`);
  const art = rows[0];

  const bod = textoBodega(bodega || planilla.bodega_codigo);
  const { rows: jb } = await c.query(
    'SELECT 1 FROM cuadre_jornada_bodegas WHERE jornada_id = $1 AND bodega_codigo = $2',
    [planilla.jornada_id, bod]
  );
  if (jb.length === 0) throw new CuadreError(400, `La bodega ${bod} no está incluida en esta jornada.`);

  const cant = numero(cantidad);
  if (!Number.isFinite(cant) || cant < 0) throw new CuadreError(400, 'La cantidad debe ser un número mayor o igual a 0.');

  const tipo = unidad_tipo === 'MAYOR' ? 'MAYOR' : 'MENOR';
  const factor = Number(art.factor) || 1;
  return {
    codigo, bodega: bod, tipo,
    unidad: tipo === 'MAYOR' ? art.unidad_mayor : art.unidad_menor,
    cantidad: cant,
    cantidad_menor: tipo === 'MAYOR' ? cant * factor : cant
  };
}

export function agregarLinea(planillaId, datos, usuario) {
  return enTransaccion(async (c) => {
    const p = await planillaEditable(c, planillaId);
    if (!puedeVerPlanilla(p, usuario)) throw new CuadreError(403, 'Esta planilla no está asignada a tu cuenta.');
    const l = await prepararLinea(c, p, datos);
    const { rows } = await c.query(`
      INSERT INTO cuadre_lineas (planilla_id, articulo_codigo, bodega_codigo, unidad_tipo, unidad, cantidad, cantidad_menor, contado_por)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id
    `, [planillaId, l.codigo, l.bodega, l.tipo, l.unidad, l.cantidad, l.cantidad_menor, usuario.email]);
    return { id: rows[0].id, planilla: await obtenerPlanilla(planillaId, c) };
  });
}

async function obtenerLineaConPermiso(c, lineaId, usuario) {
  const { rows } = await c.query('SELECT * FROM cuadre_lineas WHERE id = $1', [lineaId]);
  if (rows.length === 0) throw new CuadreError(404, 'Línea no encontrada.');
  const linea = rows[0];
  const p = await planillaEditable(c, linea.planilla_id);
  if (!puedeVerPlanilla(p, usuario)) {
    throw new CuadreError(403, 'Solo los digitadores de la planilla o un administrador pueden modificarla.');
  }
  return { linea, planilla: p };
}

export function actualizarLinea(lineaId, datos, usuario) {
  return enTransaccion(async (c) => {
    const { linea, planilla } = await obtenerLineaConPermiso(c, lineaId, usuario);
    const l = await prepararLinea(c, planilla, {
      articulo_codigo: datos.articulo_codigo ?? linea.articulo_codigo,
      bodega: datos.bodega ?? linea.bodega_codigo,
      unidad_tipo: datos.unidad_tipo ?? linea.unidad_tipo,
      cantidad: datos.cantidad ?? linea.cantidad
    });
    await c.query(`
      UPDATE cuadre_lineas
      SET articulo_codigo = $1, bodega_codigo = $2, unidad_tipo = $3, unidad = $4, cantidad = $5, cantidad_menor = $6, updated_at = NOW()
      WHERE id = $7
    `, [l.codigo, l.bodega, l.tipo, l.unidad, l.cantidad, l.cantidad_menor, lineaId]);
    return obtenerPlanilla(linea.planilla_id, c);
  });
}

export function eliminarLinea(lineaId, usuario) {
  return enTransaccion(async (c) => {
    const { linea } = await obtenerLineaConPermiso(c, lineaId, usuario);
    await c.query('DELETE FROM cuadre_lineas WHERE id = $1', [lineaId]);
    return obtenerPlanilla(linea.planilla_id, c);
  });
}

// ────────────────────────────────────────────────────────────────────────────
// CUADRE: SISTEMA vs CONTADO (unidad menor)
// Cantidad final = reconteo si existe para (artículo, bodega); si no, el conteo.
// Los artículos con existencia en el sistema que nadie contó quedan como
// "sin contar" y NO entran en la medición del error.
// Las filas de BODEGAS_DESPACHOS no se comparan: van con diferencia null y sistema 0.
// Lo que el TNS diga tener ahí queda en existencia_tns, para avisar (debería ser 0).
// ────────────────────────────────────────────────────────────────────────────
export async function calcularFilasCuadre(c, jornadaId) {
  const { rows } = await c.query(`
    WITH bods AS (
      SELECT bodega_codigo FROM cuadre_jornada_bodegas WHERE jornada_id = $1
    ),
    sis AS (
      SELECT articulo_codigo AS a, bodega_codigo AS b, cantidad
      FROM cuadre_existencias
      WHERE carga_id = (SELECT MAX(id) FROM cuadre_cargas WHERE jornada_id = $1)
        AND bodega_codigo IN (SELECT bodega_codigo FROM bods)
    ),
    lin AS (
      SELECT l.articulo_codigo AS a, l.bodega_codigo AS b, p.tipo,
             SUM(l.cantidad_menor) AS total
      FROM cuadre_lineas l
      JOIN cuadre_planillas p ON p.id = l.planilla_id
      WHERE p.jornada_id = $1 AND l.bodega_codigo IN (SELECT bodega_codigo FROM bods)
      GROUP BY 1, 2, 3
    ),
    con AS (SELECT a, b, total FROM lin WHERE tipo = 'CONTEO'),
    rec AS (SELECT a, b, total FROM lin WHERE tipo = 'RECONTEO'),
    pend AS (
      SELECT DISTINCT ri.articulo_codigo AS a, ri.bodega_codigo AS b
      FROM cuadre_reconteo_items ri
      JOIN cuadre_planillas p ON p.id = ri.planilla_id
      WHERE p.jornada_id = $1
    ),
    uni AS (
      SELECT a, b FROM sis UNION SELECT a, b FROM con UNION SELECT a, b FROM rec
    )
    SELECT u.a AS articulo_codigo, u.b AS bodega_codigo,
           art.descripcion, COALESCE(art.unidad_menor, 'UND') AS unidad,
           COALESCE(art.costo, 0) AS costo,
           COALESCE(sis.cantidad, 0) AS sistema,
           con.total AS conteo,
           rec.total AS reconteo,
           (pend.a IS NOT NULL) AS marcado_reconteo
    FROM uni u
    LEFT JOIN sis ON sis.a = u.a AND sis.b = u.b
    LEFT JOIN con ON con.a = u.a AND con.b = u.b
    LEFT JOIN rec ON rec.a = u.a AND rec.b = u.b
    LEFT JOIN pend ON pend.a = u.a AND pend.b = u.b
    LEFT JOIN cuadre_articulos art ON art.codigo = u.a
    ORDER BY u.b, u.a
  `, [jornadaId]);

  return rows.map(r => {
    const enDespachos = BODEGAS_DESPACHOS.has(r.bodega_codigo);
    const existenciaTns = num(r.sistema) || 0;
    const sistema = enDespachos ? 0 : existenciaTns;
    const conteo = num(r.conteo);
    const reconteo = num(r.reconteo);
    const contado = conteo !== null || reconteo !== null;
    const final = reconteo !== null ? reconteo : (conteo !== null ? conteo : null);
    const diferencia = contado && !enDespachos ? redondear(final - sistema) : null;
    const costo = num(r.costo) || 0;
    let estado;
    if (enDespachos) estado = 'VENDIDO_EN_BODEGA';
    else if (!contado) estado = r.marcado_reconteo ? 'PENDIENTE_RECONTEO' : 'SIN_CONTAR';
    else if (r.marcado_reconteo && reconteo === null) estado = 'PENDIENTE_RECONTEO';
    else if (diferencia === 0) estado = 'CUADRA';
    else estado = diferencia > 0 ? 'SOBRANTE' : 'FALTANTE';
    return {
      articulo_codigo: r.articulo_codigo,
      bodega_codigo: r.bodega_codigo,
      tipo_bodega: enDespachos ? 'DESPACHOS' : 'NORMAL',
      descripcion: r.descripcion || '(no está en el catálogo)',
      unidad: r.unidad,
      sistema, existencia_tns: existenciaTns, conteo, reconteo,
      final, diferencia,
      costo,
      valor_diferencia: valorizar(diferencia, costo),
      marcado_reconteo: r.marcado_reconteo,
      estado
    };
  });
}

const redondear = (n) => Math.round(n * 10000) / 10000;

const esDeDespachos = (f) => f.tipo_bodega === 'DESPACHOS';

/** Diferencia en pesos (null si no se ha contado). El `|| 0` evita el -0 de los artículos sin costo. */
const valorizar = (diferencia, costo) => (diferencia === null ? null : redondear(diferencia * costo) || 0);

/** Totales del cuadre. Las bodegas de despachos van aparte, en `despachos`: no cuentan en `total` ni en `por_bodega`. */
export function resumir(filas) {
  const base = () => ({
    articulos: 0, contados: 0, cuadran: 0, con_diferencia: 0,
    sobrante_unidades: 0, faltante_unidades: 0, sin_contar: 0, pendientes_reconteo: 0,
    valor_sobrante: 0, valor_faltante: 0,
    diferencias_sin_costo: 0   // tienen diferencia pero costo 0: no suman en los valores
  });
  const total = base();
  const porBodega = {};
  const despachos = {};
  for (const f of filas) {
    if (esDeDespachos(f)) {
      const d = (despachos[f.bodega_codigo] ||= { articulos: 0, unidades: 0, articulos_tns: 0, existencia_tns: 0 });
      if (f.final > 0) { d.articulos++; d.unidades = redondear(d.unidades + f.final); }
      if (f.existencia_tns) { d.articulos_tns++; d.existencia_tns = redondear(d.existencia_tns + f.existencia_tns); }
      continue;
    }
    const grupos = [total, (porBodega[f.bodega_codigo] ||= base())];
    for (const g of grupos) {
      g.articulos++;
      if (f.estado === 'SIN_CONTAR') { g.sin_contar++; continue; }
      if (f.estado === 'PENDIENTE_RECONTEO') g.pendientes_reconteo++;
      if (f.diferencia === null) continue;
      g.contados++;
      if (f.diferencia === 0) g.cuadran++;
      else {
        g.con_diferencia++;
        if (!f.costo) g.diferencias_sin_costo++;
        if (f.diferencia > 0) {
          g.sobrante_unidades += f.diferencia;
          g.valor_sobrante += f.valor_diferencia;
        } else {
          g.faltante_unidades += -f.diferencia;
          g.valor_faltante -= f.valor_diferencia;
        }
      }
    }
  }
  const cerrar = (g) => ({
    ...g,
    sobrante_unidades: redondear(g.sobrante_unidades),
    faltante_unidades: redondear(g.faltante_unidades),
    valor_sobrante: redondear(g.valor_sobrante),
    valor_faltante: redondear(g.valor_faltante),
    exactitud_pct: g.contados ? Math.round((g.cuadran / g.contados) * 1000) / 10 : null
  });
  return {
    total: cerrar(total),
    por_bodega: Object.fromEntries(Object.entries(porBodega).map(([b, g]) => [b, cerrar(g)])),
    despachos
  };
}

const FILTROS = {
  todos: () => true,
  diferencias: f => f.estado === 'SOBRANTE' || f.estado === 'FALTANTE',
  sobrantes: f => f.estado === 'SOBRANTE',
  faltantes: f => f.estado === 'FALTANTE',
  cuadran: f => f.estado === 'CUADRA',
  sin_contar: f => f.estado === 'SIN_CONTAR',
  reconteo: f => f.estado === 'PENDIENTE_RECONTEO',
  despachos: esDeDespachos
};

export function obtenerCuadre(jornadaId, { bodega, filtro = 'todos', q = '', limite = 300, desde = 0 } = {}) {
  return conCliente(async (c) => {
    const jornada = await obtenerJornada(jornadaId, c);
    const filas = await calcularFilasCuadre(c, jornadaId);
    const resumen = resumir(filas);

    const texto = String(q || '').trim().toLowerCase();
    const bod = bodega ? textoBodega(bodega) : null;
    const filtradas = filas.filter(f =>
      (!bod || f.bodega_codigo === bod) &&
      (FILTROS[filtro] || FILTROS.todos)(f) &&
      (!texto || f.articulo_codigo.toLowerCase().includes(texto) || f.descripcion.toLowerCase().includes(texto))
    );
    // Las diferencias más grandes primero
    filtradas.sort((a, b) => Math.abs(b.diferencia ?? 0) - Math.abs(a.diferencia ?? 0));

    const inicio = Math.max(Number(desde) || 0, 0);
    const tam = Math.min(Math.max(Number(limite) || 300, 1), 1000);
    return {
      jornada,
      resumen,
      total_filas: filtradas.length,
      filas: filtradas.slice(inicio, inicio + tam)
    };
  });
}

// ────────────────────────────────────────────────────────────────────────────
// CUADRE POR ARTÍCULO (consolidado de todas las bodegas)
// Un mismo producto puede estar en varias bodegas: aquí se suma todo para ver
// cuánto falta o sobra de verdad (diferencia neta) y de qué bodega sale.
// Si alguna bodega con existencia en el sistema no se ha contado, el artículo
// queda INCOMPLETO para no confundir "sin contar" con "faltante".
// Lo contado en BODEGAS_DESPACHOS no entra en esos totales: va en `en_despachos`.
// ────────────────────────────────────────────────────────────────────────────
export function consolidarPorArticulo(filas) {
  const grupos = new Map();
  for (const f of filas) {
    if (!grupos.has(f.articulo_codigo)) grupos.set(f.articulo_codigo, []);
    grupos.get(f.articulo_codigo).push(f);
  }
  const articulos = [];
  for (const [codigo, lista] of grupos) {
    const contadas = lista.filter(f => f.diferencia !== null);
    const sinContarConStock = lista.filter(f => f.diferencia === null && f.sistema > 0);
    const neto = contadas.length ? redondear(contadas.reduce((s, f) => s + f.diferencia, 0)) : null;
    const faltante = redondear(contadas.filter(f => f.diferencia < 0).reduce((s, f) => s - f.diferencia, 0));
    const sobrante = redondear(contadas.filter(f => f.diferencia > 0).reduce((s, f) => s + f.diferencia, 0));
    let estado;
    if (lista.every(esDeDespachos)) estado = 'VENDIDO_EN_BODEGA';   // solo está en despachos: nada que cuadrar
    else if (contadas.length === 0) estado = 'SIN_CONTAR';
    else if (sinContarConStock.length > 0) estado = 'INCOMPLETO';
    else if (neto === 0) estado = 'CUADRA';
    else estado = neto > 0 ? 'SOBRANTE' : 'FALTANTE';
    articulos.push({
      articulo_codigo: codigo,
      descripcion: lista[0].descripcion,
      unidad: lista[0].unidad,
      num_bodegas: lista.length,
      bodegas_contadas: contadas.length,
      bodegas_sin_contar: sinContarConStock.map(f => f.bodega_codigo),
      sistema_total: redondear(lista.reduce((s, f) => s + f.sistema, 0)),
      contado_total: contadas.length ? redondear(contadas.reduce((s, f) => s + f.final, 0)) : null,
      en_despachos: redondear(lista.filter(esDeDespachos).reduce((s, f) => s + (f.final ?? 0), 0)),
      diferencia_neta: neto,
      costo: lista[0].costo,
      valor_diferencia_neta: valorizar(neto, lista[0].costo),
      faltante_bruto: faltante,
      sobrante_bruto: sobrante,
      compensado: faltante > 0 && sobrante > 0,
      pendiente_reconteo: lista.some(f => f.estado === 'PENDIENTE_RECONTEO'),
      estado,
      bodegas: lista
        .map(f => ({
          bodega_codigo: f.bodega_codigo, tipo_bodega: f.tipo_bodega, sistema: f.sistema, existencia_tns: f.existencia_tns,
          conteo: f.conteo, reconteo: f.reconteo, final: f.final, diferencia: f.diferencia, estado: f.estado
        }))
        .sort((a, b) => a.bodega_codigo.localeCompare(b.bodega_codigo))
    });
  }
  return articulos;
}

export function resumirArticulos(articulos) {
  const r = {
    articulos: articulos.length, en_varias_bodegas: 0, cuadran: 0, con_faltante: 0, con_sobrante: 0,
    compensados: 0, incompletos: 0, sin_contar: 0, faltante_neto_total: 0, sobrante_neto_total: 0,
    valor_faltante: 0, valor_sobrante: 0, diferencias_sin_costo: 0,
    unidades_en_despachos: 0
  };
  for (const a of articulos) {
    r.unidades_en_despachos += a.en_despachos;
    if (a.num_bodegas > 1) r.en_varias_bodegas++;
    if (a.compensado) r.compensados++;
    if ((a.estado === 'FALTANTE' || a.estado === 'SOBRANTE') && !a.costo) r.diferencias_sin_costo++;
    if (a.estado === 'CUADRA') r.cuadran++;
    else if (a.estado === 'FALTANTE') {
      r.con_faltante++;
      r.faltante_neto_total -= a.diferencia_neta;
      r.valor_faltante -= a.valor_diferencia_neta;
    } else if (a.estado === 'SOBRANTE') {
      r.con_sobrante++;
      r.sobrante_neto_total += a.diferencia_neta;
      r.valor_sobrante += a.valor_diferencia_neta;
    } else if (a.estado === 'INCOMPLETO') r.incompletos++;
    else if (a.estado === 'SIN_CONTAR') r.sin_contar++;
  }
  const completos = r.cuadran + r.con_faltante + r.con_sobrante;
  return {
    ...r,
    faltante_neto_total: redondear(r.faltante_neto_total),
    sobrante_neto_total: redondear(r.sobrante_neto_total),
    valor_faltante: redondear(r.valor_faltante),
    valor_sobrante: redondear(r.valor_sobrante),
    unidades_en_despachos: redondear(r.unidades_en_despachos),
    exactitud_pct: completos ? Math.round((r.cuadran / completos) * 1000) / 10 : null
  };
}

const FILTROS_ARTICULO = {
  todos: () => true,
  varias_bodegas: a => a.num_bodegas > 1,
  diferencias: a => a.estado === 'FALTANTE' || a.estado === 'SOBRANTE',
  faltantes: a => a.estado === 'FALTANTE',
  sobrantes: a => a.estado === 'SOBRANTE',
  compensados: a => a.compensado,
  cuadran: a => a.estado === 'CUADRA',
  incompletos: a => a.estado === 'INCOMPLETO',
  sin_contar: a => a.estado === 'SIN_CONTAR',
  despachos: a => a.en_despachos > 0
};

export function obtenerCuadrePorArticulo(jornadaId, { filtro = 'todos', q = '', solo_varias = '', limite = 300, desde = 0 } = {}) {
  return conCliente(async (c) => {
    const jornada = await obtenerJornada(jornadaId, c);
    const articulos = consolidarPorArticulo(await calcularFilasCuadre(c, jornadaId));
    const resumen = resumirArticulos(articulos);

    const texto = String(q || '').trim().toLowerCase();
    const soloVarias = ['1', 'true', 'si'].includes(String(solo_varias).toLowerCase());
    const filtradas = articulos.filter(a =>
      (!soloVarias || a.num_bodegas > 1) &&
      (FILTROS_ARTICULO[filtro] || FILTROS_ARTICULO.todos)(a) &&
      (!texto || a.articulo_codigo.toLowerCase().includes(texto) || a.descripcion.toLowerCase().includes(texto))
    );
    // Las diferencias netas más grandes primero
    filtradas.sort((a, b) => Math.abs(b.diferencia_neta ?? 0) - Math.abs(a.diferencia_neta ?? 0) || b.num_bodegas - a.num_bodegas);

    const inicio = Math.max(Number(desde) || 0, 0);
    const tam = Math.min(Math.max(Number(limite) || 300, 1), 1000);
    return { jornada, resumen, total_filas: filtradas.length, articulos: filtradas.slice(inicio, inicio + tam) };
  });
}

// ────────────────────────────────────────────────────────────────────────────
// RECONTEO: genera una planilla RECONTEO con los artículos seleccionados
// ────────────────────────────────────────────────────────────────────────────
export function crearReconteo(jornadaId, { bodega, ubicacion, items, digitadores }, usuario) {
  return enTransaccion(async (c) => {
    const j = await exigirJornadaAbierta(c, jornadaId);
    const lista = (Array.isArray(items) ? items : [])
      .map(i => ({ codigo: textoCodigo(i.articulo_codigo), bodega: textoBodega(i.bodega_codigo) }))
      .filter(i => i.codigo && i.bodega);
    if (lista.length === 0) throw new CuadreError(400, 'Selecciona al menos un artículo para recontar.');
    const fuera = lista.filter(i => !j.bodegas.includes(i.bodega));
    if (fuera.length) throw new CuadreError(400, 'Hay artículos de bodegas que no pertenecen a la jornada.');

    const bodPlanilla = textoBodega(bodega) || lista[0].bodega;
    if (!j.bodegas.includes(bodPlanilla)) throw new CuadreError(400, `La bodega ${bodPlanilla} no está incluida en esta jornada.`);

    const filas = await calcularFilasCuadre(c, jornadaId);
    const porClave = new Map(filas.map(f => [`${f.articulo_codigo}|${f.bodega_codigo}`, f]));

    const { rows } = await c.query(`
      INSERT INTO cuadre_planillas (jornada_id, tipo, bodega_codigo, ubicacion, lider_email, creado_por)
      VALUES ($1, 'RECONTEO', $2, $3, $4, $4) RETURNING id
    `, [jornadaId, bodPlanilla, String(ubicacion || 'Reconteo de diferencias').trim().slice(0, 80), usuario.email]);
    const id = rows[0].id;
    await guardarEquipo(c, id, armarEquipo({ digitadores }, false));

    const vistos = new Set();
    for (const i of lista) {
      const clave = `${i.codigo}|${i.bodega}`;
      if (vistos.has(clave)) continue;
      vistos.add(clave);
      const f = porClave.get(clave);
      await c.query(`
        INSERT INTO cuadre_reconteo_items (planilla_id, articulo_codigo, bodega_codigo, cantidad_sistema, cantidad_conteo)
        VALUES ($1, $2, $3, $4, $5)
      `, [id, i.codigo, i.bodega, f ? f.sistema : null, f ? f.conteo : null]);
    }
    return obtenerPlanilla(id, c);
  });
}

// ────────────────────────────────────────────────────────────────────────────
// TRASLADOS ENTRE BODEGAS
// Un artículo que sobra en una bodega y falta en otra probablemente está mal
// ubicado: se sugiere trasladar en el TNS desde la bodega donde falta (el
// sistema tiene de más) hacia la bodega donde sobra (hay más físico).
// Solo se usan artículos contados; cantidades en unidad menor.
// Nunca sale un traslado desde ni hacia BODEGAS_DESPACHOS: esa mercancía ya se vendió.
// ────────────────────────────────────────────────────────────────────────────
export function sugerirTraslados(filas) {
  const porArticulo = new Map();
  for (const f of filas) {
    if (esDeDespachos(f) || f.diferencia === null || f.diferencia === 0) continue;
    if (!porArticulo.has(f.articulo_codigo)) porArticulo.set(f.articulo_codigo, []);
    porArticulo.get(f.articulo_codigo).push(f);
  }

  const articulos = [];
  const traslados = [];
  for (const [codigo, lista] of porArticulo) {
    const sobrantes = lista.filter(f => f.diferencia > 0).map(f => ({ bodega: f.bodega_codigo, resto: f.diferencia }))
      .sort((a, b) => b.resto - a.resto);
    const faltantes = lista.filter(f => f.diferencia < 0).map(f => ({ bodega: f.bodega_codigo, resto: -f.diferencia }))
      .sort((a, b) => b.resto - a.resto);
    if (sobrantes.length === 0 || faltantes.length === 0) continue;

    const { descripcion, unidad, costo } = lista[0];
    const propios = [];
    for (const fal of faltantes) {
      for (const sob of sobrantes) {
        if (fal.resto <= 0) break;
        if (sob.resto <= 0) continue;
        const cantidad = redondear(Math.min(fal.resto, sob.resto));
        fal.resto = redondear(fal.resto - cantidad);
        sob.resto = redondear(sob.resto - cantidad);
        propios.push({ articulo_codigo: codigo, descripcion, unidad, costo, desde_bodega: fal.bodega, hacia_bodega: sob.bodega, cantidad });
      }
    }
    traslados.push(...propios);
    const neto = redondear(lista.reduce((s, f) => s + f.diferencia, 0));
    articulos.push({
      articulo_codigo: codigo, descripcion, unidad, neto,
      unidades_a_trasladar: redondear(propios.reduce((s, t) => s + t.cantidad, 0)),
      bodegas: lista.map(f => ({ bodega_codigo: f.bodega_codigo, sistema: f.sistema, final: f.final, diferencia: f.diferencia }))
        .sort((a, b) => a.bodega_codigo.localeCompare(b.bodega_codigo))
    });
  }
  articulos.sort((a, b) => b.unidades_a_trasladar - a.unidades_a_trasladar);
  traslados.sort((a, b) => a.desde_bodega.localeCompare(b.desde_bodega) || a.hacia_bodega.localeCompare(b.hacia_bodega) || a.articulo_codigo.localeCompare(b.articulo_codigo));
  return {
    resumen: {
      articulos: articulos.length,
      traslados: traslados.length,
      unidades: redondear(traslados.reduce((s, t) => s + t.cantidad, 0)),
      rutas: agruparPorRuta(traslados).length,
      sin_costo: traslados.filter(t => !t.costo).length
    },
    articulos,
    traslados
  };
}

export function obtenerTraslados(jornadaId) {
  return conCliente(async (c) => {
    const jornada = await obtenerJornada(jornadaId, c);
    const filas = await calcularFilasCuadre(c, jornadaId);
    return { jornada, ...sugerirTraslados(filas) };
  });
}

/** Traslados juntos por ruta (desde → hacia), en el orden en que vienen. */
function agruparPorRuta(traslados) {
  const rutas = new Map();
  for (const t of traslados) {
    const clave = `${t.desde_bodega}|${t.hacia_bodega}`;
    if (!rutas.has(clave)) rutas.set(clave, { desde: t.desde_bodega, hacia: t.hacia_bodega, traslados: [] });
    rutas.get(clave).traslados.push(t);
  }
  return [...rutas.values()];
}

// ────────────────────────────────────────────────────────────────────────────
// EXPORTAR A EXCEL
// ────────────────────────────────────────────────────────────────────────────
const TIPO_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
// «Toma física 2026» → Toma_fisica_2026
const paraNombreArchivo = (texto) => String(texto).normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\w-]+/g, '_');

function libroConHoja(filas, nombreHoja) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(filas), nombreHoja);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

// Formato de «Importar artículos desde Excel» en un documento de traslado del TNS. SIN encabezados:
//   Código | Bodega (la que recibe) | Cantidad (unidad menor) | Valor unitario | Lote | Centro de costo
// Los códigos van como texto para que Excel no convierta '00' en 0 ni les quite los ceros a la izquierda.
const LOTE_TNS = '00';
const CENTRO_COSTO_TNS = '00';
const celdaTexto = (v) => ({ t: 's', v: String(v) });
const filaTns = (t) => [
  celdaTexto(t.articulo_codigo), celdaTexto(t.hacia_bodega), t.cantidad, t.costo,
  celdaTexto(LOTE_TNS), celdaTexto(CENTRO_COSTO_TNS)
];

/**
 * Archivos para cargar los traslados en el TNS: un Excel por ruta, porque cada ruta es un documento
 * de traslado distinto. Con una sola ruta devuelve ese Excel; con varias, un ZIP con todos y un
 * Resumen.xlsx para revisarlos (ese no se carga en el TNS).
 */
export async function armarTrasladosTns(nombreJornada, traslados) {
  if (traslados.length === 0) throw new CuadreError(409, 'No hay traslados sugeridos para descargar.');
  const jornada = paraNombreArchivo(nombreJornada);
  const archivos = agruparPorRuta(traslados).map(r => ({
    nombre: `Traslado_${paraNombreArchivo(r.desde)}_a_${paraNombreArchivo(r.hacia)}_${jornada}.xlsx`,
    buffer: libroConHoja(r.traslados.map(filaTns), 'Traslado')
  }));
  if (archivos.length === 1) return { ...archivos[0], tipo: TIPO_XLSX };

  const zip = new JSZip();
  for (const a of archivos) zip.file(a.nombre, a.buffer);
  zip.file('Resumen.xlsx', libroConHoja([
    ['Código', 'Descripción', 'Desde', 'Hacia', 'Cantidad', 'Unidad', 'Costo unitario', 'Valor'],
    ...traslados.map(t => [
      t.articulo_codigo, t.descripcion, t.desde_bodega, t.hacia_bodega, t.cantidad, t.unidad, t.costo, redondear(t.cantidad * t.costo)
    ])
  ], 'Resumen'));
  return {
    nombre: `Traslados_TNS_${jornada}.zip`,
    buffer: await zip.generateAsync({ type: 'nodebuffer' }),
    tipo: 'application/zip'
  };
}

export async function exportarTrasladosTns(jornadaId) {
  const { jornada, traslados } = await obtenerTraslados(jornadaId);
  return armarTrasladosTns(jornada.nombre, traslados);
}

export function exportarCuadreExcel(jornadaId) {
  return conCliente(async (c) => {
    const jornada = await obtenerJornada(jornadaId, c);
    const filas = await calcularFilasCuadre(c, jornadaId);
    const resumen = resumir(filas);
    const { rows: bodegas } = await c.query('SELECT codigo, nombre FROM cuadre_bodegas');
    const nombreBodega = Object.fromEntries(bodegas.map(b => [b.codigo, b.nombre]));

    const wb = XLSX.utils.book_new();
    const t = resumen.total;
    const hojaResumen = [
      ['Cuadre de inventario', jornada.nombre],
      ['Fecha de corte', jornada.fecha_corte],
      ['Estado', jornada.estado],
      [],
      ['Artículos en el cuadre', t.articulos],
      ['Artículos contados', t.contados],
      ['Cuadran exacto', t.cuadran],
      ['Con diferencia', t.con_diferencia],
      ['Exactitud del sistema (%)', t.exactitud_pct],
      ['Sobrante total (unidades)', t.sobrante_unidades],
      ['Faltante total (unidades)', t.faltante_unidades],
      ['Sin contar', t.sin_contar],
      ['Pendientes de reconteo', t.pendientes_reconteo],
      [],
      ['Bodega', 'Nombre', 'Contados', 'Cuadran', 'Con diferencia', 'Exactitud %', 'Sobrante', 'Faltante', 'Sin contar'],
      ...Object.entries(resumen.por_bodega).map(([b, g]) => [
        b, nombreBodega[b] || '', g.contados, g.cuadran, g.con_diferencia, g.exactitud_pct,
        g.sobrante_unidades, g.faltante_unidades, g.sin_contar
      ])
    ];
    const despachos = Object.entries(resumen.despachos);
    if (despachos.length) {
      hojaResumen.push(
        [],
        ['En despachos: mercancía ya facturada que no entra en el cuadre'],
        ['Bodega', 'Nombre', 'Artículos', 'Unidades contadas', 'Existencia según TNS (debería ser 0)'],
        ...despachos.map(([b, d]) => [b, nombreBodega[b] || '', d.articulos, d.unidades, d.existencia_tns])
      );
    }
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(hojaResumen), 'Resumen');

    const hojaDetalle = [
      ['Bodega', 'Código', 'Descripción', 'Unidad', 'Sistema', 'Conteo', 'Reconteo', 'Cantidad final', 'Diferencia',
        'Costo unitario', 'Valor diferencia', 'Estado'],
      ...filas.map(f => [
        f.bodega_codigo, f.articulo_codigo, f.descripcion, f.unidad, f.sistema,
        f.conteo ?? '', f.reconteo ?? '', f.final ?? '', f.diferencia ?? '',
        f.costo, f.valor_diferencia ?? '', f.estado.replaceAll('_', ' ')
      ])
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(hojaDetalle), 'Detalle');

    // Consolidado por artículo (todas sus bodegas)
    const articulos = consolidarPorArticulo(filas)
      .sort((a, b) => Math.abs(b.diferencia_neta ?? 0) - Math.abs(a.diferencia_neta ?? 0));
    const detalleBodegas = (a) => a.bodegas
      .map(b => (esDeDespachos(b)
        ? `${b.bodega_codigo}: ${b.final ?? 0} en despachos`
        : `${b.bodega_codigo}: ${b.sistema} → ${b.final ?? 'sin contar'}${b.diferencia ? ` (${b.diferencia > 0 ? '+' : ''}${b.diferencia})` : ''}`))
      .join('; ');
    const hojaArticulos = [
      ['Código', 'Descripción', 'Unidad', 'Bodegas', 'Sistema total', 'Contado total', 'En despachos', 'Diferencia neta',
        'Costo unitario', 'Valor diferencia neta', 'Faltante en bodegas', 'Sobrante en bodegas', 'Estado', 'Sin contar en', 'Detalle por bodega'],
      ...articulos.map(a => [
        a.articulo_codigo, a.descripcion, a.unidad, a.num_bodegas, a.sistema_total, a.contado_total ?? '', a.en_despachos,
        a.diferencia_neta ?? '', a.costo, a.valor_diferencia_neta ?? '', a.faltante_bruto, a.sobrante_bruto, a.estado.replaceAll('_', ' '),
        a.bodegas_sin_contar.join(', '), detalleBodegas(a)
      ])
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(hojaArticulos), 'Por artículo');

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    return { buffer, nombre: `Cuadre_${paraNombreArchivo(jornada.nombre)}.xlsx`, tipo: TIPO_XLSX };
  });
}
