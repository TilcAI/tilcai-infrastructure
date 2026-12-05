# Auditoría financiera y minimización de datos sensibles (SEC-15 · R16)

> **Estado al 2026-12-05 UTC: implementado y probado localmente; pendiente de revisión.** Hay decisiones que toman
> @SaulChoque y @OmarQV (sección «Decisiones abiertas»). Datos sintéticos; ningún banco real, pago ni despliegue intervino. La revisión
> original fue local: no atribuye exposición a una instancia desplegada. Issue [#74](https://github.com/TilcAI/tilcai-infrastructure/issues/74).

## Qué cubre esta rama y qué no

SEC-15 depende de SEC-07 (recibo) y SEC-12. Esta rama parte de `main` y entrega lo que no necesita a esas ramas:

| Pedido de la issue | Estado |
| --- | --- |
| Rechazos 401/403 auditables | Hecho (`auth.denied`) |
| Secretos incrustados en errores, `detail` o payloads no salen a logs ni monitor | Hecho (lista blanca por evento + limpieza de forma) |
| Datos bancarios del pagador: cifrado y retención | Hecho para `qr_collections` |
| Cada desembolso atribuido a credencial | Hecho (ruta de `main`) |
| Cada desembolso atribuido a **recibo** | **Pendiente de SEC-07**: la columna `receipt_id` existe y queda vacía |
| Auditoría del vault tras el PR #76 | Pendiente: los hooks usan la ruta resuelta (`req.routeOptions.url`), no el servicio, pero hay que revalidar tras integrar |
| Tabla `qr_collection_payments` (SEC-06) | Pendiente: aplicar el mismo cifrado cuando #79 se integre |

## Registro de auditoría (`audit_log`, migración 18)

Tabla append-only (triggers rechazan `UPDATE` y `DELETE`) con **cadena de hashes**: cada fila guarda el hash de la anterior, así que una fila
editada o quitada del medio rompe `GET /v1/audit/verify`. **Límite:** no detecta que se corten las últimas filas; hay que copiar `head`
(`seq`, `hash`) a un lugar externo a esta base de datos (por ejemplo, el ticket de cierre mensual) para anclarla.

Cada fila: hora, acción, resultado (`REQUESTED`, `ACCEPTED`, `REJECTED`, `DENIED`, `DONE`), actor, **id** de la credencial (nunca la clave) y su origen (`env`
para `TILCAI_API_KEYS`, `issued`), tenant, ruta, recurso, hash de la `Idempotency-Key`, importe, activo, destino, `receipt_id`, estado HTTP, código de razón,
hash con clave de la dirección de origen y cuántos rechazos iguales se agruparon.

- **Órdenes de desembolso** (`POST /v1/vault/disbursements` y `.../:id/reconcile`): la orden se registra **antes** de ejecutarse y, si no se puede guardar, se
  rechaza con 503 (falla cerrada). El resultado se añade al responder.
- **Rechazos 401/403:** una fila por ventana de 60 s por credencial (o por origen) y ruta; los demás se cuentan en `repeated` de la siguiente. Así una inundación no llena la base.
  Se pierde el conteo de los que quedan en una ventana sin siguiente rechazo.
- **Lectura:** `GET /v1/audit?after=&limit=&action=` y `GET /v1/audit/verify`, **solo operador** (tenant legacy). La comprobación está también dentro del handler, porque el
  mapa de operador por ruta cruda se salta con rutas codificadas (`/v1/%61udit`).

## Datos del pagador (QR)

- `payer_name`, `payer_bank` y `payer_account` se guardan **cifrados** (AES-256-GCM) con `TILCAI_DATA_KEYS` (`<id>:<base64 de 32 bytes>[,<id anterior>:<base64>]`). El contexto
  `tabla.columna:id` va autenticado: un valor copiado a otra fila o columna no abre. **En mainnet la variable es obligatoria**; fuera de mainnet es opcional y se avisa.
- Las filas anteriores en texto claro se leen igual y se cifran en su siguiente guardado. Un valor cifrado sin clave configurada **falla en voz alta**, no se lee como vacío.
- **`bank_reference` queda en claro**: es la clave de conciliación y de idempotencia, no un dato personal; cifrarla de forma no determinista rompería ambas.
- La API devuelve `payer_account` **enmascarada** (`****1234`). `payer_name` y `payer_bank` se siguen devolviendo.
- **Retención:** `QR_PAYER_RETENTION_DAYS` (por defecto 180; 0 la desactiva). Pasado ese plazo desde el último cambio de un cobro cerrado, el worker deja en `NULL` nombre, banco y
  cuenta del pagador. Importe, referencia bancaria, fechas y recibo **no se tocan**. Cada pasada que borra algo deja una fila `qr.payer_data.masked`.
- Rotación: poner la clave nueva **primero** y la anterior detrás; los valores viejos se leen y se reescriben con la nueva al guardarse. Retirar la anterior solo cuando no queden valores con su id.
- **No se afirma nada sobre el cifrado del disco o del bucket ni sus permisos:** se desconoce y es una capa distinta.
- Fuera de alcance: el mock `qrsimple` (pagos de prueba) y los textos libres que un cliente guarde en `description`.

## Monitor y errores

- Cada tipo de evento declara qué claves puede llevar (`src/modules/monitor/allowlist.ts`); lo demás se descarta. `qr.paid` deja de llevar `payerName`. Un tipo nuevo no lleva datos hasta que alguien lo
  declare. `system.started`, `resources.snapshot` y los eventos del relayer pasan completos por los filtros de secretos.
- Limpieza por **forma** en todo texto (`Bearer …`, JWT, `token=…`/`password=…`, usuario:clave en URL, query de URL) y, en campos de texto libre, también hexadecimales largos (≥64).
  Un hash de transacción en su propio campo (`txHash`) se conserva: es evidencia.
- `detail` de errores, mensajes de passkey y errores no controlados se limpian antes de loguearse, anunciarse o devolverse.
- **Coordinación con tilcai-web:** `qr.paid` sin `payerName`, y cualquier clave nueva del monitor debe declararse en la lista blanca.

## Decisiones tomadas (por @JHAMILCALI)

| Tema | Decisión |
| --- | --- |
| Retención del pagador | 180 días tras cerrar el cobro; configurable. **Pendiente de validar con finanzas y asesoría legal** (conservación de evidencia fiscal) |
| Datos del pagador | Cifrados en reposo |
| API | `payer_account` enmascarada |
| Lectura de la auditoría | Solo operador |
| Rechazos 401/403 | Agrupados por ventana |
| Integridad | Cadena de hashes |
| Identidad de la credencial | `TILCAI_API_KEYS` (id de la fila `env`) |

## Decisiones abiertas para @SaulChoque y @OmarQV

1. **Cadena de hashes y anclaje externo:** ¿se acepta el límite de las últimas filas o se ancla `head` periódicamente (evento del monitor, archivo externo)?
2. **Rechazos agrupados:** ¿60 s por credencial/origen y ruta es suficiente, o se necesita una fila por intento para algún caso (p. ej. fuerza bruta de claves)?
3. **Identidad por `TILCAI_API_KEYS`:** todas esas claves viven en un único tenant (`tenant_legacy`, etiqueta `TILCAI_API_KEYS`); lo que las distingue es el **id** de cada una, que
   cambia al rotarla (la antigua se revoca y la nueva obtiene otro id). ¿Basta? Si cada integración debe ser identificable por nombre, habría que emitir claves `issued` con etiqueta
   propia en lugar de compartir las del entorno, y que el operador deje de entregarlas a terceros (coincide con SEC-07).
4. **`payer_name` y `payer_bank` en la API:** ¿también enmascarar? Rompería a quien los muestra al comercio.
5. **Retención y legal:** confirmar el plazo (180 días) y si algún dato del pagador es evidencia exigida.
6. **Orden de migraciones:** esta usa la 18; SEC-06 usa la 12 (o 16), SEC-12 la 17 y el PR #76 de la 12 a la 15.

## Runbook

```sql
-- Última orden de cada credencial y cuántas rechazadas
SELECT credential_id, credential_source, count(*) AS ordenes, sum(outcome = 'REJECTED') AS rechazadas, max(at) AS ultima
FROM audit_log WHERE action = 'vault.disburse' AND outcome IN ('REQUESTED','REJECTED') GROUP BY credential_id ORDER BY ultima DESC;
-- Rechazos de autenticación recientes
SELECT at, status, credential_id, route, repeated FROM audit_log WHERE action = 'auth.denied' ORDER BY seq DESC LIMIT 50;
```

Verificación periódica: `GET /v1/audit/verify` (`ok: true`) y guardar `head` fuera de la base. Si `ok` es `false`, `brokenAt` es la primera fila que no cuadra: restaurar desde un respaldo verificado y revisar el acceso al archivo.

## Pruebas

`test/unit/sec-15-audit.test.ts` (5 pruebas): lista blanca y limpieza, cifrado con contexto y rotación, repositorio cifrado y retención sin tocar el dinero, cadena y triggers, y el flujo HTTP
(atribución antes de ejecutar, 401 agrupado, solo operador incluso con ruta codificada, falla cerrada). Además `config-networks` exige `TILCAI_DATA_KEYS` en mainnet. Con la lista blanca desactivada o
sin el hook de auditoría, fallan 2 de ellas. Suite: 342/342, typecheck y lint limpios (Node 24, Core 0.1.0 compilado localmente).

## Límites y riesgo residual

- No se probó con un banco real ni con instalación limpia del Core publicado.
- La auditoría de desembolsos usa las rutas de `main`; el PR #76 las reescribe: revalidar después.
- El mapa de operador por ruta cruda sigue siendo evitable con rutas codificadas para `/v1/monitor`, `/v1/relayer` y `/v1/vault` (también en `main`); aquí solo se protege `/v1/audit`.
- Notion `dev_docs`: sin MCP conectado; sincronización pendiente.
