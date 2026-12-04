# Core 0.3.0 · dependencia canónica

Dependencia exacta: `tilcai-core: npm:@tilcai/core@0.3.0`. Reemplaza el pin 0.2.0.

- gitHead publicado: `683dfbde05f2f22ef845fed701bc520d0a81ab51`.
- [Publicación oficial](https://github.com/TilcAI/tilcai-core/actions/runs/46979861449).
- [Verificación del paquete descargado del registro](https://github.com/TilcAI/tilcai-core/actions/runs/46980209580).
- SHA-1: `ef6e0c986aac1ec16137ea8406b2b083d1363e68`.
- SHA-512: `hua3+zSCIRyzLNq36xq83Ds5aR8Gi+gVn5gRpLbUoYwCUx4d0WssX2N4y2TQ7o7vY7kHl66OBskYpi6aGet7cw==`.

El workflow oficial descargó el paquete privado, comprobó integridad y probó consumidores
ESM/CJS. Se descargó esa evidencia privada de CI y se añadió el tarball a la caché npm;
`npm ci --ignore-scripts --prefer-offline` instaló los bytes fijados por el lockfile.
No se sustituyó el paquete por un build de fuentes ni se versionaron credenciales.
El CI del fork requiere acceso de lectura al paquete privado; los permisos de otra
organización no se presuponen.

Contrato y cambios reales: [INF-00](inf-00-contrato.md). La API anterior no está disponible.
Los fixtures PROPOSED y las pruebas offline no acreditan un despliegue ni una tarifa aprobada.

Verificación local: Node 24.23.0, 354/354 pruebas unitarias, 5/5 Python y 5/5 evidencia Soroban. Lint, typecheck y diff --check correctos. No se ejecutaron transacciones ni lecturas de una instancia desplegada.

## CI remoto del fork

La [ejecución 46983470059](https://github.com/Optus-development-team/tilcai-infrastructure/actions/runs/46983470059) sobre `80279e3038d27b88599a46f01c4f357e961cc4b7` falló en `npm ci`: GitHub Packages respondió **403 permission_denied** al token/instalación del fork al descargar `@tilcai/core@0.3.0`. Las pruebas remotas no se ejecutaron y el build de imagen quedó omitido. Se requiere acceso de lectura al paquete privado para ese fork o una credencial de CI adecuada. No se cambió la integridad ni se expuso el paquete para eludir el permiso. La validación local documentada arriba sí pasó con el tarball oficial.

[Documentación técnica en Notion](https://www.notion.so/4292dc79a42581f6b3c0c6ffd796bcf7).


## Autenticación del CI del fork · 2 de diciembre de 2026

El workflow `ci-cd.yml` usa `TILCAI_PACKAGES_READ_TOKEN`, si existe, para
`npm ci --ignore-scripts` y para instalar dependencias durante la construcción
Docker. Si el secreto no está disponible, conserva `github.token` como alternativa
para repositorios con permiso explícito de lectura del paquete. El PAT clásico
requiere `read:packages`, acceso de su titular al paquete y autorización SSO si aplica.

El secreto se configura en Actions del repositorio que ejecuta el workflow. No se
transfiere al abrir una PR entre forks y upstream. No se imprime ni se guarda en
archivos versionados. En el build se entrega como secreto BuildKit `npmrc`; el
token no se propaga al paso de prueba del contenedor.

Se conserva el paquete publicado exacto y la integridad del lockfile. Esta
configuración no habilita los pasos de publicación de imagen ni de despliegue.
El resultado de CI no acredita inventario de instancia, métricas operativas,
finalidad verificada en el RPC real ni firma de fixtures/consumidores de INF-00.

## Resultado de la nueva ejecución

[CI 47011301231](https://github.com/Optus-development-team/tilcai-infrastructure/actions/runs/47011301231) sobre
`cf80f5bfc9a2f0806854dd74d065e4e433de2763`: **success**. Runner Node
24.22.3. Instalación desde GitHub Packages con el pin y lock originales,
**372/372 unitarias**, **5/5 Python** y **5/5 evidencia Soroban**; lint,
typecheck y diff --check correctos. Los jobs `offline` y `verify` pasaron;
la imagen Docker se construyó y el contenedor respondió a `/health`.
Publicación y despliegue permanecieron omitidos. No se movieron fondos.

INF-00 sigue abierta: inventario y línea base reales no verificados, fixtures
PROPOSED pendientes de acuerdo con consumidores, política de finalidad sin
verificación de instancia y preparación/conciliación del ledger previo pendiente.
La comisión TilcAI de Optipagos se fijó en 0 bps y el calendario se mantiene por
instrucción del usuario; esas decisiones constan en el contrato actualizado.
