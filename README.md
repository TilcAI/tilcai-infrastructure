# tilcai-infrastructure

> Beta scope: EVM vaults registered per tenant only. Universal/global vault routing and Stellar/CCTP
> are retired from the runtime, HTTP API and worker. Historical sections below are references, not
> supported beta capabilities. See [tenant routing and acceptance](src/modules/tenants/README.md#beta-evm-vault-routing-by-tenant-inf-04).
> Capabilities stay off by default; INF-02 authorizes production tenant access, INF-09 rehearses migration,
> and INF-10 activates the instance. No implicit TilcAI liquidity or cross-tenant funding.


Backend e infraestructura de TilcAI: gateway, rieles de pago (x402 sobre Stellar y USDC crosschain con Circle CCTP V2), vault de desembolsos en Avalanche, cobro con QR Simple (mock), eventos para el tablero de monitorización, integración con el OpenZeppelin Relayer y, por fases, cuentas abstractas, paymasters, ERC-8004, MCP y A2A.

Guías detalladas en [`docs/`](docs/README.md): [organización y archivos](docs/organizacion-del-proyecto.md), [API y endpoints](docs/api-endpoints.md) y [redes, capacidades y nivel de realización](docs/redes-y-capacidades.md).

Plan y arquitectura completos: [`documentation/TILCAI_PLAN_ARQUITECTURA_BACKEND_INFRA_2026-10-02.md`](https://github.com/TilcAI/documentation/blob/main/TILCAI_PLAN_ARQUITECTURA_BACKEND_INFRA_2026-10-02.md).

> **Mainnet: pagos crosschain habilitados, sin auditoría.** Una instancia con `TILCAI_ENV=mainnet`
> corre junto a la de testnet (misma imagen, base, claves y puerto propios). En mainnet se documentó
> `TilcaiCctpRouter` (`0xf6a2EdE00c441863519C6B30A1eb2d04E61847AB`, Avalanche C-Chain), con el que se
> liquidó un pago real de 0.01 USDC hacia Stellar el 2026-10-10. El equipo confirma que RouterV2,
> las factories, los vaults y los verificadores también están desplegados; faltan sus direcciones y
> transacciones en el repositorio, y verificar su configuración y activación en la API. Ningún
> contrato propio tiene auditoría independiente. `MAINNET_TRANSACTIONS_ENABLED=false` deja la
> instancia en solo lectura. Estado, operación y pendientes en
> [`deploy/MAINNET_DEPLOYMENT.md`](deploy/MAINNET_DEPLOYMENT.md).

## Check-in · 1 de noviembre de 2026

Contexto para el equipo de lo que se hizo hoy sobre los issues asignados a OmarQV (con Claude Code). Detalle en cada PR y en `AGENT_HISTORY.md`.

**Entorno**
- [x] Node.js local en **24.22.1**, la misma versión mayor que la imagen (`deploy/Dockerfile`, `NODE_VERSION=24`). Con Node 22.16 fallaban 17 tests de `node:sqlite` (`column index out of range`). Con Node 24 `main` pasa 193/193, y cada PR, su suite completa.

**PRs abiertos** (todos con `npm test` y `npm run typecheck` en verde con Node 24)

| PR | Issue | Qué cambia | Tests | Ojo |
| --- | --- | --- | --- | --- |
| [#43](https://github.com/TilcAI/tilcai-infrastructure/pull/43) | N-04 [#30](https://github.com/TilcAI/tilcai-infrastructure/issues/30) | Si `TILCAI_API_KEYS` no se sincroniza, el proceso no arranca; antes seguía y la clave retirada quedaba activa. Sin claves en los logs. | 195/195 | — |
| [#44](https://github.com/TilcAI/tilcai-infrastructure/pull/44) | N-12 [#38](https://github.com/TilcAI/tilcai-infrastructure/issues/38) | `/health` como liveness; `/ready` como readiness por modo (relayer autenticado, red y tipo, sin pausa, firmante, submitter, worker); `?mode=transactional` antes de activar mainnet. | 208/208 | Apilado sobre #43: primero el merge de #43, después cambiar la base a `main`. |
| [#45](https://github.com/TilcAI/tilcai-infrastructure/pull/45) | N-11 [#37](https://github.com/TilcAI/tilcai-infrastructure/issues/37) | Retención del monitor: lo pendiente se conserva hasta `MONITOR_PENDING_MAX_DAYS` (90) con alerta; pasado eso, `monitor.gap` y la alerta `MONITOR_SINK_GAP`. Nunca una pérdida silenciosa. | 201/201 | Migración **8** (la 6 es de `feat/qr-providers-fallback` y la 7 de `feat/third-party-credentials`). En `migration-5.test.ts` quedarse con la versión que lee `MIGRATIONS`. |
| [#46](https://github.com/TilcAI/tilcai-infrastructure/pull/46) | N-07 [#33](https://github.com/TilcAI/tilcai-infrastructure/issues/33) | Análisis de escritor único en Cloud Run (`deploy/CLOUD_RUN_SINGLE_WRITER.md`), protocolo E0–E5 y herramienta `deploy/staging/n07-writer.mjs`. | 193/193 | **No cierra #33:** falta un staging autorizado. |

**Ya en vigor, aunque falten los merges**
- [x] No etiquetar revisiones de `tilcai` en Cloud Run: una revisión etiquetada queda encendida como segundo escritor. Está en `deploy/README.md`.
- [x] Publicar en Cloud Run sin pagos ni desembolsos en curso.

**Fuera de este repo**
- [x] tilcai-web (`feat/monitor-gap-til07`, 20 commits): el tablero entiende `monitor.gap` y la retención; TIL-07 deja solo Fuji como verificada; el portal documenta `/ready`, la retención, las claves y Cloud Run.

**Pendiente**
- [ ] Revisiones: joseemen11 y JHAMILCALI (#43, #45, #46), SaulChoque y joseemen11 (#44).
- [ ] N-07: proyecto de staging sin fondos autorizado por operación; correr E1–E5 con el script y adjuntar la evidencia en #33; decidir la topología y el RPO (D-06).
- [ ] Mitigación propuesta en N-07: no arrancar con la base vacía si hay réplica configurada (H5). Necesita su propio issue.

## Estado

| Capacidad | Estado |
| --- | --- |
| Soporte Mainnet — Avalanche C-Chain + Stellar Public Network | **Pagos crosschain operativos, sin auditoría**: instancia propia junto a testnet, router gasless desplegado y un pago real liquidado (2026-10-10). El equipo confirma el despliegue de RouterV2, factories, vaults y verificadores; faltan direcciones y transacciones, verificación on-chain y confirmación de su activación en la API. x402 requiere validación aparte. |
| Fase 1 — pago USDC Avalanche Fuji → Stellar Testnet (CCTP V2 + CctpForwarder) | **Implementado y verificado con transferencias reales** (2026-10-02). 25 tests unitarios + 3 de integración on-chain. |
| Origen gasless: el pagador firma EIP-3009 y el OZ Relayer envía el burn (`TilcaiCctpRouter`, Fuji `0x297ce6a2787484db4bB18A96a8F28A9881Fc163C`) | **Desplegado y verificado**: burn enviado por la cuenta del relayer; el pagador no gastó AVAX |
| Destino gasless: el Relayer envía `mint_and_forward` y paga el XLM | Verificado (fee account = firmante del relayer) |
| Vault de desembolsos: paga en USDC las compras cobradas fuera de la cadena (`TilcaiVault`, Fuji `0x841dD47Db3124839be1D878DD277e1b07D6932b6`) | **Desplegado** (2026-10-07). El relayer envía `disburse` y paga el gas; el contrato limita cada pago, el total diario y paga cada id una sola vez. 13 tests Foundry + 16 unitarios |
| Cobro con QR Simple: mock de la API de Vendis («QR Dinámico para Pagos» v1.3) con página «Simular depósito» | **Implementado como mock** (2026-10-09): no hay banco ni dinero. Verificado de extremo a extremo con optipagos-backend: QR → depósito simulado → notificación → desembolso del vault en Fuji |
| Monitorización: registro de eventos, recursos y alertas; avisos del relayer por webhook; envío firmado a tilcai-web | **Implementado** (2026-10-09). El receptor de avisos del relayer está probado con avisos firmados de prueba; falta apuntar el relayer real a TilcAI |
| Fase SCA, EVM — cuentas de contrato con passkey para terceros (`TilcaiAccountFactory`, Fuji `0x55a5b0ed47c5dfb168cfe2b431a56455576d51b8`; `TilcaiCctpRouterV2`, Fuji `0x09483803916e6cb2027741c9287361ad55507a66`) | **Desplegado en testnet y verificado** (2026-10-09, `npm run sca -- verify`): una cuenta emitida por la factory pagó USDC real de Fuji con una firma de passkey (ERC-1271 + ERC-7739). API `/v1/accounts`, claves por tercero con permisos y modo de pago `account`. **Sin auditar**; la verificación funcional descrita corresponde a testnet. En mainnet el despliegue está confirmado por el equipo, pendiente de documentar y verificar. Falta: delegación a claves de agente (M4) y envío de UserOperations |
| Fase SCA, Stellar — emisión de cuentas (`tilcai_account_factory`) y vault de USDC (`tilcai_vault`) | **Desplegado en testnet y verificado** (2026-10-09, `npm run stellar -- verify-account` y `verify-vault`): el relayer despliega la cuenta del tercero por la factory sin que el dueño tenga XLM, y desembolsa USDC desde el vault igual que en Avalanche. API `/v1/accounts` con `network:"stellar:testnet"` y `/v1/vault?network=stellar:testnet`. 17 tests de Soroban + 14 unitarios. **Sin auditar**; la verificación funcional descrita corresponde a testnet. En mainnet el despliegue está confirmado por el equipo, pendiente de documentar y verificar. Falta: delegación a claves de agente (M3) |
| Estructura de módulos de las fases 2–5 (`src/modules/*/ports.ts`) | Interfaces sin implementación |
| Contratos | EVM: `TilcaiCctpRouter`, `TilcaiVault`, `TilcaiAccountFactory` (+ `TilcaiAccount`) y `TilcaiCctpRouterV2` desplegados en Fuji (38 tests Foundry). Soroban: cuenta, factory, verificadores y política de límite sobre OpenZeppelin `stellar-accounts` 0.7.2, y `tilcai_vault` (19 tests; desplegados en Stellar Testnet salvo la política) |

## Modos de pago

| `mode` | Quién firma | Gas del burn en Fuji | Gas del mint en Stellar |
| --- | --- | --- | --- |
| `gasless` | Wallet del pagador firma EIP-3009 (`eth_signTypedData_v4`) | **Relayer** (`avalanche-fuji-relayer`) | **Relayer** (`stellar-example`) |
| `dev_gasless` | Clave de desarrollo (testnet) firma EIP-3009 | **Relayer** | **Relayer** |
| `external` | Wallet del pagador difunde `approve` + burn | Pagador (AVAX) | Relayer |
| `dev_signer` | Clave de desarrollo difunde el burn | Clave de desarrollo (AVAX) | Relayer |
| `account` | La passkey del dueño de una cuenta emitida por TilcAI firma el mismo EIP-3009 (ERC-1271) | **Relayer**, por `TilcaiCctpRouterV2` | **Relayer** |

En los modos gasless la firma del pagador compromete el destino CCTP completo (el nonce EIP-3009 es un hash de `paymentId`, importe, dominio, `mintRecipient`, `destinationCaller`, `maxFee`, finalidad y `hookData`). El relayer solo puede enviar exactamente lo firmado.

## Flujo de la fase 1

```
payer (Fuji)                TilcAI API + worker                          Circle Iris        Stellar (Relayer paga XLM)
  │  POST /quotes  ───────▶ ruta, fee (0 bps Standard), preflight trustline
  │  POST /payments ──────▶ AWAITING_BURN + llamadas sin firmar (approve exacto + depositForBurnWithHook)
  │  firma y difunde ─────▶ POST /payments/:id/burn {txHash}  → BURN_SUBMITTED (hash persistido)
  │                         worker: recibo + evento DepositForBurn == cotización → BURN_CONFIRMED
  │                         worker: atestación ─────────────────────────────▶ /v2/messages
  │                         decodifica el mensaje crudo y lo vuelve a verificar → ATTESTED
  │                         ¿nonce usado? sí → SETTLED; no → mint_and_forward vía Relayer → MINT_SUBMITTED
  │                         tx SUCCESS + nonce usado → SETTLED + recibo de pago ─────────────────▶ USDC al payTo
```

- El destinatario en el burn es **siempre** el `CctpForwarder` (como `mintRecipient` y `destinationCaller`), y el `G…` final viaja en `hookData`. Poner un `G…` directamente deja los fondos atascados.
- Un burn respalda como máximo un pago, y un nonce CCTP una sola liquidación (índices únicos).
- El mint es idempotente por el nonce de CCTP: se reintenta sin riesgo. Nunca se crea un segundo burn para un pago existente.
- Un burn no encontrado o una atestación que no coincide pasan a `UNCERTAIN` y no se mintean. Nunca se marcan `FAILED` sin evidencia.
- **Liquidación atómica (N-01):** `SETTLED`, su evento y el recibo se guardan en una sola transacción SQLite (`CrosschainRepository.settle`, con control de versión). Si cualquier escritura falla, el pago sigue en `MINT_SUBMITTED` y el worker lo reintenta; no hay esquema ni migración nueva.
  - *Anomalías históricas:* los pagos liquidados antes de este cambio podrían carecer de recibo si el proceso se interrumpió entre ambas escrituras. El worker no los vuelve a seleccionar y no se reparan automáticamente; se detectan con `SELECT p.id FROM crosschain_payments p LEFT JOIN payment_receipts r ON r.payment_id = p.id WHERE p.state = 'SETTLED' AND r.id IS NULL;` y requieren conciliación manual revisada por finanzas (contrastar `mint_tx_hash` en Stellar antes de emitir el recibo).

## Uso

```sh
npm install
cp .env.example .env         # completar RELAYER_API_KEY y, para pruebas, DEV_EVM_PAYER_PRIVATE_KEY
npm test                     # unitarios (sin red)
npm run typecheck
npm run relayer:check        # salud, auth, x402 /supported y relayer Stellar
npm run sca:preflight        # prerrequisitos de la fase SCA: Fuji, Stellar, relayer y herramientas (solo lectura)
npm run vault -- status      # el vault en la cadena: saldo, límites, dueño y operador
npm start                    # API (127.0.0.1:8787) + worker en un proceso
```

Pago de prueba de extremo a extremo (mueve fondos de **testnet**):

```sh
# gasless (el relayer paga el gas en las dos redes):
npm run xpay -- --amount 0.1 --to G…MERCHANT_CON_TRUSTLINE_USDC --gasless
# con la clave de desarrollo difundiendo el burn (necesita AVAX en Fuji):
npm run xpay -- --amount 0.1 --to G…MERCHANT_CON_TRUSTLINE_USDC
# con wallet externa: imprime las llamadas sin firmar
npm run xpay -- --amount 0.1 --to G… --payer 0x…
npm run xpay -- --payment payment_attempt_… --burn 0x…HASH
```

### API (v1)

Todas las rutas salvo `/health` y `/ready` exigen `Authorization: Bearer <clave>`. Cada clave pertenece a un
tercero (*tenant*) y lleva permisos:

- Las claves de `TILCAI_API_KEYS` son las del operador: permiso `payments` y acceso a lo que es de
  TilcAI (`/v1/vault`, `/v1/monitor`, `/v1/relayer`). Optipagos y optus-agentBE siguen igual.
  Cada arranque las sincroniza: quitar una de la lista la revoca. Si la sincronización falla (por
  ejemplo, un valor que ya es la clave emitida de un tercero), el proceso no arranca, porque
  seguir dejaría activa la clave retirada. Se corrige la lista con un valor nuevo y se reinicia.
- Las claves emitidas con `npm run tenant -- key` pertenecen a un tercero y solo ven lo suyo:
  `payments` para cotizar y pagar, `accounts:read` y `accounts:write` para sus cuentas. Nunca
  alcanzan el vault, el registro de eventos ni el relayer (403).
- Sin `TILCAI_API_KEYS`, solo loopback entra, como operador con todos los permisos (desarrollo).

| Método | Ruta | Descripción |
| --- | --- | --- |
| GET | `/health` | Liveness: 200 mientras el proceso vive, con el estado y el Relayer arriba/abajo como información |
| GET | `/ready` | Readiness: 200 si puede hacer lo que promete su modo, 503 si no, con cada comprobación. `?mode=transactional` hace las de pagos activos en una instancia de solo lectura |
| GET | `/v1/routes` | Rutas crosschain habilitadas |
| POST | `/v1/crosschain/quotes` | `{sourceNetwork:"eip155:43113", destinationNetwork:"stellar:testnet", amount:"1.25", payTo:"G…"}` |
| GET | `/v1/crosschain/quotes/:id` | Cotización |
| POST | `/v1/crosschain/payments` | Cabecera `Idempotency-Key`. `{quoteId, mode:"external"\|"dev_signer", payer?, orderId?}` → pago + `unsignedCalls` |
| POST | `/v1/crosschain/payments/:id/authorization` | Modo `gasless`: `{signature}` (65 bytes hex) de `authorization.typedData`. Modo `account`: `{webauthn:{authenticatorData, clientDataJSON, signature}}` (base64url, tal como lo devuelve el navegador) o `{signature}` con la firma ERC-1271 ya armada. TilcAI la verifica contra el pagador, la persiste y pide al relayer que envíe el burn |
| POST | `/v1/crosschain/payments/:id/burn` | `{txHash}` del burn difundido por la wallet externa (también rescata un pago gasless cuyo hash se perdió) |
| GET | `/v1/crosschain/payments/:id` | Estado detallado, `paymentState` compartido, enlaces, eventos y recibo |
| POST | `/v1/crosschain/payments/:id/reconcile` | Ejecuta un paso de conciliación inmediatamente |
| POST | `/v1/accounts` | Cabecera `Idempotency-Key`. `{network:"eip155:43113" \| "stellar:testnet", externalRef, owner}` → cuenta con su dirección definitiva. `owner`: `{kind:"webauthn-p256", publicKey, credentialId, rpId}` (ambas redes) o `{kind:"ed25519", publicKey}` (solo Stellar). Permiso `accounts:write` |
| GET | `/v1/accounts/:id` | La cuenta (`DEPLOYING` → `ACTIVE`), enlaces y eventos. Permiso `accounts:read` |
| GET | `/v1/accounts` | Las cuentas del tercero; filtros `externalRef`, `network`, `limit` |
| GET | `/v1/vault` | Identidad canónica, política y snapshot con importes atómicos. Requiere inspectionEnabled; `?network=` elige la red |
| POST | `/v1/vault/disbursements` | `VaultDisburseInput` de Core 0.3: `schema`, `vaultId`, `asset`, `to`, `amountAtomic`, `externalRef`, `idempotencyKey`. La cabecera `Idempotency-Key` debe coincidir. 201 persistido / 200 replay; sin envío en POST |
| GET | `/v1/vault/disbursements/:id` | `VaultInspectionResult`: obligación `PENDING`, `SETTLED` o `FAILED`, historial de intentos, reserva y evidencia; `submissionPerformed=false` |
| POST | `/v1/vault/disbursements/:id/inspect` | Consulta evidencia y puede actualizar el resultado; nunca envía |
| POST | `/v1/vault/disbursements/:id/reconcile` | `VaultReconciliationResult`; informa si este paso intentó enviar |
| GET | `/v1/relayer/status` | x402 `/supported` y relayer Stellar |
| GET | `/v1/monitor/events` | El registro de eventos: `?after=<seq>` para lo que vino después, sin `after` los últimos. Filtros `type` (exacto o prefijo `vault.`), `source`, `severity`, `limit` |
| GET | `/v1/monitor/stream` | Lo mismo en vivo (Server-Sent Events; `?after=<seq>` o `Last-Event-ID` para reanudar) |
| GET | `/v1/monitor/resources` | Proceso, base de datos, colas, relayer y vault ahora mismo, y las alertas activas |
| POST | `/v1/webhooks/relayer` | Avisos del OpenZeppelin Relayer. No usa clave Bearer: los firma el relayer (`X-Signature`) |
| — | `/mock/vendis/…` | Mock de QR Simple, solo con `QR_MOCK_ENABLED=true`. Usa los tokens de su propio `login` (ver abajo) |

Los errores usan el envelope `tilcai-shared-v2` de `tilcai-core` (`code`, `message`, `recovery`).

## Vault de desembolsos

Para vender USDC cobrando por fuera de la cadena (un QR bancario, una transferencia): quien
cobra confirma el pago y pide a TilcAI que entregue los USDC a la wallet del comprador.

Core **0.3.0** reemplaza el contrato de pagos anterior. No se aceptan `network`, `amount`
decimal ni `reference` en el POST. Ver [contrato y ejemplos vigentes](docs/inf-00-contrato.md)
y [procedencia del paquete publicado](docs/core-0.3.0.md).

El POST valida la capacidad y guarda obligación, reserva HELD, evento y outbox en una
transacción SQLite. Devuelve 201 sin llamar al relayer. El worker registra DISPATCHING antes
del envío, conserva cada intento y solo confirma SETTLED con recibo finalizado y evento que
coinciden con todos los términos congelados. UNKNOWN bloquea cualquier reenvío automático.
FAILED conserva la obligación/reserva hasta una liberación explícita respaldada por evidencia.
`externalRef` permanece único por tenant/entorno incluso tras fallo o rotación de vault.

Configurar `VAULT_POLICY_JSON` tras verificar vault, activo y operador. Admisión, envío,
reenvío e inspección están deshabilitados por defecto; la política es del operador y no
concede acceso a tenants externos. Mainnet mantiene además el interruptor global de
transacciones. La admisión usa límites por pago, día y saldo físico compartido por tenants.
El vault no aplica las cuotas patrocinadas de crosschain.

La migración 12 añade el nuevo ledger/outbox. Si hay registros en el ledger anterior,
el servicio exige conciliarlos y archivarlos antes de arrancar con una base reconfigurada;
no convierte ni borra pagos existentes. La rotación requiere conciliar con el adaptador de
la dirección original. Ver [operación y pendientes](docs/inf-00-contrato.md).

```sh
cd contracts/evm && forge build && cd ../..
npm run vault -- deploy --max 100 --daily 1000   # firma DEV_EVM_PAYER_PRIVATE_KEY; operador = cuenta RELAYER_FUJI_ID
# VAULT_FUJI=0x… en .env, y recargarlo enviando USDC de Fuji a esa dirección
npm run vault -- status
npm run vault -- withdraw --to 0x… --amount 5    # el dueño recupera fondos
```

La dirección del vault y la clave de la API permiten pagar hasta los límites del contrato:
`TILCAI_API_KEYS` debe estar definida en cualquier despliegue que tenga `VAULT_FUJI`.

## Cuentas de contrato (fase SCA, EVM)

TilcAI emite y patrocina cuentas para los usuarios de un tercero; **nunca es firmante** de una
cuenta que emite. El dueño es una passkey que no sale del dispositivo del usuario.

```
tercero (Optipagos)                TilcAI API + worker                OZ Relayer          Avalanche Fuji
  │ POST /v1/accounts {clave pública de la passkey}
  │                          ──▶ dirección = factory.getAddress(clave, salt) → DEPLOYING
  │ ◀── dirección definitiva      envía factory.createAccount ──────▶ paga el gas ──▶ TilcaiAccount (clon)
  │                               worker: la dirección tiene código → ACTIVE
  │ POST /v1/crosschain/payments {mode:"account", payer}
  │ ◀── authorization.account.challenge
  │ passkey: navigator.credentials.get({challenge})
  │ POST …/authorization {webauthn} ─▶ isValidSignature en la cadena ─▶ router v2 ──▶ USDC → CCTP
```

- **La dirección compromete al dueño.** Sale de la clave pública, el tercero y su `externalRef`:
  nadie puede desplegar ahí otra cuenta, y pedirla dos veces devuelve la misma. Puede recibir
  fondos antes de estar desplegada; para firmar necesita estar `ACTIVE`.
- **Qué firma la passkey.** Nunca el hash de la aplicación a secas: un `TypedDataSign` (ERC-7739)
  que envuelve el mensaje y nombra la cuenta, así una firma no vale en otra cuenta de la misma
  passkey. La cuenta exige verificación del usuario (huella o PIN), `webauthn.get` y firma con `s` baja.
- **Pagos.** La cuenta paga USDC con EIP-3009 y firma `bytes` (`transferWithAuthorization` directo,
  o `TilcaiCctpRouterV2` para CCTP): quien envía la transacción solo entrega lo firmado.
- **Cupos.** Cada tercero tiene un cupo diario de cuentas; agotado, `POST /v1/accounts` responde
  429 `BUDGET` y no guarda nada. Un despliegue rechazado se reintenta y avisa al panel
  (`account.deploy_delayed`); la cuenta nunca se da por perdida.

```sh
cd contracts/evm && forge build && cd ../..
npm run sca -- deploy          # factory y router v2; firma DEV_EVM_PAYER_PRIVATE_KEY
# ACCOUNT_FACTORY_FUJI=0x… y CCTP_ROUTER_V2_FUJI=0x… en .env
npm run sca -- status
npm run sca -- verify          # emite una cuenta de prueba y la hace pagar 0.01 USDC con firma de passkey
npm run tenant -- create --name Optus
npm run tenant -- key --tenant tenant_… --label backend --scopes payments,accounts:read,accounts:write
```

Los contratos no están auditados. Los comandos y variables Fuji de este ejemplo corresponden a
testnet; la configuración y la verificación de sus despliegues en mainnet se describen en
[`deploy/MAINNET_DEPLOYMENT.md`](deploy/MAINNET_DEPLOYMENT.md).

## Monad Testnet

Monad Testnet (`eip155:10143`, dominio CCTP 15) es otra red de origen EVM junto a Avalanche Fuji,
solo en el entorno testnet. Un pago crosschain empieza en la red de su cotización
(`sourceNetwork`) y todo lo que necesita —router, relayer, cuentas, vault— es el de esa red;
el destino sigue siendo Stellar. `GET /v1/routes` lista una ruta por red de origen e indica qué
modos admite con lo desplegado.

| Pieza | Monad Testnet |
| --- | --- |
| USDC | `0x534b2f3A21130d7a60830c2Df862319e593943A3` (6 decimales; dominio EIP-712 `USDC` / `2`, no `USD Coin` como en Fuji) |
| CCTP V2 | `TokenMessengerV2` y `MessageTransmitterV2` con las mismas direcciones CREATE2 de todo testnet; Iris sandbox cotiza 15 → 27 |
| EntryPoint ERC-4337 v0.9 | `0x433709009B8330FDa32311DF1C2AFA402eD8D009` (verificado con `npm run sca:preflight -- --network monad-testnet`) |
| Passkeys | el precompile P-256 en `0x…0100` verifica una firma válida |
| Relayer | `monad-testnet-relayer` (`RELAYER_MONAD_TESTNET_ID`), paga el gas en MON |
| RPC | `https://testnet-rpc.monad.xyz`; limita `eth_getLogs` a 100 bloques, que el vault respeta (`maxLogRange`) |

Sin contratos propios, Monad admite `external` y `dev_signer`. Para el resto se despliegan con la
clave de desarrollo (necesita MON y, para `verify`, USDC de Monad) y se anotan las direcciones:

```sh
npm run sca:preflight -- --network monad-testnet     # solo lectura
npm run sca -- deploy-router --network monad-testnet  # TilcaiCctpRouter → CCTP_ROUTER_MONAD_TESTNET (modo gasless)
npm run sca -- deploy --network monad-testnet         # factory + router v2 → ACCOUNT_FACTORY_… y CCTP_ROUTER_V2_… (modo account)
npm run sca -- verify --network monad-testnet         # una cuenta paga con firma de passkey
npm run vault -- deploy --network monad-testnet       # TilcaiVault → VAULT_MONAD_TESTNET (operador = monad-testnet-relayer)
npm run xpay -- --amount 0.01 --to G… --source eip155:10143 --gasless
E2E_API_URL=… npm run e2e:gasless -- --amount 0.01 --to G… --source eip155:10143
```

x402 en Monad necesita además la red `eip155:10143` en la configuración del plugin del relayer
(`deploy/relayer/config/config.json` ya la trae).

## Stellar: cuentas y vault (fase SCA)

Lo mismo que en Avalanche, en Soroban, con los mismos contratos de OpenZeppelin `stellar-accounts`
como base y la misma API. Cambia la red en la petición: `network:"stellar:testnet"`.

- **Cuentas.** `tilcai_account_factory` despliega `tilcai_account` en una dirección derivada de la
  clave del dueño y de un salt (`sha256(dominio ‖ tipo ‖ firmante ‖ salt)`): se conoce antes de
  desplegar, compromete al dueño y desplegar no exige autorización, así que paga el relayer. El
  dueño es un firmante externo: una clave **Ed25519** (un keypair de Stellar) o una **passkey**
  P-256 que verifica el contrato `webauthn-verifier`. TilcAI no queda como firmante ni como
  administrador de nada. La cuenta no es actualizable.
- **Vault.** `tilcai_vault` reproduce `TilcaiVault`: un pago por `disbursementId`, tope por pago y
  por día UTC, pausa, retiro del dueño, cambio de operador y de dueño en dos pasos. El operador es la
  cuenta del relayer y autoriza como fuente de la transacción. Paga a cuentas `G…` (con trustline
  de USDC) y a contratos `C…` (sin trustline, como las cuentas emitidas por la factory).
- **Mismo servicio.** `VaultDisbursementService` sirve a las dos redes: un servicio por red sobre
  el mismo repositorio, cada uno concilia solo lo suyo. En Stellar un ledger cerrado es final, así
  que basta una confirmación; el registro `payout(id)` del contrato decide si un id se pagó, y el
  evento `disbursed` aporta el hash mientras el nodo lo conserve.

```sh
cd contracts/soroban && cargo test && cd ../..            # 19 tests (antes: stellar contract build, para que existan los wasm)
npm run stellar -- relayer                                 # cuenta G… del relayer: operador del vault
contracts/soroban/deploy-testnet.sh --source <identidad> --operator G… [--owner G…] [--max 100] [--daily 1000]
# ACCOUNT_FACTORY_STELLAR=C… y VAULT_STELLAR=C… en .env; recargar el vault enviándole USDC a la dirección C…
npm run stellar -- status
npm run stellar -- verify-account                          # emite una cuenta de prueba por el relayer y comprueba su regla owner
npm run stellar -- verify-vault --pay G… --amount 0.1      # comprueba los topes y hace un desembolso real
```

Contratos en Stellar Testnet (2026-10-09): factory `CCQCZQGQTUESUBMBPKQWHDZYKAVKFIL3VHZGV2YRCJ4Q7AYA5OWRU2ZB`,
verificador Ed25519 `CDKHWRLYZRCLJK4CJY7C5G76AII77AUSMNIHWZIDIT5EMAJOBXF65QYP`, verificador WebAuthn
`CBBPAL5S7XWTXZYSNLMQAQQ6QJYW3HMDWWJ2BGKPX6K2VOVGJQM2RWC6`, vault `CDQ5KG2WCKHOI5MXGNB6X4662ONAWOZUGZFA7HTG6VAZPVU7MBLOAVI6`
(dueño: una cuenta de desarrollo; **en producción, una multifirma o una cuenta inteligente**: puede vaciar el vault).
El estado de Soroban expira: una cuenta o un vault sin uso se archivan hasta restaurarlos. Cada
llamada al vault y a la factory extiende su TTL; el vault extiende también el de cada pago.

## QR Simple (mock)

Para cobrar en bolivianos con el QR del banco sin tener todavía un proveedor: TilcAI hace de
pasarela y responde como la API de **Vendis, «QR Dinámico para Pagos» v1.3**. Quien integra
contra el mock integra contra Vendis: cambia la URL base y las credenciales. No hay banco ni
dinero; un pago ocurre cuando alguien pulsa **Simular depósito**.

```
optipagos (quien cobra)              TilcAI · /mock/vendis                    navegador
  │ POST api/v1/login ─────────────▶ token (vigencia: un año)
  │ POST api/v1/devices/simple-qr/generate ─▶ qr_image (PNG en base64), qr_url, qr_id   → Pendiente
  │                                  GET /mock/vendis/  ◀──────────── «Simular depósito» (un botón)
  │ POST …/simple-qr/callback ◀───── {payment_date, payment_amount, qr_id, payment_name, payment_bank}
  │      responde {success:true}     reintenta 3 veces (5 s, 15 s, 45 s)                 → Pagado
  │ GET  api/v1/devices/simple-qr/get/<qr_id> ─▶ {status, payments[]}   (por si el aviso se pierde)
```

| Método | Ruta (bajo `/mock/vendis`) | Qué hace |
| --- | --- | --- |
| POST | `/api/v1/login` | `{email, password, token_name}` → `{access_token}`. Error: `401 {"message":"Credenciales Inválidos"}` |
| POST | `/api/v1/devices/simple-qr/generate` | `Bearer <token>`. `{device_id, amount, modify_amount, is_multi_use, qr_expiration:"Y-m-d H:i:s", description}` → `{success, data:{qr_image, qr_url, qr_id}}` |
| GET | `/api/v1/devices/simple-qr/get/<qr_id>` | `Bearer <token>` → `{success, data:{status, payments}}`. `status`: `Pendiente`, `Pagado`, `Anulado` o `Fallido` |
| GET | `/qr-image/<archivo>` | La imagen de `qr_url` |
| GET | `/` | La página con el botón **Simular depósito** (`?qr=<qr_id>` elige otro QR pendiente) |
| GET | `/simulate/pending` | Los QR que esperan pago |
| POST | `/simulate/deposit` | `{qr_id?, amount?, payment_name?, payment_bank?}`: paga el QR (sin `qr_id`, el pendiente más reciente) y envía el aviso |

- **El QR** tiene la forma de un QR Simple real: un bloque opaco en base64, una barra y un
  identificador, con el distintivo «$» en el centro. Lleva corrección de errores H: quien
  rediseñe la tarjeta puede tapar el centro con su marca y se sigue leyendo lo mismo.
- **Contenido fijo** (demos): con `QR_MOCK_PAYLOAD`, o un archivo `qr-mock-payload.txt` junto a
  `DATABASE_PATH` (`QR_MOCK_PAYLOAD_FILE` lo cambia), toda imagen de QR codifica ese contenido,
  por ejemplo el de un QR real de banco, con el mismo dibujo de siempre. Cada QR conserva su id,
  su estado y su URL de imagen.
- **Fechas** en hora de Bolivia (UTC−4), como las entrega un servicio boliviano; montos en
  bolivianos con dos decimales.
- **El aviso** va a `QR_MOCK_CALLBACK_URL` con el token del QR en `Authorization`. Se da por
  entregado con un `2xx` y `{"success": true}`. Quien lo recibe debería confirmar el pago
  consultando el estado del QR antes de entregar nada: el aviso solo dispara la consulta.
- **El simulador** se abre sin clave desde el propio equipo. Desde otro, con
  `?key=<QR_MOCK_SIMULATOR_KEY>` o una clave de `TILCAI_API_KEYS`.
- Lo que el mock decide por su cuenta, porque la documentación no lo dice: un QR vencido sin
  pagar pasa a `Anulado`, y un QR de monto abierto se paga con Bs 10.00 si nadie indica otro.

```sh
QR_MOCK_ENABLED=true QR_MOCK_EMAIL=caja@ejemplo.bo QR_MOCK_PASSWORD=… \
QR_MOCK_CALLBACK_URL=http://localhost:3200/api/v1/devices/simple-qr/callback npm start
# abrir http://127.0.0.1:8787/mock/vendis/
```

## Cobro con QR bancario: pasarela con fallback

`POST /v1/qr` emite un QR con un proveedor principal (Banco Económico, Red Enlace ATC QR Simple o
QR MLD) y, si falla, con el siguiente de `QR_PROVIDERS`. Con `QR_MOCK_ENABLED=true` el mock
reemplaza a todos; con `false`, los reales. Funcionamiento, restricciones de campos de cada API,
pruebas y pendientes: [`docs/qr-providers.md`](docs/qr-providers.md). `npm run qr -- probe` emite
un QR por proveedor.

## Monitorización

TilcAI anota en su base lo que le pasa y lo que le cuentan, y lo envía a `tilcai-web`, que lo
muestra en el tablero. La explicación completa, con el contrato y los pasos para conectarlos,
está en [`documentation/2-ARQUITECTURA/TILCAI_MONITORIZACION_EVENTOS_BACKEND_FRONTEND_2026-10-09.md`](https://github.com/TilcAI/documentation/blob/main/2-ARQUITECTURA/TILCAI_MONITORIZACION_EVENTOS_BACKEND_FRONTEND_2026-10-09.md).

```
servicios (pagos, vault, API) ─┐
avisos del relayer (webhook) ──┼─▶ monitor_events (SQLite, seq creciente) ─▶ POST firmado ─▶ tilcai-web
mock de QR Simple ─────────────┤        ▲                                    (reintenta; no pierde orden)
foto de recursos cada 30 s ────┘        └── GET /v1/monitor/events · /stream · /resources
```

- **Eventos** (`tilcai-monitor-v1`): `{seq, id, type, source, severity, subject, summary, data, at}`.
  Los tipos están en [`src/modules/monitor/domain.ts`](src/modules/monitor/domain.ts):
  `system.*`, `resources.snapshot`, `alert.*`, `api.request_rejected`,
  `crosschain.payment.*`, `vault.disbursement.*`, `relayer.*` y `qr.*`.
- **Recursos**: memoria, CPU y retraso del event loop del proceso; tamaño de la base y filas por
  estado de cada cola; saldo de gas y estado de cada relayer; saldo, límites y pausa de cada vault
  (Fuji y Stellar; las alertas del segundo llevan la red: `VAULT_EMPTY:stellar:testnet`).
- **Alertas**: lo que está mal ahora (`VAULT_EMPTY`, `VAULT_LOW`, `RELAYER_DOWN`,
  `RELAYER_LOW_GAS:<id>`, `MONITOR_SINK_FAILING:web`, `MONITOR_BACKLOG_RETAINED:web`,
  `MONITOR_SINK_GAP:web`…). Un evento cuando aparece y otro cuando se resuelve, no uno por cada foto.
- **Envío a tilcai-web**: por lotes, en orden y al menos una vez. El cursor solo avanza con un
  `2xx`, así que un tablero caído recibe después todo lo que se perdió, si vuelve dentro de
  `MONITOR_PENDING_MAX_DAYS` (90 días). Cada envío va firmado:
  `X-Tilcai-Signature: v1=HMAC-SHA256(secreto, "<X-Tilcai-Timestamp>.<cuerpo>")`.
- **Retención**: lo que todos los receptores configurados ya recibieron se borra a los
  `MONITOR_RETENTION_DAYS` (14). Lo que alguno todavía no recibió se conserva, y desde el día 14
  se levanta `MONITOR_BACKLOG_RETAINED:<receptor>`. Pasados `MONITOR_PENDING_MAX_DAYS` también se
  borra, pero la pérdida nunca es silenciosa: queda un evento `monitor.gap` con las posiciones y la
  cantidad, la alerta `MONITOR_SINK_GAP:<receptor>`, y el siguiente envío lleva
  `gap: {fromSeq, toSeq, count, prunedAt}` hasta que el receptor lo acepta. Un receptor que ya no
  está configurado (sin `MONITOR_WEB_URL`) no retiene nada. Estos eventos son del tablero; no son
  recibos financieros.
- **Avisos del relayer**: se guardan una vez (por su `id`) y, si la transacción la envió
  TilcAI, enlazan con su pago o su desembolso. Sirven para ver, no para decidir: un pago solo
  se liquida cuando TilcAI comprobó la cadena.
- Emitir un evento nunca rompe ni retrasa un pago: si no se puede guardar, se registra en el log
  y se sigue. El envío al tablero y el reloj del mock corren en un bucle aparte del de
  conciliación.

## Despliegue

TilcAI necesita el OpenZeppelin Relayer (con el plugin `x402`) y un Redis para el relayer.

**En contenedores** (un host con Docker Compose, Google Cloud Run, AWS o Azure): imágenes,
configuración del relayer y guía en [`deploy/`](deploy/README.md).

```sh
cp deploy/.env.example deploy/.env       # completar los secretos
./deploy/build.sh
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d
```

**Sin contenedores**, TilcAI y el Relayer comparten host: `RELAYER_URL=http://localhost:8080`, `API_HOST=127.0.0.1`. Para probar desde otra máquina de la LAN: `RELAYER_URL=http://192.168.1.57:8080`.

```ini
# /etc/systemd/system/tilcai.service (ejemplo)
[Service]
WorkingDirectory=/opt/tilcai/tilcai-infrastructure
EnvironmentFile=/opt/tilcai/tilcai-infrastructure/.env
ExecStart=/usr/bin/npm start
Restart=always
User=tilcai
```

## Estructura

```
src/
  config/            env validado (zod), registro de redes CAIP-2 y direcciones CCTP verificadas
  db/                SQLite (node:sqlite, WAL) + migraciones; repositorios detrás de interfaces (Postgres en fase 2)
  shared/            importes atómicos exactos, hex, IDs tilcai-shared-v1, errores de dominio, logger
  modules/
    crosschain/      FASE 1: cctp/ (encoding, decoder V2, Iris), adapters/ (viem, Soroban, submitters), service, verify
    vault/           desembolsos del vault de cada red: service (conciliación), repository, adapters/ (viem, Soroban)
    stellar/         lectura de Soroban (simulación, estado) y envío de llamadas por el relayer
    monitor/         registro de eventos, foto de recursos y alertas, avisos del relayer, envío a tilcai-web
    qrsimple/        mock de QR Simple (API de Vendis): tokens, QR, pagos simulados, callback y su página
    relayer/         cliente HTTP del OpenZeppelin Relayer (transacciones Stellar, plugin x402)
    principals/ agents/ businesses/ commerce/ identity/ policies/ budgets/
    authorization/ signers/ payments/ receipts/             puertos de las fases 2–5
    tenants/         terceros: claves con permisos y cupos diarios (CLI `npm run tenant`)
    accounts/        fase SCA: emisión de cuentas (service), evm/ (firma de passkey, factory), stellar/ (factory Soroban), repositorio
    connectors/mcp  connectors/a2a  jobs/
  apps/              api (Fastify), worker, all-in-one, cli (xpay, relayer:check, sca:preflight, sca, vault, stellar, tenant)
contracts/evm        Foundry: TilcaiCctpRouter, TilcaiVault, TilcaiAccount + TilcaiAccountFactory y TilcaiCctpRouterV2 (desplegados en Fuji)
contracts/soroban    Cargo: cuenta, factory, vault, verificadores y política de límite (OpenZeppelin); política propia pendiente (M3)
test/unit            174 tests sin red     test/integration   relayer y e2e reales (se omiten sin credenciales)
deploy/              imágenes Docker de TilcAI y del relayer, compose del stack y manifiestos de Cloud Run
```

## Entrega publicada · 2026-11-02 UTC

| Rama | Cambios y alcance |
| --- | --- |
| `feat/qr-providers-fallback` | Gateway QR; `dfb7006` genera el PNG desde payload; `e064378` publica configuración bancaria y de despliegue |
| `fix/saulchoque-vault-soroban-2026-11-01` | `73805cc` implementa evidencia de payout (#28), reservas concurrentes (#35) y validaciones/manifiesto Soroban (#42); documentación en `f2cf032` |
| `feat/third-party-credentials` | `60e3199` añade caducidad, entorno, permisos, rotación/revocación por CLI e introspección propia; `b47165e` incorpora la rama de correcciones |

Las correcciones Vault/Soroban están integradas por #48. La integración de credenciales añade `GET /v1/auth/context`, caducidad y rotación. Migraciones: 6 QR, 7 cuotas patrocinadas, 8 credenciales; no se modifican migraciones aplicadas.
Las issues #28/#35/#42 conservan pendiente la revisión independiente; #32 tiene evidencia de archivo/restauración local y mantiene pendiente la decisión D-05.

QR Simple genera la imagen desde el payload configurado no vacío o, si falta, el propio del
código, tanto en desarrollo como en producción. `bank-qr.png` está versionado pero ya no se
usa como imagen fija. Las 15 pruebas específicas pasaron. El simulador no acredita un abono bancario.
`BANECO_BASE_URL` usa producción por defecto; configurar explícitamente certificación cuando corresponda.
Compose mainnet incorpora `MAINNET_TAILSCALE_IP` además de loopback/bridge; configurar la IP del host.

Evidencia previa de credenciales: 206 tests backend, 5 Python de despliegue y 12 Rust Vault,
además de typecheck. Estas cifras pertenecen a las ramas y ejecuciones documentadas; no
representan un recuento actualizado de todas las ramas combinadas.
[Resultados y pendientes](https://github.com/TilcAI/documentation/blob/main/3-CONSTRUCCION/ESTADO_REPOSITORIOS_2026-11-01.md) · [QR/configuración](https://github.com/TilcAI/documentation/blob/main/3-CONSTRUCCION/QR_PAYLOAD_Y_CONFIGURACION_2026-11-02.md) · [Credenciales](https://github.com/TilcAI/documentation/blob/main/3-CONSTRUCCION/CREDENCIALES_TERCEROS_IMPLEMENTACION_2026-11-01.md).
La [facturación SIN](https://github.com/TilcAI/documentation/blob/main/2-ARQUITECTURA/TILCAI_FACTURACION_SIN_2026-11-01.md) sigue siendo diseño y requiere habilitación e implementación.

## Despliegue continuo en servidor

`main` ejecuta lint, typecheck, tests y smoke de la imagen Docker antes de publicarla
y desplegarla en `saul-tilcai-lor`. Redis y relayer se ejecutan en Docker; los secretos
permanecen fuera de Git. Operación, rollback y smoke bancario en
[deploy/server/README.md](deploy/server/README.md).

## Contratos centralizados · Core 0.1.0

Esta rama consume entradas compiladas de Core y conserva separados los módulos experimentales.
Consultar [integración, compatibilidad y distribución](docs/CORE_INTEGRATION.md).
Core se descarga desde GitHub Packages con autenticación; no requiere un clon hermano.

### Dependencia privada Core

Core se instala desde GitHub Packages, versión exacta `@tilcai/core@0.1.0`, usando el alias `tilcai-core`. Se requiere `NODE_AUTH_TOKEN` con acceso de lectura; no hace falta clonar Core. Consulta [configuración local, CI y Docker](docs/CORE_INTEGRATION.md).

## Credenciales de terceros

[Guía de operación y actualización](docs/third-party-credentials.md) · [Decisión API keys/OAuth](docs/third-party-auth-plan.md). Las claves emitidas tienen entorno y vencimiento; la rotación es atómica y la introspección solo muestra la credencial propia.

## Tipo de cambio BOB/USDC

[Servicio FX](docs/exchange-rates.md): proveedores intercambiables, caché, vigencia y
fallback sin tasa fija. `GET /v1/fx/rates` y `POST /v1/fx/quotes` requieren scope payments
y funcionan en mainnet/testnet. Bolivia P2P USDT/BOB se cruza con spot USDC/USDT; son
referencias indicativas. Configurar `FX_BOLIVIA_P2P_API_KEY` y, para redundancia de origen
BOB, fuentes adicionales en `FX_FALLBACKS`.
## Inicio de integración Solana (experimental)

El primer incremento emitió una SCA Squads + ATA USDC Devnet mediante el fork OpenZeppelin,
con evidencia finalizada, sin habilitar nuevas rutas HTTP. [Herramienta y pasos reproducibles](tools/solana/README.md).
Con el core hermano compilado y dependencias de la herramienta instaladas, ejecutar
`npm run typecheck:solana` y `npm run test:solana`. Las suites normales conservan su comando `npm test`.

La migración 10 conserva las cuentas existentes y distingue direcciones no EVM por mayúsculas:
índice único, lookup e identidad inmutable. EVM conserva comparación sin distinguir mayúsculas.
Debe aplicarse mediante el mecanismo normal de migraciones y el procedimiento de respaldo previo
de cada despliegue. La emisión productiva Solana,
sesiones, rampa, x402 y CCTP desde SCA siguen pendientes del gate de compatibilidad.

[API Solana Devnet para el piloto Willfolks](docs/solana-willfolks-pilot.md) · firma de wallet, emisión mediante el fork y estimación BOB→USDC.
