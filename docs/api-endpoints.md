# API de TilcAI: referencia de endpoints

Revisión: **1 de diciembre de 2026**, sobre `0e3c1b55c4c82b02e4baa45d656e9fecf9c961c0` (`main`) y el árbol local existente. Fuente de verdad: [servidor](../src/apps/api/server.ts), módulos de rutas y servicios enlazados en cada sección. Esta referencia documenta **50 operaciones GET/POST explícitas**, incluidas las condicionales. Actualización de integración del mismo día: se conserva el commit documental `251dd8d` y se incorporan `54a95be`/`7eeb859`, que añaden el facilitador x402 del piloto Solana. Los HEAD automáticos de Fastify y el alias de barra final del simulador no se cuentan como funcionalidades adicionales.

Relacionados: [organización del proyecto](organizacion-del-proyecto.md), [redes y capacidades](redes-y-capacidades.md), [índice](README.md). No se consultó una instancia activa ni se enviaron transacciones para redactar este documento.

## 1. Conexión, autenticación y convenciones

La configuración de desarrollo escucha por defecto en `http://127.0.0.1:8787`; la URL externa depende del despliegue. Los endpoints `/v1/...` son propios de TilcAI. El REST `/api/v1/...` del OpenZeppelin Relayer corre en **otro servicio** y usa otra credencial.

```http
Authorization: Bearer <API_KEY_DEL_TENANT>
Content-Type: application/json
Idempotency-Key: <CLAVE_ESTABLE_DE_LA_OPERACION>
```

`Idempotency-Key` solo es obligatorio en altas de pagos, desembolsos y cuentas/issuances. Su formato en estos servicios es **8–128 caracteres `[A-Za-z0-9_-]`**. Repetir una misma operación devuelve el recurso existente, generalmente con 200 en vez de 201; reutilizar la clave con parámetros incompatibles produce 409. Los cobros QR usan `reference`, con semántica diferente.

| Acceso | Rutas | Regla |
| --- | --- | --- |
| Público | `/health`, `/ready` | Sin Bearer |
| Tenant autenticado | `/v1/auth/context` | No exige un scope específico |
| `payments` | Rutas, CCTP, FX, cobros QR, Solana capabilities/preview | Solo recursos del tenant cuando corresponde |
| `accounts:read` | GET de `/v1/accounts` y sus subrutas, incluidas issuances Solana | Solo recursos del tenant |
| `accounts:write` | POST de `/v1/accounts` y subrutas | Solo recursos del tenant |
| Operador + `payments` | `/v1/vault...`, `/v1/monitor...`, `/v1/relayer...`, `/v1/qr/providers`, `/v1/dev/...`, simulación QR | Identidad `tenant_legacy`; una clave de tercero con `payments` recibe 403 |
| Firma del relayer | `/v1/webhooks/relayer` | HMAC del cuerpo crudo; no Bearer TilcAI |
| Secreto del proveedor | `/v1/qr/webhooks/...` | Header ATC o query Baneco; no Bearer TilcAI |
| Token Vendis / control de simulador | `/mock/vendis/...` | Autenticación propia, descrita más adelante |

Las claves de las variables de operador seleccionadas por entorno tienen scope **`payments`**, por lo que no conceden automáticamente `accounts:read/write`. El operador administra tenants y emite claves scoped por CLI. Sin claves de operador configuradas solo autentican las claves emitidas. Únicamente con `TILCAI_DEV_LOOPBACK=true` (desarrollo local, prohibido en mainnet) una petición sin Authorization desde loopback entra como operador con todos los scopes; una credencial presentada e inválida nunca se convierte en acceso local (SEC-04).

La autenticación comprueba tenant activo, revocación, entorno y caducidad. Ver [credenciales](third-party-credentials.md) y [módulo tenants](../src/modules/tenants/README.md). No existe administración HTTP de tenants/claves.

### Formatos comunes

- JSON por defecto; excepciones: PNG, HTML y Server-Sent Events. Los objetos de API no usan un envelope único de éxito: cada endpoint documenta su forma.
- Importes decimales se envían como **strings**, salvo QR que admite también número. Para integraciones monetarias conviene usar siempre strings.
- Los `bigint` expuestos se serializan a cadenas, incluidos importes atómicos, alturas o bloques. Un átomo USDC EVM corresponde a 10⁻⁶; Stellar SAC usa 10⁻⁷, pero el importe CCTP admite como máximo seis decimales.
- Fechas normales ISO 8601; el mock Vendis usa `YYYY-MM-DD HH:mm:ss` en Bolivia, UTC−4.
- Muchos cuerpos usan `z.strictObject`: campos adicionales se rechazan. Los esquemas de query no tienen todos la misma política.
- Límite normal de cuerpo: **64 KiB**. El webhook relayer permite 512 KiB en Fastify; un proxy delante puede limitarlo más, como el snippet Nginx local de 64 KiB. No asumir un contrato de errores 413 uniforme: el handler general solo normaliza determinados errores.
- Los IDs de cuenta/pago/quote son identificadores de recurso; no son direcciones ni hashes de transacción.
- 200/201/202 de un POST indica la fase descrita, **no liquidación financiera**. Leer estado y evidencia hasta el terminal correspondiente.

## 2. Inventario completo

Condición **siempre** significa que Fastify registra el handler, aunque pueda devolver indisponibilidad o rechazar el tenant. `qrCollect` se construye si existe algún proveedor configurado, o mediante mock. `qrMock` exige `QR_MOCK_ENABLED=true`, permitido solo fuera de mainnet.

