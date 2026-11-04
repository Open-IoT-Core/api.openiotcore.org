import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import pool from '../config/db';
import { broadcastToWeb } from '../websocket/server';

const router = Router();

/**
 * POST /api/v1/access/announce-pairing
 * Endpoint público llamado por la ESP32 al conectarse para anunciar su código de vinculación.
 */
router.post('/announce-pairing', async (req: Request, res: Response) => {
  const { device_id, pairing_code, mac_address } = req.body;

  if (!device_id || !pairing_code) {
    res.status(400).json({ error: 'device_id y pairing_code son obligatorios' });
    return;
  }

  try {
    const expiraEn = new Date(Date.now() + 60 * 60 * 1000); // 1 hora de vigencia

    await pool.query(
      `INSERT INTO dispositivos_cerradura (id, ubicacion, mac_address, estado_conexion, ultimo_heartbeat, direccion_ip, codigo_vinculacion, codigo_expira_en)
       VALUES ($1, 'Pendiente de vinculación', $3, 'ONLINE', CURRENT_TIMESTAMP, $4, $2, $5)
       ON CONFLICT (id) DO UPDATE SET
         codigo_vinculacion = CASE WHEN dispositivos_cerradura.propietario_id IS NULL THEN EXCLUDED.codigo_vinculacion ELSE dispositivos_cerradura.codigo_vinculacion END,
         codigo_expira_en = CASE WHEN dispositivos_cerradura.propietario_id IS NULL THEN EXCLUDED.codigo_expira_en ELSE dispositivos_cerradura.codigo_expira_en END,
         estado_conexion = 'ONLINE',
         ultimo_heartbeat = CURRENT_TIMESTAMP,
         direccion_ip = COALESCE($4, dispositivos_cerradura.direccion_ip)`,
      [device_id, pairing_code, mac_address || null, req.ip, expiraEn]
    );

    res.json({
      ok: true,
      mensaje: 'Código de vinculación registrado (vigente por 1 hora)',
      device_id,
      pairing_code,
      expira_en: expiraEn,
    });
  } catch (err) {
    console.error('[ACCESS] Error registrando código de vinculación:', err);
    res.status(500).json({ error: 'Error interno al registrar código de vinculación' });
  }
});

/**
 * GET /api/v1/access/check-pairing/:id
 * Endpoint público llamado por la ESP32 para consultar si ya fue vinculada.
 */
