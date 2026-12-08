#!/usr/bin/env node
// harness-upgrade.mjs — Compara y actualiza un proyecto derivado con la plantilla SSD.
//
//   node scripts/harness-upgrade.mjs --check | --diff | --plan | --apply [--yes | --plan-id <id>] [--replace-json <ruta>]...
//                                    [--perfil <nombre>] [--ref <tag|rama>] [--repo <url|ruta>]
//
// Modelo pull, 0 tokens. Clona la plantilla (git clone --depth 1 de un tag o rama,
// no un SHA) a un directorio temporal y compara el proyecto (cwd) con ella según su
// harness.manifest.json. Sin --ref usa el último tag vX.Y.Z.
//   --check  SOLO LECTURA: lista la deriva.
//   --diff   SOLO LECTURA: lo mismo, y muestra el diff de cada fichero que difiere.
//   --plan   SOLO LECTURA: lo mismo, y resume qué escribiría --apply con un id de plan (hash de la plantilla, del perfil
//            y de cada cambio). `--apply --plan-id <id>` aplica exactamente ese plan sin volver a preguntar, y se niega
//            (salida 2) si algo cambió desde entonces: la plantilla, el perfil o el propio proyecto.
//   --apply  reemplaza los ficheros `template` que difieren, tras mostrar el diff y pedir
//            confirmación (--yes la omite). Nunca borra ni toca `project`. El bloque
//            gestionado de AGENTS.md (entre marcadores harness:begin/end; su texto lo define
//            blockSource en la plantilla) se compara y se reemplaza sin tocar el resto del
//            fichero, y si falta se añade al final. Un JSON mixto solo se reemplaza si se
//            nombra con --replace-json. Rechaza enlaces simbólicos (de la plantilla y del
//            proyecto) y ediciones sin confirmar en lo que pisaría. Lo aplicado queda
//            añadido al índice (git add), con el bit ejecutable fijado.
// Versión: el manifiesto puede nombrar un `versionFile` (JSON con la versión de la plantilla y el perfil). Se compara
// con el de la plantilla (salvo el perfil, que es del proyecto) y --apply lo escribe: así cada derivado dice en qué
// versión está. Perfiles: `perfiles.<nombre>` limita lo que se propaga a esas entradas (p. ej. `minimo`, para los repos
// sin código de aplicación); sin perfil, o con `completo`, se propaga todo. El perfil sale de --perfil o, si no se da,
// del versionFile del proyecto; un perfil distinto de `completo` no compara los JSON mixtos.
// El propio harness.manifest.json es de la plantilla, pero no se pisa a ciegas: se adapta a los ficheros del derivado (conserva
// sus entradas `project` y `excluded` propias y quita las de la plantilla que allí no existen; ver mergedManifest).
// Un fichero `optional` del manifiesto es de la plantilla pero no se exige: se compara y se reemplaza
// solo si existe en el proyecto; si falta no es deriva y --apply no lo crea.
// Salida: 0 sin deriva (o aplicado) · 1 deriva en ficheros de plantilla o en el bloque (o
// aplicación rechazada) · 2 error de uso, descarga, manifiesto o guarda. Requiere Node >= 18 y git.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const paint = (code) => (s) => (process.env.NO_COLOR ? s : `\x1b[${code}m${s}\x1b[0m`);
const ok = (s) => console.log(`${paint('0;32')('[OK]')}    ${s}`);
const warn = (s) => console.log(`${paint('0;33')('[WARN]')}  ${s}`);
const fail = (s) => console.log(`${paint('0;31')('[FAIL]')}  ${s}`);

