import { Router, Request, Response } from 'express';
import { createHash } from 'node:crypto';
import pool from '../config/db';
import { broadcastToWeb } from '../websocket/server';

const router = Router();

/**
 * POST /api/v1/access/announce-pairing
 * El ESP32 anuncia una identidad estable (device_id derivado de su MAC)
 * y un código temporal de un solo uso. Nunca se cambia el propietario si
 * el dispositivo ya está reclamado.
 */
router.post('/announce-pairing', async (req: Request, res: Response) => {
  const deviceId = String(req.body.device_id || '').trim();
  const pairingCode = String(req.body.pairing_code || '').trim().toUpperCase();
  const macAddress = String(req.body.mac_address || '').trim().toUpperCase();

  if (!deviceId || !pairingCode || !macAddress) {
    res.status(400).json({ error: 'device_id, pairing_code y mac_address son obligatorios' });
    return;
  }
  if (!/^[A-Z0-9-]{6,24}$/.test(pairingCode)) {
    res.status(400).json({ error: 'Formato de código temporal inválido' });
    return;
  }
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(macAddress)) {
    res.status(400).json({ error: 'Dirección MAC inválida' });
    return;
  }

  try {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    const result = await pool.query(
      `INSERT INTO dispositivos_cerradura
         (id, nombre, ubicacion, mac_address, estado_conexion, ultimo_heartbeat, direccion_ip, codigo_vinculacion, codigo_expira_en)
       VALUES ($1, 'Puerta sin nombre', 'Pendiente de vinculación', $2, 'ONLINE', CURRENT_TIMESTAMP, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         estado_conexion = 'ONLINE',
         ultimo_heartbeat = CURRENT_TIMESTAMP,
         direccion_ip = EXCLUDED.direccion_ip,
         mac_address = COALESCE(dispositivos_cerradura.mac_address, EXCLUDED.mac_address),
         codigo_vinculacion = CASE WHEN dispositivos_cerradura.propietario_id IS NULL THEN EXCLUDED.codigo_vinculacion ELSE NULL END,
         codigo_expira_en = CASE WHEN dispositivos_cerradura.propietario_id IS NULL THEN EXCLUDED.codigo_expira_en ELSE NULL END
       WHERE dispositivos_cerradura.mac_address IS NULL
          OR UPPER(dispositivos_cerradura.mac_address) = UPPER(EXCLUDED.mac_address)
       RETURNING id, propietario_id`,
      [deviceId, macAddress, req.ip, pairingCode, expiresAt]
    );

    if (result.rowCount === 0) {
      res.status(409).json({
        code: 'DEVICE_ID_MAC_CONFLICT',
        error: 'El identificador de esta puerta ya está asociado a otra dirección MAC',
      });
      return;
    }

    const linked = Boolean(result.rows[0].propietario_id);
    res.status(200).json({
      ok: true,
      device_id: deviceId,
      vinculado: linked,
      pairing_code: linked ? null : pairingCode,
      expira_en: linked ? null : expiresAt,
    });
  } catch (err: any) {
    console.error('[ACCESS] Error registrando pairing:', err);
    if (err.code === '23505' && err.constraint === 'uq_dispositivos_codigo_vinculacion') {
      res.status(409).json({
        code: 'PAIRING_CODE_COLLISION',
        error: 'El código temporal ya está en uso. Genera uno nuevo e inténtalo otra vez.',
      });
      return;
    }
    if (err.code === '23505') {
      res.status(409).json({
        code: 'DEVICE_ID_MAC_CONFLICT',
        error: 'La MAC o el identificador de la puerta ya está asociado a otro dispositivo',
      });
      return;
    }
    res.status(500).json({ error: 'Error interno al registrar el código de vinculación' });
  }
});

