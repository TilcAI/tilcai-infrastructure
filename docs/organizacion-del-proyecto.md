# Organización de tilcai-infrastructure: directorios y archivos

Revisión: **1 de diciembre de 2026**. Base de código: `0e3c1b55c4c82b02e4baa45d656e9fecf9c961c0` (`main`), más el árbol local existente. Alcance: los **303 archivos de proyecto** seguidos o visibles a Git al iniciar la revisión, más los **cuatro documentos** creados por esta tarea. No se inspeccionaron secretos `.env`, dependencias instaladas ni datos de operación. La documentación describe el código y la evidencia guardada; no certifica servidores o cadenas en vivo. Actualización de integración: `251dd8d` conserva esta documentación y se combinan los cambios de `54a95be`/`7eeb859` de origin/main (facilitador x402 Solana y evidencia histórica). Los archivos descritos como locales previos quedaron versionados en `251dd8d`; se conserva su procedencia histórica.

Lecturas relacionadas: [API y endpoints](api-endpoints.md), [redes y capacidades](redes-y-capacidades.md), [índice](README.md).

## 1. Qué hace este proyecto

Es el backend de infraestructura de TilcAI. Expone HTTP, conserva estados durables y coordina transacciones con un OpenZeppelin Relayer externo. Sus funcionalidades implementadas incluyen pagos USDC **EVM→Stellar por CCTP V2**, emisión de cuentas EVM/Soroban, desembolsos de vaults, gateway QR, referencias FX BOB/USDC, autenticación de integraciones y observabilidad. Solana tiene un **piloto independiente de emisión Squads v4+ATA en Devnet**, con proxy x402 piloto y evidencia histórica de liquidación desde Squads, pero sin rampa o CCTP Solana completos.

La API key identifica a un **tenant** (integración), no al propietario criptográfico de la cuenta de un usuario. El owner autoriza con passkey/clave pública según la red; el relayer patrocina y envía. El vault es tesorería del operador para desembolsos, diferente de las cuentas emitidas y sin saldo segregado por tenant en este backend.

## 2. Mapa de directorios principales

```text
tilcai-infrastructure/
├── .github/              instrucciones Copilot y pipeline
├── contracts/
│   ├── evm/              contratos Solidity y pruebas Foundry
│   └── soroban/          contratos Rust/Soroban y desplegador testnet
├── deploy/               imágenes, stacks y guías de operación
│   ├── cloud-run/        plantillas Cloud Run
│   ├── relayer/          imagen/configuración del fork externo
│   ├── server/           servidor, SSH y archivos locales de proxy/túnel
│   └── staging/          experimento de escritor único
├── docs/                 referencias, guías y evidencia histórica
│   ├── evidence/         resultados Core/RPC del laboratorio TTL
│   └── postman/          cliente de API de ejemplo
├── scripts/              verificaciones operativas HTTP
├── src/
│   ├── apps/             entradas API, worker y CLIs
│   ├── config/           entorno y registro de redes
│   ├── db/               apertura SQLite y migraciones
│   ├── mainnet/          preparación y verificación de artefactos
│   ├── modules/          dominio, servicios, puertos y adaptadores
│   ├── shared/           cantidades, IDs, reloj, errores, bytes y logs
│   └── app-context.ts    construcción de todas las dependencias
├── test/
│   ├── fixtures/         datos versionados de compatibilidad
│   ├── integration/      pruebas contra servicios/redes reales
│   ├── local/            laboratorio Core/RPC TTL
│   ├── support/          fakes, harness y procesos auxiliares
│   └── unit/             comportamiento offline y concurrencia SQLite
└── tools/solana/          calificación experimental con paquete propio
```

## 3. Cómo se conectan las capas

```mermaid
flowchart TD
  Client[Cliente de una integración] --> API[Fastify: auth, scopes, validación]
  API --> Service[Servicios de módulos]
  Worker[Worker de reconciliación] --> Service
  Service --> Repo[Repositorios SQLite]
  Service --> Adapter[Adaptadores EVM / Stellar / Solana]
  Adapter --> Relayer[OpenZeppelin Relayer externo]
  Adapter --> Reads[RPC / Horizon / Iris]
  Relayer --> Chain[Red blockchain y contratos]
  Service --> Monitor[Monitor durable]
  Monitor --> Web[SSE / polling / push HMAC a tilcai-web]
  API --> Banks[Gateway QR y proveedores bancarios]
  API --> FX[FX indicativo]
```

1. Las entradas de `src/apps` cargan el entorno y llaman `createAppContext`. Ese archivo abre SQLite, aplica migraciones y sincroniza las claves legacy antes de escuchar.
2. Fastify autentica el Bearer, resuelve tenant/scopes, valida el JSON y llama al servicio. El handler no contiene la máquina completa del pago.
3. El servicio aplica invariantes e idempotencia y persiste mediante repositorios; los adaptadores traducen acciones/lecturas a cada cadena o proveedor.
4. El relayer conserva el firmante de patrocinio y envía transacciones. No está implementado en este repo: aquí se construye su imagen a partir de un **fork con commit fijado** y se consume su REST.
5. El worker consulta operaciones pendientes y avanza con evidencia. Un ACK, un webhook o un hash no equivalen automáticamente a liquidación. El piloto Solana se concilia mediante su endpoint explícito.
6. Los eventos del monitor explican el proceso al tablero. Los recibos de pago, eventos financieros y registro de monitor son estructuras diferentes.

### Ejemplo de lectura: pago CCTP

`apps/api/server.ts` → `crosschain/service.ts` → `crosschain/repository.ts` y adaptador de origen → Iris/`verify.ts` → adaptador Stellar/relayer → estado SETTLED y recibo atómico. El worker reanuda los pasos tras la respuesta HTTP. Los contratos Router permiten burn gasless; el forwarder Circle entrega al receptor Stellar.

### Ejemplo de lectura: compra cobrada fuera de cadena

`qrcollect` permite emitir/consultar un cobro BOB y `fx` obtener una referencia de tasa. `vault` permite al **operador** pedir una entrega USDC. **El código no enlaza automáticamente estos tres módulos en una orden comercial firme y conciliada**: el consumidor conserva responsabilidades de verificación del cobro y correspondencia compra→payout. No debe usarse la simulación mock como evidencia bancaria.

## 4. Convenciones para leer los módulos

| Nombre | Responsabilidad habitual | Qué no garantiza por sí solo |
| --- | --- | --- |
| `domain.ts` | Entidades, estados y reglas puras | Persistencia o ruta HTTP |
| `ports.ts` | Interfaces entre dominio y servicios externos | Implementación de cada interfaz |
| `service.ts` | Casos de uso, coordinación y reintentos | Despliegue/configuración de contratos |
| `repository.ts` | SQL y garantías durables | Réplicas distribuidas o ledger contable general |
| `adapters/`, `providers/` | Traducción a una cadena/proveedor | Activación en el contexto actual |
| `routes.ts`, `*-routes.ts` | HTTP, validación y respuesta pública | Disponibilidad de la dependencia |
| `README.md`/informes fechados | Uso, decisiones y evidencia | Estado en vivo al leerlos |

Los módulos `agents`, `authorization`, `budgets`, `businesses`, `commerce`, `identity`, `payments`, `policies`, `principals`, `receipts` y `signers` contienen puertos de fases futuras, con el riel CCTP implementado aparte en `crosschain`. `jobs` y conectores MCP/A2A son marcadores. Las tablas/repositorios de delegaciones no completan un flujo de autorización de agentes.

## 5. Datos y configuración

SQLite usa WAL, foreign keys y espera de lock de cinco segundos. Las migraciones se aplican en transacciones `BEGIN IMMEDIATE`; el diseño permite API/worker del mismo host compartir un archivo. No admite tratar dos copias SQLite de revisiones Cloud Run como una sola base.

| Migración | Cambio principal |
| --- | --- |
| 1 | Quotes, pagos CCTP, eventos y recibos |
| 2 | Evidencia de autorización/envío gasless |
| 3 | Desembolsos y eventos de vault |
| 4 | Monitor, cursores/alertas y mock Vendis |
| 5 | Tenants, claves/cuotas, cuentas/delegaciones y pertenencia legacy |
| 6 | Cobros QR normalizados |
| 7 | Reservas de cuota patrocinada |
| 8 | Entorno/caducidad/último uso y eventos de claves |
| 9 | Gaps de entrega del monitor |
| 10 | Unicidad/inmutabilidad de dirección sensible a familia |
| 11 | Journal durable de issuances Solana |

`env.ts` valida variables; `activeConfig` elige las del entorno; `networks.ts` aporta parámetros de red; `app-context.ts` decide qué adaptadores puede construir. Para entender una capacidad apagada hay que recorrer los cuatro, además de la configuración cargada por el relayer. No se reproducen valores de archivos privados en esta guía.

## 6. Inventario detallado

Las secciones siguientes cubren **cada directorio**, incluidos contenedores sin archivos directos, y **cada archivo** del inventario. Los enlaces son relativos a este documento. Se incluyen los archivos locales previos visibles a Git porque también forman parte del árbol solicitado; se indica su condición en su ficha. Las carpetas generadas/privadas se explican al final sin enumerar su contenido.

### `./`

Raíz del repositorio: manifiestos, reglas de colaboración y orientación general.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [.env.example](../.env.example) | Plantilla de variables del proceso: entorno, API, base, RPC, relayers, contratos, FX y QR. Sirve para conocer los parámetros admitidos; la validación y los valores efectivos están en `src/config/env.ts`. No contiene la configuración privada de una instancia. |
| [.gitattributes](../.gitattributes) | Configura atributos de Git; en particular, la fusión `union` de `AGENT_HISTORY.md` conserva entradas añadidas por ramas diferentes. No sustituye la revisión del orden cronológico cuando existe un conflicto. |
| [.gitignore](../.gitignore) | Excluye dependencias, secretos `.env`, datos, logs y artefactos de contratos. Permite versionar las plantillas de entorno; explica por qué `node_modules`, `data`, `out`, `lib` y `target` no forman parte del código fuente. |
| [.npmrc](../.npmrc) | Asocia el scope privado `@tilcai` con el registro de paquetes de GitHub. La autenticación se aporta fuera del repositorio; se necesita para instalar el alias `tilcai-core` del paquete `@tilcai/core`. |
| [AGENTS.md](../AGENTS.md) | Instrucciones comunes para agentes: historial obligatorio de prompts/respuestas y reglas de documentación en Notion. Es la fuente a modificar cuando cambian estas reglas; los otros archivos de agentes remiten aquí. |
| [AGENT_HISTORY.md](../AGENT_HISTORY.md) | Registro cronológico y acumulativo de solicitudes y resultados, con usuario, rama, sesión y repositorios afectados. Es trazabilidad del trabajo, no una especificación que garantice que cada afirmación histórica sigue vigente. |
| [CLAUDE.md](../CLAUDE.md) | Entrada de instrucciones para Claude que remite a `AGENTS.md`. Evita mantener reglas divergentes para cada asistente de desarrollo. |
| [GEMINI.md](../GEMINI.md) | Entrada equivalente para Gemini; remite a las reglas compartidas del repositorio. No participa en la ejecución de la API. |
| [IMPLEMENTACION_RAMA_FIX_VAULT_SOROBAN.md](../IMPLEMENTACION_RAMA_FIX_VAULT_SOROBAN.md) | Informe local previo, no seguido por Git en el inventario inicial, de las correcciones de evidencia, reservas y despliegue Soroban. Declara que debe excluirse al integrar la rama en `main`; esta tarea solo lo describe y conserva. |
| [README.md](../README.md) | Entrada general al proyecto: propósito, capacidades, flujos de pagos, comandos, API resumida y referencias de contratos. Incluye resultados históricos; los nuevos documentos distinguen ese contexto de las condiciones actuales del código. |
| [eslint.config.js](../eslint.config.js) | Configuración de ESLint para código TypeScript del backend y pruebas. Define comprobaciones estáticas usadas por `npm run lint` y por CI; no ejecuta flujos blockchain. |
| [implementación.md](../implementación.md) | Brief histórico de preparación mainnet: estado de partida, requisitos y verificaciones esperadas. Describe una etapa del trabajo; para el comportamiento vigente deben leerse configuración, herramientas y runbook mainnet. |
| [package-lock.json](../package-lock.json) | Resolución exacta de dependencias del backend usada por `npm ci`, CI y el Dockerfile. Debe acompañar cambios del manifiesto para reproducir instalaciones del paquete privado y sus dependencias. |
| [package.json](../package.json) | Manifiesto principal ESM: dependencias de Fastify, Zod, viem, Stellar, Solana, SQLite nativo y Core; scripts de API, worker, CLI y comprobaciones. Declara Node >=22.20; contenedores y CI usan la versión mayor 24. |
| [.nvmrc](../.nvmrc) | Versión exacta de Node (24.23.0) para desarrollo, CI y la imagen. `pnpm-lock.yaml` se eliminó en SEC-16: npm y `package-lock.json` son el único gestor y lockfile ([cadena de suministro](supply-chain.md)). |
| [tsconfig.json](../tsconfig.json) | Configura TypeScript estricto, módulos NodeNext, objetivo ES2023 y comprobación sin emitir JavaScript. Incluye `src` y `test`; la herramienta Solana mantiene además su propia configuración. |

