# Documentación de tilcai-infrastructure

Guías de referencia en español, revisadas el **1 de diciembre de 2026** a partir del código y del árbol local. Distinguen implementación, configuración, evidencia histórica y pendientes; no certifican un despliegue activo.

## Orden de lectura

1. [Organización del proyecto](organizacion-del-proyecto.md): arquitectura, recorrido API→servicio→repositorio/adaptador, migraciones y descripción individual de 307 archivos y 90 directorios, incluidos estos documentos y los archivos locales previos visibles a Git.
2. [API y endpoints](api-endpoints.md): las 50 operaciones explícitas, autenticación/scopes, condiciones de registro, entradas, respuestas, errores y secuencias de integración.
3. [Redes y capacidades](redes-y-capacidades.md): Avalanche Fuji/C-Chain, Monad testnet, Stellar testnet/pubnet y piloto Solana Devnet; contratos, parámetros, funciones, nivel de realización y conectividad del stack.

## Referencias específicas

| Tema | Documentos |
| --- | --- |
| Contratos y tipos compartidos | [Integración Core](CORE_INTEGRATION.md) |
| Autenticación de integraciones | [Decisión de auth](third-party-auth-plan.md), [credenciales implementadas](third-party-credentials.md), [tenants](../src/modules/tenants/README.md) |
| Cuotas de patrocinio | [Política y reservas](sponsored-quota.md) |
| Cobro QR | [Proveedores y fallback](qr-providers.md), [conciliación del importe (SEC-06)](qr-reconciliation.md), [evidencia SEC-06](evidence/sec06-2026-12-02.md), [colección Postman](postman/README.md) |
| Concurrencia QR (SEC-12) | [Plan y avance](qr-concurrency-plan.md), [contrato y runbook](qr-concurrency.md), [evidencia local](evidence/sec12-2026-12-05.md) (pendiente de revisión/integración) |
| Referencias de cambio | [FX BOB/USDC](exchange-rates.md) |
| Piloto Solana | [Contrato Willfolks](solana-willfolks-pilot.md), [herramienta de calificación](../tools/solana/README.md) |
| Contratos EVM/Soroban | [EVM](../contracts/evm/README.md), [Soroban](../contracts/soroban/README.md), [recuperación de despliegue](../contracts/soroban/DEPLOY_RECOVERY.md) |
| Despliegue y operación | [Cadena de suministro y estado de CI/CD](supply-chain.md), [runbook general](../deploy/README.md), [mainnet](../deploy/MAINNET_DEPLOYMENT.md), [servidor](../deploy/server/README.md), [escritor único Cloud Run](../deploy/CLOUD_RUN_SINGLE_WRITER.md) |
| Evidencia vault | [Seguridad y reservas](vault-safety-results-2026-11-01.md), [coherencia de capacidad](vault-capacity-fix-2026-11-02.md) |
| TTL Soroban | [Investigación inicial](soroban-ttl-investigation-2026-11-01.md), [archivo/restore y horizonte](soroban-ttl-results-2026-11-02.md), [laboratorio local](../test/local/soroban-ttl/README.md) |
| Historial de issues/ramas | [Plan](plan-issues-saulchoque-2026-11-01.md), [revisión](revision-issues-saulchoque-2026-11-02.md), [PR48](pr48-main-integration-2026-11-04.md), [auditoría de ramas](branch-audit-2026-11-04.md) |

Los documentos fechados conservan el alcance de su elaboración. Consultar el código y las guías nuevas antes de convertir una afirmación histórica en una capacidad vigente. Las direcciones públicas son referencias; las claves, tokens y configuración privada no se incluyen.

## Copias en Notion

Sincronizadas y releídas el 1 de diciembre de 2026 en **TilcAI · Documentación técnica**: [organización y archivos](https://app.notion.com/p/4292dc79a42581f6b3c0c6ffd796bcf7), [API y endpoints](https://app.notion.com/p/4292dc79a4258116949fe76201bb0b13) y [redes y capacidades](https://app.notion.com/p/4292dc79a425813c9e39cb7ae924495c). La documentación quedó versionada en `251dd8d`; la integración con `54a95be`/`7eeb859` actualiza las guías para incluir el facilitador x402 Solana. Las copias de Notion enlazan las fuentes versionadas revisadas y conservan el alcance histórico de las verificaciones.
