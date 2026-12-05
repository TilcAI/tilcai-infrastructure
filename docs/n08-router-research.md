# N-08 · Estado de la investigación CCTP V1 y V2

4 de diciembre de 2026. Base `995d2b2282cbcc8f0f0107efac7210054786b225`. Estado **BLOCKED** para la validación dinámica e inventario desplegado.

| Comprobación | Resultado |
|---|---|
| Toolchain | `forge.exe` 1.2.3-stable, commit `a813a2cee7dd4926e7c56fd8a785b54f32e0d10f`. `foundry.toml` fija Solidity 0.8.28, Cancún y 10.000 ejecuciones del optimizador. La compilación no llegó a invocar el compilador. |
| Dependencias | Los remappings esperan `lib/forge-std` y `lib/openzeppelin-contracts`. Ambas carpetas faltan. El README de EVM indica OpenZeppelin 5.7.0. |
| Control positivo existente | Se intentó ejecutar los tests Foundry de pago autorizado de V1 y V2 con `--offline`. Forge salió 1 porque no pudo resolver `@openzeppelin/contracts/account/Account.sol`. |
| Lectura local de ambos routers | V1 y V2 verifican el saldo total de USDC tras la operación. La prueba positiva existente en cada versión usa contratos simulados. Sigue pendiente la evidencia dinámica de esta condición y de los invariantes de rollback y nonce. |
| Versiones desplegadas | `src/config/env.ts` y los Compose distinguen routers por versión y red. La configuración del repositorio sirve para identificar campos, como `CCTP_ROUTER_FUJI`, `CCTP_ROUTER_V2_FUJI`, `CCTP_ROUTER_AVALANCHE_MAINNET` y `CCTP_ROUTER_V2_AVALANCHE_MAINNET`. Quedan pendientes el inventario efectivo de direcciones y la comparación de bytecode con fuentes verificadas, que requieren acceso de solo lectura autorizado. |

```powershell
& (Join-Path $env:USERPROFILE '.foundry/bin/forge.exe') --version
& (Join-Path $env:USERPROFILE '.foundry/bin/forge.exe') test --offline --root contracts/evm --match-test 'test_relayer_submits_(payer|the_account)_signature_and_burns'
```

## Validación offline fijada · 5 de diciembre de 2026

`test/local/cctp-router-positive/prepare.sh` entrega a CI un directorio desechable. Incluye únicamente las fuentes y tests EVM del checkout y los subárboles `contracts` de OpenZeppelin y `src` de Forge Std. El checkout de TilcAI no registra esas bibliotecas como submódulos. La preparación comprueba que los subárboles compilados tampoco contienen referencias a submódulos.

| Componente | Versión fijada |
|---|---|
| Foundry Linux AMD64 | v1.2.3 · `a813a2cee7dd4926e7c56fd8a785b54f32e0d10f` |
| Solidity Linux AMD64 | `0.8.28+commit.7893614a` |
| OpenZeppelin Contracts | v5.7.0 · `cab19933c33c2ad1d4c7a84864a3601dddfd16f3` |
| Forge Std | v1.9.7 · `77041d2ce690e692d6e03cc812b57d1ddaa4d505` |

La preparación obtiene las fuentes por commit y comprueba SHA-256 de los dos binarios oficiales. El workflow `focused-integration-validation.yml` ejecuta solamente los dos controles positivos existentes, con `forge test --offline`, contratos simulados y un contenedor `--network none`. Exige un resultado explícito para cada router. La verificación dinámica de la falla queda fuera de esta entrega. El resultado de los mocks describe la lógica local y sus cambios de estado simulados.

La ejecución local del 5 de diciembre compiló 83 fuentes con Solidity 0.8.28 y aprobó ambos controles, **2/2**. Pasaron `test_relayer_submits_payer_signature_and_burns()` de V1 y `test_relayer_submits_the_account_signature_and_burns()` de V2. La investigación sigue parcial por el contraste de bytecode efectivo y las comprobaciones dinámicas de la condición de fallo.

## Inventario y contraste de bytecode pendiente de autorización

| Red | V1 | V2 |
|---|---|---|
| Avalanche Fuji (`43113`) | `CCTP_ROUTER_FUJI` | `CCTP_ROUTER_V2_FUJI` |
| Avalanche C-Chain (`43114`) | `CCTP_ROUTER_AVALANCHE_MAINNET` | `CCTP_ROUTER_V2_AVALANCHE_MAINNET` |
| Monad Testnet (`10143`) | `CCTP_ROUTER_MONAD_TESTNET` | `CCTP_ROUTER_V2_MONAD_TESTNET` |

El operador debe extraer los valores efectivos de las fuentes de configuración autorizadas, registrar red, dirección, versión prevista y hash de la imagen o release, y separar ejemplos del repositorio de los valores efectivos. Tras autorizar expresamente una consulta de solo lectura, confirmar chain ID y bloque de referencia. Capturar el bytecode de ejecución y su hash en ese bloque. Compararlo con el artefacto del release compilado con las versiones y ajustes registrados y con los valores de constructor e inmutables de la evidencia de despliegue. Documentar discrepancias y revisar el resultado con Saúl y Omar antes de decidir cualquier cambio. El inventario de direcciones efectivas, el RPC y el contraste de bytecode permanecen pendientes.