### `.github/`

Integración con GitHub e instrucciones de sus asistentes.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [copilot-instructions.md](../.github/copilot-instructions.md) | Entrada de instrucciones para GitHub Copilot que remite a `AGENTS.md`. Centraliza las normas de colaboración sin afectar al producto. |

### `.github/workflows/`

Automatización de comprobaciones, construcción y pasos de publicación/despliegue deshabilitados.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ci-cd.yml](../.github/workflows/ci-cd.yml) | Pipeline: instala con la versión de `.nvmrc` y Actions fijadas por commit, ejecuta lint, tipos, unitarios, pruebas Python y evidencia TTL; en eventos aplicables construye y comprueba la imagen. Publicación GHCR y despliegue están deshabilitados con `if: false`; los push solo de Markdown se ignoran. |

### `contracts/`

Código ejecutado en cadena y herramientas para construirlo; separado del runtime Node.

Agrupa los subdirectorios descritos a continuación; no contiene archivos directos en este inventario.

### `contracts/evm/`

Workspace Foundry de contratos EVM y pruebas Solidity.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [README.md](../contracts/evm/README.md) | Referencia de contratos EVM, dependencias Foundry/OpenZeppelin, direcciones Fuji/Monad y verificaciones históricas. También enumera piezas futuras; la existencia de una fila no implica que exista código fuente para ella. |
| [foundry.toml](../contracts/evm/foundry.toml) | Configuración Foundry de compilación/pruebas, incluyendo versión Solidity y EVM objetivo. Define cómo producir ABI/bytecode compatibles con los artefactos que leen las CLIs. |
| [remappings.txt](../contracts/evm/remappings.txt) | Rutas de imports de OpenZeppelin y forge-std hacia dependencias en `lib`. Requiere instalar esas dependencias; `lib` no se versiona. |

### `contracts/evm/src/`

Contratos desplegables de cuenta, factory, routers y vault.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [TilcaiAccount.sol](../contracts/evm/src/TilcaiAccount.sol) | Cuenta inteligente con owner passkey, ERC-1271/7739, ejecución ERC-7821 y base ERC-4337 de OpenZeppelin. Permite rotación del owner por la propia cuenta; no implementa políticas completas de sesión de agente. |
| [TilcaiAccountFactory.sol](../contracts/evm/src/TilcaiAccountFactory.sol) | Despliega clones deterministas CREATE2 vinculados a owner y salt y expone dirección prevista/implementación. Repetir una creación válida no cambia el dueño; el pagador del despliegue no adquiere permisos. |
| [TilcaiCctpRouter.sol](../contracts/evm/src/TilcaiCctpRouter.sol) | Router gasless EOA: cobra USDC mediante EIP-3009 `(v,r,s)` y llama CCTP V2 con hook de destino. El nonce vincula toda la ruta; no tiene propietario, saldo persistente ni upgrades. |
| [TilcaiCctpRouterV2.sol](../contracts/evm/src/TilcaiCctpRouterV2.sol) | Variante de router que acepta firma bytes, compatible con validación ERC-1271 de cuentas de contrato. Usa etiqueta de nonce propia para separar autorizaciones de las del primer router. |
| [TilcaiVault.sol](../contracts/evm/src/TilcaiVault.sol) | Vault USDC con owner/operator, pago único por ID, máximo individual/diario UTC, pausa y retiro por owner. Se usa para desembolsos solicitados tras cobros externos; el contrato no valida un QR bancario. |

### `contracts/evm/test/`

Escenarios Foundry y helpers; no componentes del despliegue de aplicación.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [SmartAccountHelpers.sol](../contracts/evm/test/SmartAccountHelpers.sol) | Helpers de pruebas de passkeys y firmas para construir assertions y propietarios de cuentas. No se despliega como componente de negocio ni administra credenciales reales. |
| [TilcaiAccount.t.sol](../contracts/evm/test/TilcaiAccount.t.sol) | Pruebas Foundry de inicialización/dirección, validación WebAuthn, replay, ejecución y rotación de owner. Verifican lógica local de cuenta; no acreditan un bundler o flujo de UserOperations en producción. |
| [TilcaiCctpRouter.t.sol](../contracts/evm/test/TilcaiCctpRouter.t.sol) | Pruebas del router EOA: autorización, destino, nonce, replay, expiración e importes, incluyendo fuzzing. Usa contratos de prueba, no una atestación real de Circle. |
| [TilcaiCctpRouterV2.t.sol](../contracts/evm/test/TilcaiCctpRouterV2.t.sol) | Pruebas equivalentes con cuenta inteligente/ERC-1271 y EOA, passkey extraña y protección del destino. Comprueban la variante de firma bytes y separación de autorizaciones. |
| [TilcaiVault.t.sol](../contracts/evm/test/TilcaiVault.t.sol) | Pruebas de roles, unicidad, límites, cambio de día, pausa, saldo y pagos fuzz. Demuestran las invariantes del contrato en entorno Foundry, no fondos disponibles en un vault remoto. |

### `contracts/soroban/`

Workspace Rust de cuentas, verificadores, política y vault, con operación de despliegue.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [Cargo.lock](../contracts/soroban/Cargo.lock) | Resolución exacta de crates Rust; conserva versiones compatibles de SDK/host y criptografía. Es necesario para reproducir compilaciones y evita seleccionar transitivas incompatibles. |
| [Cargo.toml](../contracts/soroban/Cargo.toml) | Manifiesto workspace de contratos Rust/Soroban y dependencias comunes. Coordina versiones, miembros y perfiles para construir los WASM compatibles entre sí. |
| [DEPLOY_RECOVERY.md](../contracts/soroban/DEPLOY_RECOVERY.md) | Procedimiento de recuperación de despliegue interrumpido usando manifiesto de operaciones. Explica por qué reconciliar lo ya enviado antes de repetir uploads, deploys o invocaciones. |
| [README.md](../contracts/soroban/README.md) | Guía de crates, build/tests, verificación de owners/reglas y dependencias OpenZeppelin. Separa wrappers de contratos propios y menciona políticas futuras sin implementación. |
| [deploy-mainnet.sh](../contracts/soroban/deploy-mainnet.sh) | Herramienta de preparación mainnet y validaciones de dependencias/roles sin despliegue efectivo. Mantiene bloqueada la escritura mainnet; no debe interpretarse como evidencia de contratos instalados. |
| [deploy-testnet.sh](../contracts/soroban/deploy-testnet.sh) | Entrada shell mínima que delega al desplegador Python. Conserva la interfaz de uso y hace que las validaciones exactas se apliquen antes de invocar Stellar CLI. |
| [deploy_testnet.py](../contracts/soroban/deploy_testnet.py) | Desplegador testnet con parser de importes/direcciones, aritmética exacta y manifiesto durable por operación. Registra progreso para recuperar interrupciones y evita reenviar ciegamente una operación incierta. |
| [rust-toolchain.toml](../contracts/soroban/rust-toolchain.toml) | Selecciona toolchain/target Rust para contratos Soroban. Debe combinarse con Stellar CLI y las dependencias fijadas en el workspace. |

### `contracts/soroban/account/`

Crate Soroban independiente dentro del workspace; su manifiesto y código se compilan como artefacto WASM.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [Cargo.toml](../contracts/soroban/account/Cargo.toml) | Manifiesto del crate `tilcai_account`, wrapper de smart account de OpenZeppelin. Declara dependencias de contrato y utilidades de prueba; no representa un despliegue por sí solo. |

### `contracts/soroban/account-factory/`

Crate Soroban independiente dentro del workspace; su manifiesto y código se compilan como artefacto WASM.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [Cargo.toml](../contracts/soroban/account-factory/Cargo.toml) | Manifiesto del crate factory y dependencias de pruebas que usan WASM de cuenta/verificadores. Por ello las pruebas nativas requieren compilar los contratos previamente. |

### `contracts/soroban/account-factory/src/`

Implementación Rust del contrato y, cuando existen, sus pruebas nativas.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [lib.rs](../contracts/soroban/account-factory/src/lib.rs) | Factory sin administrador: deriva dirección por owner/tipo/salt y crea cuenta Ed25519 o WebAuthn. Expone WASM/verificadores configurados y renueva TTL de instancia al utilizarse. |
| [test.rs](../contracts/soroban/account-factory/src/test.rs) | Pruebas de dirección determinista, owner único, salt/tipo, passkey, repetición y despliegue patrocinado sin autorización del dueño. Verifican la cuenta real compilada en el entorno de pruebas. |

### `contracts/soroban/account/src/`

Implementación Rust del contrato y, cuando existen, sus pruebas nativas.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [lib.rs](../contracts/soroban/account/src/lib.rs) | Contrato de cuenta Soroban: constructor con regla owner y `__check_auth` delegado a la librería. La autorización pertenece a signers/policies del dueño y no al sponsor del despliegue. |
| [test.rs](../contracts/soroban/account/src/test.rs) | Pruebas de creación de regla owner y rechazo de modificación no autorizada de reglas. Usa testutils Soroban y produce snapshots del estado de prueba. |

### `contracts/soroban/account/test_snapshots/`

Snapshots sintéticos generados por testutils del crate de cuenta.

Agrupa los subdirectorios descritos a continuación; no contiene archivos directos en este inventario.

### `contracts/soroban/account/test_snapshots/test/`

Resultados serializados de casos de prueba; no contratos desplegados ni secretos.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [constructor_creates_the_owner_rule.1.json](../contracts/soroban/account/test_snapshots/test/constructor_creates_the_owner_rule.1.json) | Snapshot generado por testutils del escenario de constructor. Permite inspeccionar estado/eventos de la regla owner; contiene datos sintéticos de prueba, no configuración operativa. |
| [rules_cannot_be_added_without_the_account_authorization.1.json](../contracts/soroban/account/test_snapshots/test/rules_cannot_be_added_without_the_account_authorization.1.json) | Snapshot del rechazo al añadir reglas sin autorización de cuenta. Es evidencia de ejecución de pruebas, no un mandato comercial ni un contrato desplegado. |

### `contracts/soroban/policy-spending-limit/`

Crate Soroban independiente dentro del workspace; su manifiesto y código se compilan como artefacto WASM.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [Cargo.toml](../contracts/soroban/policy-spending-limit/Cargo.toml) | Manifiesto del wrapper de política de gasto de la librería. Su compilación habilita un artefacto reutilizable; no instala automáticamente reglas en las cuentas emitidas. |

### `contracts/soroban/policy-spending-limit/src/`

Implementación Rust del contrato y, cuando existen, sus pruebas nativas.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [lib.rs](../contracts/soroban/policy-spending-limit/src/lib.rs) | Expone política OpenZeppelin de límite por ventana y acceso a sus datos por cuenta/regla. Debe instalarse con autorización del owner en la regla adecuada del token; no es la política comercial propia aún pendiente. |

### `contracts/soroban/vault/`

Crate Soroban independiente dentro del workspace; su manifiesto y código se compilan como artefacto WASM.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [Cargo.toml](../contracts/soroban/vault/Cargo.toml) | Manifiesto del vault Soroban y sus dependencias de contrato/prueba. Produce el artefacto que consumen desplegador, tests de TTL y adaptador de backend. |

### `contracts/soroban/vault/src/`

Implementación Rust del contrato y, cuando existen, sus pruebas nativas.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [lib.rs](../contracts/soroban/vault/src/lib.rs) | Vault USDC con autorizaciones owner/operator, límites, pausa, pago persistente por ID y gestión TTL. Conserva destinatario e importe de cada payout para que el backend pueda recuperar evidencia fiable. |
| [test.rs](../contracts/soroban/vault/src/test.rs) | Pruebas de pago, roles, replay, límites, día UTC, propiedad en dos pasos y TTL de registros. Las pruebas locales Core/RPC amplían los casos de archivo/restauración que no basta resolver con testutils. |

### `contracts/soroban/verifier-ed25519/`

Crate Soroban independiente dentro del workspace; su manifiesto y código se compilan como artefacto WASM.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [Cargo.toml](../contracts/soroban/verifier-ed25519/Cargo.toml) | Manifiesto del wrapper del verificador Ed25519. Se compila en un WASM sin estado específico de cada usuario y se referencia desde la factory. |

### `contracts/soroban/verifier-ed25519/src/`

Implementación Rust del contrato y, cuando existen, sus pruebas nativas.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [lib.rs](../contracts/soroban/verifier-ed25519/src/lib.rs) | Expone verificación y canonicalización de claves Ed25519 de OpenZeppelin. No guarda claves privadas ni concede permiso a quien despliega el verificador. |

### `contracts/soroban/verifier-webauthn/`