const USAGE = 'Uso: node scripts/harness-upgrade.mjs --check | --diff | --plan | --apply [--yes | --plan-id <id>] [--replace-json <ruta>]... [--perfil <nombre>] [--ref <tag|rama>] [--repo <url|ruta>]';
const DEFAULT_REPO = 'https://github.com/Cenit-Digital/TemplateSSDUncleBob.git';
const MODES = ['--check', '--diff', '--plan', '--apply'];
const COMPLETO = 'completo';
const MANIFEST = 'harness.manifest.json';
const CATEGORIES = ['template', 'optional', 'executable', 'mixedBlock', 'mixedJson', 'project', 'excluded'];
const ROOT = process.cwd();
const die = (msg) => { throw new Error(msg); };

/** BOM inicial y CRLF fuera: .gitattributes fuerza CRLF en *.ps1 y LF en el resto. */
const norm = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s).replace(/\r\n/g, '\n');
const read = (p) => norm(fs.readFileSync(p, 'utf8'));
const safe = (p) => typeof p === 'string' && p !== '' && !p.includes('\\')
  && !path.posix.isAbsolute(p) && !/^[A-Za-z]:/.test(p) && !p.split('/').includes('..');
const covers = (entry, file) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry);

/** Ejecuta git sin prompts. Con `soft` devuelve null si falla; si no, aborta (salida 2). */
function git(args, cwd, soft = false) {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' },
  });
  if (r.status === 0) return r.stdout;
  if (soft) return null;
  return die(`git ${args[0]} falló: ${(r.error?.message ?? r.stderr).trim().split('\n').pop()}`);
}

/** Una línea de stdin (TTY o pipe); '' si se cierra sin respuesta. */
const ask = (question) => new Promise((resolve) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.once('close', () => resolve(''));
  rl.question(question, (answer) => { resolve(answer); rl.close(); });
});

function parseArgs(argv) {
  const o = { mode: null, yes: false, json: [], ref: null, repo: DEFAULT_REPO, planId: null, perfil: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (MODES.includes(a)) {
      if (o.mode) die(`Usa un solo modo (${o.mode} y ${a}). ${USAGE}`);
      o.mode = a;
    } else if (a === '--yes') o.yes = true;
    else if (['--ref', '--repo', '--replace-json', '--plan-id', '--perfil'].includes(a)) {
      const v = argv[++i];
      if (!v || v.startsWith('--')) die(`${a} necesita un valor. ${USAGE}`);
      if (a === '--replace-json') o.json.push(v);
      else if (a === '--plan-id') o.planId = v;
      else if (a === '--perfil') {
        if (!/^[a-z][a-z0-9-]*$/.test(v)) die(`--perfil: nombre no válido «${v}». ${USAGE}`);
        o.perfil = v;
      } else o[a.slice(2)] = v;
    } else die(`Argumento desconocido: ${a}. ${USAGE}`);
  }
  if (!o.mode) die(`Falta el modo. ${USAGE}`);
  if ((o.yes || o.planId) && o.mode !== '--apply') die(`--yes y --plan-id solo valen con --apply. ${USAGE}`);
  if (o.json.length && o.mode !== '--apply' && o.mode !== '--plan') die(`--replace-json solo vale con --plan o --apply. ${USAGE}`);
  if (o.yes && o.planId) die(`Usa --yes o --plan-id, no los dos. ${USAGE}`);
  if (fs.existsSync(o.repo)) o.repo = pathToFileURL(path.resolve(o.repo)).href;
  return o;
}

/** Último tag vX.Y.Z del repo remoto (orden de versión de git, no léxico). */
function latestTag(repo) {
  const tags = git(['ls-remote', '--tags', '--refs', '--sort=-v:refname', repo]).split('\n')
    .map((l) => l.split('refs/tags/')[1]).filter((t) => /^v\d+\.\d+\.\d+$/.test(t ?? ''));
  return tags[0] ?? die('La plantilla no tiene tags vX.Y.Z; indica una rama con --ref (p. ej. --ref main).');
}

