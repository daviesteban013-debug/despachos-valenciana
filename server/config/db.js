import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;

const databaseUrl = process.env.DATABASE_URL;

let pgPool = null;

if (!databaseUrl) {
  console.error('❌ FATAL: DATABASE_URL no definida. El sistema requiere PostgreSQL.');
  process.exit(1);
}

pgPool = new Pool({
  connectionString: databaseUrl,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000
});

// Si la base corta una conexión (reinicio, mantenimiento o suspensión), pg emite un 'error' y, si
// nadie lo escucha, Node termina el proceso. Basta con registrarlo: el pool descarta esa conexión
// y abre otra en la siguiente consulta.
//  - Conexión inactiva: el error llega al pool.
//  - Conexión en uso: pg-pool retira su manejador mientras está prestada, así que se pone uno aquí.
//    La consulta en curso falla con su propio error y la atiende quien la hizo.
const registrarCorte = (err) => console.error('[DB] La base de datos cortó una conexión:', err.message);
pgPool.on('error', registrarCorte);
pgPool.on('acquire', (cliente) => cliente.on('error', registrarCorte));
pgPool.on('release', (_err, cliente) => cliente.removeListener('error', registrarCorte));

console.log('✅ Pool PostgreSQL configurado correctamente.');

export async function getDbClient() {
  if (pgPool) {
    try {
      return await pgPool.connect();
    } catch (e) {
      console.warn("Base de datos no accesible:", e.message);
      return null;
    }
  }
  return null;
}