Crate Soroban independiente dentro del workspace; su manifiesto y código se compilan como artefacto WASM.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [Cargo.toml](../contracts/soroban/verifier-webauthn/Cargo.toml) | Manifiesto del wrapper de verificación WebAuthn/P-256. Comparte el workspace y versión de librería de las cuentas que consumen sus firmas. |

### `contracts/soroban/verifier-webauthn/src/`

Implementación Rust del contrato y, cuando existen, sus pruebas nativas.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [lib.rs](../contracts/soroban/verifier-webauthn/src/lib.rs) | Expone verificación WebAuthn y canonicalización de key_data. Permite usar passkeys como signer externo de la cuenta; no implementa el registro de navegador de una aplicación cliente. |

### `deploy/`

Empaquetado y topologías de ejecución de API/worker y relayer externo.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [.env.example](../deploy/.env.example) | Plantilla de variables para el stack testnet, imágenes, relayer, firmantes, monitor y proveedores. Es un contrato de configuración sin credenciales reales; se complementa con `env.ts` y Compose. |
| [.env.mainnet.example](../deploy/.env.mainnet.example) | Plantilla de mainnet con identidad, base, RPC, claves y contratos separados, dejando datos por aprobar sin completar. Interpolarla sin rellenar requisitos puede fallar deliberadamente. |
| [CLOUD_RUN_SINGLE_WRITER.md](../deploy/CLOUD_RUN_SINGLE_WRITER.md) | Análisis de riesgos de SQLite/Litestream con revisiones e instancias Cloud Run y protocolo N-07. Explica por qué maxScale 1 no elimina solapamiento entre revisiones ni demuestra recuperación sin pérdidas. |
| [Dockerfile](../deploy/Dockerfile) | Construcción de imagen Node 24 con dependencias npm privadas por secreto BuildKit y binario Litestream. Ejecuta como usuario no root, incluye `src` y expone 8787; no compila/despliega contratos. |
| [Dockerfile.dockerignore](../deploy/Dockerfile.dockerignore) | Exclusiones específicas del contexto Docker para evitar copiar basura, estado local o material sensible. Complementa el contexto controlado de `build.sh` y no sustituye `.gitignore`. |
| [MAINNET_DEPLOYMENT.md](../deploy/MAINNET_DEPLOYMENT.md) | Registro histórico de pagos/contratos mainnet y procedimiento de verificación/activación. Distingue router con dirección y transacciones documentadas de otros despliegues reportados pendientes de acta/verificación. |
| [README.md](../deploy/README.md) | Runbook de imágenes, Compose/Cloud Run, secretos, monitor y persistencia. Describe restricciones de escritor único y operación; las plantillas no son una prueba de despliegue actual. |
| [build.sh](../deploy/build.sh) | Construye API e imagen base/configurada del relayer; exige commit inmutable del fork y npmrc externo para API. Puede publicar imágenes solo con `PUSH=1`; construir no equivale a desplegar. |
| [docker-compose.mainnet.yml](../deploy/docker-compose.mainnet.yml) | Stack mainnet aislado con volumen/puerto/credenciales propios y perfil opcional de Redis+relayer independiente. Arranca en solo lectura por defecto y declara bindings adicionales de puente/Tailscale que requieren revisar el host concreto. |
| [docker-compose.yml](../deploy/docker-compose.yml) | Stack base en un host: Redis, relayer y API+worker, con volúmenes de datos y puertos publicados en loopback. Pasa variables testnet y opcionales mainnet; no incluye un proxy TLS público. |
| [entrypoint.sh](../deploy/entrypoint.sh) | Selecciona rol all/api/worker, puertos y ruta SQLite del contenedor y opcionalmente restaura/replica con Litestream. La ruta usada por Litestream es `DATABASE_PATH`; al operar mainnet hay que contrastarla con la base seleccionada por la app. |

### `deploy/cloud-run/`

Manifiestos de ejemplo de servicios Cloud Run; requieren adaptación de proyecto, secretos e imagen.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [relayer.service.yaml](../deploy/cloud-run/relayer.service.yaml) | Plantilla de relayer Cloud Run con Redis sidecar efímero, secretos y CPU continua. El almacenamiento `in-memory` del ejemplo pierde historial en reinicios; Redis durable es una decisión/configuración adicional. |
| [tilcai.service.yaml](../deploy/cloud-run/tilcai.service.yaml) | Plantilla Cloud Run de API+worker con CPU continua, una instancia por revisión, secretos y réplica a bucket. Usa placeholders de proyecto/imagen y probes `/health`; no acredita escritor global único durante cambios de revisión. |

### `deploy/relayer/`

Capa local de imagen/configuración sobre el fork OpenZeppelin.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [Dockerfile](../deploy/relayer/Dockerfile) | Capa de configuración TilcAI sobre la imagen del fork OpenZeppelin con runtime de plugins. Copia JSON y entrypoint, crea rutas de keystore y ejecuta sin root; no introduce secretos en la imagen. |
| [entrypoint.sh](../deploy/relayer/entrypoint.sh) | Materializa keystores desde variables o archivos con permisos restrictivos y comprueba firmantes mainnet separados. Limpia variables de contenido de keystore y ejecuta el binario del relayer. |

### `deploy/relayer/config/`

Configuraciones de relayers, firmantes, plugins y catálogos de redes.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [config.json](../deploy/relayer/config/config.json) | Define relayers Fuji/Monad/Stellar testnet, signer local compartido, notificaciones y plugin x402. Configura redes/assets del facilitador; su contenido debe coincidir con la imagen y estado realmente cargados. |
| [config.mainnet.json](../deploy/relayer/config/config.mainnet.json) | Define relayers mainnet inicialmente pausados, firmantes separados, políticas de gas/saldo, webhook y plugin `x402-mainnet`. Es plantilla con capacidades declaradas, pendiente de habilitar y verificar en cada instancia. |
| [config.solana-devnet.example.json](../deploy/relayer/config/config.solana-devnet.example.json) | Ejemplo separado de sponsor Solana pausado, máximo dos firmas, tamaño/tarifa y programas Squads/ATA permitidos. No se fusiona ni se activa automáticamente en el stack base. |

### `deploy/relayer/config/networks/`

Parámetros por familia/red usados por el binario del relayer, no por el registro TypeScript directamente.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [avalanche.json](../deploy/relayer/config/networks/avalanche.json) | Catálogo del relayer para C-Chain y Fuji, RPC alternativos, exploradores, confirmaciones y herencia de parámetros. Sus nombres internos se corresponden con el registro del backend, pero son una capa de configuración independiente. |
| [monad.json](../deploy/relayer/config/networks/monad.json) | Catálogo Monad testnet: chain 10143, MON, EIP-1559, RPC y parámetros de bloque/confirmación. No declara Monad mainnet ni impone el rango de logs del adaptador backend. |
| [solana.json](../deploy/relayer/config/networks/solana.json) | Catálogo del relayer para Solana Devnet, RPC y explorador. Existir aquí no añade Solana al registro general CCTP ni activa pagos x402. |
| [stellar.json](../deploy/relayer/config/networks/stellar.json) | Catálogo Stellar mainnet/testnet con passphrases, Horizon, Soroban RPC y exploradores. Los nombres internos `mainnet`/`testnet` deben alinearse con los IDs operativos `stellar:pubnet`/`stellar:testnet`. |

### `deploy/server/`

Operación de servidor con Compose, comandos restringidos y archivos locales de publicación HTTP.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [README.md](../deploy/server/README.md) | Guía de servidor y publicación de API, despliegue SSH restringido, verificaciones y rollback. Tenía modificaciones locales anteriores; esta tarea las conserva y describe sin afirmar que estén aplicadas en un host. |
| [cloudflared.service](../deploy/server/cloudflared.service) | Unidad systemd local previa no seguida: ejecuta Cloudflare Tunnel con token en archivo externo y métricas en loopback. Aplica aislamiento/permisos y reinicio; no contiene el token ni prueba que el túnel esté activo. |
| [compose.yml](../deploy/server/compose.yml) | Variante de servidor con imagen API por tag, relayer por digest, puertos loopback y healthchecks operativos Baneco. Fija mock apagado y proveedores live; no pasa las variables del piloto Solana en su versión inspeccionada. |
| [tilcai-deploy](../deploy/server/tilcai-deploy) | Comando de despliegue de servidor con validaciones/restricciones, actualización de imagen, comprobación y recuperación. Se ejecuta en el host preparado; describirlo no autoriza ni inicia un despliegue. |
| [tilcai-deploy-ssh](../deploy/server/tilcai-deploy-ssh) | Wrapper de comando SSH restringido para invocar despliegue con argumentos controlados. Limita la interfaz expuesta a CI/operador, en lugar de ofrecer una shell remota general. |

### `deploy/server/nginx/`

Configuración local previa de proxy/origen; su presencia no demuestra instalación ni activación.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [tilcai-https.conf.template](../deploy/server/nginx/tilcai-https.conf.template) | Plantilla local previa no seguida para HTTP→HTTPS y TLS de origen en 443, con certificado externo. Requiere lista real-IP de Cloudflare y configuración de acceso del host; no está activada por existir el archivo. |
| [tilcai-local.conf](../deploy/server/nginx/tilcai-local.conf) | Vhost local previo no seguido para origen de Cloudflare Tunnel en `127.0.0.1:8880`. Incluye proxy común y real IP desde loopback; la terminación HTTPS se delega al edge según esta variante. |
| [tilcai-logging.conf](../deploy/server/nginx/tilcai-logging.conf) | Formato de logs Nginx local previo no seguido que usa ruta sin query string. Reduce exposición de credenciales en URL y añade tiempos/estado upstream sin registrar Bearer. |
| [tilcai-proxy.conf](../deploy/server/nginx/tilcai-proxy.conf) | Snippet local previo no seguido que dirige al API loopback 8787, normaliza headers y deshabilita caché/buffering para SSE. Limita cuerpos a 64 KiB y fija timeouts; el API mantiene su autenticación. |

### `deploy/staging/`

Instrumentación de experimentos sin fondos para evaluar topología y persistencia.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [n07-writer.mjs](../deploy/staging/n07-writer.mjs) | Herramienta del experimento N-07 para detectar escritores/estado durante transiciones de revisión en staging. Requiere entorno preparado sin fondos; no es una migración de DB ni demuestra el protocolo con solo ejecutarse offline. |

### `docs/`