/** Lee y valida el manifiesto de la plantilla descargada (sus rutas son datos no fiables). */
function loadManifest(dir, files) {
  let m;
  try { m = JSON.parse(read(path.join(dir, 'harness.manifest.json'))); } catch (e) {
    die(`La plantilla no trae un harness.manifest.json válido (${e.code ?? e.message}).`);
  }
  if (m && typeof m === 'object' && m.optional === undefined) m.optional = []; // clave opcional: sin ella el manifiesto sigue siendo válido
  for (const k of ['template', 'optional', 'executable', 'mixedBlock', 'mixedJson', 'project', 'excluded']) {
    if (!Array.isArray(m?.[k]) || !m[k].every(safe)) die(`harness.manifest.json: "${k}" debe ser una lista de rutas relativas seguras.`);
  }
  for (const e of [...m.template, ...m.optional, ...m.mixedBlock, ...m.mixedJson]) {
    if (!files.some((f) => covers(e, f))) die(`El manifiesto lista "${e}", que no existe en la plantilla.`);
  }
  if (m.versionFile !== undefined && !(safe(m.versionFile) && files.includes(m.versionFile) && m.project.includes(m.versionFile))) {
    die('harness.manifest.json: "versionFile" debe ser la ruta relativa segura de un fichero de la plantilla, en "project" (lo escribe el script, no se copia).');
  }
  if (m.perfiles !== undefined) {
    if (!m.perfiles || typeof m.perfiles !== 'object' || Array.isArray(m.perfiles)) die('harness.manifest.json: "perfiles" debe ser un objeto {nombre: [entradas]}.');
    for (const [n, entries] of Object.entries(m.perfiles)) {
      if (!/^[a-z][a-z0-9-]*$/.test(n) || n === COMPLETO) die(`harness.manifest.json: perfil «${n}» no válido (minúsculas; «${COMPLETO}» es el implícito).`);
      if (!Array.isArray(entries) || !entries.every(safe)) die(`harness.manifest.json: el perfil «${n}» debe ser una lista de rutas relativas seguras.`);
      for (const e of entries) {
        if (![...m.template, ...m.optional, ...m.mixedBlock].includes(e)) die(`harness.manifest.json: el perfil «${n}» lista «${e}», que no es una entrada de template, optional ni mixedBlock.`);
      }
    }
  }
  if (m.mixedBlock.length > 0 && !(safe(m.blockSource) && files.includes(m.blockSource))) {
    die('harness.manifest.json: "blockSource" debe ser la ruta relativa segura de un fichero de la plantilla (hay mixedBlock).');
  }
  const clash = (a, b) => {
    for (const e of m[a]) {
      const x = m[b].find((p) => covers(e, p) || covers(p, e));
      if (x) die(`El manifiesto pone "${e}" en ${a} y "${x}" en ${b}, y se solapan.`);
    }
  };
  for (const a of ['template', 'optional', 'executable', 'mixedBlock', 'mixedJson']) for (const b of ['project', 'excluded']) clash(a, b);
  for (const b of ['template', 'executable', 'mixedBlock', 'mixedJson']) clash('optional', b);
  return m;
}

/** true/false según el bit ejecutable del derivado; null si no se puede saber (Windows sin git). */
function isExecutable(rel) {
  const mode = git(['ls-files', '-s', '--', rel], ROOT, true)?.trim().split(/\s+/)[0];
  if (mode) return mode === '100755';
  return process.platform === 'win32' ? null : (fs.statSync(path.join(ROOT, rel)).mode & 0o111) !== 0;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MARK = /^ {0,3}<!--\s*harness:(begin|end)(?:\s.*)?-->\s*$/;

/** Marcadores [tipo, nº de línea] fuera de las vallas de código (reglas CommonMark; el código sangrado 4+ tampoco cuenta). */
function markers(lines) {
  const found = [];
  let fence = null;
  lines.forEach((line, i) => {
    const f = FENCE.exec(line);
    const mark = MARK.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && f[2].trim() === '') fence = null;
    } else if (f && !(f[1][0] === '`' && f[2].includes('`'))) fence = f[1];
    else if (mark) found.push([mark[1], i]);
  });
  return found;
}

