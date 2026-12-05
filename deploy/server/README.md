# Despliegue continuo en saul-tilcai-lor

> **Estado al 2/12 (SEC-16):** la publicación en GHCR y el job `deploy` están **desactivados**
> desde [#58](https://github.com/TilcAI/tilcai-infrastructure/pull/58) (5/11). Un push a `main` ya no
> actualiza el servidor: lo que corre ahí se consulta en el host (`.current_tag`), como explica
> [la guía de cadena de suministro](../../docs/supply-chain.md#qué-está-desplegado). Lo que sigue
> describe el esquema para cuando se reactive con una aprobación propia.

El esquema sigue el manual de Fexpo Backend: GitHub Actions ejecuta lint, typecheck,
unitarios y smoke de la imagen real; publica la misma imagen con SHA y llama por SSH a
un wrapper restringido. El servidor mantiene lock, espera healthchecks y restaura la
imagen anterior si falla el arranque. No revierte migraciones de base de datos.

## Servidor

Debian 13, Docker y Compose; stack en `/srv/tilcai`, `.env` con permisos 600 fuera de Git.
Redis y relayer son dependencias dockerizadas. API y relayer solo publican loopback.
No se configura DNS/proxy público en esta entrega; acceso administrativo por SSH.
La instancia inicial es testnet, con QR bancario real, mock deshabilitado y Banco
Económico como proveedor principal. Esto no habilita pagos blockchain mainnet.

Los secretos DEPLOY_HOST/PORT/SSH_KEY/KNOWN_HOSTS se configuran en GitHub.
Usuario deploy sin grupo docker; clave con forced command y sudo solo al script de
release. El token GHCR del job se pasa por stdin y su configuración temporal se borra.

## Operación

`ssh saul-tilcai-lor` y, en el host, usar `/srv/tilcai`:

```sh
IMAGE_TAG=$(cat .current_tag) docker compose ps
curl -fsS http://127.0.0.1:8787/health
```

Respaldar SQLite y Redis antes de actualizaciones de esquema. Conservar imágenes
anterior/actual. Las claves y signers se provisionan por canal administrativo, nunca en CI logs.
La imagen del relayer se provisiona inicialmente desde la versión existente; comprobar su
referencia inmutable y actualizarla deliberadamente al cambiar dependencias.

Preparar memoria, ACL, cifrado y restauración conjunta de repositorios con el [runbook de Redis del Relayer](RELAYER_REDIS.md) antes de aplicar SEC-11.

## Dependencia privada de Core

Infraestructura depende de Core para IDs, contratos de errores y transiciones de pagos.
Se instala como el paquete privado `@tilcai/core` de GitHub Packages, en la versión que fija
`package-lock.json` (alias `tilcai-core`). CI lo lee con el token del job (`packages: read`) y la
imagen lo recibe como secreto `npmrc` de BuildKit, nunca dentro de una capa. Antes de 0.1.0 se
descargaban las fuentes con un secret `CORE_READ_TOKEN`; ese camino ya no existe.

Si falta ese acceso, `npm ci` falla con 401 y CI se detiene antes de construir.
La eliminación de la copia del árbol actual no borra los commits históricos ni imágenes anteriores.

## Validación del 2 de noviembre de 2026

212 pruebas unitarias, lint y typecheck pasan en GitHub Actions; el smoke construye y arranca
la imagen real. Antes de integrar se emitió un QR bancario real de Bs 0,10 en estado pendiente
con una base temporal; no se simuló depósito ni se realizó pago.

## Smoke remoto reproducible

Desde el checkout local, después de un release saludable:

```sh
ssh saul-tilcai-lor 'docker exec -i tilcai-tilcai-1 node --input-type=module - --real-qr' < scripts/smoke-server.mjs
```

El argumento `--real-qr` crea un QR bancario real de Bs 0,10, verifica PNG e idempotencia,
consulta su estado y lo cancela. Sin ese argumento solo verifica salud, autenticación y
configuración del proveedor. No simula depósitos ni envía fondos.

También se comprobó generación real sin forzar proveedor con configuración mainnet y
base temporal: Banco Económico respondió primero, QR pendiente de Bs 0,10.
Esto valida el adaptador QR, no la disponibilidad de los rieles blockchain mainnet en el nuevo host.

El pipeline omite releases por cambios exclusivos de Markdown. Las dependencias iniciales
se provisionan por administración; los releases actualizan la API por SHA. La salud del stack
exige relayer disponible, QR real y Banco Económico primero.

## Evidencia del primer release remoto

El [run 41482765021](https://github.com/TilcAI/tilcai-infrastructure/actions/runs/41482765021)
completó verify y deploy; instaló la imagen de 22026fa. En el host pasaron salud,
autenticación, Baneco live/principal, generación de Bs 0,10, PNG válido, idempotencia,
consulta de estado y cancelación. Tras reiniciar el contenedor, el QR cancelado persistió
y el relayer continuó disponible. El smoke usa un cuerpo JSON vacío al cancelar.

La API se publica en loopback; no se configuró un dominio HTTPS nuevo ni se probaron
callbacks bancarios públicos o abonos reales. El host ejecuta blockchain testnet y QR
bancario real. La generación con configuración mainnet se probó separadamente en base
temporal; no se habilitaron pagos blockchain mainnet en este host.

## Relayer con Monad — actualización del 3 de noviembre de 2026

El Compose fija `ghcr.io/tilcai/tilcai-relayer` por digest. La imagen anterior del
servidor contenía solo Fuji y Stellar, aunque `deploy/relayer/config/config.json`
ya definía Monad testnet. La nueva capa incluye esa configuración, la red 10143
y su activo x402, sobre el mismo binario OpenZeppelin Relayer 1.8.0. La etiqueta
OCI revision identifica el commit de construcción `2aa49fd4fc5121526af8fd24e1131dfa9586ac98`.
No se habilitan relayers mainnet ni se reutiliza el firmante testnet para mainnet.

Antes del cambio se comprobó la candidata con Redis independiente, sin procesar
las colas de producción. Se respaldaron SQLite, Redis y Compose. Al instalar el
Compose versionado se recreó únicamente `relayer`, con lock de despliegue y
rollback al Compose anterior en caso de fallo de salud o del smoke autenticado.
El API y Redis conservaron sus contenedores y volúmenes.

Verificación reproducible de solo lectura:

```sh
ssh saul-tilcai-lor 'docker exec -i tilcai-tilcai-1 node --input-type=module -' < scripts/smoke-relayer.mjs
```

Exige readiness de Redis/colas/plugins, rechazo 401 sin clave, Fuji/Monad/Stellar
habilitados, balance/estado RPC consultables y Monad anunciado en x402. La consulta
`GET /v1/vault?network=eip155:10143` respondió 200, `operatorIsRelayer=true`,
`paused=false`, 56.28 USDC testnet y cero pendientes; el RPC devolvió chainId 10143.
No se enviaron transacciones en estas pruebas.

Relayer Monad testnet: `0xcc0bbfaffb786c8bb1212c3555b8c6d0b195d6f5`.
Vault Monad testnet: `0xaa9e6460b6ba396c0b84029f347ff71255130c89`.
Los saldos son observaciones del momento de la comprobación, no valores fijos.

Para posteriores builds, usar `deploy/build.sh relayer` con `RELAYER_BASE`
inmutable y `REGISTRY`/`TAG` explícitos; el script añade la revisión Git como
etiqueta OCI. Publicar la imagen, comprobarla y actualizar su digest en este
Compose requiere instalación administrativa. El pipeline de API conserva el
relayer fijado: no lo reconstruye automáticamente con cada release de la API.

El [run de CI/CD 41662701112](https://github.com/TilcAI/tilcai-infrastructure/actions/runs/41662701112)
completó verify y deploy. La API activa quedó en `98a80e15e96562067a927804c9ed7f96da29a0a9`;
el relayer conserva el digest anterior verificado con Monad. Tras el release completo,
los tres contenedores quedaron healthy y el vault Monad volvió a responder HTTP 200.

## Proxy público — 6 de noviembre de 2026

La API está publicada en **https://api.tilcai.com**:

```text
Cliente HTTPS → Cloudflare → túnel cifrado saliente → Nginx 127.0.0.1:8880
              → API 127.0.0.1:8787 → relayer y Redis internos
```

Se tomó como referencia Nginx y los backends en loopback de `saul-fexpo-lor`.
Se usa Cloudflare Tunnel para conservar todos los puertos de aplicación en loopback,
sin requerir entrada pública IPv6 ni certificado/renovación en el origen. TLS termina
en Cloudflare y el túnel protege el transporte hasta el host; el salto HTTP restante
es exclusivamente local. HTTP público redirige a HTTPS. La zona tiene SSL strict.
No se publica Redis ni la administración del relayer como hostnames independientes.

Túnel remoto `tilcai-infrastructure`: `24cfe4a4-7b55-4e20-8293-31c1532aec2b`.
El CNAME proxied `api.tilcai.com` apunta a su hostname `cfargotunnel.com`.
La configuración remota solo acepta ese hostname y termina con `http_status:404`.
El dominio raíz no tiene una web configurada por esta implementación.

### Archivos y servicio

- `nginx/tilcai-logging.conf` → `/etc/nginx/conf.d/tilcai-logging.conf`.
- `nginx/tilcai-proxy.conf` → `/etc/nginx/snippets/tilcai-proxy.conf`.
- `nginx/tilcai-local.conf` → `/etc/nginx/sites-available/tilcai-local`, enlazado en
  `sites-enabled`. Confía en CF-Connecting-IP únicamente desde el túnel en loopback.
- `cloudflared.service` → `/etc/systemd/system/cloudflared.service`.
  Servicio habilitado al arranque, usuario dedicado sin login, reinicio ante fallo,
  filesystem protegido y sin capabilities. Binario del repositorio APT firmado de
  Cloudflare; versión instalada `2026.10.7`.
- Token fuera de Git en `/etc/cloudflared/tilcai-token`, permisos 640,
  propietario `root:cloudflared`; directorio 750. No incluirlo en logs ni comandos
  de diagnóstico. No aparece en argumentos del proceso.

`nginx/tilcai-https.conf.template` es una alternativa de origen TLS directo,
**no habilitada**; no es necesaria para este túnel. El sitio default de Nginx
está deshabilitado. El despliegue de API conserva Nginx y cloudflared.

`QR_PUBLIC_URL=https://api.tilcai.com` quedó configurado en `/srv/tilcai/.env`.
Se respaldó el archivo en `backups/env-before-public-proxy-*`, se tomó el lock
`.deploy.lock` y se recreó únicamente la API con su mismo SHA, esperando salud.
Los callbacks nuevos usan el dominio estable; no se generaron QRs ni se probaron
notificaciones bancarias reales. Los QRs previos pueden conservar su callback original.

### Verificación y operación

Pasaron `nginx -t`, readiness del túnel con cuatro conexiones y estado healthy
reportado por Cloudflare. Desde HTTPS público: `/health` 200, `/v1/routes` 401 sin
clave/con clave inválida y 200 con clave válida. HTTP redirige 301 a HTTPS.
Se verificó TLS sin deshabilitar certificados y respuestas `no-store`/`nosniff`.
Los logs de Nginx omiten queries y credenciales. Los tres contenedores están healthy.
El resolver local conservó inicialmente una respuesta negativa anterior a crear
el DNS; se comprobó también DNS público con 1.1.1.1 y HTTPS desde el servidor.

```sh
ssh -F ~/.ssh/config saul-tilcai-lor 'systemctl is-active nginx cloudflared'
ssh -F ~/.ssh/config saul-tilcai-lor 'curl -fsS http://127.0.0.1:20241/ready'
curl -fsS https://api.tilcai.com/health
```

Para retirar la publicación sin tocar contenedores: detener cloudflared y deshabilitar
su servicio; el CNAME dejará de servir la API. Para volver, habilitar/iniciar el servicio.
Las actualizaciones de token requieren instalarlo con los mismos permisos y reiniciar
cloudflared. Los releases de API siguen gestionándose por el pipeline existente.

### Correo: habilitado, destinos pendientes de verificación

Se habilitó Email Routing y se instalaron sus registros MX, SPF y DKIM; antes no
había registros DNS ni un proveedor de correo que desplazar. Se registraron los
cuatro Gmail solicitados y Cloudflare envió los mensajes de verificación.

Inicialmente Cloudflare rechazó las cuatro reglas con error 2054:
`Destination address is not verified`. Durante la implementación se verificó el
destino de Saúl y su regla se creó habilitada (ID `91b57cedd9f242e79dbc921a1795c071`).
El 6 de noviembre se verificaron también los destinos de José y Jhamil y se
crearon sus reglas habilitadas, confirmadas mediante lectura de la API:
`4362364b3fa84d77a1f9300e7e12f0c2` (José) y
`44fe0819151d44cf97a214501f79a536` (Jhamil).
Solo Omar sigue pendiente de verificar su Gmail; su regla no se creó.
No se comprobó entrega real ni se configuró envío SMTP.
Los datos personales se omiten del repositorio público.

Referencias: https://developers.cloudflare.com/tunnel/ y
https://developers.cloudflare.com/email-routing/.

## Entorno de desarrollo — Piloto Solana Devnet — 27 de noviembre de 2026

Stack independiente en `/srv/tilcai-dev` con su propio Compose, secrets, base de datos
y relayer dedicado a Solana Devnet. No comparte volúmenes, claves ni configuración con
producción en `/srv/tilcai`.

```text
Cliente HTTPS → Cloudflare → túnel (mismo tilcai-infrastructure)
             → Nginx 127.0.0.1:8880 (vhost api-dev.tilcai.com)
             → API dev 127.0.0.1:8788 → relayer Solana + Redis internos
```

### Componentes

| Servicio   | Imagen                                            | Puerto loopback |
|------------|---------------------------------------------------|-----------------|
| `redis`    | `redis:7-bookworm`                                | —               |
| `relayer`  | `tilcai/oz-relayer:solana-2226ebc2`               | —               |
| `tilcai`   | `tilcai/tilcai-api-dev:<SHA>`                     | 8788 → 8787     |

La imagen de la API de dev se construye sobre la imagen de producción más reciente,
reemplazando `node_modules` y fuentes pero conservando `tilcai-core` del build original.
La imagen del relayer se transfirió desde `saul-bms` donde fue construida sobre el fork
OpenZeppelin con soporte Solana.

### Archivos

- `/srv/tilcai-dev/compose.yml` — stack Docker Compose.
- `/srv/tilcai-dev/secrets/api.env` — variables de la API dev (permisos 600).
- `/srv/tilcai-dev/secrets/relayer.env` — API_KEY y KEYSTORE_PASSPHRASE del relayer.
- `/srv/tilcai-dev/secrets/willfolks-pilot.json` — credenciales del tenant piloto.
- `/srv/tilcai-dev/relayer-config/` — configuración del relayer Solana Devnet.
- `/srv/tilcai-dev/relayer-config/keys/solana-devnet-signer.json` — keystore cifrado.
- `/etc/nginx/sites-available/tilcai-dev-local` — vhost Nginx para `api-dev.tilcai.com`.

### Red y firmante

- **Red**: Solana Devnet (`solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`).
- **Firmante**: `DkBcRLb2h3QYBJc9w7tZHbf9sxgoCNXRpZjnb7KVmRsN` (Ethereum keystore cifrado).
- **USDC mint**: `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` (USDC Devnet).
- **Proveedor de cuentas**: Squads v4 (`SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`).

### Cloudflare Tunnel

El hostname `api-dev.tilcai.com` se añadió al mismo túnel `tilcai-infrastructure`
(`24cfe4a4-7b55-4e20-8293-31c1532aec2b`) apuntando a `http://localhost:8880`.
Cloudflare enruta por `server_name` de Nginx al vhost correcto. El CNAME proxied
se creó en la zona `tilcai.com`.

### Nginx

El vhost solo permite las rutas del piloto Solana:

```
/health, /ready, /v1/auth/context,
/v1/solana/capabilities, /v1/solana/ramp/preview,
/v1/accounts/solana/issuances(/:id(/(submit|reconcile)))
```

Todas las demás rutas responden 404.

### Diferencias con producción

| Aspecto                    | Producción `/srv/tilcai`    | Dev `/srv/tilcai-dev`         |
|----------------------------|-----------------------------|-------------------------------|
| Puerto API                 | 8787                        | 8788                          |
| Dominio                    | api.tilcai.com              | api-dev.tilcai.com            |
| Relayer                    | EVM + Stellar               | Solo Solana Devnet            |
| `MAINNET_TRANSACTIONS_ENABLED` | `false`                | `true`                        |
| Redes en `/ready`          | EVM + Stellar (requeridas)  | EVM + Stellar (fallan, no bloqueante) |
| Litestream                 | Configurado                 | No configurado                |
| QR bancario                | Habilitado                  | No configurado                |

> **Nota**: `/ready` reporta `ready: false` porque la API instancia las redes EVM y
> Stellar con sus defaults pero el relayer dev solo tiene Solana. Esto no afecta al
> piloto Solana, que opera independientemente de readiness.

### Verificación

```sh
# Estado de los contenedores
ssh saul-tilcai-lor 'cd /srv/tilcai-dev && docker compose ps'

# Salud desde loopback
curl -sS http://127.0.0.1:8788/health  # (dentro del servidor)

# Salud desde HTTPS público
curl -fsS https://api-dev.tilcai.com/health

# Capabilities Solana (requiere API key del piloto)
curl -sS -H "Authorization: Bearer <KEY>" https://api-dev.tilcai.com/v1/solana/capabilities
```

### Operación

Para detener el entorno de dev sin afectar producción:

```sh
ssh saul-tilcai-lor 'cd /srv/tilcai-dev && docker compose down'
```

Para reconstruir la API dev con un nuevo commit:

```sh
ssh saul-tilcai-lor 'cd /srv/tilcai-dev && docker compose up -d --pull never --force-recreate tilcai'
```

No se configura Litestream ni respaldo automático para la base dev. No se habilitan
pagos blockchain mainnet. El firmante Solana Devnet no debe usarse en mainnet.