Documentación mantenible del proyecto, referencias de API/redes e informes históricos.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [CORE_INTEGRATION.md](../docs/CORE_INTEGRATION.md) | Describe el alias privado de Core y sus exports de contratos, importes, redes y monitor. Ayuda a diagnosticar imports y versiones; Core es una dependencia externa, no código duplicado dentro de este repo. |
| [README.md](../docs/README.md) | Índice de documentación: propone orden de lectura de las tres guías y agrupa referencias operativas/históricas. Conecta organización, endpoints y redes sin reemplazar los runbooks existentes. |
| [api-endpoints.md](../docs/api-endpoints.md) | Referencia detallada de todos los endpoints HTTP propios, incluidos módulos condicionales, permisos, entradas, salidas, errores y flujos. Distingue la API TilcAI del REST externo del relayer y de capacidades propuestas. |
| [branch-audit-2026-11-04.md](../docs/branch-audit-2026-11-04.md) | Acta histórica de ramas/PR y limpieza del 4 de noviembre. Explica decisiones de integración; no es un inventario remoto actualizado de GitHub. |
| [exchange-rates.md](../docs/exchange-rates.md) | Contrato y operación del servicio FX, fuentes, aritmética, caché y límites indicativos. Complementa los endpoints FX y evita interpretar una tasa como una orden firme de compra. |
| [organizacion-del-proyecto.md](../docs/organizacion-del-proyecto.md) | Esta guía: arquitectura, recorrido de ejecución e inventario por directorio/archivo. Explica qué es código activo, interfaz futura, evidencia o herramienta y cómo se relacionan las capas. |
| [plan-issues-saulchoque-2026-11-01.md](../docs/plan-issues-saulchoque-2026-11-01.md) | Plan histórico de issues de vault/Soroban con alcance y dependencias. Incluye notas posteriores; los resultados se consultan en informes específicos, no se infiere cierre actual de una issue. |
| [pr48-main-integration-2026-11-04.md](../docs/pr48-main-integration-2026-11-04.md) | Acta de integración de PR48 y verificaciones de esa combinación de ramas. Distingue merge de aplicación, pendientes TTL y ausencia de upgrades automáticos de contratos. |
| [qr-providers.md](../docs/qr-providers.md) | Guía del gateway Baneco/ATC, prioridad/fallback, configuración, HTTP y evidencia de sandbox. Documenta que emitir/consultar un QR no acredita cobro bancario completo. |
| [redes-y-capacidades.md](../docs/redes-y-capacidades.md) | Catálogo de redes blockchain y conectividad del stack con parámetros, contratos, capacidades y nivel de realización. Separa soporte en código, activación, evidencia histórica y validación operativa pendiente. |
| [revision-issues-saulchoque-2026-11-02.md](../docs/revision-issues-saulchoque-2026-11-02.md) | Revisión histórica de implementación y pendientes de las issues #28, #35, #42 y #32. Vincula evidencia de rama y alcance de las correcciones sin reemplazar el estado de seguimiento actual. |
| [solana-willfolks-pilot.md](../docs/solana-willfolks-pilot.md) | Contrato del piloto Devnet: scopes, preparación, aprobación owner, firma de creación, envío y conciliación. Explica preview BOB/USDC, proxy x402 y capacidades pendientes, con evidencia histórica de emisión, settlement desde Squads y replay tras reinicio del piloto. |
| [soroban-ttl-investigation-2026-11-01.md](../docs/soroban-ttl-investigation-2026-11-01.md) | Primera investigación parcial de TTL con SDK/testutils y preguntas sobre archivo de payouts. Conserva contexto y remite al experimento Core/RPC posterior para resultados más completos. |
| [soroban-ttl-results-2026-11-02.md](../docs/soroban-ttl-results-2026-11-02.md) | Resultados locales de archivo/restauración y replay, incluidos límites del horizonte antirreplay y decisión operativa pendiente. No representa una prueba mainnet ni garantía de retención indefinida sin operación. |
| [sponsored-quota.md](../docs/sponsored-quota.md) | Política implementada de cuota por pago cuyo burn patrocina el relayer, con reservas/liberación y pruebas. Identifica que la decisión de producto D-03 sigue siendo propuesta aunque exista código. |
| [supply-chain.md](../docs/supply-chain.md) | SEC-16: inventario de runtime, lockfile, imágenes por digest y Actions por commit; estado real de CI/CD (publicación y despliegue apagados desde #58), cómo saber qué corre en el servidor, cómo actualizar un pin y riesgo residual. |
| [third-party-auth-plan.md](../docs/third-party-auth-plan.md) | Decisión de usar claves por tenant/entorno/scopes y comparación con OAuth/PKCE. Distingue integración backend de la delegación de usuario y las evoluciones aún no implementadas. |
| [third-party-credentials.md](../docs/third-party-credentials.md) | Contrato implementado de emisión, expiración, rotación/revocación y contexto autenticado. Explica migración de claves y límites de exposición para terceros y operador. |
| [vault-capacity-fix-2026-11-02.md](../docs/vault-capacity-fix-2026-11-02.md) | Explica coherencia de snapshots, revisión durable y replay concurrente en admisión de desembolsos. Es la motivación de las guardas de capacidad de servicio/repositorio y sus regresiones. |
| [vault-safety-results-2026-11-01.md](../docs/vault-safety-results-2026-11-01.md) | Resultados de correcciones de evidencia de payout, reservas atómicas y desplegador Soroban. Diferencia comportamiento comprobado, búsquedas acotadas y trabajo que no se cerró. |

### `docs/evidence/`

Artefactos guardados que respaldan experimentos; no son datos de operación actual.

Agrupa los subdirectorios descritos a continuación; no contiene archivos directos en este inventario.

### `docs/evidence/soroban-ttl-2026-11-02/`

Matriz/evidencia histórica local de payout, último ledger vivo, archivo, restore y reinicio.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [after-expiry-envelope.json](../docs/evidence/soroban-ttl-2026-11-02/after-expiry-envelope.json) | Envelope XDR de intento tras vencer la entrada persistente. Permite comprobar el comportamiento de archivo y distinguirlo de un ID nunca utilizado. |
| [archive.json](../docs/evidence/soroban-ttl-2026-11-02/archive.json) | Resultados de archivo/restauración de estado Soroban. Documenta conservación del payout original y rechazo del duplicado en el entorno local estudiado. |
| [before-ttl.json](../docs/evidence/soroban-ttl-2026-11-02/before-ttl.json) | Lecturas/evidencia del payout antes del límite TTL. Sirve de punto de comparación para determinar cuándo deja de estar vivo sin modificar su identidad. |
| [boundary-results.jsonl](../docs/evidence/soroban-ttl-2026-11-02/boundary-results.jsonl) | Registro por línea de la matriz alrededor del límite TTL, con intentos y resultados por ledger. Permite analizar el borde exacto sin resumirlo como una simple espera temporal. |
| [fixture.json](../docs/evidence/soroban-ttl-2026-11-02/fixture.json) | Identidad pública y parámetros de la fixture sintética Core/RPC. Vincula vault, asset e IDs de prueba necesarios para interpretar los intentos de replay. |
| [image.json](../docs/evidence/soroban-ttl-2026-11-02/image.json) | Referencia de imagen/entorno del experimento. Permite reproducir el software probado y evita atribuir el resultado a cualquier versión de Core/Soroban. |
| [initial-payout.json](../docs/evidence/soroban-ttl-2026-11-02/initial-payout.json) | Evidencia de la primera ejecución válida del desembolso. Establece importe/destinatario originales contra los que se contrastan duplicados, archivo y restauración. |
| [last-live-envelope.json](../docs/evidence/soroban-ttl-2026-11-02/last-live-envelope.json) | Envelope XDR de intento en el borde del último ledger vivo. Se valida offline junto a su resultado; no debe reenviarse como una operación nueva. |
| [manifest.json](../docs/evidence/soroban-ttl-2026-11-02/manifest.json) | Manifiesto del experimento TTL: artefactos y operaciones que permiten relacionar fixture y resultados. Es evidencia histórica local; no autoriza ejecutar los mismos pasos en una red pública. |
| [restart.json](../docs/evidence/soroban-ttl-2026-11-02/restart.json) | Resultado de repetir lecturas/intentos tras reiniciar Core/RPC. Comprueba que la evidencia no depende solo de caché del cliente ni de memoria del proceso. |

### `docs/postman/`

Colección y entorno para consumir la API manualmente; no genera el servidor.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [README.md](../docs/postman/README.md) | Instrucciones para importar y usar la colección/entorno Postman y recorrer flujos de API. La colección es un cliente auxiliar y debe contrastarse con rutas vigentes, especialmente Solana/FX. |
| [tilcai-api.postman_collection.json](../docs/postman/tilcai-api.postman_collection.json) | Peticiones Postman agrupadas por capacidades con variables y ejemplos de secuencia. No registra rutas en el servidor ni sustituye los esquemas Zod; puede cubrir una versión anterior de la superficie. |
| [tilcai-local.postman_environment.json](../docs/postman/tilcai-local.postman_environment.json) | Variables de entorno Postman para instancia local y recursos de ejemplo. Las credenciales reales se configuran localmente; este archivo no debe convertirse en almacén de secretos. |

### `scripts/`

Smoke checks orientados a una instancia desplegada y condicionados a su configuración.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [smoke-relayer.mjs](../scripts/smoke-relayer.mjs) | Comprueba readiness/autenticación del relayer, redes y estado de sus tres relayers testnet y anuncio de Monad x402. Solo consulta; la salida describe el relayer conectado, no la matriz completa de producto. |
| [smoke-server.mjs](../scripts/smoke-server.mjs) | Smoke HTTP dentro del contenedor API: salud, autenticación y Baneco como principal live. `--real-qr` añade emisión, replay, consulta y cancelación de QR de Bs 0.10; por defecto no crea ese cobro. |
| [verify-clean-install.mjs](../scripts/verify-clean-install.mjs) | SEC-16 (`npm run verify:clean`): instala el HEAD confirmado en un worktree temporal con `npm ci --ignore-scripts`, exige que `tilcai-core` sea el paquete publicado con la versión del lockfile y no un enlace local, y corre lint, typecheck y tests. |

### `src/`

Código TypeScript del runtime backend.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [app-context.ts](../src/app-context.ts) | Raíz de composición: valida entorno, abre SQLite, sincroniza claves, crea repositorios, adaptadores y servicios, y activa capacidades según contratos/credenciales. Es el lugar para entender quién depende de quién y por qué una función aparece apagada. |

### `src/apps/`

Puntos de entrada ejecutables y capa HTTP/terminal.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [all-in-one.ts](../src/apps/all-in-one.ts) | Arranca la API y el worker en el mismo proceso y comparte su contexto. Es la entrada de `npm start` y el modo habitual del contenedor; permite que readiness observe la actividad del worker. |
| [lifecycle.ts](../src/apps/lifecycle.ts) | Emite eventos de arranque y apagado con rol, proceso, entorno y capacidades configuradas. Las entradas API/worker/all-in-one gestionan las señales y el cierre de recursos; este archivo registra esos hitos en el monitor. |

### `src/apps/api/`

Servidor Fastify, autenticación y módulos de rutas.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [accounts-routes.ts](../src/apps/api/accounts-routes.ts) | API de emisión, listado y consulta de cuentas EVM/Stellar; valida red, referencia y credencial pública del owner. Traduce la entidad interna a cuenta pública, enlaces y eventos; aplica aislamiento mediante el tenant autenticado. |
| [auth.ts](../src/apps/api/auth.ts) | Utilidades de autenticación HTTP: extrae Bearer, reconoce loopback (que solo concede algo con `TILCAI_DEV_LOOPBACK`, SEC-04) y compara secretos en tiempo constante cuando las longitudes coinciden. Las políticas de tenant y scope se aplican desde el hook de `server.ts`. |
| [main.ts](../src/apps/api/main.ts) | Entrada de API independiente: construye contexto y servidor y escucha en host/puerto configurados. No inicia por sí misma el worker de reconciliación; requiere operarlo aparte sobre la misma base local. |
| [monitor-routes.ts](../src/apps/api/monitor-routes.ts) | Expone eventos, snapshots y stream SSE del monitor; recibe webhook del relayer con cuerpo crudo para verificar firma. Gestiona cursores, latidos y cierre de conexiones SSE durante el apagado del servidor. |
| [readiness-routes.ts](../src/apps/api/readiness-routes.ts) | Registra `/ready`, calcula los relayers esperados y comparte resultados durante cinco segundos. Permite consultar modo `transactional` antes de activar mainnet y recibe el estado del worker cuando corre en el proceso. |
| [server.ts](../src/apps/api/server.ts) | Construye Fastify y registra autenticación, manejo de errores y rutas de salud, auth, pagos, vault y relayer; conecta módulos de rutas. Define los esquemas Zod y la serialización pública, con enteros grandes enviados como cadenas. |
| [solana-routes.ts](../src/apps/api/solana-routes.ts) | API experimental de issuances Solana: preparación, firmas externas, envío, consulta y conciliación con persistencia SQLite. Añade capabilities, preview FX y proxy x402 supported/verify/settle; restringe acceso al tenant piloto en testnet y usa transportes Solana propios. |

### `src/apps/cli/`

Herramientas de diagnóstico, operación, administración y pruebas, con distinto impacto según subcomando.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [crosschain-pay.ts](../src/apps/cli/crosschain-pay.ts) | CLI `xpay`: ejecuta el flujo EVM→Stellar directamente contra servicios o ayuda a preparar un burn externo. Permite elegir origen, modo y reanudar un pago; ciertos modos firman y mueven fondos testnet. |
| [e2e-gasless.ts](../src/apps/cli/e2e-gasless.ts) | Cliente de prueba HTTP completo: solicita quote/pago, firma EIP-3009 localmente y consulta la liquidación. La clave del pagador permanece en el cliente; puede mover fondos reales si se dirige a mainnet. |
| [evm-network.ts](../src/apps/cli/evm-network.ts) | Resuelve nombres y parámetros de redes EVM permitidas para herramientas de contratos. Centraliza la selección Fuji/Monad testnet y las variables correspondientes, evitando operar mainnet desde CLIs de desarrollo. |
| [mainnet-avalanche.ts](../src/apps/cli/mainnet-avalanche.ts) | Prepara planes de despliegue Avalanche mainnet con init code, roles, límites y direcciones previstas. No construye un firmante ni difunde transacciones; el subcomando de despliegue permanece bloqueado. |
| [mainnet-preflight.ts](../src/apps/cli/mainnet-preflight.ts) | Comprobaciones mainnet de solo lectura: entorno, RPC, contratos, artefactos y requisitos operativos. Emite resultados PASS/FAIL/PENDING; preparar o aprobar este informe no activa pagos. |
| [qr.ts](../src/apps/cli/qr.ts) | CLI del gateway QR: proveedores, emisión, consulta y cancelación desde los servicios configurados. Puede crear solicitudes ante un banco o sandbox; el modo mock tiene una simulación separada. |
| [relayer-check-run.ts](../src/apps/cli/relayer-check-run.ts) | Lógica inyectable de chequeos del relayer y del plugin x402, con código de salida y mensajes que evitan exponer cuerpos o secretos. Permite pruebas offline del diagnóstico sin acceder a una red. |
| [relayer-check.ts](../src/apps/cli/relayer-check.ts) | Entrada ejecutable de diagnóstico del OpenZeppelin Relayer. Carga configuración y conecta transportes reales con la lógica verificable de `relayer-check-run.ts`. |
| [sca-preflight.ts](../src/apps/cli/sca-preflight.ts) | Comprueba prerrequisitos de cuentas inteligentes: redes, relayer, EntryPoint/precompilada y herramientas locales. Es de lectura; no despliega contratos ni demuestra por sí solo todos los flujos de producto. |
| [sca.ts](../src/apps/cli/sca.ts) | CLI de contratos EVM SCA: estado, despliegue de router/factory y verificación con cuenta y passkey en Fuji/Monad. Algunos subcomandos envían transacciones; no es un administrador de cuentas de usuarios por HTTP. |
| [stellar.ts](../src/apps/cli/stellar.ts) | CLI para relayer, factory, cuenta y vault Stellar testnet; verifica emisión y desembolsos usando Soroban. Las verificaciones con pago requieren fondos testnet y no deben confundirse con preflight de lectura. |
| [tenant.ts](../src/apps/cli/tenant.ts) | Entrada `npm run tenant`: administra tenants y credenciales directamente en SQLite mediante `admin-cli.ts`. No existe un equivalente HTTP de administración; una clave nueva se muestra una sola vez. |
| [vault.ts](../src/apps/cli/vault.ts) | CLI para estado, despliegue, límites, pausas y retiro del vault EVM testnet. Selecciona Fuji/Monad y exige claves apropiadas para acciones de propietario; rechaza usar este camino en mainnet. |

### `src/apps/worker/`

Reconciliación en segundo plano y tareas de mantenimiento.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [loop.ts](../src/apps/worker/loop.ts) | Mantiene dos bucles: reconciliación de pagos/vault/cuentas y mantenimiento de QR, monitor, snapshots y retención. Aísla fallos entre tareas; las issuances Solana tienen conciliación HTTP explícita y no están añadidas a este bucle. |
| [main.ts](../src/apps/worker/main.ts) | Entrada de worker independiente: crea contexto, inicia bucles de trabajo y registra cierre. No abre servidor HTTP; su estado no se incorpora automáticamente a `/ready` de otro proceso. |

### `src/config/`

Selección/validación de entorno e identidades de redes.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [env.ts](../src/config/env.ts) | Esquema Zod de todas las variables y `activeConfig`: separa testnet/mainnet, claves, bases y relayers. Rechaza combinaciones inseguras en mainnet y establece los interruptores que realmente activan servicios. |
| [networks.ts](../src/config/networks.ts) | Registro operativo de cinco redes EVM/Stellar: IDs, familia, RPC, explorador, USDC, dominio CCTP y contratos propios opcionales. Elige orígenes/destino por entorno; Solana se declara en su módulo experimental aparte. |
| [stellar-network-compat.ts](../src/config/stellar-network-compat.ts) | Traduce de forma explícita `stellar:mainnet` de Core authority v1 a `stellar:pubnet` operativo y viceversa. Preserva registros y commitments existentes; no introduce una tercera red pública de Stellar. |

### `src/db/`

Infraestructura SQLite y evolución del esquema.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [migrations.ts](../src/db/migrations.ts) | Once migraciones SQL versionadas: pagos/quotes, autorización gasless, vault, monitor/mock, tenants/cuentas, QR, cuotas patrocinadas, credenciales, gaps, identidad y Solana. Contiene índices y triggers que hacen cumplir unicidad e inmutabilidad. |
| [sqlite.ts](../src/db/sqlite.ts) | Abre la base, crea su directorio y aplica WAL, busy timeout, claves foráneas y migraciones transaccionales. Exporta `tx` con `BEGIN IMMEDIATE`; el contrato operativo es un host/grupo escritor, no réplicas con discos independientes. |

### `src/mainnet/`

Helpers de preparación/verificación mainnet sin firma ni broadcast.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [deployment.ts](../src/mainnet/deployment.ts) | Funciones de preparación mainnet compartidas: lectura de artefactos, init code, predicción de direcciones, comparación de bytecode excluyendo immutables y hashes. Rechaza material de firma en preparación y ofrece comprobaciones de protocolo inyectables. |

### `src/modules/`

Capacidades de dominio; mezcla módulos implementados y puertos de fases futuras explícitamente identificados.

Agrupa los subdirectorios descritos a continuación; no contiene archivos directos en este inventario.

### `src/modules/accounts/`

Emisión y repositorios de cuentas EVM/Stellar y adaptadores experimentales Solana.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [domain.ts](../src/modules/accounts/domain.ts) | Grafo de estados de cuentas y delegaciones y errores de invariantes: concurrencia, identidad, transición y eventos faltantes. Las delegaciones aquí modeladas no implican que haya un flujo HTTP de delegación implementado. |
| [ports.ts](../src/modules/accounts/ports.ts) | Interfaces de cuenta, owner público, reglas/delegaciones, repositorios y proveedores de despliegue. Permite separar el modelo compartido de EVM/Soroban; algunos tipos describen fases futuras sin servicio activo. |
| [repository.ts](../src/modules/accounts/repository.ts) | Repositorios SQLite de cuentas y delegaciones con aislamiento por tenant, unicidad, cuotas y control de versión. Guarda el evento de cada cambio junto a la entidad; impide cambios de identidad y respeta direcciones sensibles a mayúsculas. |
| [service.ts](../src/modules/accounts/service.ts) | Orquesta emisión determinista por tenant/red/externalRef, idempotencia y despliegue patrocinado. Devuelve dirección final desde el inicio y usa evidencia onchain para activar la cuenta; reprograma fallos temporales sin inventar confirmación. |

### `src/modules/accounts/evm/`

Predicción/despliegue de cuenta y formato criptográfico WebAuthn/ERC-1271.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [passkey.ts](../src/modules/accounts/evm/passkey.ts) | Construye challenge ERC-7739/EIP-712 y codifica assertions WebAuthn para `TilcaiAccount`. Valida puntos P-256, firmas DER/raw y base64url, y normaliza firmas para que coincidan con el contrato. |
| [provider.ts](../src/modules/accounts/evm/provider.ts) | Proveedor de cuentas EVM: consulta factory/implementación, predice dirección, envía despliegue por relayer y verifica código/firma ERC-1271. La factory es requisito de activación y el relayer paga gas sin convertirse en owner. |

### `src/modules/accounts/solana/`

Calificación Devnet de identidad Squads, preparación y envío con journal; no proveedor del flujo general `/v1/accounts`.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [identity.ts](../src/modules/accounts/solana/identity.ts) | Constantes de red Devnet y mint USDC y validadores base58 de direcciones/firmas. Aísla las reglas de SVM para no aplicar normalización hexadecimal EVM a identidades Solana. |
| [issuance.ts](../src/modules/accounts/solana/issuance.ts) | Deriva settings PDA, vault PDA y ATA USDC de Squads v4; inspecciona owner, permisos y estado del token. Prepara transacción legacy sin claves privadas y valida cluster, programa y tope de tarifa de creación. |
| [relayer.ts](../src/modules/accounts/solana/relayer.ts) | Adaptador del sponsor Solana al fork OpenZeppelin: inspecciona identidad y políticas, solicita firma y envío. Rechaza políticas incompatibles y no tiene alternativa de difusión directa por RPC. |
| [submission.ts](../src/modules/accounts/solana/submission.ts) | Valida firmas externas y que el sponsor no altere el mensaje; simula, guarda evidencia antes del envío y concilia con finalidad e identidad. Conserva resultados inciertos sin reenviar automáticamente ni generar otra creación. |

### `src/modules/accounts/stellar/`

Proveedor de cuentas Soroban con owners Ed25519/WebAuthn.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [provider.ts](../src/modules/accounts/stellar/provider.ts) | Proveedor Soroban: consulta factory/WASM, deriva direcciones por owner y salt, despliega y comprueba existencia de instancia. Admite Ed25519 y WebAuthn mediante verificadores externos; utiliza submitter Stellar compartido. |

### `src/modules/agents/`

Interfaces de una fase futura; sin servicio, repositorio concreto ni HTTP propios. La ficha del puerto explica el alcance propuesto.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ports.ts](../src/modules/agents/ports.ts) | Diseño de registro de identidad de agentes y enlace futuro a ERC-8004. Solo declara interfaces; un agente no se confunde con una cuenta financiera y no hay servicio/rutas implementados aquí. |