| Nº | Método | Ruta | Acceso | Registro/condición |
| --- | --- | --- | --- | --- |
| 1 | GET | `/health` | Público | Siempre |
| 2 | GET | `/ready` | Público | Siempre |
| 3 | GET | `/v1/auth/context` | Tenant | Siempre |
| 4 | GET | `/v1/routes` | payments | Siempre |
| 5 | POST | `/v1/crosschain/quotes` | payments | Siempre |
| 6 | GET | `/v1/crosschain/quotes/:id` | payments | Siempre |
| 7 | POST | `/v1/crosschain/payments` | payments | Siempre |
| 8 | GET | `/v1/crosschain/payments/:id` | payments | Siempre |
| 9 | POST | `/v1/crosschain/payments/:id/authorization` | payments | Siempre |
| 10 | POST | `/v1/crosschain/payments/:id/burn` | payments | Siempre |
| 11 | POST | `/v1/crosschain/payments/:id/reconcile` | payments | Siempre |
| 12 | POST | `/v1/accounts` | accounts:write | Siempre; requiere provider |
| 13 | GET | `/v1/accounts/:id` | accounts:read | Siempre; requiere servicio |
| 14 | GET | `/v1/accounts` | accounts:read | Siempre; requiere servicio |
| 15 | GET | `/v1/vault` | Operador | Siempre; requiere vault |
| 16 | POST | `/v1/vault/disbursements` | Operador | Siempre; requiere vault |
| 17 | GET | `/v1/vault/disbursements/:id` | Operador | Siempre; requiere vault |
| 18 | POST | `/v1/vault/disbursements/:id/reconcile` | Operador | Siempre; requiere vault |
| 19 | GET | `/v1/fx/rates` | payments | Siempre |
| 20 | POST | `/v1/fx/quotes` | payments | Siempre |
| 21 | GET | `/v1/monitor/events` | Operador | Siempre |
| 22 | GET | `/v1/monitor/stream` | Operador | Siempre |
| 23 | GET | `/v1/monitor/resources` | Operador | Siempre |
| 24 | POST | `/v1/webhooks/relayer` | HMAC relayer | Siempre |
| 25 | GET | `/v1/relayer/status` | Operador | Siempre |
| 26 | POST | `/v1/qr` | payments | qrCollect |
| 27 | GET | `/v1/qr` | payments | qrCollect |
| 28 | GET | `/v1/qr/providers` | Operador | qrCollect |
| 29 | GET | `/v1/qr/:id` | payments | qrCollect |
| 30 | POST | `/v1/qr/:id/cancel` | payments | qrCollect |
| 31 | POST | `/v1/qr/:id/simulate-payment` | Operador | qrCollect + qrMock |
| 32 | POST | `/v1/dev/qr/:provider` | Operador | qrCollect y fuera de mainnet |
| 33 | POST | `/v1/qr/webhooks/atc` | Secreto ATC | qrCollect |
| 34 | POST | `/v1/qr/webhooks/baneco` | Secreto Baneco | qrCollect |
| 35 | POST | `/mock/vendis/api/v1/login` | Credenciales mock | qrMock |
| 36 | POST | `/mock/vendis/api/v1/devices/simple-qr/generate` | Token Vendis | qrMock |
| 37 | GET | `/mock/vendis/api/v1/devices/simple-qr/get/:qrId` | Token Vendis | qrMock |
| 38 | GET | `/mock/vendis/qr-image/:file` | Enlace de imagen | qrMock |
| 39 | GET | `/mock/vendis/` | Control simulador | qrMock |
| 40 | GET | `/mock/vendis/simulate/pending` | Control simulador | qrMock |
| 41 | POST | `/mock/vendis/simulate/deposit` | Control simulador | qrMock |
| 42 | POST | `/v1/accounts/solana/issuances` | accounts:write + piloto | Siempre registrado |
| 43 | GET | `/v1/accounts/solana/issuances/:id` | accounts:read + piloto | Siempre registrado |
| 44 | POST | `/v1/accounts/solana/issuances/:id/submit` | accounts:write + piloto | Siempre registrado |
| 45 | POST | `/v1/accounts/solana/issuances/:id/reconcile` | accounts:write + piloto | Siempre registrado |
| 46 | POST | `/v1/solana/ramp/preview` | payments + piloto | Siempre registrado |
| 47 | GET | `/v1/solana/capabilities` | payments + piloto | Siempre registrado |
| 48 | GET | `/v1/solana/x402/supported` | payments + piloto | Siempre; requiere plugin/relayer |
| 49 | POST | `/v1/solana/x402/verify` | payments + piloto | Siempre; requiere plugin/relayer |
| 50 | POST | `/v1/solana/x402/settle` | payments + piloto | Siempre; requiere plugin/relayer |

Las rutas de terceros y de operador siguen el hook global incluso cuando una funcionalidad no esté configurada. Por ello, una consulta puede recibir 401/403 antes de llegar a un 404 o 503 de la funcionalidad.

## 3. Salud, identidad y rutas

### 1. GET `/health`

Liveness pública. Sin entrada; responde **200** con `ok`, `env`, `transactionsEnabled`, `relayer` (`up/down`), `vault`, `vaultStellar`, `accounts`, `qrMock`, `qr` y `monitor`. `networks` incluye los orígenes EVM activos y el destino Stellar; **no incluye el piloto Solana**.

`qr` vale `off` o `{mode, providers}` y `monitor` es `local/push`. La caída del relayer se informa sin convertir liveness en fallo de preparación. No demuestra fondos, roles onchain ni que la compra completa funcione.

### 2. GET `/ready`

Query opcional `mode=read-only|transactional`; cualquier otro valor da **400**. Usa el modo activo si se omite. Responde **200** si está preparado o **503** si falla una comprobación requerida:

```json
{
  "ready": true,
  "mode": "transactional",
  "checks": [{"name": "...", "ok": true, "required": true}],
  "env": "testnet",
  "transactionsEnabled": true
}
```

`checks[].detail` puede explicar un resultado. Read-only exige DB; transactional exige además relayer autenticado, IDs con red/tipo correctos, no pausados y con signer, submitter Stellar y worker activo si corre en el mismo proceso. Caché por modo de cinco segundos. No valida roles de vault ni transportes del piloto Solana. Fuente: [readiness](../src/apps/api/readiness-routes.ts).

### 3. GET `/v1/auth/context`

Cualquier tenant autenticado, incluso con solo scopes de lectura de cuentas. Sin cuerpo. **200** con `{tenantId, tenantName, scopes, environment, credential}` y `Cache-Control: no-store`. `credential` es metadata de clave (ID, hint, etiqueta, scopes, fechas, origen/entorno cuando existan) o null; no devuelve la clave completa.

### 4. GET `/v1/routes`

Scope `payments`. **200** con `{routes:[...]}`: cada ruta contiene `protocol`, `source:{network,asset,domain}`, `destination`, `finality`, `mintSubmitter`, `transactionsEnabled`, `gasless`, `account`, `vault`.

Testnet lista Fuji→Stellar testnet y Monad testnet→Stellar testnet; mainnet lista C-Chain→Stellar pubnet. Los booleanos de capacidades se derivan de direcciones configuradas; **no son una comprobación en vivo del bytecode, saldo o relayer**. No lista corredores Solana ni rutas inversas.

## 4. Cotizaciones y pagos CCTP

Fuente: [handlers](../src/apps/api/server.ts), [servicio](../src/modules/crosschain/service.ts), [estados](../src/modules/crosschain/domain.ts).

### 5. POST `/v1/crosschain/quotes`

Scope `payments`; no exige clave idempotente. Cuerpo estricto:

```json
{
  "sourceNetwork": "eip155:43113",
  "destinationNetwork": "stellar:testnet",
  "amount": "1.25",
  "payTo": "<DIRECCION_STELLAR_G_M_O_C_VALIDA>"
}
```

Los enums de entrada admiten los tres orígenes EVM y los dos destinos Stellar del registro; el servicio solo permite la combinación del **entorno activo**. `amount` es positivo, hasta seis decimales y longitud máxima 40; `payTo` hasta 69 caracteres y validación Stellar G/M/C. Devuelve **201** con `{quote}` del tenant.

La quote expone `id`, `route`, `payTo`, `destination`, `burn`, `fees`, `finality`, `cctp`, `preflight`, `createdAt`, `expiresAt`. `destination.amountAtomic` tiene siete decimales; `burn.amountAtomic` seis e incluye el techo de comisión. La finalidad actualmente creada es Standard (`2000` internamente). TTL por defecto **900 s**, configurable. La consulta registra preflight; la creación del pago vuelve a exigir receptor apto. No quema ni reserva USDC.