router.get('/check-pairing/:id', async (req: Request, res: Response) => {
  const deviceId = req.params.id as string;
  try {
    const result = await pool.query(
      `SELECT propietario_id, codigo_expira_en FROM dispositivos_cerradura WHERE id = $1`,
      [deviceId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Dispositivo no registrado' });
      return;
    }

    const row = result.rows[0];
    const estaVinculado = !!row.propietario_id;

    res.json({
      device_id: deviceId,
      vinculado: estaVinculado,
      propietario_id: row.propietario_id,
    });
  } catch (err) {
    res.status(500).json({ error: 'Error consultando estado de vinculación' });
  }
});

/**
 * Registra un log de acceso de forma segura sin abortar la respuesta al dispositivo.
 * Si la base de datos tiene una partición pendiente o error temporal, se advierte en consola
 * pero NO se bloquea el paso físico de la persona autorizada.
 */
async function safeInsertLog(
  dispositivoId: string,
  uidHex: string,
  evento: string,
  razon: string,
  usuarioId?: string | null,
  timestamp?: Date
): Promise<void> {
  try {
    if (usuarioId) {
      await pool.query(
        `INSERT INTO logs_acceso (dispositivo_id, uid_leido, usuario_id, evento, razon, timestamp)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [dispositivoId, uidHex, usuarioId, evento, razon, timestamp || new Date()]
      );
    } else {
      await pool.query(
        `INSERT INTO logs_acceso (dispositivo_id, uid_leido, evento, razon, timestamp)
         VALUES ($1, $2, $3, $4, $5)`,
        [dispositivoId, uidHex, evento, razon, timestamp || new Date()]
      );
    }
  } catch (err: any) {
    console.error('[ACCESS-LOG] Advertencia al guardar log en logs_acceso:', err.message);
  }
}

/**
 * POST /api/v1/access/validate
 * Validación de tarjeta RFID en tiempo real con auditoría desacoplada (fail-safe).
 * Body: { device_id: string, uid_hex: string }
 * Respuesta: { access_granted: boolean, reason: string }
 */
router.post('/validate', async (req: Request, res: Response) => {
  const { device_id, uid_hex } = req.body;

  if (!device_id || !uid_hex) {
    res.status(400).json({ error: 'device_id y uid_hex son obligatorios' });
    return;
  }

  try {
    // 1. Auto-registro / Heartbeat del dispositivo
    try {
      await pool.query(
        `INSERT INTO dispositivos_cerradura (id, ubicacion, estado_conexion, ultimo_heartbeat, direccion_ip)
         VALUES ($1, 'Pendiente de vinculación', 'ONLINE', CURRENT_TIMESTAMP, COALESCE($2, '0.0.0.0'))
         ON CONFLICT (id) DO UPDATE SET
           estado_conexion = 'ONLINE',
           ultimo_heartbeat = CURRENT_TIMESTAMP,
           direccion_ip = COALESCE($2, dispositivos_cerradura.direccion_ip)`,
        [device_id, req.ip]
      );
    } catch (heartbeatErr: any) {
      console.warn('[ACCESS] Error registrando heartbeat:', heartbeatErr.message);
    }

    // 2. Consulta de credencial
    const credQuery = `
      SELECT c.id AS credencial_id, c.estado AS estado_cred,
             u.id AS usuario_id, u.nombre, u.apellido, u.estado AS estado_usr
      FROM credenciales c
      JOIN usuarios u ON c.usuario_id = u.id
      WHERE c.uid_hex = $1;
    `;
    const credRes = await pool.query(credQuery, [uid_hex]);

    if (credRes.rows.length === 0) {
      safeInsertLog(device_id, uid_hex, 'DENEGADO', 'Tarjeta no registrada');

      broadcastToWeb('access_event', {
        device_id,
        uid_hex,
        evento: 'DENEGADO',
        razon: 'Tarjeta no registrada',
        timestamp: new Date(),
      });

      res.status(200).json({ access_granted: false, reason: 'Tarjeta no registrada' });
      return;
    }

    const { usuario_id, nombre, apellido, estado_cred, estado_usr } = credRes.rows[0];

    if (estado_cred !== 'ACTIVA' || estado_usr !== 'ACTIVO') {
      safeInsertLog(device_id, uid_hex, 'DENEGADO', 'Credencial o usuario inactivo', usuario_id);

      broadcastToWeb('access_event', {
        device_id,
        uid_hex,
        usuario_id,
        nombre,
        apellido,
        evento: 'DENEGADO',
        razon: 'Credencial inactiva',
        timestamp: new Date(),
      });

      res.status(200).json({ access_granted: false, reason: 'Credencial inactiva' });
      return;
    }

    const permQuery = `
      SELECT id FROM permisos
      WHERE usuario_id = $1 AND dispositivo_id = $2 AND activo = TRUE
        AND CURRENT_TIME BETWEEN hora_inicio AND hora_fin
        AND fecha_limite >= CURRENT_TIMESTAMP;
    `;
    const permRes = await pool.query(permQuery, [usuario_id, device_id]);

    if (permRes.rows.length > 0) {
      safeInsertLog(device_id, uid_hex, 'PERMITIDO', 'Acceso autorizado', usuario_id);

      broadcastToWeb('access_event', {
        device_id,
        uid_hex,
        usuario_id,
        nombre,
        apellido,
        evento: 'PERMITIDO',
        razon: 'Acceso autorizado',
        timestamp: new Date(),
      });

      res.status(200).json({ 
        access_granted: true, 
        reason: 'Acceso autorizado',
        nombre,
        apellido
      });
      return;
    }

    safeInsertLog(device_id, uid_hex, 'DENEGADO', 'Sin permiso en este horario/dispositivo', usuario_id);

    broadcastToWeb('access_event', {
      device_id,
      uid_hex,
      usuario_id,
      nombre,
      apellido,
      evento: 'DENEGADO',
      razon: 'Sin permiso para esta puerta/horario',
      timestamp: new Date(),
    });

    res.status(200).json({ access_granted: false, reason: 'Sin permiso para esta puerta/horario' });
  } catch (err) {
    console.error('[ACCESS] Error en validación:', err);
    res.status(500).json({ error: 'Error interno al procesar validación' });
  }
});

/**
 * GET /api/v1/access/offline-sync
 * Endpoint de sincronización inicial y completa.
 * Entrega todas las credenciales, reglas horarias y hash de integridad para almacenamiento seguro en NVS.
 */
router.get('/offline-sync', async (req: Request, res: Response) => {
  const deviceId = req.query.device_id as string;

  if (!deviceId) {
    res.status(400).json({ error: 'device_id es obligatorio para la sincronización offline' });
    return;
  }

  try {
    const result = await pool.query(
      `SELECT DISTINCT
         c.uid_hex,
         c.usuario_id,
         u.nombre,
         u.apellido,
         p.hora_inicio,
         p.hora_fin,
         p.dias_semana,
         p.fecha_limite
       FROM permisos p
       JOIN usuarios u ON u.id = p.usuario_id AND u.estado = 'ACTIVO'
       JOIN credenciales c ON c.usuario_id = u.id AND c.estado = 'ACTIVA'
       WHERE p.dispositivo_id = $1
         AND p.activo = TRUE
         AND p.fecha_limite >= CURRENT_TIMESTAMP
       ORDER BY c.uid_hex`,
      [deviceId]
    );

    const rows = result.rows;
    const syncVersion = Date.now();
    const hashSha256 = crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');

    res.json({
      dispositivo_id: deviceId,
      sincronizado_en: new Date().toISOString(),
      sync_version: syncVersion,
      hash_sha256: hashSha256,
      total_credenciales: rows.length,
      credenciales_autorizadas: rows,
    });
  } catch (err) {
    console.error('[ACCESS] Error en sincronización offline:', err);
    res.status(500).json({ error: 'Error al generar paquete de sincronización offline' });
  }
});

/**
 * POST /api/v1/access/batch-logs
 * Recibe lotes de eventos que ocurrieron offline mientras el dispositivo no tenía enlace de red.
 */
router.post('/batch-logs', async (req: Request, res: Response) => {
  const { device_id, events } = req.body;

  if (!device_id || !Array.isArray(events) || events.length === 0) {
    res.status(400).json({ error: 'device_id y array de events son obligatorios' });
    return;
  }

  let insertados = 0;
  for (const ev of events) {
    const uidHex = ev.uid_hex || ev.uid || 'UNKNOWN';
    const evento = ev.evento || (ev.permitido ? 'OFFLINE_PERMITIDO' : 'OFFLINE_DENEGADO');
    const razon = ev.razon || 'Validado en caché local NVS';
    const ts = ev.timestamp ? new Date(ev.timestamp) : new Date();

    safeInsertLog(device_id, uidHex, evento, razon, null, ts);
    insertados++;

    broadcastToWeb('access_event', {
      device_id,
      uid_hex: uidHex,
      evento,
      razon,
      timestamp: ts,
      origen: 'OFFLINE_HTTP_BATCH'
    });
  }

  res.json({ ok: true, mensaje: 'Lote offline procesado', procesados: insertados });
});

export default router;