/** {start, end} (índices de línea) del único bloque gestionado; null si no hay; aborta si hay duplicados o desbalance. */
function blockRange(lines) {
  const ms = markers(lines);
  if (ms.length === 0) return null;
  const [b, e] = ['begin', 'end'].map((k) => ms.filter(([t]) => t === k).map(([, i]) => i));
  if (b.length !== 1 || e.length !== 1 || b[0] > e[0]) {
    die(`marcadores harness:begin/harness:end duplicados o desbalanceados (${b.length} begin, ${e.length} end) o en orden inverso; corrígelos a mano`);
  }
  return { start: b[0], end: e[0] };
}

/** Compara el bloque de `raw` con `block`: {kind:'ok'} o {kind:'replace'|'add', next}. Lo de fuera del bloque queda byte a byte. */
function placeBlock(raw, block, verify = true) {
  const lines = raw.split('\n'); // cada línea conserva su \r final
  const clean = lines.map((l, i) => (i === 0 ? l.replace(/^\uFEFF/, '') : l).replace(/\r$/, ''));
  const r = blockRange(clean);
  if (r && clean.slice(r.start, r.end + 1).join('\n') === block.join('\n')) return { kind: 'ok' };
  const cr = raw.includes('\r\n') ? '\r' : '';
  const mine = block.map((l) => l + cr);
  let n = lines.length;
  while (!r && n > 0 && clean[n - 1] === '') n--;
  const out = r ? [...lines.slice(0, r.start), ...mine, ...lines.slice(r.end + 1)] : [...lines.slice(0, n), ...(n ? [cr] : []), ...mine, ''];
  const next = out.join('\n');
  // Si tras colocarlo no queda "ok" (p. ej. una valla sin cerrar se lo traga), abortar evita acumular un bloque nuevo en cada ejecución.
  if (verify && placeBlock(next, block, false).kind !== 'ok') die('no puedo colocar el bloque (¿hay un bloque de código sin cerrar antes?)');
  return { kind: r ? 'replace' : 'add', next };
}

/** Líneas del bloque gestionado (blockSource): debe ser un único bloque que ocupe todo el fichero. */
function loadBlock(dir, m) {
  const lines = read(path.join(dir, m.blockSource)).replace(/\n+$/, '').split('\n');
  const r = blockRange(lines);
  if (!r || r.start !== 0 || r.end !== lines.length - 1) die(`${m.blockSource} debe ser un único bloque entre marcadores, sin nada fuera.`);
  return lines;
}

/** Rutas de `rels` que el proyecto registra como enlace simbólico (modo 120000 del índice; vale también donde Windows las deja como fichero). */
const projectLinks = (rels) => (rels.length === 0 ? [] : (git(['ls-files', '-s', '-z', '--', ...rels], ROOT, true) ?? '').split('\0'))
  .filter((l) => l.startsWith('120000')).map((l) => l.slice(l.indexOf('\t') + 1));