### 6. GET `/v1/crosschain/quotes/:id`

Scope `payments`; ID de quote válido. **200** con `{quote}` en la misma forma anterior; otro tenant o inexistente: **404**. Una quote expirada puede consultarse; el 410 se aplica al intentar crear un pago nuevo con ella.

### 7. POST `/v1/crosschain/payments`

Scope `payments` y `Idempotency-Key`. Cuerpo estricto `{quoteId, mode, payer?, orderId?}`. `quoteId/orderId` hasta 160 caracteres; `payer` hasta 42 y después validación de dirección EVM. Debe aportarse pagador en modos de wallet/contrato; los modos dev resuelven la clave de prueba configurada.

| mode | Preparación y envío | Requisitos adicionales |
| --- | --- | --- |
| `external` | Devuelve `unsignedCalls` de approve exacto + burn para wallet | Wallet paga gas de origen y reporta hash |
| `dev_signer` | Backend firma y difunde burn de desarrollo | Solo testnet, clave de prueba y gas nativo |
| `gasless` | Devuelve EIP-3009 para firma y POST authorization | Router y relayer EVM del origen |
| `dev_gasless` | Firma EIP-3009 con clave testnet y usa relayer | Solo testnet, router/relayer y clave de desarrollo |
| `account` | Devuelve challenge para passkey del owner | RouterV2, factory, relayer y cuenta ACTIVE del mismo tenant |

**201** en creación; **200** al repetir: `{payment,unsignedCalls,authorization?,next}`. `authorization` puede incluir `router`, `nonce`, `validBefore`, `typedData` y `account:{challenge,challengeBase64Url,appDomainSeparator,contentsHash,contentsType}`. `next` orienta el paso de firma/consulta.

La quote solo puede respaldar un intento. Se comprueba caducidad y receptor antes de quemar; mainnet en solo lectura da **503**. Los modos patrocinados consumen cuota por pago cuando se admite el envío del burn, no por cada polling/reintento. Cuota agotada: **429 BUDGET**. Errores relevantes: 409 por duplicado/conflicto, 410 QUOTE_EXPIRED, 422 RECIPIENT/NETWORK_OR_ASSET, 503 dependencia no configurada.

### 8. GET `/v1/crosschain/payments/:id`

Scope `payments`, pertenencia al tenant. **200** con `{payment,paymentState,quote,links,amounts,events,receipt}`; `receipt` puede ser null hasta liquidar. `links` contiene `burn`/`mint` o null y `amounts` contiene strings de importe y símbolo para destino/burn. El pago público contiene ID, quote/order, modo, estado, `paymentState`, `uncertain`, payer, referencia/hash/bloque de burn, nonce CCTP, fee ejecutada, mint submitter/hash, intentos, errores y fechas de chequeo/creación/actualización.

No expone en esta representación todos los campos internos de autorización, mensaje y attestation persistidos. Los enlaces dependen de red y evidencia disponible. **404** para otro tenant.

### 9. POST `/v1/crosschain/payments/:id/authorization`

Scope `payments`; no exige otra clave idempotente. Modo gasless: `{signature:"0x..."}`, exactamente **65 bytes** (130 dígitos hex). El servidor separa r/s/v y normaliza v. Modo account admite una firma ERC-1271 de **65–4096 bytes** o assertion del navegador:

```json
{
  "webauthn": {
    "authenticatorData": "<BASE64URL>",
    "clientDataJSON": "<BASE64URL>",
    "signature": "<BASE64URL>"
  }
}
```

Límites de esas cadenas: 2048/4096/256 caracteres. La assertion debe corresponder al challenge devuelto al crear el pago y a verificación de usuario requerida. Se codifica/verifica contra la cuenta; en gasless se verifica al pagador. **200** con `{payment}` tras persistir autorización y solicitar envío. Una firma no válida, ajena o de estado incompatible se rechaza; repetir no autoriza un segundo burn independiente.

### 10. POST `/v1/crosschain/payments/:id/burn`

Scope `payments`; `{txHash:"0x..."}` hasta 66 caracteres y validación posterior. Adjunta el hash del burn externo, o permite recuperar un burn patrocinado cuyo ACK se perdió. **200** con `{payment}`.

**No confirma** que ese burn sea correcto: el worker verifica recibo/evento y su correspondencia con la quote. Un hash no puede respaldar dos pagos. No se usa un nuevo burn para rescatar otro cuyo resultado es incierto.

### 11. POST `/v1/crosschain/payments/:id/reconcile`

Scope `payments`; ID del pago propio, sin cuerpo obligatorio. Ejecuta **un paso** de la misma conciliación del worker y devuelve **200 `{payment}`**. No promete completar burn→mint en una llamada ni crea otro pago; los estados terminales se conservan.

### Estados y recuperación CCTP

```text
AWAITING_BURN → BURN_SUBMITTED → BURN_CONFIRMED → ATTESTED → MINT_SUBMITTED → SETTLED
```

`ATTESTED` puede ir directamente a SETTLED si el nonce ya fue utilizado. Un mint probado fallido con nonce sin consumir vuelve a ATTESTED. FAILED requiere evidencia de fallo/no pago según la etapa; `uncertain` conserva incertidumbre en estados activos. La proyección compartida es PREPARED, SENT, UNCERTAIN, SETTLED o FAILED; no hay estado interno literal `UNCERTAIN` en esta máquina.

Burn confirmado no equivale a pago entregado. El mensaje crudo de Circle se contrasta con ruta/importes/forwarder/hook. SETTLED, su evento y recibo se escriben en una transacción SQLite. El worker no repara automáticamente recibos ausentes de pagos históricos ya terminales.

## 5. Cuentas EVM y Stellar

Fuente: [rutas](../src/apps/api/accounts-routes.ts), [servicio](../src/modules/accounts/service.ts). Las cinco redes admitidas por esquema son `eip155:43113`, `eip155:10143`, `eip155:43114`, `stellar:testnet` y `stellar:pubnet`. Que el enum admita una red no crea su provider: debe pertenecer al entorno activo y tener factory configurada.

### 12. POST `/v1/accounts`

Scope `accounts:write`, `Idempotency-Key`. Cuerpo estricto `{network,externalRef,owner}`. `externalRef`: 1–128 caracteres `[A-Za-z0-9_.:@-]`.

| owner.kind | Campos públicos requeridos | Red |
| --- | --- | --- |
| `webauthn-p256` | `publicKey`: punto sin comprimir `0x04` + 128 hex; `credentialId`: 1–1024 caracteres; `rpId`: 1–253 | EVM y Stellar |
| `ed25519` | `publicKey`: `0x` + 64 hex (32 bytes) | Solo Stellar |

No se reciben claves privadas ni un owner secp256k1 por esta ruta. **201** o **200** replay con `{account,links,next}`. La dirección es definitiva desde el inicio; no debe solicitarse firma a una cuenta hasta ACTIVE.

