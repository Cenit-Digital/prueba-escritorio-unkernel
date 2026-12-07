# Instrucciones de Copilot

Las instrucciones de este repositorio están en [`AGENTS.md`](../AGENTS.md): léelo entero antes de trabajar y síguelo. Este fichero solo existe para las superficies de Copilot que todavía no leen `AGENTS.md` (Copilot Chat en Visual Studio, JetBrains, Eclipse y Xcode, según la documentación de GitHub). Lo mantiene la plantilla: lo del proyecto va en `AGENTS.md`.

Lo imprescindible, por si esta superficie no abre enlaces:

- Rama nueva desde la rama por defecto y un PR por tema; commits convencionales con gitmoji (`✨ feat(x): …` o `feat(x): ✨ …`), también en el título del PR.
- La persona aprueba el plan antes de implementar y revisa el diff en local antes de cualquier `git push`.
- Riesgo 2 (CI, arnés, instrucciones de los agentes, migraciones, autenticación, pagos, secretos, infraestructura) no se fusiona sin la aprobación de una persona para ese commit concreto.
- Nunca subas ficheros con nombre de credencial (`.env`, `*.pem`, `*.key`, `secrets/`); los ejemplos van en `.env.example`.
