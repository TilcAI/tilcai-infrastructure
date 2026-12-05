# Plan de SEC-12: emisión y transiciones concurrentes de QR

> Implementado y validado localmente el 2026-12-05 UTC. Pendiente de revisión e integración; no desplegado y sin PR de SEC-12.
> Issue: [#71 / SEC-12 / R07](https://github.com/TilcAI/tilcai-infrastructure/issues/71). Responsable: @JHAMILCALI. Revisores: @SaulChoque y @OmarQV.

## Estado de ejecución

Rama `fix/sec-12-qr-concurrency`, basada en el `main` actualizado `995d2b2` y conservando los commits de SEC-06 como dependencia local explícita. No es una rama independiente de SEC-06. SEC-07 todavía no está integrada y su prueba de recibo consumido permanece pendiente.

- `34fb726`: reserva durable, canonicalización, conflictos y migración.
- `0070814`: emisión coordinada, clasificación de incertidumbre, adaptadores y respuestas HTTP/CLI.
- `647ca06`: transiciones versionadas y regresiones entre procesos/reinicio.
- Verificación: **377/377** pruebas completas, **58/58** específicas de QR, lint y typecheck correctos; 5 pruebas TTL y 5 de despliegue offline correctas. Tres regresiones fallaron con el servicio anterior y pasaron con el actual.
- Instalación limpia pendiente: `verify:clean` se detuvo antes de instalar porque falta `NODE_AUTH_TOKEN`; Node local 24.22.3 frente al 24.23.0 de CI. No se ha acreditado una instalación con Core publicado.
- [Contrato y runbook implementados](qr-concurrency.md), [evidencia y límites](evidence/sec12-2026-12-05.md). Notion dev_docs pendiente por ausencia de MCP disponible.

Las secciones siguientes conservan el diseño y la estimación del plan; los cambios de contrato y decisiones implementadas se concretan en el runbook.

## Base comprobada al elaborar el plan y dependencias

- HEAD local: `517c81ea37068bb0c17846df4dedbf44fd3e5152`, rama `fix/sec-06-bank-amount-reconciliation`.
- `main` consultado en GitHub: `995d2b2282cbcc8f0f0107efac7210054786b225`.
- [SEC-06 #65](https://github.com/TilcAI/tilcai-infrastructure/issues/65) sigue abierta, con [PR #79](https://github.com/TilcAI/tilcai-infrastructure/pull/79) abierta. [SEC-07 #66](https://github.com/TilcAI/tilcai-infrastructure/issues/66) también sigue abierta.
- `create` consulta primero la referencia y emite antes de insertar; el mismo `try/catch` incluye generación, almacenamiento y evento. Continúan siendo objetivos de SEC-12.
- En esta rama, SEC-06 ya recarga el cobro bajo `BEGIN IMMEDIATE` en `settle` y `cancel`. Un cierre persistido se conserva y el ledger se actualiza atómicamente. Esta protección aún no debe atribuirse a `main`.
- La referencia es opcional y su unicidad actual es por `(tenant_id, reference)`. El entorno se separa mediante la DB seleccionada; no se deben compartir archivos entre entornos.
- Node local: `v24.22.3`. Verificación ejecutada para elaborar el plan: `./node_modules/.bin/tsx.cmd --test --test-reporter=spec test/unit/qrcollect.test.ts`: **40 pruebas, 40 correctas, 0 fallos**. No se ejecutaron nuevas pruebas de SEC-12 ni una PoC de la carrera de creación.

Antes de integrar y cerrar SEC-12, las dependencias HARD deben estar cerradas o debe existir un acuerdo documentado de integración. La rama nueva conserva SEC-06 para desarrollar sin perder su ledger; esto no representa una aprobación de esa dependencia. No se abrió ni modificó una PR para SEC-12.

La [PR #76](https://github.com/TilcAI/tilcai-infrastructure/pull/76) también cambia migraciones y permisos de vault. Revisar su versión final junto con SEC-07, sin asumir que sustituye esa issue.

## Resultado buscado y límites

Para una referencia de un tenant, una sola operación obtiene permiso para emitir. Repetir el mismo pedido devuelve el cobro existente; cambiar sus parámetros produce conflicto antes de llamar al banco. Una operación de resultado incierto conserva su reserva y bloquea una nueva emisión.

La coordinación local no prueba que el banco soporte idempotencia ni permite garantizar una ejecución externa exactamente una vez después de una caída o un timeout. La estrategia propuesta prioriza bloquear y conciliar cuando no pueda descartarse una emisión previa.

La garantía entre procesos requiere el mismo archivo SQLite y una topología soportada. No cubre réplicas con copias independientes de la DB; la investigación #33 mantiene su alcance.

## 1. Contrato de idempotencia y API

Validar y normalizar la entrada antes de consultar o reservar:

- Clave de negocio: tenant autenticado y `reference`, dentro del entorno de su DB. Conservar la semántica de mayúsculas y caracteres existente.
- Huella SHA-256 de una representación canónica versionada: importe en centavos enteros seguros, moneda BOB, descripción normalizada, TTL relativo, `single_use`, `modify_amount` y selección explícita de proveedor o modo automático.
- Resolver parámetros omitidos con los defaults guardados en la primera reserva al comparar reintentos. No incluir hora actual, vencimiento recalculado, imagen ni identificadores aleatorios en la huella.
- Sin `reference`, cada llamada conserva la semántica de pedido nuevo y recibe una operación interna propia. Documentar que no hay deduplicación entre reintentos HTTP sin referencia.

Contrato propuesto, conservando la forma del JSON de cobro exitoso:

| Situación | Respuesta | Efecto externo |
| --- | --- | --- |
| Primera emisión completada | 201 con el cobro | Una emisión coordinada |
| Misma referencia y mismos parámetros, ya completada | 201 con el mismo ID y QR | Ninguna emisión adicional |
| Referencia usada con otros parámetros | 409 `REFERENCE_CONFLICT` | Ninguna llamada de emisión |
| Otra petición ya está emitiendo | 409 `QR_ISSUANCE_IN_PROGRESS`, `Retry-After` e ID de operación | Reintentar consulta con la misma referencia |
| Resultado de emisión incierto | 409 `QR_ISSUANCE_UNCERTAIN` e ID de operación | Conciliación; no reemitir |
| Fallo local de almacenamiento | 5xx normalizado | No iniciar fallback |
| Fallo del monitor después del commit | 201 con el cobro persistido; diagnóstico local normalizado | No repetir emisión ni prometer entrega del evento |
| Referencia histórica sin hash verificable | 409 `LEGACY_REFERENCE` con ID del cobro del tenant | Consultar por ID; no reemitir |
| Proveedores agotados con certeza de no emisión | Error 502 persistido | El replay devuelve ese resultado; no vuelve a emitir |

No añadir estados internos de emisión al enum público `PENDING/PAID/CANCELLED/EXPIRED/ERROR`. Revisar rutas normales, rutas de desarrollo, CLI y consumidores que tratan cualquier 409/5xx como permiso para crear otro pedido.

## 2. Reserva durable antes de emitir

Añadir una tabla de operaciones de emisión, por ejemplo `qr_issuance_requests`, y una tabla de intentos por proveedor. Propuesta mínima:

- ID de operación, tenant, referencia opcional, versión de canonicalización, hash y parámetros normalizados necesarios.
- Estado `RESERVED`, `IN_FLIGHT`, `SUCCEEDED`, `FAILED_SAFE`, `UNKNOWN` o `LEGACY`.
- ID de cobro cuando exista, proveedor e identificadores de correlación de cada intento, resultado sanitizado, marcas de tiempo y versión para CAS.
- Índice único por tenant/referencia cuando esta exista. Reservar también la referencia enviada al proveedor antes del envío, respetando el límite numérico de ATC y evitando colisiones locales por proveedor.

Flujo:

1. Transacción corta: crear la reserva o comparar la ya existente. Una petición pierde la carrera sin llamar al banco.
2. Reclamar el intento con una actualización condicional por estado y versión; solo quien obtiene la transición a `IN_FLIGHT` puede enviar.
3. Confirmar la transacción y realizar HTTP fuera del bloqueo SQLite.
4. Al recibir éxito, insertar el cobro y completar la operación en una misma transacción, comprobando su identidad y versión.
5. Emitir el evento después del commit. Un fallo del monitor no cambia el éxito persistido ni dispara otro proveedor.

Una caída posterior a `IN_FLIGHT` nunca autoriza por sí sola a otro proceso a reenviar. No utilizar un TTL o un lock en memoria como permiso de reemisión. Una reserva aún no reclamada puede recuperarse mediante CAS.

## 3. Separar fallos y recuperar incertidumbre

Separar los bloques de generación, persistencia y eventos. Complementar `ProviderError.kind` con evidencia sobre si la emisión pudo ocurrir:

- Fallo previo al envío de emisión, o rechazo que el contrato bancario garantice sin efecto: puede habilitar el siguiente proveedor dentro de la operación.
- Timeout, desconexión después de iniciar el envío, 5xx o respuesta inválida de generación: resultado incierto salvo evidencia específica del adaptador; guardar `UNKNOWN` y detener fallback.
- Error de DB, unicidad o monitor después de una respuesta exitosa: no es fallo bancario y no habilita fallback.

Revisar también los reintentos de autenticación internos de Baneco y ATC. Distinguir un fallo del login, que no emite, de uno del endpoint de generación. No asumir que un código HTTP aislado garantiza ausencia de efectos.

Guardar los identificadores del intento antes del envío. Usar consultas por referencia de cliente o idempotencia del banco únicamente si están comprobadas. La interfaz actual consulta por `providerRef`; en Baneco puede faltar el `qrId` después de una respuesta perdida. En ese caso dejar el intento bloqueado y ofrecer conciliación manual con el banco, sin inventar una recuperación automática.

Documentar recuperación para caída antes del envío, durante HTTP, después del éxito bancario y después del commit local. No liberar una operación incierta por antigüedad, borrar su reserva ni recomendar una referencia nueva para esquivar el bloqueo.

## 4. Transiciones de cobro y compatibilidad con SEC-06/07

- Conservar la relectura bajo `BEGIN IMMEDIATE` y la actualización conjunta del ledger, conciliación y estado de SEC-06.
- Añadir versión del agregado y actualizaciones condicionales para las transiciones de cobro. Una versión desactualizada exige releer y recalcular; no descartar evidencia monetaria por comparar únicamente la fotografía anterior al HTTP.
- `PAID`, `CANCELLED`, `EXPIRED` y `ERROR` no regresan a `PENDING` ni se reemplazan entre sí mediante respuestas tardías. Conservar la política de pagos tardíos de SEC-06 y su conciliación manual.
- En la carrera pago/cancelación, conservar el cierre ya confirmado en la DB; no presentar ese orden local como prueba del orden de eventos bancarios.
- Mantener `checked_at` monotónico y separado de la autoridad financiera.
- Solo la transición efectivamente confirmada genera el evento correspondiente. El monitor actual no es un outbox: sigue existiendo una ventana de pérdida de notificación entre commit y evento.
- No modificar los requisitos de cobertura, consumo de recibos o permisos de SEC-07. Coordinar esa interfaz antes de considerar completada la integración.

## 5. Migración y datos existentes

Se implementó la migración aditiva **17**: reserva 12–15 para la PR #76 y 16 para SEC-06 si entra después. En esta rama SEC-06 todavía usa 12 y faltan 13–16; el ejecutor admite ese intervalo. Revalidar y coordinar los ordinales en la base final antes de integrar: esto no es un acuerdo con las otras ramas.

- Conservar cobros, importes, ledger, referencias y estados previos. No reemitir QRs durante la migración.
- Crear reservas `LEGACY` para referencias anteriores sin una huella verificable. No reconstruir el TTL original a partir del vencimiento efectivo del banco.
- Si no puede probarse equivalencia de un replay histórico, devolver conflicto explícito con el ID del cobro del tenant; la consulta por ID sigue disponible. Registrar este cambio de compatibilidad.
- Probar DB vacía, actualización desde la base acordada, rollback de una migración fallida y reapertura del archivo.
- Preparar respaldo/restauración y consultas de invariantes sobre una copia sintética. No borrar las reservas para volver al binario anterior; documentar compatibilidad del rollback antes de publicar.

## 6. Matriz de pruebas de aceptación

Crear regresiones deterministas con barreras/promesas controladas, proveedores sintéticos y conteo de llamadas. No depender de sleeps para ordenar la carrera.

| Caso | Resultado verificable |
| --- | --- |
| Dos creaciones simultáneas con misma referencia y payload | Un solo intento de generación; la segunda recibe en curso o el mismo cobro |
| Mismo caso con dos procesos y conexiones al mismo SQLite en disco | Misma garantía; no depende de un Map del proceso |
| Misma referencia con importe, descripción, TTL, flags o proveedor diferentes | 409; contador de emisión no aumenta |
| Importes equivalentes y defaults omitidos/expresos equivalentes | Replay del mismo cobro |
| Misma referencia en tenants distintos y solicitudes sin referencia | Aislamiento y semántica documentada |
| Fallo de inserción después de emitir | Ningún proveedor de fallback llamado; reserva conservada |
| Error del monitor después del commit | Replay recupera el mismo cobro; ninguna emisión adicional |
| Timeout/respuesta inválida de generación | Reserva incierta; reinicio y replay no reemiten |
| Caídas antes y después de reclamar el intento | Solo se recupera automáticamente lo que aún no pudo emitir |
| Rechazo inequívoco o proveedor no configurado | Fallback permitido según evidencia del adaptador |
| Worker/webhook PENDING llega después de PAID o CANCELLED | Cierre y ledger conservados |
| Cancelación/pago en ambos órdenes y conflicto de versión | Sin regresión terminal ni entrega adicional |
| Reinicio, pagos parciales y recibos consumidos por SEC-07 | Evidencia financiera y autoridad preservadas |
| Migración, referencias LEGACY y colisión de ordinal | Datos conservados; incompatibilidad detectada |

Demostrar que las regresiones de creación fallan con la conducta anterior. Mantener las regresiones de SEC-06 que ya pasan. Ejecutar pruebas entre procesos en CI Linux, además del entorno local compatible.

Verificación de implementación: suite QR específica, `npm run lint`, `npm run typecheck`, `npm test`, `git diff --check` y gate offline existente. Verificar instalación limpia con el Core publicado en un checkout aislado autorizado o CI; registrar cualquier bloqueo real sin sustituirlo por un resultado histórico. No se requiere una emisión bancaria real para las regresiones de concurrencia.

## Entregas y estimación

| Tramo | Trabajo | Entregable |
| --- | --- | --- |
| Día 1 | Revalidar base/dependencias; fijar contrato y preparar regresiones de creación | Casos reproducibles y contrato revisable |
| Día 2 | Migración, reserva durable, hash y CAS; integración de create | Una sola operación propietaria de la emisión |
| Día 3 | Clasificación de efectos, recuperación y transiciones | Incertidumbre conservada y terminales protegidos |
| Día 4 | Pruebas entre procesos, regresión, evidencia y runbook | PR revisable con resultados y límites |

Son cuatro días de esfuerzo estimado una vez disponible la base acordada. Coordinación, revisiones, acceso a paquetes y validación de capacidades bancarias pueden ampliar el calendario.

Archivos previstos: `src/modules/qrcollect/{domain,repository,service,routes,http}.ts`, adaptadores de proveedores, `src/db/migrations.ts`, pruebas QR/concurrencia y documentación de API/proveedores/conciliación. Revisar el CLI y la integración del worker según los nuevos contratos. Mantener una PR dedicada a SEC-12.

## Documentación, revisión y cierre

- Actualizar esta propuesta con las decisiones finalmente implementadas, `docs/api-endpoints.md`, `docs/qr-providers.md`, el runbook y evidencia fechada con SHA, runtime, comandos, resultados y límites.
- Actualizar `AGENT_HISTORY.md` por cada prompt, sin secretos y sin modificar entradas anteriores.
- Sincronizar la página existente de Notion `dev_docs` después de verificar el destino TilcAI/tilcai-infrastructure. En esta sesión no hay MCP de Notion disponible; **sincronización pendiente**. Este documento es la copia local de la propuesta.
- Solicitar revisión independiente de @SaulChoque y @OmarQV al presentar la implementación. Este plan no registra una aprobación suya ni un acuerdo de integración ya obtenido.
- Cerrar #71 solo con la matriz satisfecha, dependencias HARD cerradas o integración acordada, compatibilidad y recuperación documentadas, revisión y documentación requeridas completas.
- La evidencia sintética acredita el comportamiento local probado. Una mitigación desplegada requiere evidencia específica de versión, configuración y activación.
