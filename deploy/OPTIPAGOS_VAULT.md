# INF-05 · Vault exclusivo de Optipagos en C-Chain

Este procedimiento prepara una creación directa de `TilcaiVault` en Avalanche C-Chain
(`eip155:43114`) con [USDC nativo de Circle](https://developers.circle.com/stablecoins/usdc-contract-addresses).
El contrato se crea para Optipagos y su alta usa el registro de INF-01. La admisión y los envíos del
piloto se habilitan en INF-10, después de que INF-04 conecte el registro con el runtime.

## Antes de preparar la transacción

Confirma el tenant activo de Optipagos en la base mainnet con `npm run tenant -- list --json` en
el host de operación. Comprueba con `vault-list` que el tenant no tenga una alta activa para
`mainnet/eip155:43114/USDC`. Si la tiene, contrasta la dirección con el acta antes de crear otro
contrato. Confirma las direcciones aprobadas del deployer, el owner y el operador, el relayer y si
su firmante es compartido o dedicado. Usa el RPC de C-Chain y la API de lectura del relayer
aprobados. Los secretos se cargan en el entorno del operador.

Aprueba los topes por desembolso y por día en USDC, y los mínimos de liquidez del piloto en AVAX
para el firmante y en USDC para el vault. Al presupuestar AVAX, usa el gas estimado por envío, un
precio máximo aprobado, el volumen previsto y su margen. Para USDC, documenta los desembolsos
previstos antes de cada reposición dentro de los topes aprobados. Registra los parámetros y el
permiso de creación con el presupuesto de AVAX del deployer. El fondeo y el cambio de allowlist
requieren su propia autorización operativa. Revisa los prerrequisitos del
[runbook mainnet](MAINNET_DEPLOYMENT.md#1-prerrequisitos-y-separación).

El límite del piloto de Optipagos es **100 USDC acumulados por usuario durante todo el
piloto**. Es independiente del tope por desembolso y del tope diario global que recibe
el constructor. Antes de habilitar pagos, la capa que autentica al usuario debe aplicar
este límite por su ID estable, aunque cambie de wallet. Para que los reintentos y envíos
simultáneos no lo excedan, el control debe contar los pagos confirmados y las reservas
pendientes, y reservar cada operación una sola vez.

## Compilar y preparar solo el vault

Usa un commit revisado del repositorio. Compilación ensayada con Foundry 1.5.1, solc 0.8.28, la
configuración de `contracts/evm/foundry.toml` y estas revisiones de librerías.

```bash
mkdir -p contracts/evm/lib
git clone --branch v5.7.0 --depth 1 https://github.com/OpenZeppelin/openzeppelin-contracts.git contracts/evm/lib/openzeppelin-contracts
git clone --branch v1.12.0 --depth 1 https://github.com/foundry-rs/forge-std.git contracts/evm/lib/forge-std
test "$(git -C contracts/evm/lib/openzeppelin-contracts rev-parse HEAD)" = cab19933c33c2ad1d4c7a84864a3601dddfd16f3
test "$(git -C contracts/evm/lib/forge-std rev-parse HEAD)" = 7117c90c8cf6c68e5acce4f09a6b24715cea4de6
forge test --root contracts/evm
```

En una shell de operación con `MAINNET_TRANSACTIONS_ENABLED=false`, configura
`RPC_AVALANCHE_MAINNET`, `RELAYER_URL_MAINNET` y `RELAYER_API_KEY_MAINNET`. Todos los valores en
`ARGS` son públicos y deben venir de la aprobación de INF-05.

```bash
ARGS=(
  --tenant "$OPTIPAGOS_TENANT_ID"
  --deployer "$DEPLOYER" --owner "$OWNER" --operator "$OPERATOR"
  --relayer "$RELAYER_ID" --signer-mode "$SIGNER_MODE"
  --max "$MAX_USDC" --daily "$DAILY_USDC"
  --min-avax "$MIN_OPERATOR_AVAX" --min-usdc "$MIN_VAULT_USDC"
)
npm run --silent mainnet:optipagos-vault -- plan "${ARGS[@]}" > optipagos-plan.json
```

El plan obtiene el nonce pendiente, comprueba la red, el token y el firmante del relayer. Incluye
la dirección prevista, hash del artefacto, calldata de creación, estimación de gas y saldo del
deployer. Revisa el coste total frente al límite de la aprobación y actualiza el plan si cambia el
nonce. Envía **una sola** creación de valor 0 mediante el firmante aprobado, con la red, el origen,
el nonce y el calldata del plan. Guarda su hash antes de repetir cualquier intento. Si se pierde la
respuesta, busca el recibo o la transacción de ese nonce y verifica la dirección prevista antes
de volver a firmar.

El contrato actual nace con `paused=false`. Si el acta exige una pausa on-chain, el owner debe
aplicarla como operación autorizada y separada. Mantén el vault sin fondos hasta acordar su
estado, el alcance del operador y el fondeo con el equipo.

## Verificar, registrar y preparar la allowlist

```bash
npm run --silent mainnet:optipagos-vault -- verify "${ARGS[@]}" \
  --tx "$DEPLOY_TX" --paused "$EXPECTED_PAUSE" > optipagos-verified.json
```

El comando comprueba el recibo y los datos de creación contra el artefacto y las entradas aprobadas.
Luego contrasta el bytecode y lee, en un mismo bloque, USDC, owner, pendingOwner, operator, límites,
pausa, capacidad restante del día y saldos. El firmante se consulta por la API del relayer. Conserva
el plan, el commit, la versión de Foundry y la salida de verificación como evidencia. Una
discrepancia impide registrar el vault. Un saldo inferior al mínimo se documenta como brecha de
fondeo para el piloto y no invalida la identidad de un contrato nuevo.

En el host con acceso autorizado a la base mainnet, apunta el CLI de INF-01 a esa base y confirma
el tenant. El modo `OPTIPAGOS_VAULT_VERIFIED` debe venir de una verificación contra el RPC mainnet
aprobado. El registro conserva el recibo y las lecturas como evidencia. El campo `verified` del
alta administrativa mantiene su valor `false` de INF-01. La verificación está en el acta adjunta.

```bash
npm run --silent tenant -- vault-add --tenant "$OPTIPAGOS_TENANT_ID" \
  --environment mainnet --network eip155:43114 \
  --asset "$(jq -er .assetId optipagos-verified.json)" \
  --address "$(jq -er .address optipagos-verified.json)" \
  --relayer "$RELAYER_ID" --evidence "$(jq -ec .evidence optipagos-verified.json)" --json
npm run --silent tenant -- vault-list --tenant "$OPTIPAGOS_TENANT_ID" --json
```

Prepara el cambio de política del relayer a partir de su configuración efectiva. Para un relayer con
`whitelist_receivers`, crea la unión de la lista actual y `proposedAllowlistAdditions` de la salida,
sin distinguir mayúsculas en las direcciones. Adjunta el diff y comprueba que sigue incluyendo todos
los destinos existentes. Si la política actual permite todos los destinos, inventaría los destinos
de sus flujos activos antes de convertirla en restrictiva. Para un firmante dedicado, inspecciona
también el resto de relayers que usan esa misma dirección. Los destinos mínimos del vault son el
contrato nuevo y USDC. Si Optipagos usa cuentas inteligentes en el flujo que se va a habilitar,
adjunta también la verificación de EntryPoint, factory y RouterV2 indicada en el runbook mainnet.

## Ensayo

En un fork local de C-Chain con Anvil, usa cuentas de prueba del nodo y un relayer de prueba que
responda por lectura con la dirección del operador. Genera el plan contra el RPC de loopback,
crea el contrato en ese RPC, verifica el recibo y registra el resultado en una SQLite desechable
con un tenant sintético. Comprueba que la dirección del plan, recibo y listado coincida. Repite
`verify` con un operador o estado de pausa distinto y confirma que falla. Etiqueta toda salida
del fork como evidencia de ensayo. El registro y el acta de la operación usan lecturas de mainnet.

El ensayo del 3 de diciembre de 2026 usó un fork en el bloque 102057064, el USDC nativo del fork
y un relayer simulado. Coincidieron la dirección prevista, el recibo y el alta en SQLite. El
verificador rechazó un estado de pausa incorrecto, un operador distinto del firmante y límites
que no correspondían al calldata del recibo. Reportó 0 USDC en el vault y el objetivo de liquidez
sin alcanzar. Pasaron las 38 pruebas Solidity y las 411 pruebas de la aplicación.
