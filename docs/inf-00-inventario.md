# INF-00 · Inventario de la instancia, el SDK y el tráfico EVM→Stellar

> Inventario del repositorio y actualización de cierre del 2 de diciembre de 2026
> (America/La_Paz). La sección 5 incorpora la inspección real reportada a las 02:00 UTC
> del 3 de diciembre (22:00 del día 2 en La Paz), con fuente explícita. El código del candidato
> y la instancia legacy son versiones diferentes. No se crea una instancia nueva.

## 1. Lo que dice el repositorio

| Dato | Valor | Fuente |
| --- | --- | --- |
| Versión del paquete | `tilcai-infrastructure 0.1.0` | `package.json` |
| Core | `tilcai-core: npm:@tilcai/core@0.3.0` (paquete publicado exacto, integridad en lock) | `docs/core-0.3.0.md` |
| Migraciones SQLite | 1 a 12 (12 ledger/outbox canónico; 6 QR, 7 sponsored holds, 8 credenciales de terceros) | `src/db/migrations.ts`, `docs/third-party-credentials.md` |
| Procesos | testnet (`:8787`) y mainnet (`:18787`, `TILCAI_ENV=mainnet`): misma imagen, base y claves propias | `deploy/MAINNET_DEPLOYMENT.md` |
| Forma de despliegue | Cloud Run con `minScale 1`, `maxScale 1` (escritor único SQLite), 1 CPU, 1 GiB, timeout 120 s; o Docker Compose en un host | `deploy/cloud-run/tilcai.service.yaml`, `deploy/README.md` |
| Imagen | `REGION-docker.pkg.dev/PROJECT_ID/tilcai/tilcai:TAG` (plantilla) | ídem |
| Redes servidas | `eip155:43113`, `eip155:43114`, `eip155:10143`, `stellar:testnet`, `stellar:pubnet` | `src/config/networks.ts` |
| Rutas de dinero | `/v1/crosschain/*`, `/v1/vault*`, `/v1/accounts`, `/v1/qr*`, `/v1/solana/*` (piloto) | `src/apps/api/server.ts` |

## 2. SDK

| Copia | Versión | Dónde |
| --- | --- | --- |
| Repo del SDK | `0.4.0` en `package.json`; el CHANGELOG llega a `0.3.0 (unreleased)` | `../tilcai-sdk` |
| Vendorizada en Optipagos | `0.2.0` | `optipagos-backend/vendor/tilcai-sdk-0.2.0.tgz` |

**Desfase:** Optipagos usa 0.2.0 y el repo del SDK ya añadió `auth.context()` y `apiKeyProvider`
(0.3.0) y más. El SDK vendorizado **no** trae `auth.context()`. Antes de que Optipagos dependa de
las funciones nuevas hay que re-vendorizar y probar. No se verificó si hay un 0.4.0 publicado.

## 3. Tráfico EVM→Stellar con evidencia

| Fecha | Red | Resultado | Fuente |
| --- | --- | --- | --- |
| 2026-10-02 | Fuji → Stellar testnet | Fase 1 con transferencias reales | `README.md` |
| 2026-10-10 | C-Chain → Stellar pubnet | Pago real 0.01 USDC, ~27 s, directo | `deploy/MAINNET_DEPLOYMENT.md` |
| 2026-10-10 | C-Chain → Stellar pubnet | Segundo pago por la API de `tilcai-mainnet`, 0.01 USDC, 1 min 45 s (mint 78 s) | ídem |

El conteo puntual de pagos pendientes se registra en la sección 5. No se dispone de
volumen histórico ni tasa de fallos agregada.

## 4. Pendientes que constan en el repositorio

- Direcciones, transacciones y verificación on-chain de RouterV2, factories, vaults y verificadores
  en mainnet: el equipo los da por desplegados, **sin registrar** (`MAINNET_DEPLOYMENT.md`).
- Verificación independiente de contratos y auditoría: ninguno de los contratos propios la tiene.
- N-07 (escritor único en Cloud Run): falta un staging autorizado y ejecutar E1–E5 (`README.md`, check-in del 1 de noviembre).
- N-15: decisión pendiente sobre el ID canónico de Stellar (`docs/CORE_INTEGRATION.md`).
- Fixtures de INF-00 aceptadas por @SaulChoque; adaptación de consumidores en sus entregas respectivas (`docs/core-0.2.0.md`).
- PR #43, #44, #45 y #46 de TilcAI/tilcai-infrastructure: **fusionados el 2026-11-04** (leído con `gh` el 2026-12-02). Siguen abiertos el PR #76 (fijar Core 0.2.0) y el PR Core #10.

## 5. Inspección real de testnet y línea base

