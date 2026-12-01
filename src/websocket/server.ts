import { Server as HttpServer } from 'http';
import { randomUUID } from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import jwt from 'jsonwebtoken';
import pool from '../config/db';
import { UserPayload } from '../types';

export interface DeviceClient {
  deviceId: string;
  ws: WebSocket;
  connectedAt: Date;
}

export interface WebClient {
  userId: string;
  ws: WebSocket;
  connectedAt: Date;
}

interface PendingDeviceSync {
  needsFullResync: boolean;
  deltas: any[];
  disconnectedAt: Date;
}

const deviceClients = new Map<string, DeviceClient>();
const webClients = new Set<WebClient>();
const pendingSyncMap = new Map<string, PendingDeviceSync>();

export function initWebSocketServer(server: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws: WebSocket, req) => {
    const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
    const clientType = url.searchParams.get('type'); // 'device' | 'web'
    const token = url.searchParams.get('token');
    const deviceId = url.searchParams.get('deviceId');

    // 1. Clientes Web (Paneles de control)
    if (clientType === 'web') {
      if (!token) {
        ws.close(4001, 'Token de autenticación requerido');
        return;
      }
      try {
        const secret = process.env.JWT_SECRET || 'secret';
        const user = jwt.verify(token, secret) as UserPayload;
        const client: WebClient = { userId: user.id, ws, connectedAt: new Date() };
        webClients.add(client);

        ws.send(JSON.stringify({ event: 'connected', type: 'web', userId: user.id }));

        ws.on('message', (data) => {
          try {
            const msg = JSON.parse(data.toString());
            if (msg.action === 'ping') {
              ws.send(JSON.stringify({ event: 'pong' }));
            }
          } catch (e) {}
        });

        ws.on('close', () => {
          webClients.delete(client);
        });
      } catch (err) {
        ws.close(4002, 'Token inválido o expirado');
      }
      return;
    }

    // 2. Dispositivos IoT (Cerraduras ESP32)
    if (clientType === 'device') {
      if (!deviceId) {
        ws.close(4003, 'deviceId es requerido');
        return;
      }

      const client: DeviceClient = { deviceId, ws, connectedAt: new Date() };
      deviceClients.set(deviceId, client);

      ws.send(JSON.stringify({
        event: 'connected',
        type: 'device',
        deviceId,
        server_time: new Date().toISOString(),
        server_time_epoch: Math.floor(Date.now() / 1000)
      }));

      // Comprobar si hubo cambios pendientes mientras estuvo desconectado
      const pending = pendingSyncMap.get(deviceId);
      if (pending) {
        const tiempoOfflineMs = Date.now() - pending.disconnectedAt.getTime();
        // Si estuvo desconectado más de 1 hora o tiene muchos cambios acumulados, forzar resincronización completa
        if (pending.needsFullResync || tiempoOfflineMs > 3600000 || pending.deltas.length > 8) {
          console.log(`[WS-SYNC] Dispositivo ${deviceId} reconectado tras ${Math.round(tiempoOfflineMs / 1000)}s. Solicitando Full Sync.`);
          ws.send(JSON.stringify({
            event: 'force_full_sync',
            reason: 'OFFLINE_GAP_DETECTED',
            sync_endpoint: `/api/v1/access/offline-sync?device_id=${encodeURIComponent(deviceId)}`,
            timestamp: new Date().toISOString()
          }));
        } else if (pending.deltas.length > 0) {
          console.log(`[WS-SYNC] Enviando ${pending.deltas.length} deltas acumulados a ${deviceId}.`);
          for (const delta of pending.deltas) {
            ws.send(JSON.stringify({
              event: 'sync_delta',
              ...delta,
              timestamp: new Date().toISOString()
            }));
          }
        }
        pendingSyncMap.delete(deviceId);
      }

      // Notificar al Dashboard que la cerradura está en línea
      broadcastToWeb('device_status', { deviceId, status: 'ONLINE', timestamp: new Date() });

      ws.on('message', async (data) => {
        try {
          const msg = JSON.parse(data.toString());

          // Heartbeat del dispositivo
          if (msg.event === 'heartbeat') {
            ws.send(JSON.stringify({ event: 'heartbeat_ack', timestamp: new Date() }));
            return;
          }

          // Escaneo de tarjeta en tiempo real (enrolamiento o paso)
          if (msg.event === 'card_scanned') {
            broadcastToWeb('card_scanned', { deviceId, ...msg.data });
            return;
          }

          // Lote persistente de eventos. El ACK solo se envía después del COMMIT.
          if (msg.event === 'offline_events_batch' && Array.isArray(msg.events)) {
            const eventIds = await procesarLoteEventosOffline(deviceId, msg.events);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                event: 'offline_events_ack',
                processed: eventIds.length,
                event_ids: eventIds,
                timestamp: new Date().toISOString()
              }));
            }
            return;
          }

          // Compatibilidad con firmware anterior: registra el evento individual que
          // antes se enviaba como access_event y que el backend no estaba persistiendo.
          if (msg.event === 'access_event' && msg.data) {
            const data = msg.data;
            const legacyEvent = String(data.evento || '').toUpperCase();
            const mappedEvent = legacyEvent === 'ACCESO_PERMITIDO'
              ? 'PERMITIDO'
              : legacyEvent === 'ACCESO_DENEGADO'
                ? 'DENEGADO'
                : legacyEvent;
            const eventIds = await procesarLoteEventosOffline(deviceId, [{
              event_id: data.event_id || 'legacy-' + randomUUID(),
              uid_hex: data.uid_hex,
              evento: mappedEvent,
              razon: data.razon || 'Validado en caché local NVS',
              timestamp_epoch: Math.floor(Date.now() / 1000)
            }]);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                event: 'offline_events_ack',
                processed: eventIds.length,
                event_ids: eventIds,
                timestamp: new Date().toISOString()
              }));
            }
            return;
          }

          // Solicitud explícita de comprobación de sincronización
          if (msg.event === 'sync_check') {
            ws.send(JSON.stringify({
              event: 'sync_check_ack',
              sync_endpoint: `/api/v1/access/offline-sync?device_id=${encodeURIComponent(deviceId)}`,
              timestamp: new Date().toISOString()
            }));
            return;
          }
        } catch (e) {
          console.warn('[WS-DEVICE] Error parseando mensaje de dispositivo:', e);
        }
      });

      ws.on('close', () => {
        deviceClients.delete(deviceId);
        // Registrar hora de desconexión para evaluar reconciliación al volver
        if (!pendingSyncMap.has(deviceId)) {
          pendingSyncMap.set(deviceId, {
            needsFullResync: false,
            deltas: [],
            disconnectedAt: new Date()
          });
        }
        broadcastToWeb('device_status', { deviceId, status: 'OFFLINE', timestamp: new Date() });
      });
      return;
    }

    ws.close(4000, 'Tipo de cliente no especificado (?type=web|device)');
  });

  console.log('[WEBSOCKET] Servidor WebSocket activo en /ws');
  return wss;
}