/** Diff de `rel` (proyecto → plantilla, o → `next` si es un string) con git; las copias old/ y new/ dan cabeceras legibles. */
function showDiff(tmp, rel, next) {
  const stage = path.join(tmp, '.stage');
  for (const [side, src] of [['old', path.join(ROOT, rel)], ['new', path.join(tmp, rel)]]) {
    const dst = path.join(stage, side, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (side === 'new' && typeof next === 'string') fs.writeFileSync(dst, next);
    else if (fs.existsSync(src)) fs.copyFileSync(src, dst);
    else fs.writeFileSync(dst, '');
  }
  spawnSync('git', ['--no-pager', 'diff', '--no-index', '--no-ext-diff', '--no-color', '--ignore-cr-at-eol', '--', `old/${rel}`, `new/${rel}`], { cwd: stage, stdio: 'inherit' });
}

/**
 * El manifiesto que le toca al derivado: el de la plantilla, adaptado a sus ficheros, porque su CI comprueba que el manifiesto
 * clasifica cada fichero rastreado y que cada entrada tiene ficheros.
 * - Se conservan las entradas `project` y `excluded` que añadió el derivado (sus ficheros propios), salvo las que no son rutas
 *   seguras o que la plantilla ya clasifica en otra categoría, que se descartan con aviso (la plantilla manda).
 * - Se quitan las entradas `project` y `excluded` de la plantilla que no cubren ningún fichero del derivado (las que solo
 *   existen en la plantilla, como su propio mapa de CI). Las de `template` se quedan (--apply las crea) y las `optional` también:
 *   borrar un especialista no es deriva. Sin git no se quita nada.
 * Si el resultado es el de la plantilla, su texto tal cual (byte a byte).
 */
function mergedManifest(templateText, projectText, m) {
  let mine;
  try { mine = JSON.parse(projectText); } catch { warn(`${MANIFEST} del proyecto no es JSON válido: se sustituye por el de la plantilla.`); return templateText; }
  const out = JSON.parse(templateText);
  const tracked = git(['ls-files', '-z'], ROOT, true)?.split('\0').filter(Boolean) ?? null;
  const used = (e) => tracked === null || tracked.some((f) => covers(e, f));
  let changed = false;
  for (const k of ['project', 'excluded']) {
    const kept = (out[k] ?? []).filter((e) => e === m.versionFile || used(e));
    if (kept.length !== (out[k] ?? []).length) { out[k] = kept; changed = true; }
  }
  const dropped = [];
  for (const k of ['project', 'excluded']) {
    const own = Array.isArray(mine?.[k]) ? [...new Set(mine[k])].filter((e) => !(m[k] ?? []).includes(e)) : [];
    for (const e of own) {
      const others = CATEGORIES.filter((c) => c !== k).flatMap((c) => out[c] ?? []);
      if (safe(e) && used(e) && !others.some((x) => covers(x, e) || covers(e, x))) { out[k] = [...out[k], e]; changed = true; }
      else dropped.push(e);
    }
  }
  if (dropped.length) warn(`${MANIFEST}: entradas propias que la plantilla clasifica de otra forma o que no tienen ficheros (se descartan): ${dropped.join(', ')}`);
  return changed ? `${JSON.stringify(out, null, 2)}\n` : templateText;
}

/** Forma canónica de un manifiesto: claves y listas de rutas ordenadas. Sus categorías son conjuntos (v0.8.5). */
function canonical(v) {
  if (Array.isArray(v)) {
    const c = v.map(canonical);
    return c.every((x) => typeof x === 'string') ? [...c].sort() : c;
  }
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return v;
}

/**
 * ¿Mismo manifiesto, salvo el orden de las rutas y el formato? Una entrada propia añadida donde le toca, y no al final, no
 * es deriva: la deriva semanal la marcaba y el guardián de la org dejaba el repo fuera por eso (Nodo y Radio, 08-12-2026).
 */
function sameManifest(a, b) {
  try { return JSON.stringify(canonical(JSON.parse(a))) === JSON.stringify(canonical(JSON.parse(b))); } catch { return a === b; }
}

/** {version, perfil} del versionFile del proyecto, o null si no existe; aborta si no es JSON válido. */
function readVersion(rel) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(read(p)); } catch (e) { return die(`${rel} no es JSON válido (${e.message}); corrígelo o bórralo y vuelve a aplicar.`); }
}

/** El versionFile que le toca al proyecto: el de la plantilla con el perfil del proyecto. */
function versionText(tmp, rel, perfil) {
  let v;
  try { v = JSON.parse(read(path.join(tmp, rel))); } catch (e) { return die(`La plantilla trae un ${rel} que no es JSON válido (${e.message}).`); }
  if (typeof v?.version !== 'string' || !v.version) die(`La plantilla trae un ${rel} sin "version".`);
  return `${JSON.stringify({ ...v, perfil }, null, 2)}\n`;
}

