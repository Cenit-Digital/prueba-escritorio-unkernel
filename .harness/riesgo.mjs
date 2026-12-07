#!/usr/bin/env node
// riesgo.mjs — Nivel de riesgo de un cambio (0, 1 o 2) a partir de las rutas que toca. Determinista: sin LLM.
//
//   node .harness/riesgo.mjs [--json] (--files <ruta>... | --stdin | --base <ref>)
//   node .harness/riesgo.mjs --pr <n> --repo <dueño/repo> [--etiquetar] [--json]
//
// Niveles (el del cambio es el MÁXIMO de sus ficheros):
//   0  solo documentación (Markdown, docs/, plantillas de issue y PR, licencia).
//   1  el resto: código y configuración corrientes.
//   2  lo que puede romper producción, la seguridad o la gobernanza de los agentes: CI y workflows, el propio arnés
//      e instrucciones de los agentes, migraciones y esquemas de datos, autenticación y permisos, pagos,
//      secretos e infraestructura (Kubernetes, Ansible, Terraform, contenedores).
// Un fichero que encaja en una regla de nivel 2 es 2 aunque también sea Markdown (AGENTS.md, CLAUDE.md).
// El proyecto añade reglas en harness.config.json → "riesgo": {"alto": [globs], "bajo": [globs]}; no puede quitar las
// de nivel 2 de la plantilla. Globs: `**` (cualquier número de directorios), `*`, `?` y `{a,b}`.
//
// Las rutas se comparan sin distinguir mayúsculas (`Kubernetes/`, `Dockerfile`, `.SQL`): en nivel 2 no se pierde nada.
// Con --pr lee los ficheros del PR por la API de GitHub (GITHUB_TOKEN o GH_TOKEN), incluido el nombre anterior de un
// renombrado. Con --etiquetar deja una sola etiqueta `riesgo:N`. Cómo se aprueba un riesgo 2 no lo decide este script
// sino quien fusiona (docs/riesgo.md).
// Salida: 0 clasificado · 2 error de uso, de configuración o de la API.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const etiqueta = (nivel) => `riesgo:${nivel}`;
export const TOPE_MOTIVOS = 20;