Idempotencia por tenant/clave y por tenant/red/externalRef; mismo holder con otro owner da 409. Cuota diaria de cuentas agotada: 429 BUDGET. Si no existe servicio de cuentas: 503; si el servicio existe pero no soporta la red: 422 NETWORK_OR_ASSET. La creación puede quedar DEPLOYING hasta que el relayer/cadena permitan activarla.

### 13. GET `/v1/accounts/:id`

Scope `accounts:read`. **200** con `{account,links,events}`; cuenta de otro tenant: **404**. La representación incluye `id`, `externalRef`, `network`, `address`, `owner`, `state`, `codeRef`, `deployTxHash`, `lastError`, `createdAt`, `updatedAt`. Los enlaces incluyen dirección y tx de despliegue o null.

El servicio avanza cuentas DEPLOYING a ACTIVE con evidencia de código/instancia. Aunque el modelo admite FAILED, los problemas temporales de despliegue se reprograman. No hay endpoint general `/accounts/:id/reconcile`: lo hace el worker.

### 14. GET `/v1/accounts`

Scope `accounts:read`. Query opcional `network`, `externalRef`, `limit`; límite entero **1–200**, por defecto **50**. **200 `{accounts:[...]}`** del tenant, con cuentas recientes primero. No incluye el journal independiente de issuances Solana.

## 6. Vault y desembolsos de tesorería

Fuente: [handlers](../src/apps/api/server.ts), [servicio](../src/modules/vault/service.ts). Todas las rutas de esta sección son de **operador + payments**, sin balances/propiedad por tenant. Las redes aceptadas son las cinco EVM/Stellar anteriores; solo existen servicios para vaults del entorno activo con contrato y submitter disponibles.

### 15. GET `/v1/vault`

Query opcional `network`. Si se omite, elige el vault de Avalanche activo; si no existe, el primero configurado. **200 `{vault}`** con red/dirección/asset, owner/operator/relayer, `operatorIsRelayer`, pausa, balance, pendientes, límite individual/diario, `availableToday` y enlace de explorador.

Importes decimales según red. `availableToday` corresponde al contrato; `pending` se informa por separado y el servicio lo incluye al admitir nuevos desembolsos. Red desconocida: 400; vault no configurado: 503.

### 16. POST `/v1/vault/disbursements`

`Idempotency-Key`; cuerpo estricto `{network?,to,amount,reference?}`. `to`: hasta 69 caracteres y validación específica; EVM dirección válida y Stellar **G/C**, sin M muxed para vault. `amount`: positivo, hasta seis decimales EVM o siete Stellar. `reference`: 1–160 caracteres `[A-Za-z0-9._:-]`.

**201** nuevo o **200** replay con `{disbursement,links}`. Campos del desembolso: ID, estado, incertidumbre, red/vault/destino, asset USDC, importes decimal/atómico, referencia, submission/hash/bloque, intentos/errores y fechas.

Comprueba operador, pausa, saldo y límites contando reservas locales dentro de admisión transaccional. Snapshot de más de 30 s, cruce de día UTC o liberación concurrente exige nueva lectura. Errores: 422 PAUSED/PAYMENT_LIMIT/BUDGET; 503 RPC/relayer/operador/capacidad no disponible.

La clave idempotente del vault es **global en el repositorio compartido**, no por tenant ni por red. El hash de petición incluye destino, importe atómico y reference, sin red: usar claves diferentes para operaciones de redes distintas. `reference` evita otro desembolso activo para el mismo vault, y puede reutilizarse tras un fallo terminal probado según el índice. El contrato limita cada ID a un pago, no valida que exista un cobro bancario asociado.

### 17. GET `/v1/vault/disbursements/:id`

**200 `{disbursement,links,events}`**, usando el servicio de la red del desembolso. No necesita `network` en query. Inexistente: 404; servicio requerido no configurado: 503. CONFIRMED exige evidencia concordante de ID/destinatario/importe, que puede ser registro persistente Soroban aunque no se recupere el hash.

### 18. POST `/v1/vault/disbursements/:id/reconcile`

Sin cuerpo obligatorio. Ejecuta un paso y devuelve **200 `{disbursement,links}`**. Máquina: REQUESTED→SUBMITTED→CONFIRMED o FAILED, con reintentos según evidencia. Un timeout mantiene incertidumbre y reserva; FAILED solo cuando los intentos prueban no pago. CONFIRMED no se altera por una respuesta tardía.

## 7. FX BOB↔USDC

Fuente: [rutas](../src/modules/fx/routes.ts), [servicio](../src/modules/fx/service.ts), [guía](exchange-rates.md). Scope `payments`; funciona también con transacciones mainnet apagadas. Respuestas con `Cache-Control: no-store`.

### 19. GET `/v1/fx/rates`

Sin parámetros obligatorios. **200 `{schema:"tilcai-fx-v1",environment,base:"USDC",quote:"BOB",rates}`**. `rates` incluye `buyUsdcBob`, `sellUsdcBob`, `observedAt`, `source`, `basis`, `fetchedAt`, `expiresAt`, `cached`, `degraded`.

La caché/fallback es interna al servicio. Sin fuente o caché aún vigente: **503 SERVICE_UNAVAILABLE**. No fija paridad USDT/USDC ni precio constante; la base de conversión y antigüedad viajan en la respuesta.

### 20. POST `/v1/fx/quotes`

Cuerpo estricto `{amount:"20.00",from:"BOB",to:"USDC"}`; direcciones opuestas admitidas. `amount` hasta 24 caracteres en esquema, máximo nueve dígitos enteros en servicio, positivo y hasta dos decimales BOB o seis USDC. Monedas iguales o monto que redondea a cero: 400.

**200 `{schema,environment,quote}`**. Quote: `id`, `from`, `to`, `inputAmount`, `outputAmount`, `outputAmountAtomic`, `rateBobPerUsdc`, `rates`, **`indicative:true`**. Redondea salida hacia abajo. No persiste una orden ejecutable, no reserva USDC, no emite QR y no hay GET de quote FX por ID.

## 8. Monitor y estado del relayer

Fuente: [rutas monitor](../src/apps/api/monitor-routes.ts), [webhook](../src/modules/monitor/relayer-webhook.ts). Las lecturas son de operador; no hay stream de eventos aislado para terceros.

### 21. GET `/v1/monitor/events`

Query: `after` entero ≥0; `limit` 1–500, defecto 100; `type` patrón `[a-z_.]{1,60}`; `source` y `severity` de los enums Core. **200 `{schema,head,events}`**.

Sin `after`, devuelve los últimos eventos; con `after`, los siguientes a esa posición. `type` permite nombre exacto o prefijo terminado en punto como `vault.`; `severity` es umbral mínimo, no igualdad. Cada evento tiene secuencia/ID/tipo/origen/severidad, fecha, subject, summary y datos según el contrato del monitor.

### 22. GET `/v1/monitor/stream`

