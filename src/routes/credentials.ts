import { Router, Request, Response } from 'express';
import pool from '../config/db';
import { requireAuth } from '../middleware/auth';
import { registrarAuditoria } from '../utils/audit';
import { broadcastToWeb, notifyDeviceSync, broadcastToAllDevices } from '../websocket/server';

const router = Router();

router.use(requireAuth);

// GET /api/v1/credentials?usuario_id=...
router.get('/', async (req: Request, res: Response) => {
  const { usuario_id } = req.query;
  try {
    const params: any[] = [];
    let where = '';
    if (usuario_id) {
      params.push(usuario_id);
      where = 'WHERE c.usuario_id = $1';
    }
    const result = await pool.query(
      `SELECT c.id, c.uid_hex, c.tipo, c.estado, c.emitida_en, c.expira_en,
              u.id AS usuario_id, u.nombre, u.apellido, u.correo
       FROM credenciales c
       JOIN usuarios u ON u.id = c.usuario_id
       ${where}
       ORDER BY c.emitida_en DESC`,
      params
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[CREDENTIALS] Error al listar:', err);
    res.status(500).json({ error: 'Error al listar credenciales' });
  }
});

// POST /api/v1/credentials
router.post('/', async (req: Request, res: Response) => {
  const { uid_hex, usuario_id, expira_en, tipo } = req.body ?? {};
  const rawUid = typeof uid_hex === 'string' ? uid_hex.trim().toUpperCase() : '';
  const normalizedUid = rawUid.replace(/[\s:-]/g, '');

  if (!normalizedUid || !usuario_id || !expira_en) {
    res.status(400).json({ error: 'uid_hex, usuario_id y expira_en son obligatorios' });
    return;
  }
  if (!/^(?:[0-9A-F]{2}){4,10}$/.test(normalizedUid)) {
    res.status(400).json({ error: 'El UID debe contener entre 4 y 10 bytes hexadecimales (puedes usar : o - como separador)' });
    return;
  }

  try {
    const duplicate = await pool.query(
      `SELECT id FROM credenciales
       WHERE REGEXP_REPLACE(UPPER(uid_hex), '[^0-9A-F]', '', 'g') = $1
       LIMIT 1`,
      [normalizedUid]
    );
    if (duplicate.rows.length > 0) {
      res.status(409).json({ error: 'Esa tarjeta (UID) ya está registrada' });
      return;
    }

    const result = await pool.query(
      `INSERT INTO credenciales (uid_hex, usuario_id, expira_en, tipo)
       VALUES ($1, $2, $3, COALESCE($4, 'RFID_13.56MHZ'))
       RETURNING id, uid_hex, tipo, estado, usuario_id, emitida_en, expira_en`,
      [normalizedUid, usuario_id, expira_en, tipo]
    );

    if (req.usuario) {
      await registrarAuditoria({
        adminId: req.usuario.id,
        accion: 'VINCULAR_CREDENCIAL',
        payload: { uid_hex: normalizedUid, usuario_id },
        ip: req.ip,
      });
    }

    broadcastToWeb('sync_credentials', { accion: 'VINCULAR_CREDENCIAL', uid_hex: normalizedUid });

    // Si la persona no tiene ninguna política de horario, su tarjeta es 24/7
    // en todos los lectores. Si ya tiene políticas, sincronizar los lectores
    // asociados a esas políticas (incluidos los pausados, para limpiar cachés).
    try {
      const devRes = await pool.query(
        `SELECT DISTINCT dispositivo_id FROM permisos WHERE usuario_id = $1`,
        [usuario_id]
      );

      if (devRes.rows.length === 0) {
        broadcastToAllDevices('CARD_LINKED', {
          uid_hex: normalizedUid,
          usuario_id
        });
      } else {
        devRes.rows.forEach((r) => {
          notifyDeviceSync(r.dispositivo_id, {
            action: 'CARD_LINKED',
            uid_hex: normalizedUid,
            usuario_id
          });
        });
      }
    } catch (syncErr) {
      console.warn('[CREDENTIALS] No se pudo notificar la sincronización RFID:', syncErr);
    }

    res.status(201).json(result.rows[0]);
  } catch (err: any) {
    if (err.code === '23505') {
      res.status(409).json({ error: 'Esa tarjeta (UID) ya está registrada' });
      return;
    }
    console.error('[CREDENTIALS] Error al crear:', err);
    res.status(500).json({ error: 'Error al vincular credencial' });
  }
});

// PATCH /api/v1/credentials/:id/revoke
router.patch('/:id/revoke', async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `UPDATE credenciales SET estado = 'REVOCADA' WHERE id = $1 RETURNING id, uid_hex`,
      [req.params.id]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Credencial no encontrada' });
      return;
    }

    if (req.usuario) {
      await registrarAuditoria({
        adminId: req.usuario.id,
        accion: 'REVOCAR_CREDENCIAL',
        payload: { credencial_id: req.params.id, uid_hex: result.rows[0].uid_hex },
        ip: req.ip,
      });
    }

    broadcastToWeb('sync_credentials', { accion: 'REVOCAR_CREDENCIAL', credencial_id: req.params.id });

    // Notificación en tiempo real por WebSocket a todos los dispositivos para invalidar en NVS
    broadcastToAllDevices('CARD_REVOKED', {
      uid_hex: result.rows[0].uid_hex,
      credencial_id: req.params.id
    });

    res.json({ ok: true, mensaje: 'Credencial revocada' });
  } catch (err) {
    res.status(500).json({ error: 'Error al revocar credencial' });
  }
});

// PATCH /api/v1/credentials/:id/reactivate
router.patch('/:id/reactivate', async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `UPDATE credenciales SET estado = 'ACTIVA' WHERE id = $1 RETURNING id`,
      [req.params.id]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Credencial no encontrada' });
      return;
    }

    if (req.usuario) {
      await registrarAuditoria({
        adminId: req.usuario.id,
        accion: 'REACTIVAR_CREDENCIAL',
        payload: { credencial_id: req.params.id },
        ip: req.ip,
      });
    }

    broadcastToWeb('sync_credentials', { accion: 'REACTIVAR_CREDENCIAL', credencial_id: req.params.id });
    res.json({ ok: true, mensaje: 'Credencial reactivada' });
  } catch (err) {
    res.status(500).json({ error: 'Error al reactivar credencial' });
  }
});

// DELETE /api/v1/credentials/:id
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const result = await pool.query(`DELETE FROM credenciales WHERE id = $1 RETURNING uid_hex`, [req.params.id]);
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Credencial no encontrada' });
      return;
    }

    if (req.usuario) {
      await registrarAuditoria({
        adminId: req.usuario.id,
        accion: 'ELIMINAR_CREDENCIAL',
        payload: { uid_hex: result.rows[0].uid_hex },
        ip: req.ip,
      });
    }

    broadcastToWeb('sync_credentials', { accion: 'ELIMINAR_CREDENCIAL', uid_hex: result.rows[0].uid_hex });
    broadcastToAllDevices('CARD_REVOKED', { uid_hex: result.rows[0].uid_hex });
    res.json({ ok: true, mensaje: 'Credencial eliminada' });
  } catch (err) {
    res.status(500).json({ error: 'Error al eliminar credencial' });
  }
});

export default router;
