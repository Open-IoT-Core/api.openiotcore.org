import pool from './db';

/**
 * Asegura dinámicamente la existencia de particiones para la tabla `logs_acceso`.
 * Si la tabla está particionada por RANGE (timestamp), crea las particiones de los meses
 * actuales, próximos y la partición DEFAULT de resguardo para que nunca falle con error 23514.
 */
export async function ensureLogPartitions(): Promise<void> {
  try {
    // 1. Verificar si la tabla logs_acceso existe y si es particionada (relkind = 'p')
    const checkTable = await pool.query(`
      SELECT c.relkind 
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = 'logs_acceso'
        AND n.nspname = 'public';
    `);

    if (checkTable.rows.length === 0) {
      // La tabla aún no existe en la base de datos
      return;
    }

    // Si relkind no es 'p', no es una tabla particionada (es tabla estándar)
    if (checkTable.rows[0].relkind !== 'p') {
      return;
    }

    const now = new Date();
    const currentYear = now.getUTCFullYear();
    const currentMonth = now.getUTCMonth(); // 0-indexed (0 = Enero, 10 = Noviembre)

    // 2. Crear particiones para el mes anterior, el mes actual y los próximos 12 meses
    for (let offset = -1; offset <= 12; offset++) {
      const start = new Date(Date.UTC(currentYear, currentMonth + offset, 1));
      const end = new Date(Date.UTC(currentYear, currentMonth + offset + 1, 1));

      const y = start.getUTCFullYear();
      const m = String(start.getUTCMonth() + 1).padStart(2, '0');

      const nextY = end.getUTCFullYear();
      const nextM = String(end.getUTCMonth() + 1).padStart(2, '0');

      const partitionName = `logs_acceso_${y}_m${m}`;
      const fromStr = `${y}-${m}-01 00:00:00+00`;
      const toStr = `${nextY}-${nextM}-01 00:00:00+00`;

      try {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS ${partitionName} PARTITION OF logs_acceso
          FOR VALUES FROM ('${fromStr}') TO ('${toStr}');
        `);
      } catch (partErr) {
        // En caso de solapamiento o si la partición ya existe con otro nombre
        console.warn(`[DB-PARTITIONS] Nota en partición ${partitionName}:`, (partErr as Error).message);
      }
    }

    // 3. Crear partición DEFAULT de seguridad (captura cualquier timestamp inesperado)
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS logs_acceso_default PARTITION OF logs_acceso DEFAULT;
      `);
    } catch (defErr) {
      // Puede lanzar advertencia si ya existen datos que impidan crearla de inmediato
      console.warn('[DB-PARTITIONS] Nota en partición DEFAULT:', (defErr as Error).message);
    }

    console.log('[DB-PARTITIONS] Particiones de logs_acceso verificadas y aseguradas.');
  } catch (err) {
    console.error('[DB-PARTITIONS] Error verificando particiones de logs_acceso:', err);
  }
}
