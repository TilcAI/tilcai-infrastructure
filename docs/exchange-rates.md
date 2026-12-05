# Servicio FX · BOB/USDC

Implementación del 18/11/2026. `GET /v1/fx/rates` y `POST /v1/fx/quotes`
(`{amount:"120",from:"BOB",to:"USDC"}`) requieren Bearer y scope `payments`.
Son consultas sin movimiento de fondos, disponibles con transacciones desactivadas y
con el mismo código en testnet/mainnet. La respuesta identifica el entorno del proceso.
No cambian las cotizaciones CCTP USDC→USDC ni habilitan operaciones mainnet.

## Fuentes y aritmética

La URL https://155.181.158.36/bolivia-p2p-rates es un portal; el adaptador consulta
`/api/v1/rates/latest`, con `X-API-Key` de `FX_BOLIVIA_P2P_API_KEY`.
Valida la respuesta real: `timestamp`, `stale=false`, `status=OK`, `buyMarket` y
`sellMarket`, activo USDT, fiat BOB y ofertas válidas. El ejemplo globalBuyRate del portal
no coincide con el JSON real: no se usa ese esquema ilustrativo.

Cuando el cliente compra USDC, se usa `sellMarket.referencePrice` (el comerciante vende
USDT); cuando vende, `buyMarket.referencePrice`. Se multiplica por USDC/USDT consultado
por HTTPS en Binance (`USDCUSDT`); **no hay paridad 1:1 fija**. Los mirrors de spot no son
fuentes de mercado independientes. Se informa `basis` y `indicative=true`: una referencia
P2P no garantiza ejecución, liquidez ni confirmación bancaria.

Tasas con 8 decimales y conversión mediante BigInt; salidas redondeadas hacia abajo,
BOB a centavos y USDC a 6 decimales. Se devuelven id, fuente, observación, consulta,
vencimiento, uso de caché y estado degradado. La cotización no autoriza pagos.

## Redundancia y vigencia

`FxProvider.fetch()` normaliza las fuentes. Bolivia P2P es el principal; `FX_FALLBACKS`
es una lista JSON ordenada `{id,url,apiKey?}` de fuentes HTTPS que respondan:

```json
{"buyUsdcBob":"12.01000000","sellUsdcBob":"11.99000000","observedAt":"2026-11-18T22:00:00Z","source":"example","basis":"USDC/BOB"}
```

Para un proveedor de otro formato se implementa un adaptador FxProvider y se añade al
composition root. No mezclar una tasa oficial USD/BOB con una P2P USDC/BOB sin conversión
explícita. No hay segunda fuente BOB configurada de fábrica: el fallback está implementado
y probado, pero la redundancia de origen BOB exige contratar/configurar otra API real.

Defaults: cache 30 s, antigüedad máxima de origen 600 s, timeout 3 s por petición,
cooldown 30 s y vencimiento de cotización 60 s, acotado por la antigüedad máxima.
Solicitudes concurrentes comparten refresh; un error no provoca reintentos por usuario.
Con todos los proveedores caídos se puede usar la última instantánea solo mientras siga
vigente, señalando `degraded`; sin ella se devuelve 503, nunca una tasa fija.
El cache es por proceso: dimensionar la cuota compartida (10 RPM en el plan gratuito)
si se añaden instancias. Separar claves/cuotas por despliegue cuando corresponda.

Las URLs no admiten credenciales embebidas ni HTTP; no se siguen redirects ni se incluyen
errores crudos/secretos en la respuesta. Límite de cuerpo 256 KiB. No desactivar TLS.
`FX_USDC_USDT_URLS` permite ordenar hasta tres mirrors spot del mismo contrato.
Configurar todas las variables FX en Compose tanto para mainnet como para testnet.

## Política de integridad (SEC-14)

`FX_INTEGRITY_POLICY` queda vacío por defecto. Para ensayar en un entorno aislado, pasar un JSON con `revision`, `minRate`, `maxRate` (cadenas decimales) y `maxSpreadBps`, `maxDeviationBps`, `maxChangeBps` (enteros no negativos). Esos valores y la revisión de política requieren aprobación de Producto. `FX_FALLBACKS` admite `upstreams`, una lista de todos los proveedores y mercados económicos de cada feed. Usar el mismo identificador para el mismo origen, incluso si lo revenden distintos agregadores. Con la política activa, el arranque exige que el primer proveedor configurado tenga al menos un corroborador con orígenes y hosts distintos. Cuando Bolivia P2P carece de credencial, se aplica la comprobación al primero de `FX_FALLBACKS`.

El adaptador de Bolivia P2P declara los orígenes `bolivia-p2p` y `binance`. Un host compartido o un origen económico compartido impiden que dos feeds se corroboren. Las URLs de spot son mirrors del mismo origen lógico. Debe verificarse la independencia económica real con cada proveedor antes de habilitar la política.

Cada tasa fresca debe caer en la banda configurada. La diferencia absoluta entre compra y venta y la divergencia por lado se dividen por el menor valor de la comparación. El cambio temporal se mide por lado respecto de la última tasa aprobada mientras siga vigente en ese proceso. Se requiere al menos un corroborador fresco e independiente del origen seleccionado, y se comprueba la divergencia entre todas las observaciones frescas. Cuando falla un control, las rutas devuelven `503`, descartan la caché y registran el motivo sin payloads ni credenciales. La siguiente consulta a proveedores espera el cooldown configurado. El límite de cambio parte de una referencia nueva tras reiniciar o vencer la observación previa. El endpoint spot de Binance carece de timestamp de mercado. La observación compuesta conserva la fecha del componente P2P y depende de una consulta reciente al endpoint spot.

## Consumidor del tipo fijo

El 11.92 estaba en `Optus-development-team/optipagos-backend`, no en el motor CCTP de TilcAI:
`src/config/env.ts` (`BUY_RATE_BOB`) y `src/purchases/purchases.service.ts`. La integración
se realiza allí mediante `/v1/fx/rates`, guardando la tasa vigente en cada compra.
El servicio FX no cambia por sí solo la autorización de vault ni habilita compras mainnet.

Para la futura integración con compras, solicitar `POST /v1/fx/quotes` directamente desde el backend consumidor. Verificar entorno, par, dirección, monto exacto, validez temporal y `quote.rates.integrity.policyRevision` aprobada. La cotización devuelve `id`, `rateBobPerUsdc`, monto atómico y, con la política activa, el conjunto de observaciones, bases de origen y revisión. `expiresAt` queda limitado por la observación que vence primero. Guardar en una misma transacción SQL la compra y la respuesta recibida del servicio autenticado, vinculadas por la clave idempotente de la compra. Un reintento debe devolver la evidencia inicial y mantener su monto, aun si el mercado cambia. Tras cerrar esa transacción, tratar cualquier nueva cotización como otra decisión de compra. Infrastructure entrega el formato de evidencia. La persistencia por compra, el control de idempotencia y la validación del consumidor pertenecen a `optipagos-backend` y requieren integración coordinada. Archivar también los parámetros aprobados de cada revisión.

## Pruebas

Lint, typecheck y 321 pruebas unitarias de infraestructura pasaron en esta entrega,
incluidas fallback, cooldown, concurrencia, validación, expiración, precisión y rutas
HTTP autenticadas. Las pruebas locales usaron el paquete Core extraído de la imagen activa
porque el token local de GitHub no tiene read:packages; no se cambiaron manifiesto ni lock.
La evidencia del release remoto se registra por separado después de verificar la instancia.
