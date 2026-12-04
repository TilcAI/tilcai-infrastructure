> Referencia histórica de la publicación 0.2.0. El pin y el contrato vigentes son [Core 0.3.0](core-0.3.0.md); las afirmaciones de compatibilidad de abajo no describen esta rama.

# Core 0.2.0 · referencia fijada para CORE-01

Dependencia exacta: `tilcai-core: npm:@tilcai/core@0.2.0` en manifiesto y lockfile.
El alias conserva los imports existentes; no es una dependencia a un checkout local.

- Código publicado: `4bc7b85caaa1b00de380544f46b370c2355badf8`.
- [PR Core #10](https://github.com/TilcAI/tilcai-core/pull/10).
- [Publicación oficial](https://github.com/TilcAI/tilcai-core/actions/runs/46822191930).
- [Descarga y verificación del registro](https://github.com/TilcAI/tilcai-core/actions/runs/46822462576).
- SHA-1 del tarball: `1fe00e988ce82cb5b6258990974b9a51ac28d818`.
- La integridad SHA-512 completa está en `package-lock.json`, tomada de los metadatos del registro.

La publicación conserva acceso privado. Se descargó el tarball verificado desde la evidencia
privada de CI, se incorporó a la caché npm y se ejecutó `npm ci --ignore-scripts` con el lock
exacto. No se guardan credenciales en el repositorio. El acceso de un workflow de este fork al
paquete privado necesita permiso de lectura y debe comprobarse por separado; no se presupone
que el token de una organización tenga acceso al paquete de otra.

El test `core-vault-contracts.test.ts` comprueba contratos nuevos sin casts y lectura de
credenciales anteriores. La fijación de Core no activa rutas, nuevos permisos de credenciales,
reservas v2 ni envíos financieros. Los fixtures de Core siguen PROPOSED y requieren revisión
conjunta con INF-00 antes de declarar la integración MVP terminada.

## Verificación local

Lint, typecheck y **325/325 pruebas unitarias** correctos. Incluye la regresión de Core 0.2.0.

## Revisión y entrega

[PR de retorno TilcAI #76](https://github.com/TilcAI/tilcai-infrastructure/pull/76).
CI offline upstream correcto: https://github.com/TilcAI/tilcai-infrastructure/actions/runs/46823184312.
JHAMILCALI tiene la revisión solicitada y recibió la [notificación de entrega](https://github.com/TilcAI/tilcai-core/pull/10#issuecomment-7336819500).
