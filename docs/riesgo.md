# Riesgo del PR

> Un nivel de riesgo mecánico por PR, que decide cuánta revisión humana hace falta antes de fusionar. Lo calcula
> `.harness/riesgo.mjs` por las rutas que toca el cambio, **sin LLM**: un modelo que clasifica su propio trabajo es un
> punto único de fallo, y una regla escrita se puede leer, probar y discutir.

## Niveles

| Nivel | Qué cubre | Qué pasa al fusionar (en Cenit Digital) |
| --- | --- | --- |
| `riesgo:0` | Solo documentación: Markdown y texto, imágenes de `docs/`, plantilla de PR, licencia | Se fusiona al verde |
| `riesgo:1` | El resto: código y configuración corrientes, dependencias | Se fusiona al verde; entra en el muestreo de revisión a posteriori |
| `riesgo:2` | CI, workflows y `CODEOWNERS`; el arnés y las instrucciones de los agentes (`AGENTS.md` y `CLAUDE.md` en cualquier carpeta, `.claude/`, `.codex/`, `.cursor/`, instrucciones de Copilot…); migraciones y esquemas de datos; autenticación, sesiones y permisos; pagos y facturación; secretos y credenciales; infraestructura y despliegue (Kubernetes, Ansible, Terraform, Dockerfile, compose) | **El vigía no lo fusiona nunca.** Lo fusiona un socio pidiéndoselo a Hermes: `merge_pull_request` de `/mcp/gh` es una herramienta ⚠ del Nodo (solicitud y botón), y la fusión la hace la App `cenit-factoria`, no la cuenta con la que trabajan los agentes |

El nivel del PR es el **máximo** de sus ficheros: un solo workflow tocado hace riesgo 2 un PR de documentación. Un
fichero que encaja en una regla de nivel 2 es 2 aunque sea Markdown (`AGENTS.md`). Un renombrado cuenta por sus dos
nombres: sacar un workflow de `.github/workflows/` no lo saca del nivel 2. Un PR sin ficheros o con más de los que
GitHub deja leer (3000) no baja de nivel por omisión.

El nivel de riesgo **no sustituye** al nivel de la tarea (trivial, pequeño, estándar, crítico): uno es mecánico y el
otro es juicio. Manda el más exigente de los dos.

## Cómo se aplica

- El workflow **«Riesgo del PR»** (`.github/workflows/riesgo.yml`) corre en cada PR con `pull_request_target`: usa el
  clasificador y la configuración **de la rama base**, así que un PR no puede rebajarse el nivel editando sus propias
  reglas, y no ejecuta nada del código del PR (lee sus ficheros por la API). Deja una sola etiqueta `riesgo:N`.
- Si el clasificador falla (la API no responde, un JSON roto), el job falla: nunca queda en verde con una etiqueta vieja.
- **Repos públicos.** Desde el 02-12-2026, GitHub bloquea `pull_request_target` en los repos públicos que no tienen una
  política de eventos propia ([política por defecto](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target)).
  Sin ella, este workflow y el guardián de rutas sensibles fallan al arrancar (`startup_failure`) en cada PR. La solución
  son dos políticas de Actions del repositorio (Settings → Actions → Policies, o la
  [API de políticas](https://docs.github.com/en/rest/actions/policies)):
  - una que permite `pull_request_target` solo a `riesgo.yml` y a `guard-sensitive-paths.yml`, que nunca ejecutan código del PR;
  - otra que se lo niega al resto de workflows, como la política por defecto.

  En Cenit Digital las mantiene un timer diario del servidor en todos los repos públicos de la organización.
- Las rutas se comparan **sin distinguir mayúsculas** (`Kubernetes/`, `Dockerfile`, `001.SQL`).
- Qué hace cada nivel al fusionar, y cómo se aprueba un riesgo 2, no lo decide el repo sino quien fusiona. En Cenit
  Digital, el fusionador automático del servidor calcula el nivel él mismo con este clasificador (no se fía de la
  etiqueta, que también vale para los repos sin el workflow) y retiene todo riesgo 2; la aprobación es la fusión con
  botón de Hermes, que va ligada al commit que se fusiona. Fuera de Cenit Digital, la etiqueta sirve de señal para la
  protección de rama o para quien fusiona.

## Título y ficheros de credenciales

El mismo workflow tiene un paso más, «Título con gitmoji y sin ficheros de credenciales»
(`node .harness/guarda.mjs entrada`), que corre también con `pull_request_target` y solo lee por la API:

- El **título del PR** debe llevar gitmoji (gitmoji.dev) delante o tras el tipo, porque es el asunto del commit del
  squash. Los PR de bots (Renovate, Dependabot) no se comprueban. Se vuelve a evaluar al editar el título (`edited`).
- Falla si el PR **añade o cambia** un fichero con nombre de credencial: `.env` y `.env.*` (salvo `.env.example`,
  `.env.sample`, `.env.template` y `.env.simulado`), `*.pem`, `*.key` o cualquier ruta bajo `secrets/`. Solo se listan
  los nombres, nunca el contenido.

Esto vale para cualquier asistente y para las personas. En Claude Code y en Codex, la guarda de shell de
`.harness/guarda.mjs` lo adelanta al momento del commit (`docs/tooling.md`).

## Recuperación excepcional

Si tras la tercera ronda de revisión queda un bloqueante confirmado por `verificador_hallazgos`:

1. Se aparca como «bloqueante» en la «Cola de decisiones» del issue.
2. Un socio puede autorizar **una sola** corrección acotada con un comentario en el PR que diga quién la autoriza, el
   motivo, el alcance y la prueba que reproduce el bloqueante.
3. La corrección va en un commit encima. La revisa alguien independiente y con contexto limpio sobre el SHA completo
   del PR: en riesgo 2, corrección, seguridad y tests, y después `verificador_hallazgos`.
4. El cuerpo del PR lleva una sección `## Recuperación excepcional` con estas líneas, que comprueba
   `.harness/pr-body.mjs`:

   ```markdown
   ## Recuperación excepcional

   - Autorizada por: …
   - Motivo: …
   - Alcance: …
   - Prueba del bloqueante: …
   - Resultado: superada | bloqueada (y por qué)
   ```

   «Resultado» empieza por `superada` o `bloqueada`. En los dos casos la autorización se gasta: otra corrección exige
   otra autorización.

La idea viene de la recuperación excepcional de rsc-harness v4.2.3; aquí se aplica a la revisión en dos pasos de este
arnés.

## Probarlo en local

```bash
node .harness/riesgo.mjs --base main              # lo que cambia tu rama frente a main
node .harness/riesgo.mjs --files src/a.ts kubernetes/x.yaml
git diff --name-only main... | node .harness/riesgo.mjs --stdin --json
```

## Reglas del proyecto

`harness.config.json` puede **añadir** reglas (globs con `**`, `*`, `?` y `{a,b}`):

```json
{
  "riesgo": {
    "alto": ["src/nucleo/**", "src/**/precios*.ts"],
    "bajo": ["ejemplos/**"]
  }
}
```

`alto` sube a riesgo 2 lo que el proyecto sabe que es delicado; `bajo` marca como documentación lo que no lo parece.
Una regla `bajo` nunca rebaja lo que la plantilla considera riesgo 2. Los nombres con «auth», «sesion», «pago»… se
detectan por palabra separada por `.`, `_`, `-` o `/` (`auth.ts`, `src/pagos/`): un `useAuth.ts` en camelCase no se
detecta, así que si tu proyecto nombra así sus ficheros delicados, añádelos a `riesgo.alto`.