/** Glob → RegExp anclada. `**\/` = cero o más directorios; `*` y `?` no cruzan `/`; `{a,b}` alternativas. */
export function globARegex(glob) {
  if (typeof glob !== 'string' || glob === '' || glob.startsWith('/') || glob.includes('\\')) {
    throw new Error(`glob no válido: ${JSON.stringify(glob)} (relativo, con /, sin \\)`);
  }
  let re = '';
  let llaves = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const barra = glob[i + 2] === '/';
      re += barra ? '(?:.*/)?' : '.*';
      i += barra ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') { llaves++; re += '(?:'; }
    else if (c === '}' && llaves > 0) { llaves--; re += ')'; }
    else if (c === ',' && llaves > 0) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  if (llaves !== 0) throw new Error(`glob con llaves sin cerrar: ${glob}`);
  return new RegExp(`^${re}$`, 'i');
}

// Nombres (de fichero o de directorio) que delatan autenticación, permisos o pagos. Por segmento y por palabra: «author» no cuenta.
const PALABRAS_AUTH = 'auth|oauth|oidc|sso|jwt|login|logout|signin|signup|sesion|session|sessions|permiso|permisos|permission|permissions|rbac|acl|password|passwords|contrasena|contrasenas|credencial|credenciales|credential|credentials|2fa|mfa|totp';
const PALABRAS_PAGO = 'billing|pago|pagos|payment|payments|stripe|checkout|factura|facturas|facturacion|invoice|invoices|suscripcion|subscription|subscriptions';
const porPalabra = (palabras) => new RegExp(`(?:^|/)(?:[^/]*[._-])?(?:${palabras})(?:[._-][^/]*)?(?:/|$)`, 'i');

/** Reglas de la plantilla, de más a menos grave. `glob` o `regex`, y el motivo que se enseña. */
export const REGLAS_ALTO = [
  { motivo: 'CI y automatización del repositorio', globs: ['.github/workflows/**', '.github/actions/**', '.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS', '.github/dependabot.{yml,yaml}', 'renovate.json', 'renovate.json5', '.renovaterc', '.renovaterc.json', '.github/renovate.json', '.github/renovate.json5', '.gitlab-ci.yml'] },
  { motivo: 'arnés e instrucciones de los agentes', globs: ['.harness/**', 'harness.config.json', 'harness.manifest.json', 'harness.schema.json', 'scripts/harness-upgrade.mjs', 'bin/harness', 'bin/harness.ps1', 'init.sh', 'init.ps1', '**/AGENTS.md', '**/AGENTS.override.md', '**/CLAUDE.md', '**/CLAUDE.local.md', '**/GEMINI.md', '.claude/**', '.codex/**', '.opencode/**', '.agents/**', '.github/agents/**', '.github/copilot-instructions.md', '.github/instructions/**', '.github/prompts/**', '.cursor/**', '.cursorrules', '.windsurfrules', '.mcp.json'] },
  { motivo: 'migraciones y esquema de datos', globs: ['**/migrations/**', '**/migraciones/**', '**/*.sql', '**/schema.prisma', '**/prisma/**', '**/drizzle/**', '**/alembic/**', '**/flyway/**', '**/liquibase/**'] },
  { motivo: 'autenticación, sesiones y permisos', regex: porPalabra(PALABRAS_AUTH) },
  { motivo: 'pagos y facturación', regex: porPalabra(PALABRAS_PAGO) },
  { motivo: 'secretos y credenciales', globs: ['**/*.sops.*', '**/.sops.yaml', '**/secrets/**', '**/secretos/**', '**/*secret*.{yaml,yml,json}', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/.env', '**/.env.*', '**/*.kdbx'] },
  { motivo: 'infraestructura y despliegue', globs: ['kubernetes/**', 'k8s/**', 'ansible/**', 'terraform/**', 'helm/**', 'charts/**', 'flux/**', 'clusters/**', 'deploy/**', 'despliegue/**', '**/*.tf', '**/Dockerfile', '**/Dockerfile.*', '**/*.Dockerfile', '**/Containerfile', '**/docker-compose*.{yml,yaml}', '**/compose*.{yml,yaml}', '**/kustomization.{yml,yaml}', '**/fly.toml', '**/vercel.json', '**/netlify.toml', '**/wrangler.toml'] },
];
export const REGLAS_BAJO = [
  { motivo: 'documentación', globs: ['**/*.md', '**/*.mdx', '**/*.markdown', '**/*.rst', '**/*.adoc', '**/*.txt', 'docs/**/*.{png,jpg,jpeg,gif,svg,webp}', 'LICENSE', 'LICENSE.*', 'NOTICE', '.github/pull_request_template.md'] },
];

/** Compila una lista de reglas (las `globs` a RegExp). */
const compilar = (reglas) => reglas.map((r) => ({ motivo: r.motivo, res: r.regex ? [r.regex] : r.globs.map(globARegex) }));

/** Reglas efectivas: las de la plantilla y, delante de las de nivel bajo, las que añade el proyecto. */
export function reglas(config = {}) {
  const r = config?.riesgo ?? {};
  for (const k of ['alto', 'bajo']) {
    if (r[k] !== undefined && !(Array.isArray(r[k]) && r[k].every((g) => typeof g === 'string'))) {
      throw new Error(`harness.config.json: riesgo.${k} debe ser una lista de globs`);
    }
  }
  const extra = (k, motivo) => (r[k]?.length ? [{ motivo, globs: r[k] }] : []);
  return {
    alto: compilar([...REGLAS_ALTO, ...extra('alto', 'regla del proyecto (riesgo.alto)')]),
    bajo: compilar([...extra('bajo', 'regla del proyecto (riesgo.bajo)'), ...REGLAS_BAJO]),
  };
}

const primera = (lista, f) => lista.find((r) => r.res.some((re) => re.test(f)));

/** Clasifica una lista de rutas. Devuelve {nivel, etiqueta, ficheros, motivos:[{fichero, nivel, motivo}], omitidos}. */
export function clasificar(ficheros, rs = reglas()) {
  const rutas = [...new Set(ficheros.map((f) => f.trim().replace(/^\.\//, '')).filter(Boolean))];
  if (rutas.length === 0) return { nivel: 1, etiqueta: etiqueta(1), ficheros: 0, motivos: [{ fichero: '', nivel: 1, motivo: 'sin ficheros que clasificar: se trata como código corriente' }], omitidos: 0 };
  const cada = rutas.map((f) => {
    const alto = primera(rs.alto, f);
    if (alto) return { fichero: f, nivel: 2, motivo: alto.motivo };
    const bajo = primera(rs.bajo, f);
    return bajo ? { fichero: f, nivel: 0, motivo: bajo.motivo } : { fichero: f, nivel: 1, motivo: 'código o configuración' };
  });
  const nivel = Math.max(...cada.map((c) => c.nivel));
  const pesan = cada.filter((c) => c.nivel === nivel);
  return { nivel, etiqueta: etiqueta(nivel), ficheros: rutas.length, motivos: pesan.slice(0, TOPE_MOTIVOS), omitidos: Math.max(0, pesan.length - TOPE_MOTIVOS) };
}

const NOMBRES = ['solo documentación', 'código corriente', 'alto: necesita aprobación humana antes de fusionar'];

/** Texto legible de una clasificación (una línea por motivo). */
export function render(r) {
  const lineas = [`Riesgo ${r.nivel} (${NOMBRES[r.nivel]}) · ${r.ficheros} fichero(s) · etiqueta ${r.etiqueta}`];
  for (const m of r.motivos) lineas.push(`- ${m.fichero || '(ninguno)'}: ${m.motivo}`);
  if (r.omitidos > 0) lineas.push(`- y ${r.omitidos} más del mismo nivel (tope ${TOPE_MOTIVOS})`);
  return lineas.join('\n');
}

/** harness.config.json del directorio actual, o {} si no existe (perfil mínimo). */
export function leerConfig(dir = process.cwd()) {
  const p = path.join(dir, 'harness.config.json');
  if (!fs.existsSync(p)) return {};
  const t = fs.readFileSync(p, 'utf8');
  try { return JSON.parse(t.charCodeAt(0) === 0xfeff ? t.slice(1) : t); } catch (e) {
    throw new Error(`harness.config.json no es JSON válido: ${e.message}`);
  }
}

/** Llamada a la API REST de GitHub. `fetchImpl` se inyecta en los tests. */
export async function api(metodo, ruta, { token, cuerpo, fetchImpl = globalThis.fetch, base = process.env.GITHUB_API_URL || 'https://api.github.com' } = {}) {
  const res = await fetchImpl(`${base}${ruta}`, {
    method: metodo,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(cuerpo ? { 'Content-Type': 'application/json' } : {}) },
    ...(cuerpo ? { body: JSON.stringify(cuerpo) } : {}),
  });
  if (res.status === 404 && metodo === 'DELETE') return null; // quitar una etiqueta que no está no es un error
  if (!res.ok) throw new Error(`GitHub ${metodo} ${ruta}: ${res.status}`);
  return res.status === 204 ? null : res.json();
}

/** GitHub lista como mucho 3000 ficheros de un PR (30 páginas de 100). */
export const TOPE_PAGINAS = 30;

/** Ficheros de un PR (nombre actual y, si se renombró, el anterior), en páginas de 100 hasta la primera incompleta. */
export async function ficherosDelPr(repo, pr, opts) {
  const out = [];
  for (let pagina = 1; pagina <= TOPE_PAGINAS; pagina++) {
    const lote = await api('GET', `/repos/${repo}/pulls/${pr}/files?per_page=100&page=${pagina}`, opts);
    if (!Array.isArray(lote)) throw new Error('GitHub devolvió una lista de ficheros no válida');
    for (const f of lote) out.push(f.filename, ...(f.previous_filename ? [f.previous_filename] : []));
    if (lote.length < 100) return out;
  }
  // Un PR con más de 3000 ficheros no se puede leer entero: es riesgo alto por definición.
  out.push('.github/workflows/(PR con más de 3000 ficheros: no se puede leer entero)');
  return out;
}

/** Deja en el PR una sola etiqueta riesgo:N (quita las de otros niveles; no toca las demás). */
export async function etiquetar(repo, pr, r, opts) {
  const actuales = (await api('GET', `/repos/${repo}/issues/${pr}/labels?per_page=100`, opts)).map((l) => l.name);
  const hechas = [];
  for (const n of [0, 1, 2]) {
    if (n !== r.nivel && actuales.includes(etiqueta(n))) {
      await api('DELETE', `/repos/${repo}/issues/${pr}/labels/${encodeURIComponent(etiqueta(n))}`, opts);
      hechas.push(`-${etiqueta(n)}`);
    }
  }
  if (!actuales.includes(r.etiqueta)) {
    await api('POST', `/repos/${repo}/issues/${pr}/labels`, { ...opts, cuerpo: { labels: [r.etiqueta] } });
    hechas.push(`+${r.etiqueta}`);
  }
  return hechas;
}

const USO = 'Uso: node .harness/riesgo.mjs [--json] (--files <ruta>... | --stdin | --base <ref> | --pr <n> --repo <dueño/repo> [--etiquetar])';

export function parseArgs(argv) {
  const o = { json: false, files: null, stdin: false, base: null, pr: null, repo: null, etiquetar: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--stdin') o.stdin = true;
    else if (a === '--etiquetar') o.etiquetar = true;
    else if (a === '--files') { o.files = []; while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) o.files.push(argv[++i]); }
    else if (['--base', '--pr', '--repo'].includes(a)) {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`${a} necesita un valor. ${USO}`);
      o[a.slice(2)] = v;
    } else throw new Error(`Argumento desconocido: ${a}. ${USO}`);
  }
  const fuentes = [o.files !== null, o.stdin, o.base !== null, o.pr !== null].filter(Boolean).length;
  if (fuentes !== 1) throw new Error(`Indica exactamente una fuente de ficheros. ${USO}`);
  if (o.pr !== null && !(/^\d+$/.test(o.pr) && /^[\w.-]+\/[\w.-]+$/.test(o.repo ?? ''))) throw new Error(`--pr necesita un número y --repo dueño/repo. ${USO}`);
  if (o.etiquetar && o.pr === null) throw new Error(`--etiquetar solo vale con --pr. ${USO}`);
  return o;
}

/** Rutas cambiadas de la rama actual frente a `base` (desde el ancestro común), con los renombrados por ambos lados. */
function ficherosDeGit(base) {
  const r = spawnSync('git', ['diff', '--name-status', '-z', '--no-renames', `${base}...HEAD`], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git diff contra ${base} falló: ${(r.stderr || '').trim()}`);
  return r.stdout.split('\0').filter((x, i) => x && i % 2 === 1);
}

export async function main(argv = process.argv.slice(2), { fetchImpl, env = process.env, stdin = () => fs.readFileSync(0, 'utf8') } = {}) {
  const o = parseArgs(argv);
  const rs = reglas(leerConfig());
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  const opts = { token, fetchImpl };
  if (o.pr !== null && !token) throw new Error('--pr necesita GITHUB_TOKEN o GH_TOKEN en el entorno');
  const ficheros = o.files ?? (o.stdin ? stdin().split(/\r?\n/) : o.base ? ficherosDeGit(o.base) : await ficherosDelPr(o.repo, o.pr, opts));
  const r = clasificar(ficheros, rs);
  if (o.etiquetar) r.cambios = await etiquetar(o.repo, o.pr, r, opts);
  console.log(o.json ? JSON.stringify(r) : render(r));
  if (!o.json && r.cambios) console.log(`Etiquetas: ${r.cambios.length ? r.cambios.join(' ') : 'sin cambios'}`);
  return r;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`[FAIL]  ${e.message}`); process.exitCode = 2; });
}
