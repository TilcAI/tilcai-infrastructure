# Conciliación del importe bancario en cobros QR (SEC-06 · R06)

> **Estado al 2026-12-05 UTC: implementado y probado localmente (revalidado sobre `main` con SEC-16 y SEC-04); SEC-06 sigue pendiente de cierre.**
> SEC-16 ya está integrada (#77). Faltan la aprobación de las políticas de producto/finanzas,
> la revisión de @SaulChoque y @OmarQV, la validación de los bancos en sandbox y la sincronización con Notion dev_docs. No hubo pagos ni consultas a bancos reales ni despliegues.
> La evidencia local no acredita una mitigación desplegada. [Comandos, resultados y límites](evidence/sec06-2026-12-02.md), con la revalidación del 2026-12-05.

## Qué fallaba

Con `PAID` del banco, `QrCollectionService.refresh` completaba lo que faltaba:

| Respuesta del banco | Antes | Ahora |
| --- | --- | --- |
| `PAID` sin `payment` | importe = el pedido, hora = reloj del servidor, `PAID` | `PENDING`, conciliación `UNVERIFIED`, sin importe ni hora |
| `payment` sin importe, o con importe inválido (`1.239`, `0`) | importe = el pedido | el pago no se cuenta |
| importe menor que el pedido | `PAID` | `PENDING` + `PARTIAL` (no se entrega) |
| varios abonos (Baneco, QR multiuso) | solo el último | todos, sumados exactamente |
| el mismo pago dos veces (sondeo + webhook) | n/a | se cuenta una vez, por su referencia bancaria |

Además `toCents` truncaba en silencio (`"1.239"` → `1.23`); ahora rechaza más de dos decimales significativos.
Se admiten ceros finales (`"1.2300"` representa exactamente 123 centavos), sin redondear ni usar multiplicación decimal de flotantes.

## Modelo

El estado del banco y la conciliación monetaria son campos distintos de la colección:

- `bank_status`: lo último que dijo el banco, sin tocar.
- `reconciliation.state`: `NONE`, `PARTIAL`, `COVERED`, `UNVERIFIED` o `LEGACY`, con `expected`, `received`, `remaining`, `surplus` y `note`.
- `status`: **`PAID` solo cuando la conciliación es `COVERED`** (los pagos contados alcanzan el pedido). Es el único estado sobre el que un consumidor puede entregar.

Cada pago se guarda una vez por `(collection_id, bank_reference)` en `qr_collection_payments`.
`SqliteCollectionRepository.settle` recarga el cobro bajo `BEGIN IMMEDIATE`, registra pagos y conflictos, suma el ledger
y guarda importe, conciliación y estado **en una misma transacción**. Si falla la escritura, se revierte todo.
Las respuestas concurrentes se aplican al estado persistido, no a la copia previa a la consulta bancaria.
Una respuesta atrasada o un fallo de red no puede reabrir un cobro cerrado ni repetir su evento de transición a `PAID`.

Un cambio de importe para una referencia ya registrada, incluso a un importe nulo o inválido, marca `conflicted = 1` de forma persistente, conserva el importe original
y bloquea la entrega incluso si el siguiente sondeo omite ese pago o el proceso reinicia. Los metadatos de un duplicado o de un pago
en conflicto no sustituyen los del último pago nuevo registrado. Una cancelación confirmada también recarga el cobro antes de guardar:
si otro proceso ya lo cerró, conserva ese cierre.

| Situación | `status` | `reconciliation` | Entrega |
| --- | --- | --- | --- |
| Sin pagos | `PENDING` | `NONE` | no |
| Suma < pedido | `PENDING` (al vencer, `EXPIRED`) | `PARTIAL` | no |
| Suma ≥ pedido, banco `PENDING`/`PAID` | `PAID` | `COVERED` (excedente en `surplus`, evento de advertencia) | sí |
| Banco dice `PAID` y no hay pago contable | `PENDING` (al vencer, `EXPIRED`) | `UNVERIFIED` | no |
| Un pago ya contado llega con otro importe | `PENDING` (al vencer, `EXPIRED`) | `UNVERIFIED` persistente | no |
| Banco `CANCELLED`/`ERROR`/`EXPIRED` junto a pagos que cubren | el del banco | `UNVERIFIED` | no |
| Colecciones `PAID` anteriores a SEC-06 | `ERROR` con `bank_status = PAID` | `LEGACY` | no; revisión manual |

Un pago es contable si trae **referencia bancaria no vacía y normalizada** (identidad) e **importe positivo en centavos enteros seguros**.
Los adaptadores normalizan la referencia y convierten los importes con `toCents`. Una referencia vacía, centavos fraccionarios,
NaN, infinito o un valor fuera del rango entero seguro no entran al ledger. La suma tampoco puede redondearse:
si rebasa el rango seguro, la transacción falla y no autoriza entrega.
La hora no se completa: si el banco no la envía, `paid_at` queda en `null`, incluso con cobertura completa.

`reconciliation.received` representa el total registrado, no un extracto bancario ni una garantía de firmeza.
Cuando no hay pagos contables muestra `0.00`, mientras `payment` sigue siendo `null` y el motivo queda en la conciliación.
Los pagos inutilizables no se suman: con abonos conocidos insuficientes queda `PARTIAL` con una nota;
si no hay ninguno y el banco informa `PAID`, queda `UNVERIFIED`. Si los pagos válidos cubren por sí solos el pedido,
puede haber `COVERED` con una nota sobre detalles adicionales descartados; un conflicto persistente siempre bloquea.

## Decisiones que requieren aprobación (producto / finanzas)

1. **Excedente:** una suma mayor que el pedido entrega, informa `surplus` y emite el evento `qr.collection_paid` con severidad `warning`; la devolución es manual.
2. **Pago parcial:** no entrega. Si el QR vence sin completarse, cierra como `EXPIRED` con `reconciliation = PARTIAL`; el dinero parcial queda en el banco y se devuelve o completa fuera de TilcAI.
3. **`UNVERIFIED`:** bloquea la entrega. Los conflictos de importe persisten y requieren revisión contra el extracto;
   la falta de detalle puede resolverse si una consulta posterior aporta referencias e importes válidos suficientes.
4. **`modify_amount`:** el QR se concilia contra el importe pedido; quien paga menos queda `PARTIAL`.
5. **`LEGACY`:** se retira la autorización implícita de los `PAID` antiguos: pasan a `ERROR/LEGACY`, se archivan sus campos de pago
   en `qr_collection_legacy_payments` y se limpian los campos que ahora representan pagos contados. No se crean abonos a partir del importe anterior.
6. **QR abierto/multiuso:** la API exige siempre un importe objetivo positivo. `modify_amount` permite modificar el abono,
   pero no el objetivo; `single_use = false` acumula pagos para ese único objetivo. Un QR sin objetivo monetario no está soportado.
7. **Pagos tardíos:** los estados terminales no se reabren automáticamente. Los abonos o discrepancias que el banco registre
   después del cierre requieren conciliación bancaria manual; no producen una nueva entrega ni una devolución automática.

Estas son políticas implementadas para desarrollo y pruebas, no un registro de aprobación financiera. Antes de activar el cambio,
los responsables deben registrar su decisión sobre excedentes, parciales, históricos y tardíos, y la compatibilidad de los consumidores.

Cualquier otra política (tolerancia de centavos, entrega parcial) es un cambio explícito de `reconcile` en `domain.ts`.

## Compatibilidad

- JSON **aditivo**: se añaden `bank_status` y `reconciliation`; `status`, `payment` y el resto conservan nombre y forma.
- Cambia el significado de `PAID`: antes era «el banco dijo pagado», ahora «los pagos contados cubren el pedido». Quien ya trataba `PAID` como pago completo queda más seguro; quien dependía de `PAID` con pago parcial deja de recibirlo.
- Migración **12** (ledger, archivo histórico y tres columnas de `qr_collections`), posterior a la 11 de `origin/main = d19383a`,
  revalidado mediante `git fetch origin main`. **El ordinal sigue pendiente de coordinación** con otras ramas; no se ha acordado su integración.
  Esta es la primera versión no publicada de la migración: si se aplicó antes una variante de desarrollo de la 12, conservar su DB
  y revisarla expresamente; el ejecutor por ID no vuelve a aplicar SQL modificado. No ejecutar esta versión sobre esa DB sin un plan de actualización.
- La API mantiene los nombres y tipos de campos anteriores y añade datos de conciliación, pero **la compatibilidad de comportamiento cambia**:
  los históricos dejan de responder `PAID`; un parcial o un pago incompleto tampoco lo produce. Actualizar consumidores de `status`,
  `payment` y eventos, incluidos los que validan JSON con esquemas estrictos que pueden rechazar campos aditivos.
- `ProviderStatus.payment` pasó a `payments[]`. Solo lo consumen los tres proveedores y el servicio.

## Runbook

```sql
-- Cobros con dinero que no cubre o no se pudo verificar (revisar contra el extracto del banco)
SELECT id, provider, status, bank_status, reconciliation, reconciliation_note, amount_cents, paid_amount_cents, updated_at
FROM qr_collections WHERE reconciliation IN ('PARTIAL', 'UNVERIFIED', 'LEGACY') ORDER BY updated_at DESC;

-- Los pagos contados de un cobro
SELECT bank_reference, amount_cents, paid_at, conflicted FROM qr_collection_payments WHERE collection_id = :id;

-- Evidencia anterior a SEC-06, sin convertirla en dinero verificado
SELECT c.id, c.provider, c.bank_status, l.amount_cents AS old_reported_cents, l.paid_at, l.bank_reference
FROM qr_collections c JOIN qr_collection_legacy_payments l ON l.collection_id = c.id
WHERE c.reconciliation = 'LEGACY';

-- Invariante para TODOS los cobros, incluidos históricos: debe devolver cero filas
SELECT id FROM qr_collections
WHERE status = 'PAID' AND (reconciliation != 'COVERED' OR paid_amount_cents IS NULL OR paid_amount_cents < amount_cents);

-- Estado de la migración y referencias cuestionadas
SELECT id, applied_at FROM schema_migrations ORDER BY id;
SELECT collection_id, bank_reference FROM qr_collection_payments WHERE conflicted = 1;
```

Alerta recomendada: eventos `qr.collection_closed` y `qr.collection_paid` con severidad `warning`.
`ERROR/LEGACY` requiere revisar todos los cobros archivados, incluso los que tenían una referencia bancaria:
esa referencia no prueba que el importe o la hora anterior procedieran del banco.

Antes de migrar: verificar versión/configuración y que el ordinal no colisiona, identificar la DB de cada entorno,
hacer una copia consistente con WAL mediante el procedimiento de respaldo y verificar que puede restaurarse.
La migración se ejecuta en una transacción y su fallo no deja columnas ni versión aplicadas parcialmente (regresión sintética incluida).
Después: ejecutar la consulta de invariantes, revisar el archivo histórico y comprobar consumidores antes de habilitar efectos.
No borrar el ledger, resetear `schema_migrations`, quitar `conflicted` ni forzar `PAID` para desbloquear una entrega.
No hay endpoint de resolución financiera automática en este cambio. Un rollback exige revisión y un respaldo verificado;
volver al binario anterior restablecería la interpretación insegura de `PAID`.

## Pruebas

`test/unit/qrcollect.test.ts` cubre los escenarios anteriores y añade conflictos persistentes, referencias vacías,
centavos no enteros/seguros, worker/webhook concurrentes, respuesta de cancelación atrasada, rollback de pago y resumen,
aislamiento de tenants/proveedores, pagos tardíos, cierre y reapertura de SQLite, recuperación de migración y hora ausente con cobertura.
La suite completa local pasa **346/346** (359/359 tras integrar `main` con SEC-16 y SEC-04, ver la evidencia), con typecheck y lint correctos; las 5 verificaciones TTL offline también pasan.
Los 5 casos Python pasan sobre los mismos blobs HEAD exportados a Linux, evitando los CRLF del checkout Windows.
Son resultados del entorno local preexistente, **no de una instalación limpia**: `npm ci --ignore-scripts --no-audit --no-fund`
falló con `E401` al descargar Core privado. Ver [evidencia y comandos](evidence/sec06-2026-12-02.md).

## Riesgo residual y límites

- SEC-12 conserva este ledger y las transacciones, añade revisiones/CAS y protege estados terminales. La emisión se reserva antes del banco; [contrato y recuperación](qr-concurrency.md). Desarrollo local dependiente de SEC-06, aún sin integración aprobada ni SEC-07; las garantías de consumo de recibos siguen pendientes de esa coordinación.

- **Los mapeos de los bancos salen de su documentación, no de una respuesta real** (como ya decía `qr-providers.md`). Falta validar con un QR multiuso en sandbox,
  sobre todo si `payment.transactionId` de Baneco es único por pago (se usa como identidad). Si repitiera el del QR, varios abonos se contarían como uno: falla hacia el lado seguro (`PARTIAL`), no entrega de más.
- Un pago ATC o Baneco **sin referencia bancaria no se cuenta** y deja el cobro en `UNVERIFIED`: seguro, pero requiere revisión manual.
- Lo que llegue **después** de `PAID` o `EXPIRED` no se concilia (el worker solo consulta cobros `PENDING`). Un QR multiuso sigue siendo pagable en el banco hasta su vencimiento: para pedidos conviene `single_use`.
- Los eventos se emiten después del commit y no forman parte de un outbox transaccional del ledger: una caída entre ambos puede perder
  la notificación. El estado persistido sigue siendo consultable; un consumidor debe deduplicar su propia entrega por ID de cobro.
- La separación de entorno usa las DB seleccionadas por `activeConfig`; `mainnet` exige una DB distinta y prohíbe el mock.
  Las filas QR no añaden un nuevo campo de entorno. No se deben compartir DB, credenciales ni namespace de referencias entre sandbox y banco real.
- No une QR → vault ni activa desembolsos: sigue siendo decisión del consumidor, ahora con `reconciliation` como evidencia.
- Dependencia HARD [SEC-16](https://github.com/TilcAI/tilcai-infrastructure/issues/75): integrada en `main` (PR #77, 2026-12-04). Su alcance
  (runtime, lockfile, imágenes y Actions) no toca `qrcollect` ni las migraciones; esta rama se integró con ese `main` sin conflictos.
  La instalación limpia con el Core publicado sigue sin probarse aquí: requiere el token de GitHub Packages, que esta sesión no tiene.
- Revisión de @SaulChoque y @OmarQV, aprobación de políticas y PR: **pendientes**; no se ha publicado ni cerrado la issue.
- Notion `dev_docs`: **pendiente**. No hay MCP de Notion conectado; se encontró el plugin pero está sin instalar/conectar.
  Una vez disponible, verificar el destino TilcAI/tilcai-infrastructure y actualizar la página existente antes de crear otra.
