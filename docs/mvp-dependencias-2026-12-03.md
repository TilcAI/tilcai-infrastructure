# MVP Optipagos · Alcances y dependencias sin ciclos

Revisión del 3 de diciembre de 2026, America/La_Paz, solicitada por SaulChoque.
Las 20 issues abiertas del plan se reescribieron en GitHub; INF-00 conserva su cierre.
Se mantienen responsables, revisores, estados, hitos y fechas. Esta revisión de planificación
no implementa funcionalidades ni ejecuta despliegues, fondeo, activación o transacciones.

## Corrección del vault

- [INF-01 #2](https://github.com/Optus-development-team/tilcai-infrastructure/issues/2)
  entrega el registro, la migración y las altas administrativas. Puede cerrarse tras revisar
  y probar el código apagado sin una dirección mainnet de Optipagos.
- [INF-05 #6](https://github.com/Optus-development-team/tilcai-infrastructure/issues/6)
  crea un contrato nuevo y exclusivo de Optipagos en C-Chain, obtiene su dirección,
  comprueba roles/token/red/recursos y lo registra. No espera una dirección preexistente
  ni se completa con un plan sin despliegue. Los vaults legacy siguen siendo legacy.
- [INF-04 #5](https://github.com/Optus-development-team/tilcai-infrastructure/issues/5)
  conecta el registro con API, servicio y worker por tenant y por identidad completa.
  Registrar una fila o desplegar un contrato por sí solos no realizan esta integración.
- [INF-10 #12](https://github.com/Optus-development-team/tilcai-infrastructure/issues/12)
  actualiza la instancia existente y habilita de forma controlada el piloto tras el ensayo
  y el preflight operativo. El canario real se ejecuta después, en OP-E2E-01.

El [comentario del PR #14](https://github.com/Optus-development-team/tilcai-infrastructure/pull/14#issuecomment-7367870722)
que solicita una dirección ya existente debe interpretarse conforme al alcance corregido de
INF-01 e INF-05. Reescribir las issues no equivale a aprobar o fusionar el PR.
La revisión y el CI de INF-01 se completaron después, como consta en la evidencia de cierre siguiente.

### Cierre de INF-01

El [PR #14](https://github.com/Optus-development-team/tilcai-infrastructure/pull/14) fue revisado,
aprobado e integrado en `main` mediante `586f27b`; INF-01 (#2) quedó cerrada como completada.
El [CI 47043841832](https://github.com/Optus-development-team/tilcai-infrastructure/actions/runs/47043841832)
probó el paquete publicado `@tilcai/core@0.3.0` desde el lockfile: lint, typecheck, 411/411 pruebas,
5 pruebas Python de Soroban, 5 de evidencia, construcción Docker y contenedor real con `/health`
correctos. La migración entregada es la 13 y la función sigue apagada por defecto.
INF-05 crea/verifica el vault real e INF-04 conecta el registro al runtime; este cierre no acredita
ninguna de esas entregas posteriores.

## Secuencia acordada

| Paso | JHAMILCALI | SaulChoque |
| --- | --- | --- |
| 1 | [INF-00](https://github.com/Optus-development-team/tilcai-infrastructure/issues/1), contrato y base, ya cerrada | [CORE-01](https://github.com/TilcAI/tilcai-core/issues/9), contrato publicado |
| 2 | [INF-01](https://github.com/Optus-development-team/tilcai-infrastructure/issues/2), registro y migración | — |
| 3 | [INF-03](https://github.com/Optus-development-team/tilcai-infrastructure/issues/3), reservas e idempotencia | [INF-05](https://github.com/Optus-development-team/tilcai-infrastructure/issues/6), crear y verificar el vault nuevo |
| 4 | [INF-04](https://github.com/Optus-development-team/tilcai-infrastructure/issues/5), registro integrado con API/servicio/worker | — |
| 5 | — | [INF-02](https://github.com/Optus-development-team/tilcai-infrastructure/issues/4), autorización y aislamiento |
| 6 | [INF-12](https://github.com/Optus-development-team/tilcai-infrastructure/issues/9), coordinador BOB→USDC | [SDK-01](https://github.com/Optus-development-team/tilcai-sdk/issues/1) → [INF-11](https://github.com/Optus-development-team/tilcai-infrastructure/issues/8) → [INF-06](https://github.com/Optus-development-team/tilcai-infrastructure/issues/7) |
| 7 | — | [INF-08](https://github.com/Optus-development-team/tilcai-infrastructure/issues/10), capabilities e historial |
| 8 | [SDK-02](https://github.com/Optus-development-team/tilcai-sdk/issues/2) → [OP-BOB-01](https://github.com/Optus-development-team/optipagos-backend/issues/27) → [OP-BOB-02](https://github.com/Optus-development-team/optipagos-backend/issues/28) | [SDK-03](https://github.com/Optus-development-team/tilcai-sdk/issues/3) → [OP-P2P-01](https://github.com/Optus-development-team/optipagos-backend/issues/72) |
| 9 | [INF-09](https://github.com/Optus-development-team/tilcai-infrastructure/issues/11), ensayo sin fondos mainnet | — |
| 10 | — | [INF-10](https://github.com/Optus-development-team/tilcai-infrastructure/issues/12), rollout y piloto contenido |
| 11 | — | [OP-E2E-01](https://github.com/Optus-development-team/optipagos-backend/issues/31), canario real de ambos flujos |
| 12 | — | [SDK-04](https://github.com/Optus-development-team/tilcai-sdk/issues/4), release probado y PRs upstream |

La tabla ordena el trabajo por persona. Las dependencias técnicas concretas están en
«Dependencias de cierre» de cada issue: no se añade una dependencia solo por compartir paso
o responsable. Se conserva la ventana del jueves 3, 16:00–18:00 America/La_Paz; las
estimaciones iniciales no se presentan como mediciones actualizadas ni se reprograman.

## Reglas para tareas nuevas

1. Nombrar el resultado que crea la tarea y el artefacto que consume de cada prerrequisito.
   Una dirección que produce un despliegue no puede ser entrada obligatoria de ese despliegue.
2. Separar contrato/código, configuración y despliegue, ensayo, activación limitada y
   aceptación real. Una tarea previa de código apagado no exige el resultado operativo posterior.
3. Antes de añadir A→B, donde A necesita B, buscar si B ya depende de A de forma directa o
   transitiva, también en otros repositorios y en el texto de aceptación. Si existe ese camino,
   separar las fases y asignar cada entregable a una sola tarea. No quitar pruebas financieras.
4. Distribuir candidatos reproducibles antes de probarlos en el consumidor. Promover el
   release final después del canario; la publicación final no es prerrequisito de su propia prueba.
5. Exigir evidencia bancaria real, recibos/eventos, liquidez, permisos y finalidad en el gate
   operativo correspondiente. Sandbox, fixtures o compilación nunca acreditan una operación real.
6. Conservar requisitos de aislamiento, reservas, idempotencia, recuperación y preservación
   del ledger. Mantener inspección de operaciones en vuelo aunque se contengan envíos nuevos.
7. Mantener fechas y responsables salvo instrucción expresa; comunicar insumos faltantes
   concretos sin inventar direcciones, datos monetarios, percentiles o verificaciones.

Las issues actualizadas incluyen además un comentario HTML `closure-dependencies` con sus
URLs de prerrequisitos. Es un inventario legible por herramientas; no configura por sí mismo
las relaciones nativas de bloqueo de GitHub ni ejecuta una validación automática futura.
La [plantilla de tarea](../.github/ISSUE_TEMPLATE/mvp-task.yml) requiere explicitar fases,
dependencias, evidencia y comprobación de ciclos; se incluye en el repositorio con esta guía.

## Verificación de esta revisión

- Se releyeron las 20 issues tras escribirlas y se comparó cada cuerpo y título con el plan.
- Estados, responsables, hitos y campos de fechas permanecen iguales.
- Grafo revisado: 21 nodos (incluye INF-00 cerrada), 56 dependencias de cierre y cero ciclos.
- Las dependencias apuntan a pasos anteriores o a entregas dentro del mismo paso; no hay
  una dependencia de un paso previo sobre un resultado de un paso posterior.
- Se conservaron los antecedentes desplegables de las issues antiguas de Optipagos.
- No se ejecutaron pruebas de software: se modificó planificación, no código de runtime.
- Sincronización con Notion pendiente: no hay un MCP de Notion disponible en esta sesión.

Esta comprobación corresponde al estado leído durante la revisión, no garantiza que ediciones
posteriores permanezcan sin ciclos. Repetirla cuando cambien dependencias o criterios de cierre.