SSE, **200 `text/event-stream`**. Cursor por query `after` ≥0; en su ausencia usa `Last-Event-ID` válido o cabeza actual. No acepta los mismos filtros de `/events`: solo el cursor se interpreta aquí.

```text
retry: 3000

id: 123
event: monitor
data: {"...":"..."}

```

Consulta el log cada segundo y notifica inmediatamente eventos locales; envía ping cada 20 s. Al cerrar servidor termina los streams. Configurar el cliente para llevar Bearer; el `EventSource` nativo del navegador no permite añadir ese header libremente, por lo que la integración debe resolver el transporte autenticado. El proxy debe conservar streaming sin buffering.

### 23. GET `/v1/monitor/resources`

**200 `{schema,resources,alerts}`**, snapshot reutilizado durante cinco segundos. Incluye proceso, host, DB, colas, relayer y vaults disponibles. Sirve para diagnóstico/alertas; no constituye estado de cuenta financiero por tenant.

### 24. POST `/v1/webhooks/relayer`

Cuerpo JSON `{id,event,payload,timestamp?}`. `id/event` strings, `payload` objeto; el parser trunca identificadores a 80 caracteres. Header **`X-Signature: base64(HMAC-SHA256(signingKey, bytesExactosDelBody))`**. No serializar de nuevo el JSON al calcular la firma.

Usa el signing key seleccionado por entorno. Sin signing key rechaza toda notificación, salvo las de loopback con `TILCAI_DEV_LOOPBACK=true` (SEC-04). Firma incorrecta: **401**; JSON/forma inválida: **400**. **200 `{ok:true,stored:true|false}`**; `stored:false` para entrega ya registrada/deduplicada.

El webhook crea eventos y correlación. No confirma un pago ni desembolso por sí mismo: el servicio sigue consultando la cadena. La firma entrante no es el formato `v1=...` del push saliente al tablero.

### 25. GET `/v1/relayer/status`

**200** con `{up,authenticated:false}` si no hay relayer accesible o credencial configurada. Si hay, devuelve `{up,authenticated:true,x402,stellarRelayer}`: consulta `/supported` del plugin y metadata seleccionada de Stellar; las subconsultas pueden contener error.

`authenticated:true` en esta respuesta indica que el código intentó las consultas con una credencial configurada, **no sustituye `/ready` como prueba de autenticación exitosa**. Sin plugin mainnet configurado, `x402` indica `{configured:false}`. Este endpoint solo diagnostica; la pasarela x402 Solana del tenant piloto se documenta en las operaciones 48–50.

## 9. Gateway de cobro QR

Fuente: [rutas](../src/modules/qrcollect/routes.ts), [servicio](../src/modules/qrcollect/service.ts), [proveedores](qr-providers.md). Estas nueve operaciones se registran solo cuando existe `qrCollect`, con condiciones adicionales para dev/mock.

### Representación de collection

El objeto se devuelve directamente, sin `{collection:...}`: `id`, `reference`, `status`, `status_message`, `provider`, `provider_ref`, `amount`, `currency:"BOB"`, `description`, `single_use`, `modify_amount`, `expires_at`, `bank_status`, `reconciliation`, `payment`, `attempts`, `created_at`, `updated_at`; algunas respuestas incluyen `qr_image` base64 PNG. `payment` es null salvo PAID y contiene el importe conciliado (suma exacta de los pagos contados), fecha y campos bancarios tal como los devolvió el proveedor (la fecha queda null si no la envió). `bank_status` es lo último que dijo el banco; `reconciliation` es `{state, expected, received, remaining, surplus, note}` con `state` NONE, PARTIAL, COVERED, UNVERIFIED o LEGACY.

Estados: PENDING, PAID, CANCELLED, EXPIRED, ERROR. Los callbacks solo provocan una verificación con el emisor. **SEC-06:** `status` es PAID solo cuando `reconciliation.state` es COVERED, es decir, cuando los pagos que el banco listó (cada referencia bancaria una vez) suman al menos el importe pedido; el servicio ya no inventa importe ni hora. PAID sin detalle o un monto inválido no prueban cobertura; un parcial queda PENDING y, al vencer, EXPIRED. Un duplicado cuenta una sola vez y no completa artificialmente el pedido. Detalle, decisiones pendientes y runbook en [qr-reconciliation.md](qr-reconciliation.md). No hay unión automática QR→vault ni autoriza por sí mismo una rampa o payout.

Los `PAID` previos a SEC-06 pasan a `ERROR/LEGACY`, con `bank_status: PAID` y `payment: null`; los campos anteriores se archivan para revisión manual,
sin sumarlos al dinero contado. Los conflictos de importe persisten entre sondeos y reinicios. Los campos JSON añadidos requieren revisar consumidores
con esquemas estrictos; la nueva semántica de `status` requiere revisar cualquier integración que habilite entrega.

### 26. POST `/v1/qr`

Scope `payments`. Cuerpo estricto:

```json
{
  "amount": "20.00",
  "description": "Compra de ejemplo",
  "reference": "orden-ejemplo-001",
  "expires_in_seconds": 900,
  "single_use": true,
  "modify_amount": false
}
```

`amount`: string ≤20 caracteres o number, positivo, dos decimales y tope de Bs 1.000.000 según conversor. `description`: esquema hasta 200 pero servicio **1–120 tras trim**. `reference` opcional 1–100. Expiración **60–2.592.000 s**, por defecto 900. `single_use` por defecto true; `modify_amount` false, con soporte real según proveedor.

Fuera de mainnet puede incluir `provider=baneco|atc-simple|atc-mld|mock` para forzar uno sin fallback; en mainnet se rechaza con 400. **201**, incluso cuando `reference` devuelve colección existente, e incluye imagen.

**SEC-12:** `reference` reserva una operación durable por tenant antes de emitir. Se compara una huella versionada de importe, moneda, descripción, TTL, flags y selección de proveedor normalizados. El replay equivalente devuelve **201** con el mismo cobro; cambios producen **409 REFERENCE_CONFLICT**. Los parámetros omitidos se comparan con los defaults guardados originalmente. Sin reference, cada llamada es un pedido nuevo: no hay deduplicación por header ni por ID de operación.

**409 QR_ISSUANCE_IN_PROGRESS** incluye `error.operation_id` y `Retry-After: 2`; repetir la misma referencia. **409 QR_ISSUANCE_UNCERTAIN** conserva la reserva y requiere conciliación, sin fallback ni reemisión automática. Un `IN_FLIGHT` con más de cinco minutos se explica como incierto, sin liberar la operación ni impedir que su propietario original termine de persistir una respuesta válida.

**409 LEGACY_REFERENCE** incluye `error.collection_id` del tenant cuando una referencia anterior carece de hash verificable; consultar el cobro por ID. **503 STORAGE_ERROR** normaliza fallos locales y conserva la reserva si el envío pudo ocurrir. **502 ALL_PROVIDERS_FAILED** o **503 NO_PROVIDER** quedan persistidos para esa operación: su replay no vuelve a emitir. Un fallo del monitor posterior al commit conserva **201**; no se garantiza la entrega del evento.

