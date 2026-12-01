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

En instalaciones existentes, respalda la base de datos y ejecuta una vez
`database/migrations/20261130_door_names_unique_pairing.sql` antes de desplegar esta versión.
La migración agrega el nombre visible de cada puerta y una restricción única para
los códigos temporales de vinculación.

## Autenticación

Casi todas las rutas (excepto `/api/v1/access/*` y `/api/v1/auth/login`) piden
un JWT:

```
Authorization: Bearer <token>
```

El token se obtiene en `POST /api/v1/auth/login` y solo funciona para
usuarios creados con contraseña (rol `ADMIN` u `OPERADOR`). El primer admin se
crea con `npm run create-admin` (ver arriba); desde el Dashboard, un `ADMIN`
puede crear operadores adicionales en `POST /api/v1/users`.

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
