# OpenIoTCore API

API del Sistema de Control de Acceso Físico Inteligente. Pensada para vivir en
`https://api.openiotcore.org`.

La planificación de sprints, puntos, tareas y Definition of Done está en [`docs/planificacion-scrum.md`](docs/planificacion-scrum.md).

## Puesta en marcha (local, con Docker)

```bash
cp .env.example .env        # configura JWT_SECRET y DEEPSEEK_API_KEY, entre otros
docker compose up -d        # levanta PostgreSQL + la API
npm install                 # solo si vas a correr scripts fuera del contenedor
npm run create-admin -- admin@openiotcore.org "unaClaveSegura123" Ada Lovelace
```

Sin Docker: crea la base de datos, corre `database/schema.sql`, configura
`.env` con tus credenciales de PostgreSQL y luego `npm install && npm start`.

En instalaciones existentes, respalda la base de datos y ejecuta las migraciones pendientes antes de desplegar:

- `database/migrations/20261130_door_names_unique_pairing.sql`: agrega el nombre visible de cada puerta y una restricción única para los códigos temporales de vinculación.
- `database/migrations/20261201_offline_event_receipts.sql`: crea los recibos idempotentes que permiten confirmar lotes de eventos del ESP32 sin duplicar registros cuando se reintenta un envío.
- `database/migrations/20261201_permission_overnight_windows.sql`: permite horarios que cruzan medianoche (por ejemplo, 22:00 a 06:00).

Ejecuta cada migración pendiente una sola vez, por ejemplo:

```bash
psql -d control_acceso_db -f database/migrations/20261201_offline_event_receipts.sql
psql -d control_acceso_db -f database/migrations/20261201_permission_overnight_windows.sql
```

## Comportamiento de tarjetas sin horario

Una credencial y su usuario deben estar activos y la tarjeta no debe haber
vencido. Si no existe ninguna política para la combinación de esa persona y
esa cerradura, el acceso se permite las 24 horas, todos los días. Cuando sí
existe una política para esa cerradura, se respetan sus días, horas, fecha
límite y estado: una política pausada, vencida o fuera de horario no autoriza
el acceso. El mismo comportamiento se aplica tanto a la validación online
como a la caché offline del ESP32.

## Reglas horarias de acceso

Las reglas se evalúan en la zona horaria `America/Lima`. La validación comprueba el día ISO (1 lunes a 7 domingo), hora de inicio y fin y fecha de vencimiento. Si la hora final es menor que la inicial, la ventana cruza medianoche y los minutos después de las 00:00 pertenecen al día en que la ventana comenzó. Para instalaciones existentes, ejecuta `database/migrations/20261201_permission_overnight_windows.sql`.

El ESP32 guarda en NVS las reglas completas por UID, no un permiso booleano permanente. Sin hora sincronizada o sin una regla vigente no concede acceso offline. Al cambiar, pausar o eliminar permisos, el dispositivo descarga nuevamente el paquete completo para evitar conservar reglas antiguas.

## Auditoría offline del ESP32

Cuando una tarjeta está autorizada en la caché NVS, el firmware acciona la cerradura localmente y después encola el evento sin esperar a la API. La cola admite hasta 32 eventos y se conserva en NVS incluso si el ESP32 se reinicia o pierde alimentación. El dispositivo envía los lotes por WebSocket y solo elimina los eventos cuando recibe `offline_events_ack` con todos sus `event_id`, enviado por el backend después del `COMMIT` en PostgreSQL. Si se pierde el ACK, reintenta el mismo lote; `offline_event_receipts` evita duplicados.

El backend resuelve el titular desde el UID de `credenciales`, registra el evento y sincroniza la hora del ESP32 usando el reloj del servidor al conectar. Para activar este flujo en instalaciones existentes, ejecuta primero la migración `20261201_offline_event_receipts.sql` y después despliega el backend y vuelve a cargar `firmware/cerradura_inteligente.ino` en el ESP32.

## Autenticación

Casi todas las rutas (excepto `/api/v1/access/*` y `/api/v1/auth/login`) piden
un JWT:

```
Authorization: Bearer <token>
```

El token se obtiene en `POST /api/v1/auth/login`. En una instalación sin
administradores, la primera cuenta activa con contraseña se convierte en
`ADMIN` automáticamente, incluso si ya estaba registrada como `USUARIO`;
basta con volver a iniciar sesión. Esta promoción solo ocurre si todavía no
existe ningún administrador y no puede solicitarse enviando un rol desde el
navegador. Los registros públicos posteriores se crean siempre como `USUARIO`.

