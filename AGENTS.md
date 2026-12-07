<!-- harness:begin — bloque gestionado por la plantilla: no lo edites aquí; lo reemplaza scripts/harness-upgrade.mjs al aplicar -->
## Arnés SSD (gestionado por la plantilla)

- Entorno y arnés: `bin/harness init` · tests: `bin/harness test` · mutación: `bin/harness mutate [target]`.
- ¿Al día con la plantilla? `bin/harness doctor` (estado local; `--remote` compara con la plantilla publicada). Para actualizar: `node scripts/harness-upgrade.mjs --plan` (solo lectura, da un id) y `--apply --plan-id <id>`.
- Qué es de la plantilla y qué del proyecto: `harness.manifest.json`.

### Política de trabajo

**Niveles.** El planificador clasifica cada tarea por juicio (las pistas no son exhaustivas; ante la duda, el nivel superior) y escribe el nivel y su motivo en el plan; la persona lo corrige al aprobarlo.
- **trivial:** cambio local y evidente. Un solo contexto, sin subagentes obligatorios.
- **pequeño:** acotado a pocos ficheros y sin decisiones de diseño. Se planifica con `frontier` y se implementa con `balanced`, en la misma sesión.
- **estándar:** varias piezas o un comportamiento nuevo. Mismo mecanismo; el plan fija los artefactos que exige.
- **crítico:** seguridad, datos, dinero o un contrato público. El planificador sigue como orquestador y revisor: delega, puede reasignar y revisa. Exige además TDD estricto y mutación sobre los módulos que fija el plan (`docs/verification.md`); en los demás niveles no se corre mutación.

**Puerta humana (dos puntos, todos los niveles).** 1) La persona aprueba el plan antes de implementar (en trivial basta uno de 1-2 líneas con el nivel y el motivo). 2) La persona revisa el diff en local antes de cualquier `git push`; un agente interactivo no empuja sin esa revisión.

**Delegación.** Por capacidad, no por proveedor: `frontier` (planificar, revisar, lo crítico), `balanced` (implementar), `fast` (tareas mecánicas y exploración). Salvo en trivial, el plan lleva una tabla «Delegación»: ejecutor, nivel, esfuerzo, motivo, «escalar si…» y verificación automática. Qué modelo es cada nivel en cada herramienta: `docs/modelos.md`.

**Issues y PR.** Plantillas en `.github/`. Toda tarea tiene su issue (objetivo, nivel, criterios Given/When/Then, fuera de alcance, plan en casillas, cola de decisiones, tareas relacionadas, resultados); en trivial es mínimo: objetivo y plan de 1-2 líneas con el nivel y el motivo. El PR lo enlaza con `Closes #N`, lleva siempre cuatro bloques (qué, por qué, cómo se probó, pendiente), «Impacto en tareas anteriores» y la casilla de revisión local; el workflow «Plantilla del PR» comprueba esas secciones y la casilla (`node .harness/pr-body.mjs`).

**Riesgo y aprobación.** El workflow «Riesgo del PR» pone a cada PR una etiqueta `riesgo:0`, `riesgo:1` o `riesgo:2` según las rutas que toca (`.harness/riesgo.mjs`, sin LLM; detalle en `docs/riesgo.md`). Es mecánico y no sustituye al nivel de la tarea: el máximo de los dos manda. Riesgo 2 (CI, arnés e instrucciones de los agentes, migraciones, autenticación, pagos, secretos, infraestructura) no se fusiona sin que una persona lo apruebe para ese commit concreto: cómo, lo decide quien fusiona (`docs/riesgo.md`), y un agente nunca se lo aprueba a sí mismo. En nivel crítico y en riesgo 2 la revisión va en dos pasos: uno o varios revisores (mejor de familias de modelo distintas) y después `verificador_hallazgos`, que solo confirma lo que reproduce, con un máximo de tres rondas. **Recuperación excepcional:** si tras la tercera ronda queda un bloqueante confirmado, se aparca como «bloqueante» en la «Cola de decisiones» y un socio puede autorizar **una sola** corrección acotada con un comentario en el PR (quién, por qué, alcance y la prueba que reproduce el bloqueante); la corrección va en un commit encima, la revisa alguien independiente y con contexto limpio sobre su SHA completo (en riesgo 2: corrección, seguridad y tests, y después `verificador_hallazgos`) y el resultado queda escrito como «superada» o «bloqueada»: en los dos casos la autorización se gasta (`docs/riesgo.md`).