### `src/modules/authorization/`

Interfaces de una fase futura; sin servicio, repositorio concreto ni HTTP propios. La ficha del puerto explica el alcance propuesto.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ports.ts](../src/modules/authorization/ports.ts) | Interfaz propuesta para solicitudes de aprobación ligadas a intent y acción financiera exacta. No implementa aprobaciones de usuario ni un proveedor confiable de autorización. |

### `src/modules/budgets/`

Interfaces de una fase futura; sin servicio, repositorio concreto ni HTTP propios. La ficha del puerto explica el alcance propuesto.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ports.ts](../src/modules/budgets/ports.ts) | Contrato propuesto de reservas y consumo atómico de presupuesto compartido. No es la implementación de cuotas de tenants ni una contabilidad comercial ya operativa. |

### `src/modules/businesses/`

Interfaces de una fase futura; sin servicio, repositorio concreto ni HTTP propios. La ficha del puerto explica el alcance propuesto.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ports.ts](../src/modules/businesses/ports.ts) | Modelo de negocios, claves de ofertas y destinos de pago versionados. Diseña onboarding y cambios administrativos de destinatario; no existe repositorio concreto ni API de negocios en este módulo. |

### `src/modules/commerce/`

Interfaces de una fase futura; sin servicio, repositorio concreto ni HTTP propios. La ficha del puerto explica el alcance propuesto.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ports.ts](../src/modules/commerce/ports.ts) | Interfaces de cotización firmada, orden y adaptador comercial por negocio. Representa la integración comercial prevista; las quotes CCTP/FX actuales no equivalen a estas órdenes. |

### `src/modules/connectors/`

Reservas arquitectónicas para conectores futuros; no rutas activas.

Agrupa los subdirectorios descritos a continuación; no contiene archivos directos en este inventario.

### `src/modules/connectors/a2a/`

Marcador de integración futura A2A.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [README.md](../src/modules/connectors/a2a/README.md) | Marcador del conector Agent-to-Agent previsto. No hay servidor ni endpoints A2A operativos en este directorio. |

### `src/modules/connectors/mcp/`

Marcador de integración futura MCP.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [README.md](../src/modules/connectors/mcp/README.md) | Marcador de la integración MCP futura del backend. No convierte el servidor Fastify en un servidor MCP; los conectores externos de la organización son otros proyectos. |

### `src/modules/crosschain/`

Riel USDC CCTP V2 EVM→Stellar y su estado durable.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [domain.ts](../src/modules/crosschain/domain.ts) | Entidades de quote y pago, modos `external`, `dev_signer`, `gasless`, `dev_gasless`, `account` y estados internos. Proyecta PREPARED/SENT/UNCERTAIN/SETTLED/FAILED al contrato compartido y protege estados terminales. |
| [ports.ts](../src/modules/crosschain/ports.ts) | Contratos de adaptadores EVM, Stellar, Iris, submitters y verificación de cuentas. Distingue rechazo probado de envío incierto para que un timeout no cause un segundo burn. |
| [repository.ts](../src/modules/crosschain/repository.ts) | Persistencia de quotes, pagos, eventos y recibos con control de concurrencia y claves por tenant. La liquidación guarda estado, evento y recibo atómicamente; índices únicos impiden reutilizar burn/nonce/quote. |
| [router.ts](../src/modules/crosschain/router.ts) | ABI, nonces, typed data EIP-3009 y codificación de llamadas de Router/RouterV2. El nonce compromete importe y destino completo; V2 permite la firma bytes que necesita una cuenta ERC-1271. |
| [service.ts](../src/modules/crosschain/service.ts) | Máquina de pagos EVM→Stellar: quote, preflight, autorización, burn, atestación verificada, mint y conciliación. Selecciona el adaptador de cada origen, retiene incertidumbre y aplica cuotas a los modos patrocinados. |
| [verify.ts](../src/modules/crosschain/verify.ts) | Contrasta el evento burn y el mensaje CCTP crudo con quote/pago: dominios, token, remitente, importe, forwarder y hook. Iris o el relayer no se aceptan como prueba suficiente de coincidencia. |

### `src/modules/crosschain/adapters/`

Implementaciones de puertos de cadena y relayer para burn y mint.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [evm-relayer.ts](../src/modules/crosschain/adapters/evm-relayer.ts) | Traduce llamadas EVM al cliente OpenZeppelin y consulta su estado. El hash se considera definitivo cuando el relayer confirma, dado que puede reemplazar transacciones y reajustar gas. |
| [evm.ts](../src/modules/crosschain/adapters/evm.ts) | Adaptador viem: prepara approve/burn, consulta autorizaciones y recibos y analiza eventos de origen. Puede usar la clave de desarrollo en testnet; expone parámetros por red y no hardcodea Fuji para Monad. |
| [stellar.ts](../src/modules/crosschain/adapters/stellar.ts) | Lector CCTP Stellar y submitters de mint por relayer o clave local de prueba. Consulta trustline, nonce y transacción, y ejecuta `mint_and_forward` sobre el forwarder configurado. |

