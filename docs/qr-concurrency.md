# SEC-12: contrato de emisión concurrente y recuperación

Implementado y probado localmente el 2026-12-05 en `fix/sec-12-qr-concurrency`. Pendiente de revisión, integración de dependencias y validación en CI Linux; no desplegado. [Plan](qr-concurrency-plan.md), [evidencia](evidence/sec12-2026-12-05.md), [issue #71](https://github.com/TilcAI/tilcai-infrastructure/issues/71).

## Referencia y respuestas

La clave es `(tenant autenticado, reference)` dentro de la DB del entorno. Las mayúsculas y espacios de la referencia conservan su significado. Se valida el pedido antes de compararlo; no se entrega un QR de otro pedido ante un cambio de parámetros.

La huella SHA-256 usa una representación JSON con orden fijo y versión 1: importe en centavos enteros seguros, BOB, descripción tras trim, TTL relativo, `single_use`, `modify_amount` y proveedor explícito o automático. Se guardan los defaults originales por separado del payload: omitir un parámetro no equivale a copiar un valor explícito diferente. No entran al hash la hora actual, imagen ni IDs aleatorios.

| Situación | HTTP / código | Acción del consumidor |
| --- | --- | --- |
| Primera emisión completada | 201, cobro con imagen | Conservar ID y referencia |
| Replay equivalente completado | 201, mismo ID/QR; estado actual persistido | Continuar con ese cobro |
| Misma referencia, distinto pedido | 409 `REFERENCE_CONFLICT` | Corregir la integración; no sustituir el pedido existente |
| Operación en curso | 409 `QR_ISSUANCE_IN_PROGRESS`, `error.operation_id`, `Retry-After: 2` | Repetir el mismo pedido y referencia |
| Resultado incierto | 409 `QR_ISSUANCE_UNCERTAIN`, ID de operación | Conciliar; no emitir otro QR para eludir el bloqueo |
| Referencia histórica sin huella verificable | 409 `LEGACY_REFERENCE`, `error.collection_id` del tenant | Consultar `GET /v1/qr/:id` |
| Fallo local de DB | 503 `STORAGE_ERROR` | Conservar la referencia; investigar el estado persistido |
| Todos los proveedores fallaron con certeza de no emisión | 502 `ALL_PROVIDERS_FAILED`, resultado persistido | El replay conserva el fallo y no vuelve a emitir |
| Sin proveedor habilitado para ese pedido | 503 `NO_PROVIDER`, resultado persistido | Investigar configuración; el replay no crea un intento nuevo |
| Entrada inválida | 400 `INVALID_INPUT` | Corregir datos antes de emitir |
| Monitor falla después del commit | 201 con cobro persistido; diagnóstico local fijo | Usar el cobro; no suponer que el evento llegó |

Las rutas de desarrollo comparten la reserva; el campo `provider` mantiene su rechazo en mainnet. `operation_id` no es una credencial ni una nueva clave de idempotencia: no hay endpoint público de consulta/resolución de operaciones en esta entrega. El CLI muestra la clasificación y los IDs disponibles.

Sin `reference`, cada llamada sigue siendo un pedido nuevo. Un reintento HTTP sin referencia puede emitir otro QR; las integraciones que necesitan deduplicación deben enviar una referencia estable desde el primer intento. Los estados internos de emisión no se añaden a los estados públicos de cobro.

## Persistencia y efectos externos

`qr_issuance_requests` conserva defaults, payload, huella, plan de proveedores, cursor, versión y resultado. `qr_issuance_attempts` conserva cada intento realmente reclamado, referencia enviada al banco y, cuando se conoce, ID bancario. Las omisiones de proveedores sin configuración quedan en los intentos resumidos del pedido.

1. `reserve` compara o crea bajo `BEGIN IMMEDIATE`.
2. Una transición condicional por estado/versión reclama un intento `IN_FLIGHT` y reserva su correlación numérica antes del envío. HTTP se realiza después de confirmar la transacción SQLite.
3. Solo un fallo explícitamente clasificado por el adaptador como `not-issued` permite avanzar al próximo proveedor. La clase `ProviderError` usa `unknown` por defecto.
4. Generación exitosa inserta el cobro y marca solicitud/intento como `SUCCEEDED` en una transacción. Un error revierte ambas escrituras; no se convierte en una avería del proveedor.
5. Si aún se puede escribir tras ese fallo, se conserva el ID bancario conocido en un intento `UNKNOWN`. Si la DB no puede escribir, permanece la reserva `IN_FLIGHT` previa al HTTP.
6. El evento se intenta después del commit. Su fallo no deshace el cobro ni dispara fallback.

Baneco y ATC distinguen fallos del login previo a la generación. Un rechazo, timeout, desconexión, 4xx/5xx o respuesta inválida del endpoint de generación conserva incertidumbre. No se ha certificado que sus errores de negocio no produzcan efectos; por eso tampoco habilitan fallback. Generación no repite internamente el POST por 401/403. Las consultas de estado mantienen su renovación de autenticación.

No se guardan mensajes bancarios crudos en los errores de emisión: se exponen clase, proveedor, duración y mensajes fijos. Esto no certifica la sanitización de todos los módulos o todas las consultas; SEC-15 conserva su alcance.

## Caídas y conciliación manual

| Punto de caída | Estado que conserva la DB | Recuperación permitida |
| --- | --- | --- |
| Antes de reservar | Sin operación | Repetir con la misma referencia |
| Reserva creada pero intento no reclamado | `RESERVED` | Un proceso puede reclamar por CAS y continuar el plan guardado |
| Intento reclamado, antes/durante/después del HTTP sin commit local | `IN_FLIGHT` o `UNKNOWN` | Conciliación; nunca liberar por antigüedad |
| Éxito bancario y fallo al insertar cobro | `UNKNOWN` con ID bancario si pudo guardarse; en otro caso `IN_FLIGHT` | Buscar evidencia bancaria, sin fallback |
| Commit del cobro y pérdida de respuesta HTTP | `SUCCEEDED` | Replay devuelve el mismo cobro |
| Commit del cobro y fallo/pérdida de evento | `SUCCEEDED` | Consultar el cobro; no hay outbox transaccional |

Tras cinco minutos, un `IN_FLIGHT` se explica por HTTP como `QR_ISSUANCE_UNCERTAIN`. **No es una liberación, cambio de propietario ni una prueba de caída**: el propietario original puede recibir una respuesta tardía y completarla. No hay reenvío automático de un intento reclamado.

Para investigar, identificar primero la DB del entorno, SHA de todos los procesos y operación del tenant. Detener nuevas emisiones de ese pedido durante la conciliación; no cambiar su referencia para saltarse el control. Consultas de solo lectura:

```sql
SELECT id, tenant_id, reference, state, version, cursor, collection_id, failure_code, created_at, updated_at
FROM qr_issuance_requests WHERE id = :operation_id;

SELECT id, position, provider, provider_reference, provider_ref, state, error_kind, started_at, finished_at
FROM qr_issuance_attempts WHERE request_id = :operation_id ORDER BY position;

SELECT id, state, updated_at FROM qr_issuance_requests
WHERE state = 'UNKNOWN' OR (state = 'IN_FLIGHT' AND datetime(updated_at) < datetime('now', '-5 minutes'));

-- Las siguientes consultas deben devolver cero filas.
SELECT r.id FROM qr_issuance_requests r LEFT JOIN qr_collections c ON c.id = r.collection_id
WHERE r.state = 'SUCCEEDED' AND (c.id IS NULL OR c.tenant_id != r.tenant_id OR c.reference IS NOT r.reference);

SELECT tenant_id, reference, COUNT(*) FROM qr_issuance_requests
WHERE reference IS NOT NULL GROUP BY tenant_id, reference HAVING COUNT(*) > 1;

SELECT id FROM qr_collections
WHERE status = 'PAID' AND (reconciliation != 'COVERED' OR paid_amount_cents IS NULL OR paid_amount_cents < amount_cents);
```

Contrastar el ID bancario contra consultas/extractos del banco y registrar el resultado fuera de logs públicos. La interfaz actual consulta por ID del QR, no ofrece una recuperación certificada por referencia de cliente. Si falta `qrId` de Baneco, la correlación guardada sirve para investigar con el banco, pero no demuestra ausencia de emisión.

Esta entrega no incluye resolución financiera ni mutaciones administrativas para convertir un intento incierto en reenviable. Una recuperación que cambie la reserva exige un procedimiento específico con evidencia y revisión; no borrar filas, cambiar su estado con SQL improvisado ni reutilizar una correlación. Mientras falte prueba suficiente, conservar el bloqueo. La retención de estas reservas debe coordinarse con SEC-15 sin borrar evidencia necesaria.

## Estados de cobro y pagos

SEC-06 sigue siendo la autoridad para cobertura y ledger. `settle` y `cancel` recargan dentro de la transacción; las escrituras financieras condicionan ID, `version` y estado `PENDING`. Solo una escritura confirmada incrementa la versión. Si falla el guard, se revierte el ledger junto al resumen; una nueva consulta puede recalcular desde el estado persistido. No se compara únicamente la versión tomada antes del HTTP, porque eso descartaría pagos observados en una respuesta concurrente.

`PAID/CANCELLED/EXPIRED/ERROR` no se reabren ni se reemplazan por otra respuesta tardía. Un trigger refuerza la inmutabilidad del estado terminal en SQLite. `checked_at` es monotónico y no reclama autoridad financiera; `updated_at` tampoco retrocede. La versión es interna y no cambia el JSON público de colección.

Si cancelación y pago compiten, se conserva el cierre ya confirmado en la DB. El orden local no acredita qué ocurrió primero en el banco. Los pagos/discrepancias posteriores al cierre mantienen la conciliación manual de SEC-06; no generan otra entrega. No se implementó consumo de recibos de SEC-07 ni se amplió ningún permiso de vault.

## Migración y topología

Migración **17**, aditiva: versión de colección, trigger terminal, solicitudes e intentos e índices. Crea operaciones `LEGACY` para referencias previas, sin fabricar su huella o TTL original. El cobro anterior sigue consultable por ID. Las referencias también se contrastan contra cobros guardados por un escritor anterior, pero esto no hace compatible una flota mixta.

En esta rama SEC-06 usa 12; se reservó 17 para evitar los 12–15 de la PR #76 y el 16 que SEC-06 necesitaría si entra después. **Los ordinales siguen sujetos a coordinación antes de integrar.** No modificar migraciones que ya estén desplegadas. Si alguien aplicó una variante local anterior de 17, conservar esa DB y preparar una actualización explícita: el ejecutor por ID no reaplica SQL editado.

Antes de activar una versión: identificar el archivo activo por entorno, detener todos los escritores de versiones anteriores, usar un respaldo consistente con WAL y restauración comprobada, validar en una copia y aplicar la base final acordada. Arrancar API/worker con la misma versión. No se efectuó esta operación sobre una DB real durante la tarea.

Las garantías entre procesos requieren compartir el mismo archivo SQLite en una topología soportada. Copias independientes por réplica no coordinan reservas; #33 conserva esa investigación. No se añade Redis ni se promete bloqueo entre hosts mediante un Map.

Rollback: volver al binario previo restablece la emisión anterior al registro, y no respeta estas reservas. No borrar tablas, ledger o historial para hacerlo arrancar. Preferir corrección hacia adelante o un plan de restauración revisado que concilie cualquier efecto externo ocurrido después del respaldo.