/** Estado de vinculación consultado por el ESP32. */
router.get('/check-pairing/:id', async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `SELECT propietario_id, nombre FROM dispositivos_cerradura WHERE id = $1`,
      [req.params.id]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Dispositivo no registrado' });
      return;
    }
    res.json({
      device_id: req.params.id,
      vinculado: Boolean(result.rows[0].propietario_id),
      nombre: result.rows[0].nombre,
    });
  } catch (err) {
    console.error('[ACCESS] Error consultando pairing:', err);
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
  const { device_id, uid_hex } = req.body ?? {};
  const rawUid = typeof uid_hex === 'string' ? uid_hex.trim().toUpperCase() : '';
  const normalizedUid = rawUid.replace(/[\s:-]/g, '');

  if (!device_id || !normalizedUid) {
    res.status(400).json({ error: 'device_id y uid_hex son obligatorios' });
    return;
  }
  if (!/^(?:[0-9A-F]{2}){4,10}$/.test(normalizedUid)) {
    res.status(400).json({ error: 'El UID RFID tiene un formato hexadecimal inválido' });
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
      SELECT c.id AS credencial_id, c.estado AS estado_cred, c.expira_en,
             u.id AS usuario_id, u.nombre, u.apellido, u.estado AS estado_usr
      FROM credenciales c
      JOIN usuarios u ON c.usuario_id = u.id
      WHERE REGEXP_REPLACE(UPPER(c.uid_hex), '[^0-9A-F]', '', 'g') = $1;
    `;
    const credRes = await pool.query(credQuery, [normalizedUid]);

    if (credRes.rows.length === 0) {
      safeInsertLog(device_id, normalizedUid, 'DENEGADO', 'Tarjeta no registrada');

      broadcastToWeb('access_event', {
        device_id,
        uid_hex: normalizedUid,
        evento: 'DENEGADO',
        razon: 'Tarjeta no registrada',
        timestamp: new Date(),
      });

      res.status(200).json({ access_granted: false, reason: 'Tarjeta no registrada' });
      return;
    }

    const { usuario_id, nombre, apellido, estado_cred, estado_usr, expira_en } = credRes.rows[0];

    if (estado_cred !== 'ACTIVA' || estado_usr !== 'ACTIVO') {
      safeInsertLog(device_id, normalizedUid, 'DENEGADO', 'Credencial o usuario inactivo', usuario_id);

      broadcastToWeb('access_event', {
        device_id,
        uid_hex: normalizedUid,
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

    if (new Date(expira_en).getTime() < Date.now()) {
      safeInsertLog(device_id, normalizedUid, 'DENEGADO', 'Credencial expirada', usuario_id);
      broadcastToWeb('access_event', {
        device_id,
        uid_hex: normalizedUid,
        usuario_id,
        nombre,
        apellido,
        evento: 'DENEGADO',
        razon: 'Credencial expirada',
        timestamp: new Date(),
      });
      res.status(200).json({ access_granted: false, reason: 'Credencial expirada' });
      return;
    }

    // Los horarios siempre se evalúan en la zona horaria del proyecto (Perú),
    // no en la zona horaria del contenedor PostgreSQL.
    // En rangos nocturnos, los minutos después de medianoche pertenecen al día
    // en que comenzó la ventana (por ejemplo, lunes 22:00 -> martes 06:00).
    const permQuery = `
      WITH reloj AS (
        SELECT CURRENT_TIMESTAMP AT TIME ZONE 'America/Lima' AS hora_local
      )
      SELECT
        NOT EXISTS (
          SELECT 1 FROM permisos WHERE usuario_id = $1 AND dispositivo_id = $2
        )
        OR EXISTS (
          SELECT 1
          FROM permisos p
          CROSS JOIN reloj r
          WHERE p.usuario_id = $1
            AND p.dispositivo_id = $2
            AND p.activo = TRUE
            AND p.fecha_limite >= CURRENT_TIMESTAMP
            AND (
              (
                p.hora_inicio <= p.hora_fin
                AND r.hora_local::time BETWEEN p.hora_inicio AND p.hora_fin
                AND EXTRACT(ISODOW FROM r.hora_local)::smallint = ANY(p.dias_semana)
              )
              OR
              (
                p.hora_inicio > p.hora_fin
                AND (
                  (
                    r.hora_local::time >= p.hora_inicio
                    AND EXTRACT(ISODOW FROM r.hora_local)::smallint = ANY(p.dias_semana)
                  )
                  OR
                  (
                    r.hora_local::time <= p.hora_fin
                    AND (
                      CASE
                        WHEN EXTRACT(ISODOW FROM r.hora_local)::int = 1 THEN 7
                        ELSE EXTRACT(ISODOW FROM r.hora_local)::int - 1
                      END
                    )::smallint = ANY(p.dias_semana)
                  )
                )
              )
            )
        ) AS permitido
    `;
    const permRes = await pool.query(permQuery, [usuario_id, device_id]);

    if (permRes.rows[0]?.permitido === true) {
      safeInsertLog(device_id, normalizedUid, 'PERMITIDO', 'Acceso autorizado', usuario_id);

      broadcastToWeb('access_event', {
        device_id,
        uid_hex: normalizedUid,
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

    safeInsertLog(device_id, normalizedUid, 'DENEGADO', 'Sin permiso en este horario/dispositivo', usuario_id);

    broadcastToWeb('access_event', {
      device_id,
      uid_hex: normalizedUid,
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
      `SELECT
         REGEXP_REPLACE(UPPER(c.uid_hex), '[^0-9A-F]', '', 'g') AS uid_hex,
         c.usuario_id,
         u.nombre,
         u.apellido,
         CASE
           -- Sin políticas para esta combinación usuario/lector: acceso 24/7.
           WHEN NOT rule_state.has_policy THEN JSON_BUILD_ARRAY(
             JSON_BUILD_OBJECT(
               'hora_inicio', '00:00:00',
               'hora_fin', '23:59:59',
               'dias_semana', ARRAY[1,2,3,4,5,6,7],
               'fecha_limite', TO_CHAR(c.expira_en AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') || 'Z'
             )
           )
           -- Con política configurada: solo enviar reglas activas y vigentes.
           ELSE COALESCE(rule_state.active_rules, '[]'::json)
         END AS reglas
       FROM credenciales c
       JOIN usuarios u
         ON u.id = c.usuario_id
        AND u.estado = 'ACTIVO'
       CROSS JOIN LATERAL (
         SELECT
           EXISTS (
             SELECT 1
             FROM permisos configured
             WHERE configured.usuario_id = c.usuario_id
               AND configured.dispositivo_id = $1
           ) AS has_policy,
           (
             SELECT JSON_AGG(
               JSON_BUILD_OBJECT(
                 'hora_inicio', TO_CHAR(p.hora_inicio, 'HH24:MI:SS'),
                 'hora_fin', TO_CHAR(p.hora_fin, 'HH24:MI:SS'),
                 'dias_semana', p.dias_semana,
                 'fecha_limite', TO_CHAR(p.fecha_limite AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') || 'Z'
               )
               ORDER BY p.hora_inicio, p.hora_fin
             )
             FROM permisos p
             WHERE p.usuario_id = c.usuario_id
               AND p.dispositivo_id = $1
               AND p.activo = TRUE
               AND p.fecha_limite >= CURRENT_TIMESTAMP
           ) AS active_rules
       ) AS rule_state
       WHERE c.estado = 'ACTIVA'
         AND c.expira_en >= CURRENT_TIMESTAMP
         -- Si sí hay política, pero todas están pausadas/vencidas, no cachear.
         AND (
           NOT rule_state.has_policy
           OR COALESCE(JSON_ARRAY_LENGTH(rule_state.active_rules), 0) > 0
         )
       ORDER BY c.uid_hex`,
      [deviceId]
    );

    const rows = result.rows;
    const syncVersion = Date.now();
    const serverTimeEpoch = Math.floor(Date.now() / 1000);
    const hashSha256 = createHash('sha256').update(JSON.stringify(rows)).digest('hex');

    res.json({
      dispositivo_id: deviceId,
      sincronizado_en: new Date().toISOString(),
      server_time_epoch: serverTimeEpoch,
      zona_horaria: 'America/Lima',
      sync_version: syncVersion,
      hash_sha256: hashSha256,
      total_credenciales: rows.length,
      credenciales_autorizadas: rows,
    });
  } catch (err: any) {
    // Registrar los campos de diagnóstico de PostgreSQL para aislar errores
    // de esquema/datos sin exponer detalles internos al ESP32.
    console.error('[ACCESS] Error en sincronización offline:', {
      message: err?.message,
      code: err?.code,
      detail: err?.detail,
      hint: err?.hint,
      position: err?.position,
    });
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
    const uidHex = String(ev.uid_hex || ev.uid || 'UNKNOWN').trim().toUpperCase();
    const evento = ev.evento || (ev.permitido ? 'OFFLINE_PERMITIDO' : 'OFFLINE_DENEGADO');
    const razon = ev.razon || 'Validado en caché local NVS';
    const ts = ev.timestamp ? new Date(ev.timestamp) : new Date();

    let usuarioId: string | null = null;
    let nombre: string | null = null;
    let apellido: string | null = null;

    try {
      const credential = await pool.query(
        `SELECT c.usuario_id, u.nombre, u.apellido
         FROM credenciales c
         JOIN usuarios u ON u.id = c.usuario_id
         WHERE UPPER(c.uid_hex) = UPPER($1)
         LIMIT 1`,
        [uidHex]
      );
      if (credential.rows.length > 0) {
        usuarioId = credential.rows[0].usuario_id;
        nombre = credential.rows[0].nombre;
        apellido = credential.rows[0].apellido;
      }
    } catch (lookupErr: any) {
      console.warn('[ACCESS] No se pudo resolver el titular del evento offline:', lookupErr.message);
    }

    safeInsertLog(device_id, uidHex, evento, razon, usuarioId, ts);
    insertados++;

    broadcastToWeb('access_event', {
      device_id,
      uid_hex: uidHex,
      usuario_id: usuarioId,
      nombre,
      apellido,
      evento,
      razon,
      timestamp: ts,
      origen: 'OFFLINE_HTTP_BATCH'
    });
  }

  res.json({ ok: true, mensaje: 'Lote offline procesado', procesados: insertados });
});

export default router;