Solo se prueba el siguiente proveedor cuando el adaptador acredita que no hubo emisión (p. ej., fallo del login previo a generación). Timeout, 4xx/5xx o respuesta inválida de generación se consideran inciertos; Baneco y ATC no repiten internamente el POST por 401/403. Esto cambia el fallback anterior. Los errores de emisión muestran mensajes fijos, sin copiar el cuerpo bancario. Contrato completo, recuperación y límites: [SEC-12](qr-concurrency.md). Las rutas de desarrollo usan el mismo control; el enum público de estados de cobro se mantiene.

### 27. GET `/v1/qr`

Scope `payments`. Query `limit` por defecto 50, acotado en servicio a 1–200; valores no finitos usan 50. **200 `{collections:[...]}`** recientes del tenant, sin imagen. No hay cursor de paginación ni filtro por estado en esta ruta.

### 28. GET `/v1/qr/providers`

Operador. **200 `{mode,providers}`** con modo live/mock y lista ordenada: ID/label, principal o fallback, configurado, coolingDown, fallos, último error/éxito/fallo. Breakers viven en memoria del proceso, no son una garantía distribuida entre réplicas.

### 29. GET `/v1/qr/:id`

Scope `payments`; query `image=true` para incluir imagen. **200** collection directa; consulta al emisor si sigue pendiente. Si el proveedor falla conserva el estado guardado y actualiza la fecha de chequeo; 200 no asegura que la consulta remota haya tenido éxito. Otro tenant: 404.

### 30. POST `/v1/qr/:id/cancel`

Scope `payments`, sin cuerpo obligatorio. **200** collection sin imagen. Solo se cancela en el proveedor que emitió el QR; Baneco implementa cancelación, ATC no. Operación no soportada: **409 UNSUPPORTED**. No hay fallback de cancelación a otro banco.

### 31. POST `/v1/qr/:id/simulate-payment`

Operador, solo con mock disponible. Cuerpo opcional `{amount?,payer_name?,payer_bank?}`; strings de nombre/banco hasta 80. Debe ser collection del tenant operador y proveedor mock. **200** collection refrescada sin imagen; QR live da 409. Registra un pago sintético y sus callbacks, sin banco ni dinero.

### 32. POST `/v1/dev/qr/:provider`

Operador, registrado fuera de mainnet con qrCollect. Proveedor en path: `baneco|atc-simple|atc-mld|mock`. Mismo cuerpo de emisión, **sin campo provider**. **201 `{dev:true,...collection}`** con imagen. Omite fallback para probar ese adaptador, pero un proveedor live puede crear un QR remoto real/sandbox según la configuración.

### 33. POST `/v1/qr/webhooks/atc`

Sin Bearer. Header **`x-tilcai-webhook`** igual al secreto efectivo `ATC_WEBHOOK_SECRET` o al derivado por configuración. El cuerpo usa `numeroReferencia` (string o número convertible a referencia). Busca primero atc-simple y luego atc-mld; confirma consultando al proveedor.

**200 `{received:true,matched:boolean}`**, incluso sin referencia reconocible; secreto inválido: **401 `{error:{code:"UNAUTHENTICATED"}}`**. No acepta un destino de desembolso elegido por el callback.

### 34. POST `/v1/qr/webhooks/baneco`

Sin Bearer. Query **`?key=<SECRETO_WEBHOOK_EFECTIVO>`**; el código comparte `qrWebhook.secret` con ATC, no tiene variable Baneco independiente de secreto de callback. Cuerpo usa `payment.qrId` string; si existe, reconsulta Baneco.

**200 `{responseCode:0,message:""}`** como ACK; clave incorrecta: **401 `{responseCode:1,message:"No autorizado"}`**. Un ACK no acredita match ni pago. El consumidor no debe registrar la query completa con su secreto; el formato Nginx local omite query strings.

## 10. Mock compatible con Vendis

Fuente: [rutas](../src/modules/qrsimple/routes.ts), [servicio](../src/modules/qrsimple/service.ts). Siete operaciones solo con `QR_MOCK_ENABLED=true`. No son el gateway live. No se comparte automáticamente el aislamiento por tenant del gateway en estas rutas compatibles.

**Control de simulador:** `?key=<QR_MOCK_SIMULATOR_KEY>`, loopback solo con `TILCAI_DEV_LOOPBACK=true` (SEC-04), o Bearer de las claves operadoras efectivas. Un Bearer emitido a un tenant de terceros no basta. Las rutas generate/get usan el token de login Vendis, no API key TilcAI.

### 35. POST `/mock/vendis/api/v1/login`

JSON `{email,password,token_name?}` con las credenciales mock configuradas. **200 `{access_token}`**, token `id|secreto` válido por un año; credenciales incorrectas: **401** con mensaje propio Vendis. No devuelve el envelope de error de Core. Usar valores locales y no guardar credenciales en la colección versionada.

### 36. POST `/mock/vendis/api/v1/devices/simple-qr/generate`

Bearer Vendis. Cuerpo: `device_id` (entero positivo o string `[A-Za-z0-9_-]{1,40}`), `amount`, **`modify_amount` boolean**, **`is_multi_use` boolean**, `qr_expiration` futura en formato boliviano y `description` 1–120 caracteres tras trim.

Importe con dos decimales; si es cero debe permitir modificación. **200 `{success:true,data:{qr_image,qr_url,qr_id}}`**, ID numérico de nueve dígitos. Datos inválidos: **422 `{success:false,message,errors}`**. La glosa añade serial de dispositivo. Una imagen de QR sintético no implica aceptabilidad bancaria.

### 37. GET `/mock/vendis/api/v1/devices/simple-qr/get/:qrId`

Bearer Vendis. **200 `{success:true,data:{status,payments}}`**. Estados propios: Pendiente, Pagado, Anulado o Fallido. Los pagos usan campos `payment_date`, `payment_amount`, `qr_id`, `payment_name`, `payment_bank`. El servicio no filtra la consulta por el token que generó el QR; no usarlo como aislamiento multi-tenant.

### 38. GET `/mock/vendis/qr-image/:file`

Acceso por URL opaca sin Bearer. **200 image/png**, `Cache-Control: private,max-age=300`; inexistente: **404** error Vendis. El nombre es el devuelto en `qr_url`, no un path arbitrario del sistema.

### 39. GET `/mock/vendis/`

Control de simulador. Query opcional `qr` selecciona ID entre pendientes; de lo contrario el primero. **200 HTML** con imágenes y botón de simulación, no JSON. Incluye nonce y CSP y `Cache-Control: no-store`. Fastify también sirve el prefijo sin barra final como alias de esta pantalla.

### 40. GET `/mock/vendis/simulate/pending`

Control de simulador. **200 `{success:true,data:[...]}`**: ID, importe, descripción, path de imagen, expiración y fecha de creación de QRs pendientes. No confirma ingresos ni entrega USDC.

### 41. POST `/mock/vendis/simulate/deposit`