### `src/modules/crosschain/cctp/`

Codificación del protocolo, parser de mensaje y cliente de atestación Iris.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [encoding.ts](../src/modules/crosschain/cctp/encoding.ts) | Convierte direcciones EVM/contratos Stellar a bytes32 y codifica/decodifica el hook de destinatario. Obliga a usar CctpForwarder como mintRecipient y destinationCaller; el receptor final viaja en hookData. |
| [iris.ts](../src/modules/crosschain/cctp/iris.ts) | Cliente Circle de fees/atestaciones con deadline, validación de respuesta y errores tipados. Conserva precisión decimal de fees; una respuesta Iris aún debe verificarse contra el mensaje crudo. |
| [message.ts](../src/modules/crosschain/cctp/message.ts) | Decodifica bytes del header y BurnMessage CCTP V2 sin confiar en `decodedMessage` de Iris. Rechaza tamaños/versiones inválidos y entrega los campos usados por `verify.ts`. |

### `src/modules/fx/`

Referencias de mercado BOB/USDC, proveedores y HTTP.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [providers.ts](../src/modules/fx/providers.ts) | Construye proveedores FX: Bolivia P2P y conversión USDC/USDT con fuentes configuradas, más fallbacks normalizados HTTPS. Valida tasas, URLs y antigüedad y mantiene credenciales del lado servidor. |
| [routes.ts](../src/modules/fx/routes.ts) | `GET /v1/fx/rates` y `POST /v1/fx/quotes`, con esquema `tilcai-fx-v1`, entorno y `Cache-Control: no-store`. Se registran siempre y requieren scope `payments` a través del hook global. |
| [service.ts](../src/modules/fx/service.ts) | Calcula referencias BOB↔USDC con enteros, tasas direccionales, redondeo hacia abajo, caché, fallback y expiración. Las quotes son indicativas; no reservan liquidez ni confirman cobros o ejecutan un cambio. |

### `src/modules/identity/`

Interfaces de una fase futura; sin servicio, repositorio concreto ni HTTP propios. La ficha del puerto explica el alcance propuesto.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ports.ts](../src/modules/identity/ports.ts) | Contrato para resolver vínculos de identidad ERC-8004. Es estructura de una fase futura sin adaptador a registros onchain o endpoint activo. |

### `src/modules/jobs/`

Marcador de trabajos futuros; el worker actual reside en `apps/worker`.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [README.md](../src/modules/jobs/README.md) | Reserva el módulo de trabajos futuros y documenta su intención. La reconciliación actual corre en `apps/worker/loop.ts`; no existe aquí una cola de jobs implementada. |

### `src/modules/monitor/`

Observabilidad durable, alertas, snapshots, correlación y entrega al tablero.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [correlate.ts](../src/modules/monitor/correlate.ts) | Busca en SQLite la relación entre IDs/hashes de transacción del relayer y pagos o desembolsos. Enriquece observabilidad con el recurso originador sin usar el webhook como autoridad de liquidación. |
| [domain.ts](../src/modules/monitor/domain.ts) | Contrato de eventos y alertas basado en Core, ampliado con `monitor.gap`, cursores de sinks y política de retención. Es observabilidad; no reemplaza el registro financiero de pagos y recibos. |
| [forwarder.ts](../src/modules/monitor/forwarder.ts) | Envía lotes al único sink web con HMAC-SHA256, cursor durable y reintentos. Avanza solo tras respuesta 2xx; entrega al menos una vez e incluye gaps por retención vencida. |
| [relayer-webhook.ts](../src/modules/monitor/relayer-webhook.ts) | Valida firma del relayer y forma de la notificación y la transforma en evento del monitor. La autenticación es distinta del Bearer de la API y se calcula sobre los bytes exactos recibidos. |
| [repository.ts](../src/modules/monitor/repository.ts) | Log SQLite con secuencia, deduplicación, filtros, alertas y cursores de entrega. Ejecuta retención diferenciando eventos entregados y pendientes; registra rangos perdidos para que la web conozca el gap. |
| [resources.ts](../src/modules/monitor/resources.ts) | Recoge proceso, host, SQLite, colas, relayers y vaults y genera alertas de saldo/capacidad/retención. Usa snapshots de estado operativo; no acredita una auditoría ni conciliación contable por tenant. |
| [service.ts](../src/modules/monitor/service.ts) | Fachada que emite/registra eventos, notifica suscriptores y administra alertas/retención sin bloquear pagos. Incluye throttle para no repetir avisos de dependencias a cada petición fallida. |

### `src/modules/payments/`

Interfaces de una fase futura; sin servicio, repositorio concreto ni HTTP propios. La ficha del puerto explica el alcance propuesto.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ports.ts](../src/modules/payments/ports.ts) | Interfaz general de rieles de pago prevista para unificar capacidades. La implementación existente es el servicio crosschain específico, no un servicio completo de todos los rieles declarados. |

### `src/modules/policies/`

Interfaces de una fase futura; sin servicio, repositorio concreto ni HTTP propios. La ficha del puerto explica el alcance propuesto.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ports.ts](../src/modules/policies/ports.ts) | Interfaz de evaluación de políticas comerciales/autorización futura. No implica que existan mandatos de agente o límites de sesión ejecutados por el backend. |

### `src/modules/principals/`

Interfaces de una fase futura; sin servicio, repositorio concreto ni HTTP propios. La ficha del puerto explica el alcance propuesto.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ports.ts](../src/modules/principals/ports.ts) | Modelo y repositorio abstracto del principal que autoriza actividades de agentes. No implementa el alta de principales ni una identidad de usuario final en la API actual. |

### `src/modules/qrcollect/`

Gateway normalizado de cobro QR con proveedor principal y fallback.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [domain.ts](../src/modules/qrcollect/domain.ts) | Tipos de cobro QR, estados PENDING/PAID/CANCELLED/EXPIRED/ERROR, proveedor, intentos y errores. Define importes BOB en centavos y fechas locales del proveedor; mantiene el gateway separado del mock Vendis. |
| [http.ts](../src/modules/qrcollect/http.ts) | Transporte JSON de proveedores con timeout y errores normalizados de red/auth/HTTP/cuerpo. Añade conversión estricta a centavos y evita incluir URLs/credenciales en errores del transporte. |
| [repository.ts](../src/modules/qrcollect/repository.ts) | Guarda colecciones por tenant, reference y proveedor emisor, además de imágenes y datos de pago. Permite consultas/listados y trabajo pendiente para polling; no crea una orden de rampa ni un desembolso. |
| [routes.ts](../src/modules/qrcollect/routes.ts) | Rutas públicas de gateway QR, herramientas de desarrollo/simulación y webhooks ATC/Baneco. Define contratos snake_case, autenticación separada de callbacks y variantes de error propias. |
| [service.ts](../src/modules/qrcollect/service.ts) | Emite con principal/fallback, mantiene breakers y consulta/cancela siempre en el proveedor que emitió el QR. Reutiliza reference, procesa notificaciones y polling; el estado del banco requiere verificación monetaria según el flujo comercial. |

### `src/modules/qrcollect/providers/`

Adaptadores Baneco, ATC Simple/MLD y mock.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [atc.ts](../src/modules/qrcollect/providers/atc.ts) | Adaptador Red Enlace ATC para QR Simple y MLD: OAuth client credentials, generación, verificación y referencia de webhook. Normaliza respuesta del proveedor y deriva secreto de callback cuando corresponde; no ofrece cancelación. |
| [baneco.ts](../src/modules/qrcollect/providers/baneco.ts) | Adaptador Banco Económico: autenticación y cifrado AES de los campos requeridos, generación, estado y cancelación. Valida límites de campos y normaliza fechas/importe/referencia bancaria. |
| [mock.ts](../src/modules/qrcollect/providers/mock.ts) | Adapta `QrSimpleMock` a la interfaz común `QrProvider`. Permite recorrer el gateway y el worker sin banco real; al habilitarlo reemplaza a los proveedores live. |

### `src/modules/qrsimple/`

Mock Vendis y simulador sin banco/dinero, distinto del gateway live.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [domain.ts](../src/modules/qrsimple/domain.ts) | Modelo del mock Vendis: QR, pagos, tokens, callbacks, errores y fechas bolivianas sin zona. Convierte importes a centavos y distingue estados en español de los estados normalizados del gateway. |
| [image.ts](../src/modules/qrsimple/image.ts) | Genera PNG de QR a partir del payload mediante la librería QR. Separa el contenido codificado del transporte HTTP; una imagen válida no significa que un banco haya emitido o cobrado el QR. |
| [page.ts](../src/modules/qrsimple/page.ts) | HTML/CSS/JavaScript de la pantalla “Simular depósito”. Recibe nonce CSP y datos del mock para mostrar QR pendientes y enviar el depósito a las rutas de simulación. |
| [repository.ts](../src/modules/qrsimple/repository.ts) | Persistencia SQLite de tokens, códigos y depósitos simulados con cola de callbacks. Conserva el estado de una demostración entre reinicios sin almacenar el token Bearer en claro como credencial bancaria. |
| [routes.ts](../src/modules/qrsimple/routes.ts) | API compatible con rutas Vendis bajo `/mock/vendis`, imágenes y página/simulador. Usa token propio para API Vendis y controles de loopback/clave de simulador/clave operadora para simular. |
| [service.ts](../src/modules/qrsimple/service.ts) | Implementa login, generación/consulta de QR, simulación de depósito, expiración y reintento de notificaciones. Todo es mock: el botón crea evidencia sintética y nunca demuestra un ingreso bancario. |

### `src/modules/readiness/`

Comprobación de preparación operativa por modo.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [service.ts](../src/modules/readiness/service.ts) | Evaluación inyectable de preparación por modo: DB, conectividad/auth, red/tipo/pausa/firmante de relayers y actividad local del worker. No valida roles onchain de vault ni incluye la habilitación experimental de Solana. |

### `src/modules/receipts/`

Interfaces de una fase futura; sin servicio, repositorio concreto ni HTTP propios. La ficha del puerto explica el alcance propuesto.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ports.ts](../src/modules/receipts/ports.ts) | Contrato de almacenamiento/verificación de recibos de una fase general. Los recibos CCTP implementados se guardan en `crosschain/repository.ts`; esta interfaz no añade endpoints. |

### `src/modules/relayer/`

Cliente REST del servicio externo de patrocinio/envío.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [client.ts](../src/modules/relayer/client.ts) | Cliente HTTP del OpenZeppelin Relayer: salud, relayers, transacciones EVM/Stellar/Solana y llamadas al plugin x402. Centraliza Bearer, serialización, deadlines y errores; no expone esos endpoints automáticamente en Fastify. |

### `src/modules/signers/`

Interfaces de una fase futura; sin servicio, repositorio concreto ni HTTP propios. La ficha del puerto explica el alcance propuesto.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [ports.ts](../src/modules/signers/ports.ts) | Interfaz de firmante separada de negocio para operaciones autorizadas. Es un puerto futuro, no un custodio activo de claves de los usuarios ni una implementación de KMS. |

### `src/modules/stellar/`

Utilidades Soroban y submitter reutilizados por varias capacidades.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [relayer-submitter.ts](../src/modules/stellar/relayer-submitter.ts) | Submitter Soroban compartido que prepara y envía invocaciones por OpenZeppelin y consulta su estado. Usa el source del relayer para autorización y pago de fees; el owner de la cuenta conserva sus claves. |
| [soroban.ts](../src/modules/stellar/soroban.ts) | Helpers de lectura/simulación Soroban, XDR y acceso a estado/eventos compartidos por cuentas, vault y CCTP. Concentra detalles SDK para no duplicarlos en la lógica de negocio. |

### `src/modules/tenants/`

Identidad de integraciones, API keys, scopes y cuotas patrocinadas.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [README.md](../src/modules/tenants/README.md) | Describe tenants, scopes, cuotas, ciclo de claves y responsabilidades del módulo. Es la referencia local de aislamiento de integraciones y administración por CLI. |
| [admin-cli.ts](../src/modules/tenants/admin-cli.ts) | Parser y ejecución de comandos de administración, salida legible/JSON y validaciones. Separa la interfaz de terminal del registro; no publica secretos antiguos al listar o revocar. |
| [keys.ts](../src/modules/tenants/keys.ts) | Genera API keys aleatorias por entorno, calcula SHA-256, compara hashes y produce hints de identificación. El hint no sustituye la credencial y la clave completa solo se devuelve al emitir/rotar. |
| [ports.ts](../src/modules/tenants/ports.ts) | Contratos de tenant, credencial, cuotas y administración; define `tenant_legacy` y los tres scopes REST. Distingue credenciales emitidas de las que reflejan variables de operador. |
| [quota.ts](../src/modules/tenants/quota.ts) | Consume cupo por tenant/día UTC mediante una sentencia SQL atómica. Es reutilizado para cuentas y operaciones patrocinadas y participa en la transacción que admite la operación. |
| [registry.ts](../src/modules/tenants/registry.ts) | Implementación SQLite de autenticación, creación/suspensión de tenants, emisión, caducidad, rotación/revocación y sincronización legacy. Guarda hashes y eventos, comprueba el entorno y conserva cuotas entre procesos. |