Como alternativa para preparar el primer administrador manualmente, usa
`npm run create-admin -- correo clave nombre apellido`. Desde el Dashboard,
un `ADMIN` puede crear personas adicionales en `POST /api/v1/users`.

## Endpoints

| Método | Ruta | Auth | Descripción |
|---|---|---|---|
| POST | `/api/v1/access/announce-pairing` | Ninguna (nodo ESP32) | Registra identidad estable y código temporal único de la puerta (1 hora) |
| GET | `/api/v1/access/check-pairing/:id` | Ninguna (nodo ESP32) | Consulta si la puerta ya fue vinculada |
| POST | `/api/v1/access/validate` | Ninguna (nodo ESP32) | Valida una tarjeta y registra el log |
| POST | `/api/v1/auth/login` | Ninguna | Login de operador/admin, devuelve JWT |
| GET/POST | `/api/v1/users` | JWT | Listar / crear usuarios |
| GET/PUT/DELETE | `/api/v1/users/:id` | JWT | Ver / editar / desactivar usuario |
| GET/POST | `/api/v1/credentials` | JWT | Listar / vincular tarjetas RFID |
| PATCH | `/api/v1/credentials/:id/revoke` | JWT | Revocar una tarjeta |
| PATCH | `/api/v1/credentials/:id/reactivate` | JWT | Reactivar una tarjeta |
| DELETE | `/api/v1/credentials/:id` | JWT | Eliminar una tarjeta |
| GET/POST | `/api/v1/devices` | JWT | Listar / registrar nodos ESP32 |
| POST | `/api/v1/devices/claim-by-code` | JWT | Reclamar una puerta con código temporal y asignarle un nombre |
| PUT | `/api/v1/devices/:id` | JWT (ADMIN) | Editar un nodo |
| POST | `/api/v1/devices/:id/rotate-key` | JWT (ADMIN) | Generar nueva clave del nodo |
| DELETE | `/api/v1/devices/:id` | JWT (ADMIN) | Eliminar un nodo |
| GET/POST | `/api/v1/permissions` | JWT | Listar / crear reglas de horario |
| PUT/PATCH/DELETE | `/api/v1/permissions/:id` | JWT | Editar / pausar / eliminar un permiso |
| GET | `/api/v1/logs` | JWT | Auditoría forense con filtros |
| GET | `/api/v1/logs/export` | JWT | Exporta los mismos filtros a CSV |
| GET | `/api/v1/dashboard/summary` | JWT | Métricas del panel principal |
| POST | `/api/v1/assistant/chat` | JWT | Consulta con IA sobre las cerraduras propias y su actividad |

## Asistente IA

El panel incluye un asistente basado en DeepSeek. Configura `DEEPSEEK_API_KEY` en el `.env` del backend (y opcionalmente `DEEPSEEK_MODEL`, por defecto `deepseek-flash`). La clave nunca se expone al navegador. En Docker Compose, las variables del `.env` se pasan al contenedor del backend.

`POST /api/v1/assistant/chat` recibe `{ "message": "¿En qué horario hay más entradas?", "history": [] }` y requiere JWT. El asistente analiza estadísticas de los últimos 90 días y responde en lenguaje natural. Por seguridad, todas las consultas se filtran en SQL por `dispositivos_cerradura.propietario_id = usuario autenticado`: no incluye cerraduras compartidas mediante permisos ni dispositivos de otros propietarios. El modelo no genera ni ejecuta SQL y esta función no controla las cerraduras. Para responder preguntas como quién tuvo más accesos, se envían a DeepSeek nombres de usuarios, nombres/ubicaciones de cerraduras propias y estadísticas de accesos del periodo. Se omiten UID RFID, MAC e IP.

Filtros disponibles en `/api/v1/logs` (y `/export`): `desde`, `hasta`
(timestamps ISO), `evento`, `dispositivo_id`, `uid`, `pagina`, `limite`.

## Pendiente / próximos pasos sugeridos

- Servir esta API detrás de HTTPS real (Let's Encrypt / Nginx o el proxy de
  tu proveedor) antes de que el ESP32 dependa de ella en producción.
- Reemplazar `client.setInsecure()` en el firmware por `setCACert()` una vez
  el certificado esté activo.
- Autenticar las peticiones de `/access/validate` con la clave secreta del
  dispositivo (ya se genera en `POST /api/v1/devices`, falta verificarla en
  el middleware de esa ruta).