/**
 * Procesa un lote de eventos que ocurrieron offline mientras la cerradura no tenía red
 */
async function procesarLoteEventosOffline(deviceId: string, events: any[]): Promise<string[]> {
  if (!events || events.length === 0) return [];
  if (events.length > 64) throw new Error('El lote supera el máximo de 64 eventos.');

  const client = await pool.connect();
  const acceptedEventIds: string[] = [];
  const webEvents: any[] = [];

  try {
    await client.query('BEGIN');

    for (const ev of events) {
      const eventId = String(ev.event_id || ('legacy-' + randomUUID())).trim();
      if (!eventId || eventId.length > 80) {
        throw new Error('Identificador de evento inválido.');
      }

      // Este recibo vuelve idempotente el envío: si se pierde el ACK, el retry
      // reconoce el evento ya guardado y no duplica su fila en logs_acceso.
      const receipt = await client.query(
        \`INSERT INTO offline_event_receipts (event_id, dispositivo_id)
         VALUES ($1, $2)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id\`,
        [eventId, deviceId]
      );

      if (receipt.rowCount === 0) {
        acceptedEventIds.push(eventId);
        continue;
      }

      const uidHex = String(ev.uid_hex || ev.uid || 'UNKNOWN').trim().toUpperCase();
      const rawEvent = String(ev.evento || (ev.permitido ? 'OFFLINE_PERMITIDO' : 'OFFLINE_DENEGADO')).toUpperCase();
      const eventMap: Record<string, string> = {
        'ACCESO_PERMITIDO': 'PERMITIDO',
        'ACCESO_DENEGADO': 'DENEGADO',
      };
      const evento = eventMap[rawEvent] || rawEvent;

      if (!['PERMITIDO', 'DENEGADO', 'OFFLINE_PERMITIDO', 'OFFLINE_DENEGADO'].includes(evento)) {
        throw new Error('Tipo de evento no permitido: ' + evento);
      }

      const razon = String(ev.razon || 'Validado en memoria segura NVS').slice(0, 100);
      let timestamp = new Date();
      const epoch = Number(ev.timestamp_epoch || 0);
      if (Number.isFinite(epoch) && epoch > 1700000000) {
        timestamp = new Date(epoch * 1000);
      } else if (typeof ev.timestamp === 'string') {
        const parsedTimestamp = new Date(ev.timestamp);
        if (!Number.isNaN(parsedTimestamp.getTime())) timestamp = parsedTimestamp;
      }

      let usuarioId: string | null = null;
      let nombre: string | null = null;
      let apellido: string | null = null;

      const credential = await client.query(
        \`SELECT c.usuario_id, u.nombre, u.apellido
         FROM credenciales c
         JOIN usuarios u ON u.id = c.usuario_id
         WHERE UPPER(c.uid_hex) = UPPER($1)
         LIMIT 1\`,
        [uidHex]
      );

      if (credential.rows.length > 0) {
        usuarioId = credential.rows[0].usuario_id;
        nombre = credential.rows[0].nombre;
        apellido = credential.rows[0].apellido;
      }

      await client.query(
        \`INSERT INTO logs_acceso (dispositivo_id, uid_leido, usuario_id, evento, razon, timestamp)
         VALUES ($1, $2, $3, $4, $5, $6)\`,
        [deviceId, uidHex, usuarioId, evento, razon, timestamp]
      );

      acceptedEventIds.push(eventId);
      webEvents.push({
        device_id: deviceId,
        event_id: eventId,
        uid_hex: uidHex,
        usuario_id: usuarioId,
        nombre,
        apellido,
        evento,
        razon,
        timestamp,
        origen: 'OFFLINE_BATCH'
      });
    }

    await client.query('COMMIT');

    // El panel recibe los eventos solo después de que sus logs quedaron confirmados.
    for (const event of webEvents) {
      broadcastToWeb('access_event', event);
    }

    console.log(\`[OFFLINE-SYNC] Confirmados \${acceptedEventIds.length} eventos de \${deviceId}\`);
    return acceptedEventIds;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (rollbackErr) {
      console.error('[OFFLINE-SYNC] Error al revertir lote:', rollbackErr);
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Emite un evento a todos los clientes web (dashboards) conectados
 */
export function broadcastToWeb(event: string, payload: any): void {
  const data = JSON.stringify({ event, payload });
  webClients.forEach((client) => {
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(data);
    }
  });
}

/**
 * Envía un comando o delta en tiempo real a una cerradura específica
 */
export function sendToDevice(deviceId: string, command: any): boolean {
  const client = deviceClients.get(deviceId);
  if (client && client.ws.readyState === WebSocket.OPEN) {
    client.ws.send(JSON.stringify(command));
    return true;
  }
  return false;
}

/**
 * Notifica a un dispositivo IoT una actualización de regla o credencial (delta en tiempo real)
 * Si el dispositivo está desconectado, encola el cambio o marca necesidad de full sync
 */
export function notifyDeviceSync(deviceId: string, delta: any): boolean {
  const client = deviceClients.get(deviceId);

  if (client && client.ws.readyState === WebSocket.OPEN) {
    client.ws.send(JSON.stringify({
      event: 'sync_delta',
      action: delta.action || 'UPDATE',
      data: delta,
      timestamp: new Date().toISOString()
    }));
    return true;
  }

  // Si está offline, guardar en la cola de sincronización pendiente
  const pending = pendingSyncMap.get(deviceId) || {
    needsFullResync: false,
    deltas: [],
    disconnectedAt: new Date()
  };

  pending.deltas.push(delta);
  if (pending.deltas.length > 8) {
    pending.needsFullResync = true;
  }
  pendingSyncMap.set(deviceId, pending);
  return false;
}

/**
 * Notifica un delta a todos los dispositivos IoT conectados
 */
export function broadcastToAllDevices(action: string, data: any): void {
  const payload = JSON.stringify({
    event: 'sync_delta',
    action,
    data,
    timestamp: new Date().toISOString()
  });

  deviceClients.forEach((client) => {
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(payload);
    }
  });
}

/**
 * Consulta si una cerradura está conectada por WebSocket
 */
export function isDeviceConnected(deviceId: string): boolean {
  const client = deviceClients.get(deviceId);
  return !!client && client.ws.readyState === WebSocket.OPEN;
}