### `src/modules/vault/`

Desembolsos USDC de tesorería, reservas y conciliación.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [disbursement-id.ts](../src/modules/vault/disbursement-id.ts) | Convierte el ID de desembolso a bytes32 determinista para contratos. Permite reconocer el mismo pago entre SQLite, calldata y eventos sin depender del hash de un intento concreto. |
| [domain.ts](../src/modules/vault/domain.ts) | Entidad y estados del desembolso REQUESTED/SUBMITTED/CONFIRMED/FAILED, intentos y evidencia. Separa incertidumbre de fallo probado y define cuáles transiciones son terminales. |
| [ports.ts](../src/modules/vault/ports.ts) | Interfaces de vault, snapshot, evidencia de payout y submitter para EVM/Soroban. Unifica el servicio y deja en cada adaptador las diferencias de precisión, destinatarios y comprobación de cadena. |
| [repository.ts](../src/modules/vault/repository.ts) | Persistencia de desembolsos/eventos y reservas de capacidad, con admisión transaccional y control de versión. Comprueba idempotencia antes de descontar capacidad y usa revisión durable para invalidar snapshots obsoletos. |
| [service.ts](../src/modules/vault/service.ts) | Orquesta desembolsos: valida destinatario/importe, límites/saldo/pendientes y operador; simula, envía y concilia. Exige evidencia concordante del pago y no libera reservas por un timeout o mapping incompleto. |

### `src/modules/vault/adapters/`

Diferencias EVM/Soroban de lectura, simulación, envío y evidencia del vault.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [evm.ts](../src/modules/vault/adapters/evm.ts) | Implementa lecturas, simulación, calldata y búsqueda de eventos de `TilcaiVault` con viem. Respeta el rango de logs de cada RPC; un evento fuera del horizonte no se convierte en confirmación inventada. |
| [stellar.ts](../src/modules/vault/adapters/stellar.ts) | Implementa snapshot, simulación y evidencia persistente del vault Soroban, con importes i128 y siete decimales. Incluye submitter autorizado por source-account y recuperación de destinatario/importe aunque no haya hash disponible. |

### `src/shared/`

Utilidades pequeñas y contratos compartidos entre módulos.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [amount.ts](../src/shared/amount.ts) | Reexporta y adapta utilidades monetarias de Core: decimal↔atómico, cambio de escala y cálculo exacto de fees. Evita usar coma flotante para importes y rechaza pérdida silenciosa de precisión. |
| [clock.ts](../src/shared/clock.ts) | Contrato de reloj e implementación de hora real, además de formato ISO. Inyectar el reloj permite probar expiración, cuotas y reintentos de forma determinista. |
| [errors.ts](../src/shared/errors.ts) | Define `DomainError` con contrato público de Core, detalle interno y estado HTTP. Centraliza la traducción 400/401/403/404/409/410/422/503; las rutas QR mock/gateway tienen variantes propias. |
| [hex.ts](../src/shared/hex.ts) | Tipos y helpers para bytes hexadecimales y comparaciones de representaciones. Se usa en contratos EVM, hashes, firmas y normalización; no sirve para convertir a minúsculas direcciones Stellar o base58. |
| [ids.ts](../src/shared/ids.ts) | Genera y valida identificadores de recursos compartidos y específicos, como quotes y desembolsos. Mantiene consistencia entre API, persistencia y eventos; los IDs no son direcciones blockchain. |
| [log.ts](../src/shared/log.ts) | Logger estructurado con nombre/nivel y utilidades de registro para los servicios. Complementa el logger HTTP de Fastify y el monitor durable, que tienen responsabilidades distintas. |

### `test/`

Verificación del comportamiento y fixtures; no se incluye como código de producto en la imagen.

Agrupa los subdirectorios descritos a continuación; no contiene archivos directos en este inventario.

### `test/fixtures/`

Entradas estáticas versionadas para compatibilidad y regresiones.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [n15-stellar-network-v1.json](../test/fixtures/n15-stellar-network-v1.json) | Matriz versionada de compatibilidad Stellar de Core authority v1 y IDs operativos. Permite probar mapeos sin reescribir datos persistidos ni confundir mainnet con testnet. |

### `test/integration/`

Pruebas condicionadas a servicios/redes reales; algunas transfieren activos testnet.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [crosschain-e2e.test.ts](../test/integration/crosschain-e2e.test.ts) | Prueba E2E de pago USDC Fuji→Stellar con dev signer y espera de burn/atestación/mint. Está condicionada a configuración; mueve fondos testnet y no se ejecutó para redactar estas guías. |
| [relayer.test.ts](../test/integration/relayer.test.ts) | Comprueba relayer real, autenticación y anuncio de Stellar testnet por x402. Necesita servicio/credenciales y no demuestra por sí sola verify/settle de un recurso comercial. |
| [router.test.ts](../test/integration/router.test.ts) | Contrasta router desplegado, nonce de autorización y dominio EIP-712 con Fuji onchain. Vincula builders TypeScript con contratos reales cuando el entorno lo permite. |
| [vault.test.ts](../test/integration/vault.test.ts) | Inspecciona vault Fuji, USDC, límites y coincidencia entre operador y relayer. Requiere configuración real y complementa los unitarios de lógica con lecturas de despliegue. |

### `test/local/`

Laboratorios que requieren componentes locales adicionales.

Agrupa los subdirectorios descritos a continuación; no contiene archivos directos en este inventario.

### `test/local/soroban-ttl/`

Laboratorio Stellar Core/RPC con activos sintéticos y verificación offline de sus resultados.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [README.md](../test/local/soroban-ttl/README.md) | Protocolo local de investigación TTL: herramientas, preparación, archivo, bordes y reinicio. Distingue ejecución de laboratorio con activos sintéticos de la verificación offline de evidencia ya registrada. |
| [archive.mjs](../test/local/soroban-ttl/archive.mjs) | Ejecuta archivo/restauración y consulta desde un cliente RPC nuevo. Contrasta evidencia y replay sin depender de un payout cacheado en memoria. |
| [bootstrap.sh](../test/local/soroban-ttl/bootstrap.sh) | Levanta/prepara el entorno local Core/RPC y recursos sintéticos para el experimento. Requiere entorno separado y no debe tratarse como despliegue de producción. |
| [boundary.mjs](../test/local/soroban-ttl/boundary.mjs) | Avanza el ledger local y ejecuta intentos en el límite TTL con registro por caso. Usa cierre manual de Core; no borra ni reescribe payout para fabricar el resultado. |
| [common.mjs](../test/local/soroban-ttl/common.mjs) | Helpers compartidos de RPC, cierre de ledgers, transacciones, invocación y serialización de evidencia. Centraliza la passphrase y recursos del laboratorio. |
| [duplicate-before.mjs](../test/local/soroban-ttl/duplicate-before.mjs) | Intenta el mismo ID cuando la evidencia todavía está viva. Establece el control negativo antirreplay antes de analizar archivo/restore. |
| [evidence.test.mjs](../test/local/soroban-ttl/evidence.test.mjs) | Valida offline hashes, XDR, estados y resultados de borde/restore de los archivos en `docs/evidence`. Se ejecuta en CI sin levantar Core ni mover activos. |
| [prepare-boundary.mjs](../test/local/soroban-ttl/prepare-boundary.mjs) | Prepara el caso de medición alrededor del último ledger vivo del payout. Mantiene los prerrequisitos de contrato/código separados del registro cuyo TTL se observa. |
| [prepare.mjs](../test/local/soroban-ttl/prepare.mjs) | Prepara fixture y payout inicial del experimento con financiación sintética. Establece el estado vivo que después se somete a expiración/restauración. |
| [renew-dependencies.mjs](../test/local/soroban-ttl/renew-dependencies.mjs) | Extiende vida de dependencias necesarias para que el caso pruebe el payout expirado y no un contrato ausente. Evita confundir expiración del registro con caída de otros recursos. |
| [restart.mjs](../test/local/soroban-ttl/restart.mjs) | Repite conciliación y rechazo del duplicado tras reiniciar componentes locales. Comprueba persistencia del resultado y mantiene separado el caso de ID nuevo. |
| [settings.json](../test/local/soroban-ttl/settings.json) | Parámetros del laboratorio TTL y sus dependencias. Mantiene reproducibles los umbrales/entorno de prueba; no es configuración de red Stellar pública del backend. |

### `test/support/`

Dobles, harness y procesos auxiliares reutilizados por suites.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [fakes.ts](../test/support/fakes.ts) | Fixtures y dobles de EVM, Stellar, Iris, reloj y repositorio del flujo crosschain. Permite inducir estados y fallos sin RPC, fees ni fondos. |
| [monitor-fakes.ts](../test/support/monitor-fakes.ts) | Harness del monitor con SQLite en memoria, reloj controlado y transporte HTTP simulado. Se usa para comprobar eventos, alertas, entregas y retención reproducibles. |
| [open-db.ts](../test/support/open-db.ts) | Proceso hijo que abre/migra una DB e imprime migraciones aplicadas. Verifica coordinación de apertura/migración entre procesos sobre el mismo archivo. |
| [quota-worker.ts](../test/support/quota-worker.ts) | Proceso hijo que intenta consumir unidades de cuota del tenant. Sirve para probar atomicidad entre procesos, más allá de una sola conexión/instancia JavaScript. |
| [relayer-check-fixture.ts](../test/support/relayer-check-fixture.ts) | Proceso de prueba del CLI relayer con dependencias falsas. Comprueba salidas y códigos sin cargar clientes blockchain ni tocar infraestructura real. |
| [repository-contract.ts](../test/support/repository-contract.ts) | Suite de comportamiento común de repositorios de tenant/cuenta/delegación. Define invariantes contra interfaces y se ejecuta sobre SQLite; declarar extensibilidad no implica un backend PostgreSQL implementado. |
| [sca.ts](../test/support/sca.ts) | Reloj, credenciales públicas sintéticas y repositorios/proveedores de prueba SCA. Evita usar claves de usuarios y facilita reproducir estados de despliegue y cuotas. |
| [vault-fakes.ts](../test/support/vault-fakes.ts) | Harness de vault con ledger/recibos, relayer y capacidad simulados. Permite modelar ACK perdido, fallos, saldo y reservas sin transferir USDC. |

### `test/unit/`

