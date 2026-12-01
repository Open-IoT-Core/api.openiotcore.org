# Cómo organizamos el trabajo de OpenIoTCore

Este documento reúne la planificación que usamos para desarrollar OpenIoTCore, el sistema de control de acceso con ESP32, lector RFID, API y panel web.

La idea fue dividir el trabajo en cuatro sprints de dos semanas. Para estimar usamos Planning Poker con la secuencia de Fibonacci. En total quedaron **88 puntos de historia** repartidos entre los cuatro sprints.

## Sprints

| Sprint | Enfoque | Objetivo | Puntos | Estado |
|---|---|---|---:|---|
| 1 | Arquitectura y persistencia | Dejar lista la estructura de la API, PostgreSQL y el almacenamiento local del ESP32. | 21 | Completado |
| 2 | Firmware y autenticación Edge | Hacer que el ESP32 lea tarjetas, pueda decidir sin Internet y sincronice los eventos cuando vuelva la conexión. | 26 | Completado |
| 3 | Panel, seguridad y auditoría | Tener el panel administrativo, el inicio de sesión y el historial de accesos. | 21 | Completado |
| 4 | Machine Learning y pruebas | Integrar la predicción de latencia, probar el sistema bajo carga y preparar el despliegue. | 20 | Completado |
| **Total** | | | **88** | |

### Sprint 1 — Fundamentos de arquitectura y persistencia

La primera parte se centró en preparar la base del proyecto: modelo relacional en PostgreSQL 16, políticas RLS, estructura de la API en TypeScript y almacenamiento local en la memoria flash del ESP32 mediante LittleFS.

### Sprint 2 — Firmware resiliente y autenticación Edge

En este sprint trabajamos con el ESP32 y el RC522. El objetivo fue leer tarjetas, validar accesos localmente cuando no haya Wi-Fi, guardar eventos pendientes y sincronizarlos después. También se trabajó el circuito de relés, LEDs y buzzer.

### Sprint 3 — Panel administrativo, seguridad y auditoría

Aquí se desarrolló la parte que utiliza el personal de seguridad: inicio de sesión con JWT, administración de puertas y tarjetas, consulta de estados y revisión de los eventos de acceso.

### Sprint 4 — Machine Learning y pruebas de integración

La última etapa se enfocó en el modelo Random Forest Regressor para estimar la latencia, las pruebas E2E y de estrés, y el empaquetado de los servicios con Docker.

## Cómo movemos las tareas en el tablero

| Columna | Cuándo usarla |
|---|---|
| Product Backlog | Ideas, requisitos y tareas que todavía necesitan revisión o prioridad. |
| To Do | Trabajo elegido para el sprint, listo para empezar. |
| In Progress | Tareas que alguien está trabajando en este momento. |
| In Review / Testing | Cambios pendientes de revisión, pruebas o validación. |
| Done | Trabajo que cumple la definición de terminado. |

## Tareas del tablero

Las tareas están cargadas como issues para poder seguir cada una por separado:

### Sprint 1 — 21 puntos
- [TASK-001 — Preparar la base de datos y las reglas de acceso](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/1) · 5 pts
- [TASK-002 — Ordenar la API con arquitectura hexagonal](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/2) · 8 pts
- [TASK-003 — Guardar credenciales y eventos en la memoria del ESP32](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/3) · 8 pts

### Sprint 2 — 26 puntos
- [TASK-004 — Leer tarjetas RFID y validar el acceso desde el ESP32](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/4) · 8 pts
- [TASK-005 — Enviar al servidor los eventos guardados sin conexión](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/5) · 8 pts
- [TASK-006 — Integrar los relés, LEDs y buzzer sin afectar al ESP32](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/6) · 10 pts

### Sprint 3 — 21 puntos
- [TASK-007 — Permitir el acceso al panel con usuario y contraseña](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/7) · 5 pts
- [TASK-008 — Crear el panel para administrar puertas y tarjetas](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/8) · 8 pts
- [TASK-009 — Consultar y exportar el historial de accesos](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/9) · 8 pts

### Sprint 4 — 20 puntos
- [TASK-010 — Predecir la latencia de autenticación con Random Forest](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/10) · 8 pts
- [TASK-011 — Probar el sistema con carga, cortes de red y escenarios de seguridad](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/11) · 7 pts
- [TASK-012 — Preparar los servicios para desplegarlos con Docker](https://github.com/Open-IoT-Core/api.openiotcore.org/issues/13) · 5 pts

## Definition of Done

Para considerar una tarea terminada, debe cumplir estos puntos:

- [ ] Las pruebas unitarias alcanzan una cobertura superior al 80%.
- [ ] El Pull Request fue revisado y aprobado por al menos otra persona del equipo.
- [ ] No quedan vulnerabilidades críticas reportadas por los análisis estáticos.
- [ ] La documentación técnica y los endpoints de Swagger/OpenAPI están actualizados.
- [ ] La funcionalidad se comprobó con un ESP32 real, incluyendo una prueba de pérdida de conexión.

## Estimación y responsables

Los puntos indicados en cada tarea son estimaciones hechas con Planning Poker y Fibonacci. Los responsables del backlog están escritos por rol (Backend Developer, Firmware Engineer, QA Engineer, etc.); no se asignó una cuenta de GitHub porque el JSON original no incluye nombres de usuario.

## Tareas

Los issues de este repositorio guardan el detalle de cada tarea: descripción, sprint, prioridad, puntos y criterios de aceptación. Se conserva el identificador TASK-xxx para poder relacionarlos con la planificación original.
