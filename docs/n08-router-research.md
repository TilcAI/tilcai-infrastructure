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

La revisión de contratos debe confirmar las versiones activas y decidir si corresponde una corrección y migración separadas. La comparación deberá acreditar que la versión en uso preserva el monto propio de cada pago, la atomicidad y el nonce. Esta evidencia local no determina el comportamiento de ninguna dirección desplegada.