Control de simulador. Cuerpo opcional `{qr_id?,amount?,payment_name?,payment_bank?}`; sin ID usa el pendiente más reciente. **200 `{success:true,message,data:{qr_id,status,payment,callback}}`**; `payment` expone importe/nombre/banco, `callback` estado/intentos/error.

Respeta monto modificable y multiuso, rechaza duplicado o QR no disponible. Callback: PENDING, DELIVERED, FAILED o SKIPPED; no tener URL de callback no borra el depósito simulado. El worker entrega reintentos. Ese callback saliente al consumidor **no es un endpoint receptor adicional** en este servidor.

## 11. Piloto Solana Devnet

Fuente: [rutas](../src/apps/api/solana-routes.ts), [guía Willfolks](solana-willfolks-pilot.md), [módulo](../src/modules/accounts/solana/issuance.ts). Las nueve operaciones siempre se registran, pero requieren **`TILCAI_ENV=testnet` y tenant exactamente igual a `SOLANA_DEVNET_PILOT_TENANT`**; fuera del piloto devuelven 404 tras el control de autenticación/scopes.

Red fija: `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`. Identidad diferenciada: settings PDA, vault PDA/deposit authority y ATA USDC. El patrocinador no es miembro de la cuenta; se crea con un owner Ed25519, threshold 1, todos sus permisos, sin config authority, sin rent collector y timelock cero.

### 42. POST `/v1/accounts/solana/issuances`

Scope `accounts:write`, piloto y `Idempotency-Key`. Cuerpo estricto `{externalRef,owner,createKey}`. Referencia `[A-Za-z0-9_.:@-]{1,128}`; ambas claves son públicas base58 Ed25519 on-curve de hasta 44 caracteres y diferentes entre sí y del sponsor. No enviar claves privadas.

Necesita RPC, URL/API key/ID de relayer Solana y transacciones habilitadas. Valida cluster/programa, sponsor/políticas y límite de creación Squads de 1.000.000 lamports; ese techo **no equivale a un presupuesto total de rent + todas las fees**.

**201** nuevo o **200** replay. Objeto directo:

```json
{
  "id": "<UUID>",
  "externalRef": "usuario-ejemplo",
  "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  "state": "AWAITING_SIGNATURES",
  "identity": {"settingsAddress": "...", "vaultAddress": "...", "usdcTokenAccount": "..."},
  "transaction": "<TRANSACCION_LEGACY_BASE64>",
  "ownerMessage": "<MENSAJE_DE_APROBACION_BASE64>",
  "lastValidBlockHeight": 123,
  "signature": null,
  "reason": null
}
```

`identity` incluye también red/provider/programa/createKey/owner/mint. Idempotencia por tenant/clave y tenant/externalRef; la creation key está reservada globalmente. Una preparación vencida sin envío se puede renovar con los mismos datos. Si ya hay evidencia de envío no se reconstruye otra transacción. Una cuenta ya existente para esa creation key no se incorpora automáticamente como emisión nueva; 409 DUPLICATE/conflicto según el caso.

### 43. GET `/v1/accounts/solana/issuances/:id`

Scope `accounts:read`, piloto. **200** objeto de issuance anterior o 404. Cuando existe evidencia de envío, `transaction` y `ownerMessage` pasan a null; se exponen firma/estado/motivo. No es lo mismo que `GET /v1/accounts/:id`, ni se incluye en su listado.

### 44. POST `/v1/accounts/solana/issuances/:id/submit`

Scope `accounts:write`, piloto; sin otra Idempotency-Key. JSON estricto `{transaction,ownerSignature}`: transacción base64 hasta 1644 caracteres y firma base64 de 88 caracteres que decodifica a 64 bytes.

La wallet owner firma los bytes de `ownerMessage` mediante `signMessage`; **la clave de creación firma la transacción**, dejando vacío el slot del sponsor. El servidor comprueba bytes idénticos al mensaje preparado, ambas firmas externas correspondientes y expiración. El fork añade la firma del fee payer sin cambiar el mensaje. Hay simulación con verificación de firmas antes del envío.

Guarda signature/evidencia SUBMITTING y consume una cuota de cuenta en una transacción SQLite **antes** de difundir. Cuota agotada: **429 BUDGET**. Preparación vencida/firma inválida: 400. Sin transportes: 503. Repetir después de existir evidencia: **200** con la misma issuance; un envío admitido devuelve **202** con el estado resultante, incluso FINALIZED si la conciliación inmediata ya lo acredita.

### 45. POST `/v1/accounts/solana/issuances/:id/reconcile`

Scope `accounts:write`, piloto. Sin cuerpo obligatorio; **200** con issuance. Si existe evidencia activa y RPC configurado, consulta recibo finalizado e identidad onchain; FINALIZED exige ambas. Si no puede acreditarlo, conserva UNCERTAIN; fallo onchain probado da FAILED. No reenvía ni firma otra transacción.

Estados del recurso: AWAITING_SIGNATURES, SUBMITTING, SUBMITTED, UNCERTAIN, FINALIZED, FAILED. El worker general **no recorre** `solana_issuances`; el cliente debe invocar este endpoint con espera progresiva. Sin evidencia o sin RPC, la ruta puede devolver lo guardado sin avanzar.

### 46. POST `/v1/solana/ramp/preview`

Scope `payments`, piloto. Cuerpo estricto `{issuanceId:"<UUID>",amountBob:"20.00"}`; importe hasta nueve dígitos enteros y dos decimales, validado como positivo por FX. La emisión del tenant debe estar **FINALIZED**.

**200 `{quote,network,mint,destination,collectionAvailable:false}`**. `destination` es el ATA de esa SCA y `quote` es FX indicativo. No acepta una dirección libre de payout. No crea QR, reserva, cobro, orden firme o entrega USDC; falta implementar esos pasos para una rampa operativa.

### 47. GET `/v1/solana/capabilities`

Scope `payments`, piloto. **200** con red/mint, `issuance:{configured,href}`, `ramp:{available:false,previewHref}` y `x402:{available,facilitatorAdvertisesExactV2,supportedHref:"/v1/solana/x402/supported"}`.

`issuance.configured` solo refleja existencia de objetos RPC/sponsor y flag de transacciones; no prueba conectividad/saldo/políticas en vivo. Si hay plugin configurado consulta su `/supported` y comprueba anuncio exact V2 de esa red. `x402.available` y `facilitatorAdvertisesExactV2` son true cuando el plugin responde 200 y anuncia `x402Version:2`, esta red y scheme `exact`; de lo contrario son false. Es un anuncio del plugin, no una prueba nueva de liquidación.

### 48. GET `/v1/solana/x402/supported`

Scope `payments` y tenant piloto testnet. Requiere relayer Solana autenticado y `SOLANA_DEVNET_X402_PLUGIN_ID`; sin ellos, **503 SERVICE_UNAVAILABLE**. Consulta `/supported` del plugin y devuelve su status y body directamente, sin envelope TilcAI adicional. El cuerpo depende de la versión del facilitador e incluye los kinds soportados cuando los anuncia.

### 49. POST `/v1/solana/x402/verify`

