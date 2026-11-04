import { Server as HttpServer } from 'http';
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
        server_time: new Date().toISOString()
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

          // Lote de eventos de acceso acumulados offline
          if (msg.event === 'offline_events_batch' && Array.isArray(msg.events)) {
            await procesarLoteEventosOffline(deviceId, msg.events);
            ws.send(JSON.stringify({
              event: 'offline_events_ack',
              processed: msg.events.length,
              timestamp: new Date().toISOString()
            }));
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
async function procesarLoteEventosOffline(deviceId: string, events: any[]): Promise<void> {
  if (!events || events.length === 0) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const ev of events) {
      const uidHex = ev.uid_hex || ev.uid || 'UNKNOWN';
      const evento = ev.evento || (ev.permitido ? 'OFFLINE_PERMITIDO' : 'OFFLINE_DENEGADO');
      const razon = ev.razon || 'Validado en memoria segura NVS';
      const ts = ev.timestamp ? new Date(ev.timestamp) : new Date();

      await client.query(
        `INSERT INTO logs_acceso (dispositivo_id, uid_leido, evento, razon, timestamp)
         VALUES ($1, $2, $3, $4, $5)`,
        [deviceId, uidHex, evento, razon, ts]
      );

      // Notificar a clientes web en tiempo real
      broadcastToWeb('access_event', {
        device_id: deviceId,
        uid_hex: uidHex,
        evento,
        razon,
        timestamp: ts,
        origen: 'OFFLINE_BATCH'
      });
    }
    await client.query('COMMIT');
    console.log(`[OFFLINE-SYNC] Se procesaron ${events.length} registros offline de ${deviceId}`);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[OFFLINE-SYNC] Error guardando lote offline:', err);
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
