# INF-00 · Contrato operativo con Core 0.3.0

Revisión del 2 de diciembre de 2026 sobre la rama de [PR #13](https://github.com/Optus-development-team/tilcai-infrastructure/pull/13).
Esta revisión implementa el reemplazo del contrato de pagos y supera la anterior opción C
(documentar los huecos sin cambiar el runtime). Se conserva el trabajo de Jhamil en el
historial Git y el [inventario de instancia y planificación](inf-00-inventario.md).
Fixtures **ACCEPTED** por @SaulChoque el 2 de diciembre de 2026 (America/La_Paz),
por aprobación explícita en la sesión registrada en AGENT_HISTORY.md. Se acepta el contrato
Core 0.3.0; las capacidades del candidato permanecen deshabilitadas y no se acredita producción.

## 1. Fuente del contrato

`tilcai-core` es el alias npm de `@tilcai/core@0.3.0`, exacto en manifiesto y lock.
Se usa el paquete publicado con integridad comprobada, no un build local diferente.
[Procedencia y verificación](core-0.3.0.md). El PR Core [#10](https://github.com/TilcAI/tilcai-core/pull/10)
contiene la implementación de esta versión; publicar no implica que ese PR se haya fusionado.

Infrastructure importa parsers, tipos y reducer desde `tilcai-core/vault` y
`tilcai-core/payments`. No mantiene otra máquina de estados de vault ni adaptadores del
payload anterior. La proyección pública de obligación CCTP también usa PENDING/SETTLED/FAILED;
sus etapas técnicas de burn/attestation/mint siguen siendo específicas de ese riel.

## 2. Obligación, intento y reserva

| Concepto | Valores y regla |
| --- | --- |
| Obligación | PENDING → SETTLED o FAILED; terminales inmutables |
| Intento | DISPATCHING, ACCEPTED, UNKNOWN, REJECTED, REVERTED, CONFIRMED; grafo definido únicamente por Core |
| Incertidumbre | Se deriva de intentos; no existe un booleano `uncertain` en el agregado |
| Reserva | PENDING requiere HELD; SETTLED consume; FAILED conserva HELD |
| Liberación | Solo evento explícito NO_LIABILITY o REFUND_CONFIRMED con referencia y fecha verificadas |

T2/T3/T7 de la revisión de Jhamil quedan resueltos al retirar la proyección
PREPARED/SENT/UNCERTAIN. Un primer envío sin respuesta crea un intento UNKNOWN bajo una
obligación PENDING. Una evidencia final puede liquidar sin ACK o sin intento local. Un
reintento crea otro intento tras cierre probado del anterior, manteniendo la obligación.
No se permite otro intento ni declarar FAILED mientras exista DISPATCHING/ACCEPTED/UNKNOWN.

## 3. Petición y respuestas

`POST /v1/vault/disbursements`, Bearer del operador y cabecera `Idempotency-Key` idéntica a la del cuerpo:

```json
{
  "schema": "tilcai-payments-v2",
  "vaultId": "vault_eip155_43113_usdc",
  "asset": {
    "family": "evm", "network": "eip155:43113",
    "contract": "0x5425890298aed601595a70AB815c96711a31Bc65", "decimals": 6
  },
  "to": "0x00000000000000000000000000000000000000b1",
  "amountAtomic": "10500000",
  "externalRef": "purchase:1",
  "idempotencyKey": "key-vault-0001"
}
```

Tenant viene de autenticación; dirección/versión del vault vienen del registro del servidor.
Se comprueba que activo, precisión, red y entorno coinciden con el adaptador configurado.
Las identidades actuales son `vault_<red con ':' sustituido por '_'>_usdc`, versión 1;
son identidades lógicas, no direcciones elegidas por el cliente. EVM y Stellar mantienen sus
formatos propios; para Stellar se valida StrKey en el adaptador y el monto positivo int128.
El agregado congela la identidad física completa.

Respuesta `VaultCreationResult`: `{httpStatus:201,replayed:false,disbursement}` para admisión
nueva, o `{httpStatus:200,replayed:true,disbursement}` para replay exacto. El agregado usa
cantidades atómicas string, `status`, `attempts[]`, `reservation`, `evidence`, `failureCode`,
fechas y `revision`. No expone el registro privado de planificación/leases.

`GET /v1/vault` devuelve identidad, política y snapshot con importes atómicos. GET del
recurso devuelve `VaultInspectionResult` almacenado y `submissionPerformed:false`, sin RPC.
`POST .../:id/inspect` verifica evidencia y puede persistir observaciones, pero no envía.
`POST .../:id/reconcile` puede enviar si está permitido y devuelve `VaultReconciliationResult`
con `submissionPerformed` de esta ejecución, también cuando el transporte pierde la respuesta.

Campos retirados (`network` separado, `amount` decimal, `reference`, `assetId`, `state`,
`uncertain`, `attempts` numérico) no tienen rutas ni parsers alternativos.

## 4. Persistencia, concurrencia y recuperación

La migración **12** añade `vault_payments`, `vault_work` y `vault_payment_events`.
El agregado validado incluye la reserva; outbox y evento ADMITTED se escriben en la misma
transacción `BEGIN IMMEDIATE`. Ningún envío ocurre en la petición de creación.

Idempotencia usa la tupla de Core tenant/entorno/operación/clave. Se compara la petición
canónica antes de flags y lecturas de capacidad, por lo que el replay funciona con admisión
apagada o la instancia RPC caída. La referencia de negocio es única por tenant/entorno aun
si cambia la dirección del vault o falla la entrega. El ID de obligación es único y su hash
bytes32 es la identidad física usada por el contrato durante todos los intentos.

La capacidad física se comparte entre tenants del mismo vault/red y cuenta todas las
reservas HELD, incluidas las de ejecuciones FAILED. Se comprueban balance, límite por pago,
capacidad diaria, operador, pausa, antigüedad máxima de snapshot de 30 s y día UTC.
El token durable de capacidad cambia al consumir/liberar reservas; evita admitir con un
snapshot anterior a una liquidación. El control de revision rechaza escrituras atrasadas.

El worker reclama un lease (60 s por defecto), registra DISPATCHING y confirma que aún es
propietario del lease antes de llamar al relayer. Un crash deja trabajo recuperable;
DISPATCHING abandonado pasa a UNKNOWN tras vencer el lease. Nunca se reenvía por un simple
timeout, ni se elimina un intento cuando se reintenta. Eventos y agregado/reserva cambian
juntos. El journal financiero es append-only; los avisos del monitor son observabilidad
posterior al commit financiero.

**Base previa:** no se destruyen tablas ni se convierten automáticamente registros viejos.
Si `vault_disbursements` contiene filas, el servicio de vault rechaza el arranque. El operador
debe detener emisores, respaldar y conciliar cada obligación, conservar el archivo previo
y provisionar una base/registro nuevos antes de activar flags. No basta borrar las filas.
No existe un migrador automático de fondos en vuelo. Otros módulos no se borran ni se
transforman por esta migración.

**Rotación:** exact replay conserva la identidad original. No se permite procesar un recurso
viejo con un adaptador de otra dirección/activo. Hay que mantener o reponer el adaptador
original para conciliarlo antes de retirar ese vault. Este PR no añade un registro dinámico
de múltiples versiones activas por red.

## 5. Evidencia y errores

Un `paidAmount` positivo o una respuesta de relayer no bastan. El servicio obtiene y verifica
recibo, dirección del contrato/evento, ID físico, destinatario, monto, posición, índice de
evento y confirmaciones mínimas, luego construye `SettlementEvidence` con términos congelados.
EVM confirma según `EVM_MIN_CONFIRMATIONS`; Stellar comprueba ledger y evento del contrato.
Reverts tampoco cierran intentos antes de alcanzar la finalidad configurada.

Una respuesta inicial autenticada de rechazo preadmisión (HTTP 400/401/403/404/422 del
relayer configurado) puede cerrar REJECTED. HTTP 408/409/429/5xx o un fallo de transporte
son ambiguos. Un estado posterior genérico failed/expired/canceled no acredita que ya no
pueda aterrizar: queda UNKNOWN hasta prueba de cadena. Un evento discordante no liquida.
La ausencia de historial en un nodo no autoriza reenvío. No se exponen mensajes de excepción
como códigos de fallo del pago. `failureCode` usa el catálogo acotado de Core.

La admisión conserva errores del backend: INVALID_INPUT 400, IDEMPOTENCY_CONFLICT y DUPLICATE
409, SERVICE_UNAVAILABLE 503, y PAUSED/PAYMENT_LIMIT/BUDGET 422. Los errores de Infra siguen
usando el envelope `tilcai-shared-v2`; no se afirma que emita todos los códigos existentes en Core.

### 5.1 Matriz T1-T11 contra el modelo actual

Los once escenarios de la revisión de JHAMILCALI se conservan como regresiones
(`test/fixtures/inf-00/transitions.json`, conducidos por `test/unit/inf-00-t-matrix.test.ts` con el
servicio real y dobles de cadena y relayer). La columna «Vault anterior» describe el estado y el
booleano `uncertain` que ya no existen; T7 se divide en tres casos, como pidió la revisión del PR.

| Id | Vault anterior | Escenario | Resultado actual |
| --- | --- | --- | --- |
| T1 | REQUESTED → SUBMITTED | el relayer acepta | PENDING; intento ACCEPTED |
| T2 | REQUESTED → REQUESTED* | sin respuesta del relayer | PENDING; intento UNKNOWN, RELAYER_TIMEOUT, sin submissionId |
| T3 | REQUESTED → CONFIRMED | id ya pagado, sin intento local | SETTLED sin intentos; evidencia con eventIndex |
| T4 | REQUESTED → FAILED | maxAttempts = 1 y rechazo explícito | FAILED (EXECUTION_EXHAUSTED); la reserva sigue HELD |
| T5 | SUBMITTED → SUBMITTED* | minada sin el evento esperado | PENDING; ACCEPTED → UNKNOWN, RECEIPT_MISMATCH |
| T6 | SUBMITTED → CONFIRMED | minada con el evento esperado | SETTLED; intento CONFIRMED |
| T7a | SUBMITTED → REQUESTED | rechazo inicial explícito (previo a aceptar) | intento REJECTED con cierre REJECTED_BY_PROVIDER; un intento nuevo liquida; misma obligación |
| T7b | SUBMITTED → REQUESTED | `failed` genérico del relayer tras aceptar | intento UNKNOWN, EVIDENCE_UNAVAILABLE; no cierra ni reenvía |
| T7c | SUBMITTED → REQUESTED | reversión probada con las confirmaciones mínimas | intento REVERTED con cierre REVERTED_ON_CHAIN; un intento nuevo liquida |
| T8 | REQUESTED* → SUBMITTED* | UNKNOWN sin submissionId; pasan 60 s y 10 min | sin segundo envío; sigue UNKNOWN |
| T9 | REQUESTED* → CONFIRMED | el envío sin respuesta sí se minó | SETTLED; el intento UNKNOWN pasa a CONFIRMED |
| T10 | SUBMITTED* → CONFIRMED | el evento vuelve a verse tras una discrepancia | SETTLED; el intento UNKNOWN pasa a CONFIRMED |
| T11 | SUBMITTED* → REQUESTED* | UNKNOWN con submissionId y `failed` repetido durante 20 min | sin segundo envío; sigue UNKNOWN |

**T8 y T11:** mientras persiste la incertidumbre no hay otro intento ni fallo definitivo, ni siquiera
agotando `maxAttempts`. Lo impide el servicio (retorna sin `submissionId` y comprueba
`hasUnresolvedAttempt`) y también Core (`START_ATTEMPT` y `DECLARE_FAILED` fallan con un intento sin
resolver). **T7:** solo un rechazo explícito previo a la aceptación o una reversión probada en cadena
cierran un intento; un `failed` genérico no. Verificado por mutación: reenviar con un intento UNKNOWN,
cerrar con un `failed` genérico y liquidar sin confirmaciones hacen fallar esta matriz.

### 5.2 Criterio de finalidad por red

`SettlementEvidence.finalized: true` se construye cuando las confirmaciones del recibo alcanzan el mínimo
configurado de la red; por debajo no se liquida y una reversión tampoco cierra el intento.

| Red | Criterio hoy | Configuración |
| --- | --- | --- |
| Redes EVM del vault | confirmaciones ≥ N | `EVM_MIN_CONFIRMATIONS` y `EVM_MIN_CONFIRMATIONS_MAINNET`; por defecto **1** (también en `.env.example`) |
| Stellar | un ledger cerrado | fijo en `app-context.ts`: 1 |

Es un conteo de confirmaciones, no la etiqueta RPC de finalidad. La
[inspección de testnet](https://github.com/Optus-development-team/tilcai-infrastructure/issues/1#issuecomment-7365080323)
registró el mínimo EVM de 1 y el comportamiento histórico con evento concordante; Stellar usa
un ledger cerrado. El contrato y sus casos de prueba quedan aceptados. Antes de activar mainnet
se debe confirmar el mínimo efectivo y comprobar su RPC en INF-05/INF-10; la inspección del
runtime legacy no verifica el candidato Core 0.3.0.

## 6. Política y permisos

`VAULT_POLICY_JSON` debe contener los siete booleanos de Capability. Por defecto implemented
es true (hay código), configured/verified son false y las cuatro operaciones están apagadas.
No se infiere verificación de la mera presencia de una dirección. La instancia debe verificar
contrato/activo/operador antes de habilitar admisión o envíos. El worker necesita permiso de
inspección para conciliar; SUBMIT y RESUBMIT son independientes. Mainnet exige además
`MAINNET_TRANSACTIONS_ENABLED=true` y adaptadores disponibles.

Las rutas de vault siguen restringidas al operador autenticado. La política actual se configura
para los vaults del operador; no concede permisos por tenant externo. La clave no puede escoger
tenant ni dirección de vault. Los IDs ajenos se responden como NOT_FOUND a nivel de servicio.
Las cuotas patrocinadas de cuentas/CCTP no se consumen en vault, incluso cuando son cero.
No se implementó una nueva cuota de vault en esta revisión.

Owner puede cambiar límites/pausa/operador y retirar tesorería mediante el contrato; el relayer
actúa como operator y no recibe esas facultades por tener permiso HTTP. Este PR no modifica
los contratos desplegados ni usa claves para realizar transacciones.

## 7. Comisión, onramp y transfer

Se usa `computeFee` de Core: `ceil(gross × feeBps / 10000)` con bigint y cantidades atómicas.
No se usan floats. Los vectores incluyen fracciones mínimas, cero comisión e importes sobre
el límite seguro de Number. La comisión de servicio TilcAI para Optipagos es 0 bps (decisión registrada abajo).
Los vectores con tasas positivas siguen siendo ejemplos del algoritmo; no son configuración productiva.

Core aporta contratos de cotización/orden/colección/refund y transferencia; este PR no inventa
un coordinador bancario ni implementa un riel P2P. QR, FX y vault siguen siendo módulos que no
forman automáticamente una orden conciliada. Capabilities onramp/transfer permanecen false.
El endpoint inexistente `/v1/transfers` devuelve 404. No se anuncia Stellar P2P por disponer
de un vault Soroban.

## 8. Fixtures y pruebas

Fixtures v2 cubren agregados completos PENDING/SETTLED/FAILED y reservas HELD/CONSUMED/RELEASED, política deshabilitada, activos EVM/Stellar, admisión/replay y las tres
salidas iniciales del envío. El grafo de intentos se compara con Core y los casos inválidos
no se convierten en aristas de obligación. Las pruebas HTTP comparan JSON real con los parsers
del paquete publicado; las de servicio verifican envíos, crash/leases, reverts, evidencia perdida,
reintento con otro intento, snapshot vencido, dos conexiones SQLite, rollback, estado terminal
y cuota cero. Se conservan las regresiones financieras de Jhamil con expectativas actualizadas.
No se usa comparación de texto fuente como sustituto de probar comportamiento.
La matriz T1-T11 y la finalidad (sección 5) tienen 18 pruebas propias. Las comprobaciones locales de
esta matriz usaron un Core 0.3.0 **construido localmente desde `683dfbd`** (el registro privado devuelve
401 en esa máquina), no el tarball publicado: no sustituyen al CI.

## Decisiones del usuario · 2 de diciembre de 2026

- TilcAI no cobrará comisión de servicio a Optipagos por ser proyectos hermanos:
  la tasa de TilcAI para este tenant será **0 bps**. Esto no cambia otros tenants.
  `FeePolicy.feeBps` no identifica al cobrador; una eventual comisión de Optipagos
  a sus usuarios requiere una decisión separada. Sin otra comisión aprobada,
  la cotización debe conservar `feeAtomic="0"` y `netAtomic=grossAtomic`.
  Los 50 bps de ejemplo no constituyen una tarifa de producción aprobada.
- Se mantienen calendario y asignaciones hasta indicación expresa del usuario:
  objetivo jueves **3 de diciembre**, ventana **16:00–18:00 America/La_Paz**.
  Los bloqueos se informan y no habilitan una reprogramación automática.
- La aprobación posterior de las seis fixtures queda registrada en su campo approval.
  No habilita mainnet ni acredita implementación del coordinador onramp.

## 9. Cierre de INF-00

@SaulChoque aprobó explícitamente las seis fixtures y pidió cerrar la issue el
2 de diciembre de 2026 (America/La_Paz). El [PR #13](https://github.com/Optus-development-team/tilcai-infrastructure/pull/13)
está fusionado. El paquete aceptado incluye estados, intentos, reservas, incertidumbre,
activos/redes, idempotencia, permisos de operador y capacidades deshabilitadas del candidato.
No añade permisos por tenant ni anuncia onramp/transfer implementados.

- Inventario y línea base testnet: [evidencia de instancia](https://github.com/Optus-development-team/tilcai-infrastructure/issues/1#issuecomment-7365080323),
  incorporada al inventario. Runtime 48b6f07, esquema 1–10; 14 desembolsos legacy confirmados,
  ninguno incierto y ningún pago crosschain pendiente.
- CI previo del paquete publicado: [47011301231](https://github.com/Optus-development-team/tilcai-infrastructure/actions/runs/47011301231),
  cf80f5b: 372 unitarias, 5 Python, 5 evidencia Soroban, lint/tipos y build/arranque Docker.
  Esta evidencia precede al cambio de metadatos de aceptación.
- Se conserva la comisión TilcAI de 0 bps para Optipagos y el calendario/asignaciones vigentes.
  Las 36 h-persona y 27 h secuenciales iniciales siguen siendo estimaciones orientativas;
  no se presentan como tiempos medidos ni se reprograma el hito.

### Seguimiento antes de mainnet

- [INF-05 #6](https://github.com/Optus-development-team/tilcai-infrastructure/issues/6):
  vault/red/activo, operador/firmante, liquidez y recursos.
- [INF-09 #11](https://github.com/Optus-development-team/tilcai-infrastructure/issues/11):
  ensayo de migración, recuperación y carga sin fondos mainnet; conservar el ledger anterior.
- [INF-10 #12](https://github.com/Optus-development-team/tilcai-infrastructure/issues/12):
  backup/conciliación/archivo en el rollout, configuración y RPC efectivos, finalidad y activación.
- SDK/Optipagos deben consumir el contrato aceptado y aplicar los 0 bps; rampa bancaria,
  devolución verificada y P2P conservan sus entregas de implementación propias.

Estos seguimientos no exigen mantener abierto el contrato inicial de INF-00, según la
[aclaración de alcance](https://github.com/Optus-development-team/tilcai-infrastructure/issues/1#issuecomment-7364560031).