**Commits y guarda de shell.** Commits convencionales con gitmoji (gitmoji.dev) delante o tras el tipo: `✨ feat(x): …` o `feat(x): ✨ …`; el título del PR también, porque es el asunto del squash. En Claude Code y en Codex, `.harness/guarda.mjs` (hooks de `.claude/settings.json` y `.codex/hooks.json`) deniega el commit y el título de `gh pr create|edit --title` sin gitmoji (y propone el del tipo: `fix` → 🐛, `docs` → 📝) y pide confirmación ante lo que destruye trabajo o historia compartida (push forzado o borrado de la rama por defecto o de etiquetas, `reset --hard`, `clean -f`, `checkout -- .`, `--no-verify`, `branch -D`, `rm -rf` de la raíz, el HOME o el proyecto) y ante ficheros con nombre de credencial; Codex no puede preguntar, así que lo deniega. Sin persona que conteste (sesión con `-p`), no busques otro camino para el mismo resultado: anótalo en la «Cola de decisiones» y sigue con lo demás. El workflow «Riesgo del PR» comprueba el título y los ficheros de credenciales en todos los asistentes.

**Alcance, decisiones y evidencia.**
- El issue dice qué queda **fuera de alcance**. Lo que no pide ningún criterio no se construye, tampoco «mejoras» de seguridad, UX o producto que nadie pidió.
- **Cola de decisiones.** Una decisión de producto, negocio o arquitectura que el plan no cubre no la toma el agente: la anota en «Cola de decisiones» del issue, con opciones y una recomendación, sigue con lo que no depende de ella y la presenta al cerrar. Si bloquea una tarea, la aparca y sigue con las independientes.
- **Verificación dentro de cada tarea, no solo al final:** construir, comprobar, medir el riesgo colateral (qué más usa lo que cambias; `node .harness/impacto-tareas.mjs --files <rutas>`), revisar y corregir.
- **Evidencia observada.** Cada casilla del plan se marca con lo que se vio (comando y salida, test, captura), nunca con «debería funcionar».
- **Decisiones registradas.** Si el proyecto tiene `docs/decisiones/`, se leen (su índice primero) antes de recorrer el código; una decisión nueva se registra ahí en el mismo PR.

**Diseño (toda UI).** Toda interfaz (web, componentes, pantallas nativas) se diseña y se revisa con la skill Impeccable (`.claude/skills/impeccable/`, `.agents/skills/impeccable/`): `/impeccable init` deja `PRODUCT.md` y `DESIGN.md`; `shape` antes de construir; `critique` y `audit` al revisar; `polish` antes de entregar. Claude Design y la skill `frontend-design` están retirados: no se usan. La puerta `.harness/impeccable-gate.mjs` pasa el detector por el código (`ui.paths`, workflow «Diseño (Impeccable)») y por las páginas renderizadas (`ui.routes`, con `--rendered` en la CI del proyecto) y exige 0 hallazgos y 0 avisos; una excepción solo con su motivo escrito (la marca de un cliente). Detalle: `docs/impeccable.md`.

**Bucle de aprendizaje (fase de cierre).** Una tarea nueva puede dejar obsoletas otras anteriores; el nivel trivial no ejecuta esta fase.
- Al planificar, anota en «Tareas relacionadas» del issue las anteriores que tocan lo mismo: `node .harness/impacto-tareas.mjs --files <rutas del plan>` da los candidatos.
- Al cerrar, `node .harness/impacto-tareas.mjs` sobre la rama lista, con tope fijo y sin LLM, los PR e issues previos que tocaron los mismos ficheros. Alimenta «Impacto en tareas anteriores»: cada candidato se marca «afecta» o «no afecta», con el motivo en una línea.
- Cada tarea afectada (su issue; si solo existe el PR, el PR) recibe la etiqueta `revisit` y un comentario con el motivo y el enlace al PR. Si el impacto exige cambiar algo, un agente en modo plan abre un issue `revisit` nuevo con el plan de enmienda ya redactado; se enlaza desde el comentario, desde «Resultados de la ejecución» y desde el bloque del PR, y la persona lo aprueba como cualquier plan. Comentar, etiquetar, crear la etiqueta si falta y abrir ese issue se hace con el OK de la persona; ningún issue se reabre por su cuenta.
- Lo aprendido que valga para tareas futuras va a `AGENTS.md` en el mismo PR. No hay bot retrospectivo.
- «Todo criterio de aceptación tiene un test» es la mitad determinista del bucle.
<!-- harness:end -->
