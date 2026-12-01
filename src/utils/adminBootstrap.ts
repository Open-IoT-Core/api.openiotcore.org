import pool from '../config/db';
import { UserRole } from '../types';

/**
 * Permite el bootstrap de una única cuenta administradora:
 * solo la primera cuenta activa que tenga contraseña puede convertirse en ADMIN,
 * y únicamente mientras todavía no exista ningún administrador.
 *
 * El advisory lock evita que dos registros/inicios de sesión reclamen el rol
 * simultáneamente. Las altas públicas posteriores nunca pueden elegir su rol.
 */
export async function ensureBootstrapAdmin(userId: string): Promise<UserRole | null> {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('openiotcore_admin_bootstrap'))");

    await client.query(
      `UPDATE usuarios AS candidate
       SET rol = 'ADMIN'
       WHERE candidate.id = $1
         AND candidate.estado = 'ACTIVO'
         AND NOT EXISTS (
           SELECT 1 FROM usuarios WHERE rol = 'ADMIN'
         )
         AND candidate.id = (
           SELECT id
           FROM usuarios
           WHERE password_hash IS NOT NULL
             AND estado = 'ACTIVO'
           ORDER BY creado_en ASC, id ASC
           LIMIT 1
         )`,
      [userId]
    );

    const result = await client.query<{ rol: UserRole }>(
      'SELECT rol FROM usuarios WHERE id = $1',
      [userId]
    );

    await client.query('COMMIT');
    return result.rows[0]?.rol ?? null;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