Fuente: [comentario de inspección de @SaulChoque](https://github.com/Optus-development-team/tilcai-infrastructure/issues/1#issuecomment-7365080323),
lectura reportada de 2026-12-03T02:00Z. Se incorpora esa evidencia existente; no se repitió
la conexión ni se inspeccionaron secretos durante el cierre.

| Dato | Resultado reportado |
| --- | --- |
| Imagen | ghcr.io/tilcai/tilcai-api:48b6f07dee3ba3aa8089ea1371205805fb03dced |
| Base | Migraciones 1–10 aplicadas; migración 11 de Solana aún sin aplicar |
| Redes activas | eip155:43113, eip155:10143, stellar:testnet |
| Funciones | vault y vaultStellar activos, qrMock apagado, monitor push |
| Ledger vault legacy | 14 desembolsos, todos CONFIRMED, uncertain=0: 4 Fuji y 10 Monad |
| Otros pendientes | crosschain_payments=0; sponsored_holds abiertos=0 |
| Mainnet del entorno inspeccionado | Sin configurar; ledger mainnet previo no aplicable según la inspección |

La imagen usa el modelo legacy, no el ledger/outbox Core 0.3.0 de este candidato. La
inspección no cambia automáticamente los booleanos configured/verified de las capacidades
sintéticas del candidato.

### Medición disponible

- /health en loopback: 10 muestras, aproximadamente 1.5–2.0 ms.
- Eventos históricos de los 14 desembolsos: admisión→envío inferior a 300 ms;
  envío→confirmación 8.9–13.8 s, media aproximada 11.4 s, en Fuji/Monad con mínimo EVM de 1.
- Sin tráfico vivo ni pendientes crosschain en el momento de lectura. No hay percentiles
  de cola bajo carga; esta imagen todavía no incluye el outbox/worker del candidato.
- La ventana histórica exacta no está completa en la evidencia disponible; última operación
  Fuji reportada: 2026-11-27T22:19:56Z. Las muestras no constituyen un ensayo de carga.
- Para INF-09: medir una ventana/carga acotada e identificada del candidato y comparar colas
  y latencias. Mantener 2 lecturas RPC nuevas concurrentes y lotes de 20 como punto inicial,
  sujeto al resultado del ensayo.

### Conservación y rollout

Conservar los 14 desembolsos legacy y su historial, incluso estando confirmados. La instancia
ya usa snapshots de base antes de migraciones. En INF-09 se ensaya en una copia y en INF-10
se detienen emisores, se realiza checkpoint/backup coherente de SQLite, se concilian y archivan
obligaciones anteriores y se provisiona el nuevo registro antes de activar flags.
La inexistencia de ledger mainnet se refiere al entorno inspeccionado; comprobar el entorno
objetivo antes de actualizarlo.

Readiness transaccional del candidato, identidad física de vaults, operadores, liquidez,
RPC/finalidad mainnet y valores efectivos de activación se verifican en INF-05/INF-10.
El SDK vendorizado de la sección 2 sigue siendo un inventario local del consumidor.

## Evidencia histórica previa de Jhamil (Core 0.2.0)

El bloque siguiente conserva la procedencia de aquella revisión, no describe la dependencia actual.
La versión 0.3.0 publicada sí se instaló por integridad: [evidencia vigente](core-0.3.0.md).
La inspección posterior de la instancia se documenta en la sección 5; este bloque conserva
las limitaciones de la revisión histórica.

### Qué no se verificó entonces

- **Core publicado.** `@tilcai/core` devuelve 401 sin un token de GitHub Packages, así que no se
  instaló el tarball oficial. Se construyó Core 0.2.0 desde el commit `4bc7b85` (rama
  `feat/core-01-vault-contracts` del repo local de Core) y se copió a `node_modules`. Su SHA-1
  (`9f1f6c38…`) **no coincide** con el del tarball publicado (`1fe00e98…`): mismo código, otros bytes.
  Con eso: `typecheck` y `lint` limpios, **334/334** pruebas unitarias (325 previas + 9 de INF-00).
  Las pruebas propias de Core dieron 57/58; el fallo es un `EPERM` al crear un enlace simbólico en
  Windows, ajeno al código.
- **Estado de Core en `main`.** En la copia local de Core (sin `git fetch`), `main` está en `0.1.0` y
  **no contiene** `4bc7b85`: el PR Core #10 sigue sin fusionar. Infrastructure ya fija `0.2.0`, así que
  hasta que ese PR entre, `main` de Core y la dependencia de Infrastructure no coinciden.
- Ninguna lectura de la instancia ni de Cloud Run. GitHub sí se leyó el 2026-12-02 (tablero, issues y PR); su estado cambia, relee antes de citarlo.
