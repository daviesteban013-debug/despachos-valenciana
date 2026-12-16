import pg from 'pg';

// ============================================================================
// Preparación de las tablas al arrancar el servidor.
//
// Render duerme el servidor y Neon suspende la base, así que al arrancar es
// normal que la base todavía no responda. Aquí se reintenta lo que no se pudo
// preparar; lo que ya quedó listo no se repite.
//
// Cada función `preparar` abre su conexión y:
//   - devuelve true si terminó;
//   - devuelve false si no consiguió conexión;
//   - lanza el error si falló a mitad de camino. Como se puede repetir, debe
//     dejar el mismo resultado aunque corra dos veces (IF NOT EXISTS...).
// ============================================================================

const REINTENTO_MS = 5 * 1000;

// Errores de PostgreSQL que se arreglan solos: conexión perdida (08), choque con otra transacción
// (40 y 55P03), sin recursos (53), base apagándose o arrancando (57) y falla del almacenamiento (58)
const SQL_PASAJERO = /^(08|40|53|57|58|55P03)/;

function seArreglaSolo(err) {
  if (err instanceof pg.DatabaseError) return SQL_PASAJERO.test(err.code);
  // Una conexión cortada llega como Error a secas; un TypeError o similar es un fallo del código
  return err.name === 'Error';
}

/**
 * Prepara cada tabla de `pendientes` ({ nombre, preparar }), en orden, y reintenta cada pocos
 * segundos las que falten por culpa de la conexión. Nunca lanza. Un error permanente de una tabla
 * se registra una sola vez y no detiene a las demás.
 */
export async function prepararTablas(pendientes, ultimoAviso = '') {
  const faltan = [];
  let motivo = '';
  let hayConexion = true;

  for (const tabla of pendientes) {
    try {
      // Sin conexión no se intenta con las demás: cada intento espera 5 segundos
      hayConexion = hayConexion && await tabla.preparar();
      if (hayConexion) continue;
      motivo = 'la base de datos no responde';
    } catch (err) {
      if (!seArreglaSolo(err)) {
        console.error(`[TABLAS] Error preparando ${tabla.nombre} (no se reintenta hasta el próximo arranque):`, err.message);
        continue;
      }
      motivo = err.message;
    }
    faltan.push(tabla);
  }
  if (faltan.length === 0) return;

  const aviso = `[TABLAS] Falta preparar ${faltan.map(t => t.nombre).join(', ')}: ${motivo}. `
    + `Se reintenta cada ${REINTENTO_MS / 1000} segundos.`;
  if (aviso !== ultimoAviso) console.warn(aviso);
  setTimeout(prepararTablas, REINTENTO_MS, faltan, aviso).unref();
}