Pruebas offline, HTTP inyectado y concurrencia local de repositorios.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [accounts-address-identity.test.ts](../test/unit/accounts-address-identity.test.ts) | Verifica la migración de unicidad de direcciones: conserva cuentas existentes y respeta mayúsculas en Stellar/base58. Evita aplicar a todas las familias el lowercasing válido de EVM. |
| [accounts-evm.test.ts](../test/unit/accounts-evm.test.ts) | Cubre challenge/codificación WebAuthn, DER/P-256, emisión determinista, cuotas y despliegue de cuenta EVM. Usa mocks y no prueba un navegador físico ni una cuenta mainnet. |
| [amount.test.ts](../test/unit/amount.test.ts) | Comprueba parsing y conversión exacta decimal/atómico y cambio de escala 6↔7. Incluye rechazo de truncamiento e importes no canónicos. |
| [api-monitor.test.ts](../test/unit/api-monitor.test.ts) | Prueba HTTP de autenticación/filtros/paginación/SSE y webhook del monitor con Fastify inyectado. Verifica además cierre del servidor con streams abiertos. |
| [app-context-tenants.test.ts](../test/unit/app-context-tenants.test.ts) | Verifica sincronización de claves legacy al arranque, revocación al retirarlas y arranque cerrado ante conflicto. Protege que no siga activa una clave quitada de configuración. |
| [cctp.test.ts](../test/unit/cctp.test.ts) | Prueba parser CCTP V2, target forwarder y hooks y rechazos de mensajes incompatibles. Comprueba que destino/importe/token coinciden y no dependen del JSON decodificado de Iris. |
| [config-networks.test.ts](../test/unit/config-networks.test.ts) | Cubre selección testnet/mainnet y validación de variables, separación de recursos e interruptores. Los resultados verifican código de configuración, no disponibilidad de RPC o despliegue remoto. |
| [dev-loopback.test.ts](../test/unit/dev-loopback.test.ts) | SEC-04: sin `TILCAI_DEV_LOOPBACK` ni 127.0.0.1, ::1 ni una petición remota que entra por un proxy local obtienen el operador; con el modo encendido solo el host lo obtiene, una credencial inválida no cae a él y las claves de operador tienen prioridad. También comprueba que `system.started` informa el modo. |
| [crosschain-monad.test.ts](../test/unit/crosschain-monad.test.ts) | Comprueba parámetros Monad, quotes con dominio/token propios y selección de adaptador para pagos/modos. Evita usar relayer/router de Fuji en una operación de Monad. |
| [crosschain-service.test.ts](../test/unit/crosschain-service.test.ts) | Suite de máquina crosschain: cotización, modos, replay, autorización, burn, atestación, mint, recibo y fallos. Usa evidencia controlada para probar reintentos e incertidumbre sin otra transferencia real. |
| [crosschain-tenancy.test.ts](../test/unit/crosschain-tenancy.test.ts) | Verifica pertenencia de quotes/pagos y que terceros ajenos reciben NOT_FOUND. Cubre claves idempotentes por tenant y rechazo de operaciones/autorizaciones sobre recursos ajenos. |
| [deploy-testnet.test.py](../test/unit/deploy-testnet.test.py) | Pruebas Python del desplegador Soroban con CLI falsa y validaciones de entradas/manifiesto. Rechazan importes/direcciones inválidos y envío repetido de operaciones inciertas sin desplegar contratos. |
| [fx.test.ts](../test/unit/fx.test.ts) | Prueba fallback/cache/cooldown, antigüedad, conversiones direccionales y endpoints FX. Comprueba redondeo exacto e imposibilidad de devolver cotizaciones caducadas como válidas. |
| [iris.test.ts](../test/unit/iris.test.ts) | Cubre deadline de fetch y cuerpo, aborto/HTTP/JSON y propagación de fallos al worker. Demuestra que una consulta Iris atascada no autoriza otro burn ni impide avanzar otro pago. |
| [mainnet-deployment.test.ts](../test/unit/mainnet-deployment.test.ts) | Valida planes de init code, roles/límites, predicción y comprobación de artefactos mainnet. Asegura que comandos de preparación rechacen variables de firma/transacción sin hacer broadcast. |
| [migration-5.test.ts](../test/unit/migration-5.test.ts) | Construye una DB antigua y comprueba preservación de pagos/eventos/recibos al añadir tenants. Cubre pertenencia legacy, claves antiguas y coordinación de migraciones pendientes. |
| [monitor-retention.test.ts](../test/unit/monitor-retention.test.ts) | Prueba pendientes más allá de retención normal, gaps exactos al vencer horizonte y persistencia/reintentos de entrega. Evita informar éxito silencioso cuando se perdieron eventos para la web. |
| [monitor.test.ts](../test/unit/monitor.test.ts) | Prueba secuencias, deduplicación, filtros, alertas, firma y entrega del monitor. Usa SQLite/HTTP controlados y comprueba el contrato de observabilidad. |
| [qrcollect.test.ts](../test/unit/qrcollect.test.ts) | Prueba cifrado/campos/auth de Baneco, endpoints ATC, fallback/breaker y lifecycle gateway con proveedores falsos. Incluye contratos HTTP, tenants y webhooks; no acredita ingreso bancario real. |
| [qrsimple.test.ts](../test/unit/qrsimple.test.ts) | Valida fechas bolivianas, centavos, tokens, QR/imágenes, depósito simulado, expiración y callbacks. Prueba el mock Vendis y sus rutas; no realiza una transferencia bancaria. |
| [readiness.test.ts](../test/unit/readiness.test.ts) | Cubre modos read-only/transactional, relayer caído o mal configurado, caché y actividad del worker. Confirma que liveness siga respondiendo mientras readiness informa dependencia caída. |
| [relayer-check.test.ts](../test/unit/relayer-check.test.ts) | Ejecuta diagnóstico con escenarios offline de auth/red/plugin y valida código de salida seguro. Detecta fallos acumulados sin imprimir credenciales o respuestas crudas. |
| [relayer-solana-client.test.ts](../test/unit/relayer-solana-client.test.ts) | Prueba contratos REST Solana del cliente: campos, codificación de rutas, autenticación y errores. No demuestra que un relayer remoto tenga cargadas políticas compatibles. |
| [repository-sqlite.test.ts](../test/unit/repository-sqlite.test.ts) | Ejecuta contrato de repositorios SQLite y pruebas SQL de inmutabilidad, hashes, cuotas y concurrencia. Incluye reapertura y procesos separados sobre el mismo archivo local. |
| [sponsored-quota.test.ts](../test/unit/sponsored-quota.test.ts) | Prueba que una cuota admita una sola operación concurrente y que replay/reintentos no cobren doble. Distingue rechazo probado, envío incierto y autorización vencida para liberar o retener cupo. |
| [stellar-network-compat.test.ts](../test/unit/stellar-network-compat.test.ts) | Comprueba mapeo mainnet/pubnet y conservación de IDs/commitments de authority v1. Incluye roundtrip JSON y quotes SQLite históricas sin reescritura. |
| [supply-chain.test.ts](../test/unit/supply-chain.test.ts) | SEC-16: un solo lockfile; la misma versión exacta de Node en `.nvmrc`, engines, CI e imagen; imágenes por digest; Actions por commit; publicación y despliegue con `if: false`. Solo lee archivos. |
| [stellar-sca.test.ts](../test/unit/stellar-sca.test.ts) | Prueba factory/owner/despliegue de cuenta y estado/evidencia/submitter del vault Soroban con fakes. Cubre precisión i128, destinatarios y aislamiento entre vaults de distintas redes. |
| [tenant-cli.test.ts](../test/unit/tenant-cli.test.ts) | Verifica creación, claves, revocación, suspensión y salida JSON de comandos tenant. Incluye invocaciones reales del CLI contra una base temporal sin red. |
| [tenant-credentials.test.ts](../test/unit/tenant-credentials.test.ts) | Cubre expiración, entorno, rotación atómica, migración y contexto auth de claves de terceros. Comprueba que privilegios y expiración no aumenten al rotar y que una credencial inválida no herede loopback. |
| [terminal-reschedule.test.ts](../test/unit/terminal-reschedule.test.ts) | Regresión para no modificar pagos SETTLED ni desembolsos CONFIRMED por respuestas tardías/reprogramaciones. Mantiene reintentos de estados activos sin alterar resultados terminales. |
| [vault-issues-regressions.test.ts](../test/unit/vault-issues-regressions.test.ts) | Prueba intercalados de snapshots, liberación de capacidad, replay y conservación durable de evidencia/rechazos. Complementa la reserva original con casos detectados en revisión de #28/#35. |
| [vault-safety.test.ts](../test/unit/vault-safety.test.ts) | Prueba dos conexiones, última capacidad, clave repetida y evidencia de destinatario/importe. Verifica rollback conjunto de desembolso/evento y rechazo de snapshot viejo o de otro día UTC. |
| [vault-service.test.ts](../test/unit/vault-service.test.ts) | Cubre envío/confirmación, idempotencia, preflight, reservas, ACK perdido y recuperación de desembolsos. Exige prueba de no pago para FAILED y evidencia concordante para CONFIRMED. |

### `tools/`

Herramientas de calificación/desarrollo que no son entradas habituales de la API.

Agrupa los subdirectorios descritos a continuación; no contiene archivos directos en este inventario.

### `tools/solana/`

Paquete experimental propio; consume adaptadores del backend y Core de checkout hermano.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [README.md](../tools/solana/README.md) | Guía de calificación experimental y comandos prepare/E2E, dependencias y límites pendientes. Distingue la herramienta standalone sin tenant store de la persistencia que sí añade el piloto HTTP. |
| [eslint.config.mjs](../tools/solana/eslint.config.mjs) | Configuración ESLint propia del paquete experimental. Se aplica a sus fuentes y tests y no implica que el lint principal incluya automáticamente este directorio. |
| [package-lock.json](../tools/solana/package-lock.json) | Resolución exacta de dependencias de la herramienta, incluida la referencia local de Core. Reproducirla requiere el checkout hermano compatible, distinto del Core privado instalado por el backend. |
| [package.json](../tools/solana/package.json) | Manifiesto independiente de herramientas Solana con SDKs fijados y dependencia de Core mediante checkout hermano. Define lint/types/tests/prepare/E2E sin sustituir la instalación principal del backend. |
| [tsconfig.json](../tools/solana/tsconfig.json) | Configuración TypeScript de fuentes/tests de calificación. Permite validar este paquete por separado mediante `typecheck:solana` desde la raíz. |

### `tools/solana/evidence/`

Resultados históricos públicos de preparación y finalización Devnet.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [devnet-issuance-1795759708225.json](../tools/solana/evidence/devnet-issuance-1795759708225.json) | Journal histórico de creación de SCA+ATA finalizada por fork, con firma e identidad públicas. El owner es fixture desechable y la prueba no acredita sesiones, transferencia de USDC, x402 o CCTP. |
| [devnet-preparation.json](../tools/solana/evidence/devnet-preparation.json) | Evidencia histórica de preparación Devnet con parámetros públicos y transacción sin firmar. Acredita lecturas/preparación, sin demostrar que se haya desplegado o gastado USDC. |

### `tools/solana/src/`

CLI de preparación y pruebas explícitas de Devnet/API.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [api-devnet-smoke.ts](../tools/solana/src/api-devnet-smoke.ts) | Ejercicio del servidor Fastify con tenant autenticado, firmas y fork/RPC reales. Requiere `--send-devnet`, gasta SOL testnet y registra finalización; no verifica cobro BOB o gasto USDC. |
| [cli.ts](../tools/solana/src/cli.ts) | Prepara una emisión con claves públicas de owner/createKey/sponsor y tope de creación. Hace lecturas Devnet y devuelve bytes sin firmar; no envía por sí mismo transacciones. |
| [devnet-e2e.ts](../tools/solana/src/devnet-e2e.ts) | Calificación con fixture desechable opt-in `--send-devnet` y reanudación de evidencia `--resume`. Guarda journal público y envía por fork; no conserva la clave privada desechable para un producto de usuario. |

### `tools/solana/test/`

Suite offline específica de emisión e incertidumbre Solana.

| Archivo | Responsabilidad y relación con el proyecto |
| --- | --- |
| [fixtures.ts](../tools/solana/test/fixtures.ts) | Constructores de datos binarios y clientes falsos para cuentas Squads/token y transportes. Permite probar ataques a identidad/configuración y ejecución sin Devnet real. |
| [issuance.test.ts](../tools/solana/test/issuance.test.ts) | Prueba preparación, programa/cluster, PDAs/ATA, permisos y validaciones de identidad. Distingue cuenta ausente, ATA pendiente y estructura ACTIVE sin atribuir capacidades de pago no calificadas. |
| [submission.test.ts](../tools/solana/test/submission.test.ts) | Prueba políticas del relayer, firmas externas, mensaje intacto, simulación y journal antes de envío. Incluye ACK incierto y conciliación finalizada sin reenvío automático. |

## 7. Directorios locales y generados fuera del inventario de fuente

| Ruta/patrón | Función y tratamiento |
| --- | --- |
| `.git/` | Metadatos de versiones; no son archivos de aplicación ni se enumeran internamente. |
| `node_modules/`, `tools/solana/node_modules/` | Dependencias instaladas; se reproducen con el lockfile correspondiente. |
| `.env`, `.env.*` privados | Configuración/credenciales del equipo o despliegue. No se publican ni se copiaron a las guías. Las plantillas explícitas sí están inventariadas. |
| `data/` | SQLite y otros datos runtime locales; no código ni fixture para versionar. |
| `scratch/`, `*.log` | Archivos de trabajo y logs locales; no documentación durable. |
| `contracts/evm/lib/` | Dependencias Foundry instaladas; no fuente propia. |
| `contracts/evm/out/`, `contracts/evm/cache/` | ABI/bytecode, artefactos y caché de compilación, consumidos por CLIs cuando corresponde. |
| `contracts/soroban/target/` | WASM, compilación Rust y outputs generados. |
| `contracts/soroban/{account-factory,vault}/test_snapshots/` | Snapshots generados y excluidos; los de `account` explícitamente versionados sí tienen ficha. |

No se enumeran archivos internos de estas rutas: pueden ser numerosos, efímeros o contener datos privados. Agregar un nuevo archivo fuente/documento requiere actualizar la sección correspondiente del inventario, además de revisar si cambia la referencia HTTP o la matriz de redes.

## 8. Orden recomendado para estudiar o modificar el proyecto

1. Leer `package.json` y `README.md`, y después `src/config/env.ts`, `networks.ts` y `app-context.ts`.
2. Seguir un caso concreto desde `apps/api/*` hacia el servicio de módulo, su repositorio y adaptadores.
3. Leer `db/migrations.ts` antes de cambiar unicidad, pertenencia de tenant o estados durables.
4. Consultar los contratos y tests de la capacidad, distinguiendo simulaciones offline de evidencia onchain histórica.
5. Revisar `worker/loop.ts` para recuperación, y los runbooks de `deploy` antes de proponer cambios operativos.
6. Para integrar un cliente, usar [API](api-endpoints.md); para interpretar soporte y activación de cada red, usar [redes](redes-y-capacidades.md).

Esta tarea solo añade documentación y navegación. No cambia contratos, configuración efectiva, rutas, credenciales ni infraestructura activa.
