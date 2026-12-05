# Integración local · 4 de diciembre de 2026

Rama `feat/jose-dec04-integration` sobre `origin/main` en `995d2b2282cbcc8f0f0107efac7210054786b225`. Fases A–E recorridas y validación local registrada. [SEC-16 #77](https://github.com/TilcAI/tilcai-infrastructure/pull/77) y [SEC-04 #78](https://github.com/TilcAI/tilcai-infrastructure/pull/78) están en la base. [PR #76](https://github.com/TilcAI/tilcai-infrastructure/pull/76) permanece abierto y fuera de la rama. Antes de la futura integración de ese PR, comparar sus cambios en `src/app-context.ts`, `src/apps/api/server.ts`, `docs/CORE_INTEGRATION.md` y el pin de Core. El servicio FX, el adaptador Stellar y las configuraciones Redis conservan fronteras separadas.

## Propuesta de PR y evidencia para Notion dev_docs

**Título propuesto** · Separar webhooks bancarios, validar cotizaciones FX y persistir Relayer Redis

| Issue | Estado | Commit y archivos | Evidencia local | Decisión, riesgo residual y siguiente acción |
|---|---|---|---|---|
| [#63 SEC-03](https://github.com/TilcAI/tilcai-infrastructure/issues/63) | LOCAL VERIFIED | `45ea5e3` · `src/config/env.ts`, `src/app-context.ts`, `src/modules/qrcollect/`, `src/apps/api/server.ts`, Compose y [runbook QR](docs/qr-providers.md) | 34/34 pruebas de gateway, configuración y loopback. Arranque live sin clave, credenciales cruzadas, rotación y compatibilidad QR probados con datos sintéticos. | Coordinar el corte con ambos bancos y verificar el filtrado de query y cabeceras en la infraestructura desplegada. Los QR ATC emitidos antes de la rotación se reconcilian por consulta. |
| [#73 SEC-14](https://github.com/TilcAI/tilcai-infrastructure/issues/73) | PARTIAL | `cfe0187` · `src/modules/fx/`, configuración y [contrato del consumidor](docs/exchange-rates.md) | 10/10. Diversidad de fuentes, desviación, banda, spread, cambio temporal, vigencia y evidencia exacta. | Producto debe aprobar fuentes y umbrales. El contraste depende de los orígenes declarados y el cambio temporal usa una referencia vigente por proceso. Pendiente que `optipagos-backend` fije la evidencia por compra en su transacción idempotente. La política queda desactivada por defecto. |
| [#34 N-08](https://github.com/TilcAI/tilcai-infrastructure/issues/34) | BLOCKED | `6145b7d` · [registro de investigación](docs/n08-router-research.md) | Forge `1.2.3-stable`. El control positivo offline salió 1 antes de compilar porque faltan dependencias locales. | Falta la validación dinámica e inventario desplegado. Preparar toolchain autorizada para el control positivo y autorizar una verificación de bytecode de solo lectura. Saúl y Omar revisan cualquier decisión posterior de contratos. |
| [#41 N-15](https://github.com/TilcAI/tilcai-infrastructure/issues/41) | REVIEW PENDING | `1eb7b45` · `test/fixtures/n15-stellar-network-v1.json`, `test/unit/stellar-network-compat.test.ts` y [propuesta de frontera](docs/CORE_INTEGRATION.md#propuesta-de-frontera-y-evidencia-n-15) | 5/5 con Core 0.1.0 instalado y 5/5 con Core 0.3.0 compilado desde `683dfbd`. Core pasó build, typecheck y 57 pruebas. El fixture cubre serialización, hashes, firmas sintéticas, clave idempotente y conservación de filas históricas. | Acordar contrato y verificación de autoridad con Saúl y Omar. Aprobar y adoptar el fixture desde Core antes de conectar el adaptador existente. El gate de la rama completa de #76 queda fuera de esta validación. |
| [#70 SEC-11](https://github.com/TilcAI/tilcai-infrastructure/issues/70) | PARTIAL | `8b6ede4` · Compose servidor/mainnet, `deploy/server/redis-entrypoint.sh`, [runbook](deploy/server/RELAYER_REDIS.md) y `test/local/relayer-redis/verify.mjs` | Redis 7.4.12 fijado por SEC-16. ACL, conexión autenticada desde la red privada, aislamiento, rechazo de configuración inválida, reinicio y restauración en un volumen nuevo pasaron. Compose servidor y perfil mainnet se validaron con entradas sintéticas. | [SEC-01 #61](https://github.com/TilcAI/tilcai-infrastructure/issues/61) sigue abierta. GHCR devuelve 403 para la imagen fijada del Relayer. Falta validar consulta por ID y recuperación con ese binario, acordar cifrado de backup y conciliar Redis con la restauración de SQLite. |

### Validación integral

- Node `24.23.0` y npm `11.21.3` en contenedor Linux, con red deshabilitada para las pruebas. Pasaron lint, typecheck, los **343/343** tests unitarios, Python Soroban **5/5** en Linux y evidencia archivada **5/5**.
- Se compiló y arrancó el backend en un contenedor aislado con SQLite en memoria. `GET /health` devolvió `ok:true`.
- `npm ci --ignore-scripts` limpio y la etapa `deps` del `deploy/Dockerfile` llegaron al artefacto privado `@tilcai/core@0.1.0` y fallaron con 401. Para la validación offline se instalaron las demás dependencias con el lockfile en un volumen temporal y se copió el paquete 0.1.0 instalado localmente, sin enlazar al checkout de Core. Queda pendiente verificar una descarga limpia del tarball con acceso al registro y construir la imagen canónica.
- Revisión focalizada del diff sobre la base. Las credenciales se seleccionan por ambiente y banco. FX usa aritmética decimal exacta y devuelve 503 ante anomalías en modo estricto. La traducción Stellar deja intacto el compromiso Authority v1. La restauración Redis se comprobó con datos sintéticos y el control de acceso deniega comandos administrativos. Falta la revisión independiente de Saúl y Omar.

### Continuación local

| Issue | Commit y archivos | Evidencia adicional |
|---|---|---|
| SEC-03 #63 | `1ce4b39` · configuración y pruebas QR. `59c5b4b` · `deploy/server/nginx/tilcai-proxy.conf` y `test/local/qr-webhook-nginx/verify.mjs`. | El arranque rechaza reutilizar credenciales bancarias. La API excluye secretos de cabecera y query en los logs. Nginx 1.28.3 conserva el envío de la credencial al upstream y registra `204`/`502` sin query. La ruta de control conserva sus errores. Quedan por comprobar el proxy desplegado y las capas anteriores a la ruta. |
| SEC-14 #73 | `9163281` · configuración, adaptadores y pruebas FX. | Con la política activa, la primera fuente configurada necesita un corroborador distinto por host y origen económico declarado. Sin Bolivia P2P, se verifica el primer fallback. La política sigue inactiva por defecto. |
| SEC-11 #70 | `1ab9715` · `test/local/relayer-redis/verify.mjs` y runbook. | Redis rechazó arrancar con un AOF truncado en una copia sintética. Luego recuperó estado y cola desde el respaldo intacto. La validación de extremo a extremo con el Relayer fijado y el restore conjunto con SQLite siguen pendientes. |

La suite actual pasó lint, typecheck y **345/345** unitarios con red deshabilitada y Core 0.1.0 instalado. Las verificaciones adicionales de Nginx y Redis pasaron por separado. `origin/main` sigue en `995d2b2282cb`. SEC-01 #61 y el PR #76 siguen abiertos.

### Publicación pendiente

Usar referencias a las cinco issues y los commits anteriores en un PR borrador. Mantener las issues abiertas hasta sus respectivos criterios de cierre. Conservar este checkpoint como evidencia para Notion dev_docs. Antes de habilitar cambios operativos, resolver las dependencias y adjuntar los resultados de las pruebas pendientes.
