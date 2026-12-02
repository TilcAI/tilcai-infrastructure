# Cadena de suministro: qué se instala, se construye y se despliega

Inventario y procedimiento de [SEC-16](https://github.com/TilcAI/tilcai-infrastructure/issues/75)
(hallazgo R18 de la revisión de seguridad del 18/11). Describe el repositorio; **no** describe
lo que corre en un servidor. Un `main` actualizado no significa un servidor actualizado (ver
[Qué está desplegado](#qué-está-desplegado)).

`test/unit/supply-chain.test.ts` (8 pruebas) comprueba los puntos marcados con ✔ en cada `npm test`. Solo lee
archivos del repositorio: no descarga imágenes ni consulta registros.

## Runtime y gestor de paquetes

| Qué | Valor canónico | Dónde se fija |
|---|---|---|
| Node | **24.23.0** | `.nvmrc` ✔; `engines` `>=24.0.0 <25` ✔; CI con `node-version-file` ✔; imagen `node:24.23.0-bookworm-slim` ✔ |
| Gestor | **npm** | `package-lock.json` (lockfileVersion 3) es el único lockfile ✔ |
| Instalación | `npm ci --ignore-scripts` | CI y `npm run verify:clean` |
| Imagen | `npm ci --omit=dev --ignore-scripts` ✔ | Solo dependencias de producción y ningún script de instalación. `tsx` es de producción ✔ porque el contenedor arranca con `node --import tsx` |
| Versiones directas | exactas ✔ | Ningún `^` ni `~` en `package.json`; el Core por alias `npm:@tilcai/core@x.y.z` |

Con Node 22.16 fallan 17 tests de `node:sqlite`; Node 25 no está probado. pnpm no se usa en este
repositorio (la web sí lo usa, en su propio repositorio).

## Imágenes

| Imagen | Referencia | Dónde |
|---|---|---|
| Node (base de la API) | `node:24.23.0-bookworm-slim@sha256:f3690d9d…` | `deploy/Dockerfile` ✔ |
| Litestream | `litestream/litestream:0.3.13@sha256:027eda2a…` | `deploy/Dockerfile` ✔ |
| Redis | `redis:7.4.12-bookworm@sha256:6b645a37…` | `deploy/server/compose.yml`, `deploy/docker-compose.yml`, `deploy/docker-compose.mainnet.yml`, `deploy/cloud-run/relayer.service.yaml` ✔ |
| Relayer (servidor) | `ghcr.io/tilcai/tilcai-relayer@sha256:6597cecc…` | `deploy/server/compose.yml` ✔ |
| API (servidor) | `ghcr.io/tilcai/tilcai-api:${IMAGE_TAG}` | Se elige en cada release; el host guarda el tag vigente en `.current_tag` |
| API y relayer (compose y Cloud Run) | `${REGISTRY}/tilcai:${TAG}`, `REGION-docker.pkg.dev/…:TAG` | Plantillas: el operador fija la referencia al desplegar |

Los digests completos están en cada archivo. La imagen de la API lleva la etiqueta OCI
`org.opencontainers.image.revision` con el commit que la construyó (`VCS_REF`).

## GitHub Actions

| Action | Versión | Commit |
|---|---|---|
| `actions/checkout` | v4.4.0 | `11d5960a326750d5838078e36cf38b85af677262` |
| `actions/setup-node` | v4.4.0 | `49933ea5288caeca8642d1e84afbd3f7d6820020` |
| `docker/login-action` | v3.7.0 | `c94ce9fb468520275223c153574b00df6fe4bcc9` |

Todas se referencian por commit ✔; el comentario conserva la versión legible.

## Estado real de CI/CD

`.github/workflows/ci-cd.yml`:

| Job | Cuándo corre | Qué hace |
|---|---|---|
| `offline` | PR, push a `main` y `workflow_dispatch` | `npm ci --ignore-scripts` con el token del job, lint, typecheck, tests, `git diff --check`, pruebas Python del preflight Soroban y evidencia TTL |
| `verify` | Push y `workflow_dispatch` (no en PR) | Construye la imagen de la API y comprueba `/health` en un contenedor real |
| Publicación en GHCR | **Nunca** (`if: ${{ false }}`) ✔ | Desactivada desde [#58](https://github.com/TilcAI/tilcai-infrastructure/pull/58) (5/11) |
| `deploy` (SSH al servidor) | **Nunca** (`if: ${{ false }}`) ✔ | Desactivado desde #58 |

Reactivar la publicación o el despliegue es un cambio de release con aprobación propia: el test
falla si alguno pierde su `if: ${{ false }}`.

## Qué está desplegado

El repositorio no lo puede afirmar. Para saberlo hay que mirar el host:

```sh
ssh saul-tilcai-lor
cd /srv/tilcai
cat .current_tag                                   # tag de la API en uso
IMAGE_TAG=$(cat .current_tag) docker compose images # digests de cada contenedor
docker inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' \
  "$(IMAGE_TAG=$(cat .current_tag) docker compose ps -q tilcai)"   # commit de la API
```

El último despliegue registrado en el repositorio es el del run
[41662701112](https://github.com/TilcAI/tilcai-infrastructure/actions/runs/41662701112), anterior a #58.

## Instalación limpia: `npm run verify:clean`

```sh
NODE_AUTH_TOKEN=<token con read:packages> npm run verify:clean
```

Instala el `HEAD` confirmado en un worktree temporal con `npm ci --ignore-scripts`, comprueba que
`node_modules/tilcai-core` es el paquete publicado con la versión del lockfile y corre lint,
typecheck y tests. Los cambios sin commit no entran: el resultado describe un commit.

Por qué existe: en una máquina del equipo `node_modules/tilcai-core` era un **enlace al checkout
local de `tilcai-core`**. Los tests pasaban contra las fuentes del Core, no contra el paquete
`@tilcai/core` que instalan CI y la imagen. Un fallo de exports del paquete publicado no se habría
visto en local.

Un `gh auth token` sin el scope `read:packages` recibe 401 de GitHub Packages
(`gh auth refresh -h github.com -s read:packages`).

## Cómo actualizar un pin

1. **Node:** cambiar `.nvmrc` y `NODE_IMAGE` en el Dockerfile a la misma versión, con su digest.
2. **Una imagen:** obtener el digest del tag exacto (no de uno mayor) y escribir `imagen:tag@sha256:…`:
   ```sh
   docker buildx imagetools inspect redis:7.4.12-bookworm --format '{{json .Manifest.Digest}}'
   ```
3. **Una Action:** el commit del tag, `gh api repos/<owner>/<action>/commits/<tag> --jq .sha`, con
   `# <tag>` como comentario.
4. Correr `npm test` (el test de supply chain) y `npm run verify:clean` antes del PR.

## Riesgo residual y pendientes

- **Stack dev del servidor** (`/srv/tilcai-dev`, `deploy/server/README.md`): usa `redis:7-bookworm` e
  imágenes construidas a mano; su compose no está en el repositorio y no se pudo fijar desde aquí.
- **Imagen base del relayer:** `deploy/relayer/Dockerfile` recibe `RELAYER_BASE`; `deploy/build.sh`
  exige un commit inmutable del fork, pero la base de la imagen depende de quien la construye.
- **`tools/solana`** tiene su propio `package-lock.json` y no está cubierto por este test.
- **MCP y SDK** consumen el mismo `@tilcai/core`; su instalación limpia se comprueba en sus repositorios.
- Este inventario fija referencias; **no** verifica firmas ni procedencia (SLSA, cosign) de las imágenes.

## Verificación de esta entrega (2/12/2026)

- Instalación limpia con el paquete publicado `@tilcai/core@0.1.0` (antes, enlace local): `npm ci --ignore-scripts`,
  lint, typecheck y 330/330 tests en Node 24.22.1.
- Imagen simulada sin Docker: `npm ci --omit=dev --ignore-scripts` (224 paquetes, sin eslint ni typescript-eslint) y
  `node --import tsx src/apps/api/main.ts` respondió `/health` con `ok: true`. La construcción real de la imagen
  corre en el job `verify` de CI.
- Las pruebas de `supply-chain.test.ts` fallan al deshacer un pin de Action, uno de Redis o un `if: ${{ false }}`.