/** Id del plan: hash de la plantilla (ref y commit), el perfil y cada cambio con su contenido. Doce caracteres bastan para leerlo. */
function planId(tmp, ref, perfil, todo) {
  const h = createHash('sha256').update(JSON.stringify([ref, git(['rev-parse', 'HEAD'], tmp).trim(), perfil]));
  for (const [f, content] of [...todo].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const body = typeof content === 'string' ? content : content ? read(path.join(tmp, f)) : '';
    h.update(`\0${f}\0${content === false ? 'x' : 'c'}\0${createHash('sha256').update(body).digest('hex')}`);
  }
  return h.digest('hex').slice(0, 12);
}

/** Resumen de lo que haría --apply, agrupado, con el id para aplicarlo tal cual. */
function printPlan(id, ref, perfil, todo, m, opts) {
  const kinds = { add: [], update: [], exec: [] };
  for (const [f, content] of todo) {
    if (content === false) kinds.exec.push(f);
    else if (fs.existsSync(path.join(ROOT, f))) kinds.update.push(f);
    else kinds.add.push(f);
  }
  console.log(`\nPlan ${id} · plantilla ${ref} · perfil «${perfil}» · ${todo.size} cambio(s)`);
  for (const [k, label] of [['add', 'Se añaden'], ['update', 'Se actualizan'], ['exec', 'Solo el bit ejecutable']]) {
    if (kinds[k].length) console.log(`${label} (${kinds[k].length}):\n${kinds[k].map((f) => `  - ${f}`).join('\n')}`);
  }
  if (todo.size === 0) console.log('Nada que aplicar.');
  else {
    // El comando repite todo lo que cambia el plan: el perfil (si se dio o no es el implícito), el repo de la plantilla
    // (si no es el de siempre) y cada --replace-json. Si no, --apply calcularía otro plan y se negaría.
    const extra = [
      ...(opts.perfil !== null || perfil !== COMPLETO ? [`--perfil ${perfil}`] : []),
      ...(opts.repo !== DEFAULT_REPO ? [`--repo ${opts.repo}`] : []),
      ...opts.json.map((f) => `--replace-json ${f}`),
    ];
    console.log(`\nNo se ha escrito nada. Para aplicar exactamente este plan:\n  node scripts/harness-upgrade.mjs --apply --plan-id ${id} --ref ${ref}${extra.map((x) => ` ${x}`).join('')}`);
  }
  if (m.mixedJson.length && perfil === COMPLETO && !opts.json.length) console.log(`Los JSON mixtos (${m.mixedJson.join(', ')}) solo se reemplazan con --replace-json (también en --plan).`);
}

