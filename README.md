# prueba-escritorio-unkernel

Repo **desechable** de Cénit Digital con pruebas de viabilidad. Es solo evidencia: no tiene secretos ni datos de clientes.

Comprueba si el escritorio de [unkernel](https://github.com/pithings/unkernel) arranca en un Chromium de servidor sin GPU, igual que se haría dentro de un pod. Para la prueba se usan:

- **La página:** `web/` en el commit del release `v0.3.0-261202-b033dc7` (`b033dc7`). Se compila con pnpm y Node 24.
- **Los artefactos del release** (`unkernel.wasm`, `debian.erofs`, `virgl.*` y `kwvk-naga.wasm`):
  - van en `vendor/build/` y se usan con `KW_LOCAL=1`;
  - se sirven desde nuestro propio origen;
  - **no** se usa `mirror.unkernel.dev`.
- **Un frente de un solo origen** (`sonda/frente.mjs`):
  - pasa el HTTP a Nitro;
  - atiende `/wisp/` con `@mercuryworkshop/wisp-js` 0.5.3, sin IP privadas ni de loopback;
  - la página se compila con `KW_WISP=/wisp/`.
- **La sonda** (`sonda/sonda.mjs`), con Playwright 1.65.1 y CDP:
  - entorno por juego de banderas (WebGL2, WebGPU, JSPI y COOP/COEP);
  - arranque de Debian;
  - Dock y Terminal con clics y teclas CDP, y `uname -a`;
  - latencias y fps del screencast;
  - `apt` por el Wisp propio, Guest GL, `wland foot`, kmscube, Vulkan y Firefox ESR.

Se lanza a mano: Actions → `prueba-escritorio` → *Run workflow*. Los resultados (`informe.json`, las capturas y los diagnósticos) quedan como artefactos del run.

Licencias: unkernel es MIT (SDK y página) y GPL-2.0 (núcleo). Aquí no se redistribuye nada suyo, solo se descarga en el runner.