Scope `payments` y piloto. Cuerpo estricto `{x402Version:2,paymentPayload:{...},paymentRequirements:{...}}`; ambos objetos admiten campos propios del protocolo y el plugin valida su contenido. Datos superiores inválidos dan 400; sin configuración, 503. Reenvía al `/verify` del plugin y devuelve status/body del facilitador. Esta ruta verifica el sobre; **no liquida** ni entrega un recurso comercial por sí sola.

### 50. POST `/v1/solana/x402/settle`

Mismo acceso, configuración y cuerpo que verify. Reenvía al `/settle` del plugin y puede mover **USDC Devnet** desde la SCA autorizada, con fees patrocinados por el fork. Devuelve status/body del facilitador sin fijar un envelope de éxito propio; comprobar `success`, firma y estado según el contrato de ese plugin. El handler no impone `Idempotency-Key` ni guarda aquí un journal x402 en SQLite: la reconciliación/deduplicación de mensajes y requisitos depende del fork.

Las tres rutas comprueban tenant/entorno y configuración; no exigen que una consulta previa de capabilities haya devuelto true ni utilizan el flag de transacciones como gate adicional. Los errores de transporte/autenticación del relayer pueden llegar al handler general de errores; no asumir que todos se publican como el status original del facilitador.

[La guía piloto](solana-willfolks-pilot.md) registra verify/settle de 0.01 USDC desde Squads el 27 de noviembre de 2026 y replay con la misma firma antes y después de reiniciar relayer/Redis. Es evidencia histórica del despliegue específico del fork, no prueba nueva de una compra comercial, rampa o red mainnet.

## 12. Errores y recuperación del cliente

El handler de dominio suele devolver `{error:{...contratoCore},detail?}`. El contrato Core contiene código, mensaje y recuperación; `detail` solo se publica para DomainError de estado <500. Errores Zod/formatos WebAuthn producen 400 con detalle resumido. Las rutas de gateway QR y Vendis tienen formatos propios; no asumir `recovery` en todo error.

| HTTP | Casos típicos |
| --- | --- |
| 400 | INVALID_INPUT, forma/firma/query/monto inválido |
| 401 | Bearer, token o firma de webhook inválidos |
| 403 | Scope insuficiente o ruta de operador para tercero |
| 404 | Recurso ajeno/inexistente, piloto no autorizado o módulo no registrado |
| 409 | DUPLICATE, IDEMPOTENCY_CONFLICT, transición incompatible; QR UNSUPPORTED |
| 410 | QUOTE_EXPIRED al crear pago nuevo |
| 422 | NETWORK_OR_ASSET, RECIPIENT, PAUSED, PAYMENT_LIMIT, BUDGET; validaciones mock |
| 429 | Cuota diaria de cuentas/operaciones patrocinadas agotada |
| 500 | INTERNAL_ERROR u otro error sin traducción específica |
| 502 | QR ALL_PROVIDERS_FAILED/PROVIDER_ERROR |
| 503 | Dependencia/capacidad no configurada, transacciones apagadas, readiness fallida; QR NO_PROVIDER |

Un timeout de red del cliente no demuestra que el servidor no haya aceptado la operación. Conservar clave idempotente y consultar/repetir el recurso apropiado. Para CCTP no hacer un burn nuevo por falta de ACK; para vault no cambiar reference para saltar una reserva; para Solana conciliar la signature durable antes de renovar un intento con evidencia.

## 13. Secuencias de integración

### Pago CCTP con wallet gasless

1. Consultar `/v1/auth/context` y `/v1/routes` y comprobar la red/capacidad de origen.
2. Crear quote; crear pago con `mode:gasless`, payer y clave estable.
3. Firmar `authorization.typedData` en la wallet y enviar `/authorization`.
4. Consultar el pago hasta SETTLED y verificar su recibo; ante incertidumbre conservar ID y consultar, sin otro burn.

### Cuenta EVM/Stellar

1. Emitir con referencia estable y owner público, usando `accounts:write`.
2. Consultar con `accounts:read` hasta ACTIVE.
3. Para pagar en modo account se requiere cuenta EVM del mismo tenant, fondos USDC y firma del owner sobre el challenge devuelto. Emitir una cuenta Stellar no añade un corredor de origen Stellar a CCTP.

### QR y desembolso

1. Emitir collection con reference de compra y consultar al emisor hasta el estado correspondiente.
2. El sistema comercial verifica importe, moneda, referencia y destinatario previstos y aplica su conciliación.
3. Un backend con credencial **operadora** puede solicitar el vault. La API de tercero no tiene ese permiso y no existe una orden que enlace automáticamente cobro y payout.

### Emisión Solana

1. Preparar con owner y createKey públicos diferentes.
2. Owner firma ownerMessage; createKey firma la transacción preparada.
3. Enviar submit y consultar/conciliar con espera progresiva hasta FINALIZED.
4. Mostrar el ATA como destino de depósito y el preview solo como estimación; mantener la rampa como no disponible y consultar capabilities/supported para x402. El piloto x402 admite verify/settle por los endpoints propios, con el sobre y requisitos autorizados por la wallet.

## 14. Servicios externos y superficies todavía ausentes

[RelayerClient](../src/modules/relayer/client.ts) consume en otro servicio: `GET /api/v1/health`, listado/consulta/balance de relayers, POST de transacciones, GET de transacción, POST Solana `sign-transaction` y plugin `/supported` GET, `/verify` y `/settle` POST. Son un contrato del fork externo, con auth de relayer y capacidades por versión. **Esos paths `/api/v1/...` pertenecen al relayer; el piloto expone únicamente el proxy `/v1/solana/x402/...` descrito arriba.**

Tampoco hay aquí endpoints implementados de OAuth/PKCE, mandatos/delegaciones, gestión de negocios/principals, ERC-8004, MCP/A2A, UserOperations/bundler/paymaster, órdenes de rampa Solana o corredores CCTP inversos. El proxy x402 SVM del piloto sí está implementado; no equivale a un gateway general de entrega de recursos comerciales. Los puertos y planes de arquitectura no deben usarse como una referencia de endpoints disponibles.

## 15. Cómo mantener esta referencia

Al añadir una ruta, revisar método/path completo tras prefijos, hook de scope/operador, condiciones de registro y disponibilidad, validación de servicio además de Zod, forma de respuesta/estado y efectos externos. Actualizar inventario y ejemplo; distinguir una capacidad registrada de una operación verificada en vivo. La colección [Postman](postman/README.md) es un apoyo que debe mantenerse alineado, no la fuente de registro de rutas.

Verificación de esta referencia: se extrajeron las operaciones del AST TypeScript y se compararon con las 50 filas del inventario, expandiendo también las rutas verify/settle registradas mediante un bucle, sin omisiones ni duplicados. Se construyó Fastify con SQLite en memoria: 50 operaciones presentes con mock QR y 34 sin proveedores QR, además del alias del simulador. No se abrieron puertos ni se hicieron peticiones a servicios externos; esto comprueba registro de rutas, no liquidación o comportamiento integral de cada endpoint.