/** Valida todo antes de escribir, pide confirmación, copia y añade al índice. Devuelve la salida. */
async function applyChanges(tmp, m, todo, yes) {
  const rels = [...todo.keys()];
  if (rels.length === 0) { ok('Nada que aplicar.'); return 0; }
  const dirty = git(['status', '--porcelain', '--', ...rels], ROOT, true);
  if (dirty === null) warn('El proyecto no es un repo git: no puedo comprobar si hay cambios sin confirmar.');
  else if (dirty.trim()) die(`Hay cambios sin confirmar en ficheros que se reemplazarían; confírmalos o descártalos antes:\n${dirty.trimEnd()}`);
  if (!yes && !/^(s|sí|si|y|yes)$/i.test((await ask(`¿Aplicar ${rels.length} cambio(s)? [s/N] `)).trim())) {
    warn('No se ha escrito nada.');
    return 1;
  }
  for (const [f, content] of todo) {
    if (!content) continue;
    const dest = path.join(ROOT, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (typeof content === 'string') fs.writeFileSync(dest, content);
    else fs.copyFileSync(path.join(tmp, f), dest);
  }
  ok(`${rels.length} cambio(s) aplicado(s).`);
  if (dirty === null || git(['add', '--', ...rels], ROOT, true) === null) {
    warn('Sin git: añade lo aplicado a mano y fija el bit ejecutable (chmod +x) donde haga falta.');
    return 0;
  }
  for (const f of rels.filter((r) => m.executable.includes(r))) git(['update-index', '--chmod=+x', '--', f], ROOT, true);
  ok('Añadido al índice (git add) con el bit ejecutable fijado; revisa con `git diff --cached` y confirma.');
  return 0;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ref = opts.ref ?? latestTag(opts.repo);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-upgrade-'));
  try {
    git(['-c', 'advice.detachedHead=false', 'clone', '--depth', '1', '--quiet', '--branch', ref, opts.repo, tmp]);
    const modes = new Map(git(['ls-files', '-s', '-z'], tmp).split('\0').filter(Boolean)
      .map((r) => [r.slice(r.indexOf('\t') + 1), r.split(' ')[0]]));
    const files = [...modes.keys()];
    const m = loadManifest(tmp, files);
    ok(`plantilla ${ref} (${git(['rev-parse', '--short', 'HEAD'], tmp).trim()}) de ${opts.repo}`);
    for (const f of opts.json) if (!m.mixedJson.includes(f)) die(`--replace-json ${f}: no es un JSON mixto del manifiesto.`);

    const version = m.versionFile ? readVersion(m.versionFile) : null;
    const perfil = opts.perfil ?? version?.perfil ?? COMPLETO;
    if (perfil !== COMPLETO && !Object.hasOwn(m.perfiles ?? {}, perfil)) die(`El perfil «${perfil}» no existe en la plantilla ${ref} (hay: ${[COMPLETO, ...Object.keys(m.perfiles ?? {})].join(', ')}).`);
    const inPerfil = perfil === COMPLETO ? () => true : (f) => m.perfiles[perfil].some((e) => covers(e, f));
    if (perfil !== COMPLETO) ok(`perfil «${perfil}»: solo se compara lo que el perfil propaga.`);
    const mixedBlock = m.mixedBlock.filter(inPerfil);
    const mixedJson = perfil === COMPLETO ? m.mixedJson : [];
    const owned = files.filter((f) => m.template.some((e) => covers(e, f)) && inPerfil(f));
    const optional = files.filter((f) => m.optional.some((e) => covers(e, f)) && inPerfil(f));
    const links = [...owned, ...optional, ...mixedJson, m.blockSource].filter((f) => modes.get(f) === '120000');
    if (links.length > 0) die(`La plantilla trae enlaces simbólicos entre lo que se propaga (no se reemplazan): ${links.join(', ')}`);
    const block = mixedBlock.length > 0 ? loadBlock(tmp, m) : null;
    const todo = new Map(); // ruta → true si hay que copiar su contenido, false si solo el bit ejecutable
    const differs = []; // rutas cuyo contenido difiere (las que enseña --diff)
    let drift = 0;
    for (const f of owned) {
      const mine = path.join(ROOT, f);
      if (!fs.existsSync(mine)) {
        fail(`falta: ${f}`); drift++; differs.push(f);
        // Primera adopción: el manifiesto ya adaptado a los ficheros del derivado, para que la pasada siguiente no vea deriva.
        todo.set(f, f === MANIFEST ? mergedManifest(read(path.join(tmp, f)), '{}', m) : true);
        continue;
      }
      if (f === MANIFEST) {
        // El manifiesto es de la plantilla, pero las entradas `project` que el derivado añadió son suyas: se conservan.
        const next = mergedManifest(read(path.join(tmp, f)), read(mine), m);
        if (!sameManifest(read(mine), next)) { fail(`difiere: ${f}`); drift++; todo.set(f, next); differs.push(f); }
        continue;
      }
      if (read(mine) !== read(path.join(tmp, f))) { fail(`difiere: ${f}`); drift++; todo.set(f, true); differs.push(f); }
      if (m.executable.includes(f) && isExecutable(f) === false) { fail(`sin bit ejecutable: ${f} (git update-index --chmod=+x)`); drift++; todo.set(f, todo.get(f) ?? false); }
    }
    const absent = []; // opcionales que el proyecto no tiene: no son deriva y --apply no los crea
    for (const f of optional) {
      const mine = path.join(ROOT, f);
      if (!fs.existsSync(mine)) { absent.push(f); continue; }
      if (read(mine) !== read(path.join(tmp, f))) { fail(`difiere: ${f}`); drift++; todo.set(f, true); differs.push(f); }
    }
    if (drift === 0) ok(`${owned.length + optional.length - absent.length} ficheros de plantilla sin deriva.`);
    if (absent.length > 0) ok(`opcionales que no tienes (no son deriva): ${absent.join(', ')}`);

    for (const f of mixedBlock) {
      const gone = !fs.existsSync(path.join(ROOT, f));
      let r;
      try { r = placeBlock(gone ? '' : fs.readFileSync(path.join(ROOT, f), 'utf8'), block); } catch (e) {
        if (opts.mode === '--apply') die(`${f}: ${e.message}`);
        fail(`${f}: ${e.message}`); drift++; continue;
      }
      if (r.kind === 'ok') { ok(`${f}: bloque gestionado al día.`); continue; }
      fail(`${f}: ${gone ? 'falta' : r.kind === 'add' ? 'sin bloque gestionado' : 'el bloque gestionado difiere de la plantilla'}`);
      drift++; todo.set(f, r.next); differs.push(f);
    }
    for (const f of mixedJson) {
      const gone = !fs.existsSync(path.join(ROOT, f));
      if (!gone && read(path.join(ROOT, f)) === read(path.join(tmp, f))) { ok(`${f}: igual que la plantilla.`); continue; }
      differs.push(f);
      if (opts.json.includes(f)) { todo.set(f, true); warn(`${f}: se reemplazará (--replace-json).`); }
      else warn(`${f}: ${gone ? 'falta' : 'difiere de la plantilla'} (JSON mixto; revísalo, el reemplazo es explícito: --apply --replace-json ${f}).`);
    }
    if (m.versionFile) {
      const next = versionText(tmp, m.versionFile, perfil);
      const mine = path.join(ROOT, m.versionFile);
      if (fs.existsSync(mine) && read(mine) === next) ok(`${m.versionFile}: ${JSON.parse(next).version}, perfil «${perfil}».`);
      else {
        fail(`${m.versionFile}: ${version ? `${version.version ?? '¿?'} (perfil «${version.perfil ?? COMPLETO}»)` : 'falta'} → ${JSON.parse(next).version} (perfil «${perfil}»)`);
        drift++; todo.set(m.versionFile, next); differs.push(m.versionFile);
      }
    }
    const linked = projectLinks([...todo.keys()]);
    if (linked.length > 0) {
      const msg = `${linked.join(', ')}: enlace(s) simbólico(s) en el proyecto; no se escribe a través de ellos. Si es AGENTS.md: haz que sea el fichero real. CLAUDE.md es de la plantilla: usa su CLAUDE.md mínimo (con @AGENTS.md), no un enlace.`;
      if (opts.mode === '--apply') die(msg);
      fail(msg); drift++;
    }
    if (opts.mode === '--diff' || opts.mode === '--apply') for (const f of differs) if (opts.mode === '--diff' || todo.has(f)) showDiff(tmp, f, todo.get(f));
    if (drift > 0 && opts.mode !== '--apply') fail(`Deriva en ${drift} comprobación(es).`);
    const id = planId(tmp, ref, perfil, todo);
    if (opts.mode === '--plan') printPlan(id, ref, perfil, todo, m, opts);
    if (opts.mode === '--apply' && opts.planId && opts.planId !== id) die(`El plan cambió desde que lo aprobaste (${opts.planId} → ${id}): vuelve a lanzar --plan y revísalo.`);
    process.exitCode = opts.mode === '--apply' ? await applyChanges(tmp, m, todo, opts.yes || Boolean(opts.planId)) : Number(drift > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { fail(e.message); process.exitCode = 2; });
