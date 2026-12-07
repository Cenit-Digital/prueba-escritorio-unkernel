#!/usr/bin/env node
// guarda.mjs — Guarda de órdenes de shell del arnés (plantilla v0.8.4). Hook PreToolUse(Bash) de Claude Code
// (.claude/settings.json) y de Codex (.codex/hooks.json), y comprobación de la CI:
//
//   node .harness/guarda.mjs claude            # hook: lee el JSON de PreToolUse por stdin
//   node .harness/guarda.mjs codex             # hook de Codex: no admite «ask», así que pedir confirmación es «deny»
//   node .harness/guarda.mjs ci --base A --head B   # local o CI con checkout: ficheros de credenciales entre dos commits
//   node .harness/guarda.mjs entrada --repo o/r --pr N   # «Riesgo del PR»: título con gitmoji y credenciales, por la API
//
// Qué hace (absorbe danger-guard y gitmoji-guard de rsc-harness v4.2.3, nivel «technical»):
//   - Pide confirmación ante lo que destruye trabajo o historia compartida sin vuelta atrás (la lista FOR_EVERYONE de
//     rsc): push forzado (también con lease) o borrado de la rama por defecto o de etiquetas, reset --hard, clean -f, checkout -- . /
//     restore ., --no-verify, branch -D, dd sobre /dev, mkfs y rm -rf de la raíz, el HOME, el proyecto o .git.
//     Adaptación nuestra: el push forzado a una rama de PR no pregunta, porque el rebase de un PR es el flujo normal.
//   - Pide confirmación antes de un commit (también tras un `git add` en la misma orden) o un push que lleve ficheros con nombre de credencial (.env, .env.*, *.pem,
//     *.key, secrets/), salvo .env.example/.sample/.template/.simulado. rsc no lo hace en nivel técnico; aquí sí.
//   - Exige gitmoji en los `git commit -m` que puede leer (`✨ feat(x): …` o `feat(x): ✨ …`); si no, lo deniega con la
//     forma de corregirlo, con el gitmoji de su tipo (fix → 🐛, docs → 📝…). Igual con el título de `gh pr create|edit
//     --title`, que es el asunto del squash; el modo `entrada` lo vuelve a comprobar en «Riesgo del PR».
// Lo que no puede leer con certeza lo deja pasar, y si algo falla por dentro también: una guarda que adivina o que rompe
// la shell acaba desactivada. Sin dependencias.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as SH from './shell-unwrap.mjs';
import { commitMessages, hasGitmoji } from './gitmoji.mjs';

const PREFIJO = 'Arnés de Cenit';
const EXCEPCIONES_ENV = ['example', 'sample', 'template', 'simulado'];

/** ¿Es un nombre de fichero de credenciales? La misma regla en el hook y en la CI. */
export function esNombreDeCredencial(ruta) {
  const p = String(ruta).replace(/\\/g, '/');
  if (/(?:^|\/)secrets\//i.test(p) || /\.(?:pem|key)$/i.test(p)) return true;
  const env = p.match(/(?:^|\/)\.env(?:\.([^/]+))?$/i);
  return Boolean(env) && !(env[1] && EXCEPCIONES_ENV.includes(env[1].toLowerCase()));
}

// Pathspecs para preguntar a git por el historial que se va a publicar (mismas reglas que esNombreDeCredencial).
const PATHSPECS = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/secrets/**'].map((p) => ':(top,glob,icase)' + p)
  .concat(EXCEPCIONES_ENV.map((e) => ':(top,exclude,glob,icase)**/.env.' + e));

// --- Contexto de git (inyectable en los tests) ------------------------------------------------------------------------
export function contextoGit(cwd) {
  // La guarda nunca cambia nada: sin editor, sin preguntas y sin los bloqueos opcionales que reescriben el índice.
  const entorno = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0' };
  const git = (args) => spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'], env: entorno,
  });
  const salida = (args) => { const r = git(args); return r.status === 0 ? r.stdout.trim() : null; };
  return {
    esRepo: () => git(['rev-parse', '--git-dir']).status === 0,
    ramaPorDefecto: () => (salida(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']) || 'origin/main')
      .replace(/^[^/]+\//, ''),
    ramaActual: () => salida(['symbolic-ref', '--quiet', '--short', 'HEAD']),
    esEtiqueta: (nombre) => git(['show-ref', '--verify', '--quiet', `refs/tags/${nombre}`]).status === 0,
    raiz: () => salida(['rev-parse', '--show-toplevel']),
    // Rama remota que actualiza un `git push` sin refspec (push.default, upstream): «origin/main» → «main».
    destinoDelPush: () => (salida(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}']) || '').replace(/^[^/]+\//, '') || null,
    pushDefault: () => salida(['config', 'push.default']),
    git,
  };
}

// --- Qué ejecuta de verdad la orden --------------------------------------------------------------------------------
// No es un intérprete de shell: separa la orden donde la shell ejecutaría una cosa tras otra (nunca dentro de comillas),
// quita los envoltorios (`sudo -u x`, `env`, `nice -n 5`, `timeout 30`, `( … )`, `if … then`), desenvuelve `bash -c`,
// `eval`, `$( … )`, las comillas invertidas y el heredoc que se le da a una shell, y sigue los `cd` y `git -C` para saber
// en qué repo corre cada orden. Las reglas miran las palabras de cada orden, nunca el texto: lo que va entre comillas
// como argumento (un mensaje de commit, un grep) no se ejecuta.
const ASIGNACION = /^[A-Za-z_]\w*=/;
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const PALABRAS_DE_CONTROL = new Set(['(', '{', '!', 'if', 'then', 'do', 'else', 'elif', 'while', 'until', 'time', '((']);
// Envoltorio → sus opciones que llevan valor aparte. `timeout` lleva además la duración antes de la orden.
const ENVOLTORIOS = {
  sudo: new Set(['-u', '-g', '-C', '-h', '-p', '-U', '-r', '-t', '-D']), doas: new Set(['-u', '-C']),
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']), command: new Set(), exec: new Set(['-a']),
  nohup: new Set(), nice: new Set(['-n', '--adjustment']), ionice: new Set(['-c', '-n', '-t', '--class', '--classdata']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']), stdbuf: new Set(['-i', '-o', '-e']), time: new Set(['-f', '-o']),
  xargs: new Set(['-I', '-n', '-L', '-P', '-d', '-E', '-s', '-a']), chrt: new Set(), taskset: new Set(),
};
const PROFUNDIDAD = 8;
const nombre = (w) => String(w ?? '').replace(/^.*\//, '');
const home = () => process.env.HOME || os.homedir();

/** Heredocs: el cuerpo es texto que se escribe, salvo que se lo den a una shell (`bash <<EOF`), y entonces es orden. */
// En su lugar queda `__HEREDOC_<n>__`, en el segmento de la orden dueña: lo que ejecuta se evalúa en su directorio.
function heredocs(cmd) {
  const ejecutados = [];
  const resto = cmd.replace(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g, (todo, _q, _d, linea, cuerpo, pos) => {
    const dueño = SH.segments(cmd.slice(0, pos).split('\n').pop()).pop() ?? '';
    const argv = pelar(SH.words(dueño).map((w) => w.text));
    if (argv && SHELLS.has(nombre(argv[0])) && !argv.slice(1).some((a) => /^-[A-Za-z]*c/.test(a))) ejecutados.push([cuerpo]);
    // Con el delimitador sin comillas, la shell expande el cuerpo: sus `$( … )` y comillas invertidas se ejecutan.
    else if (!_q) ejecutados.push(sustituciones(cuerpo.replace(/'/g, ' ')).dentro);
    else ejecutados.push([]);
    return ` __HEREDOC_${ejecutados.length - 1}__${linea}`;
  });
  return { resto, ejecutados };
}
const HEREDOC = /^__HEREDOC_(\d+)__$/;

/**
 * Une las líneas partidas con `\` al final (fuera de comillas simples), como hace la shell antes de leer la orden, y
 * quita los comentarios (`#` al empezar una palabra, fuera de comillas, hasta el salto de línea): un `\` al final de un
 * comentario no une la línea siguiente, y lo que dice un comentario no se ejecuta.
 */
function unirContinuaciones(cmd) {
  let salida = '';
  let simple = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (simple) { salida += c; if (c === "'") simple = false; continue; }
    if (c === '#' && (salida === '' || /[\s;&|()]$/.test(salida)) && !comillasDobles(salida)) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
      continue;
    }
    if (c === '\\' && cmd[i + 1] === '\n') { i++; continue; }
    if (c === '\\') { salida += c + (cmd[i + 1] ?? ''); i++; continue; }
    if (c === "'" && !comillasDobles(salida)) simple = true;
    salida += c;
  }
  return salida;
}

/** `$( … )` y `` ` … ` `` fuera de comillas simples: su contenido se ejecuta. Devuelve la orden sin ellos y su contenido. */
function sustituciones(cmd) {
  const dentro = [];
  let resto = '';
  let simple = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (simple) { resto += c; if (c === "'") simple = false; continue; }
    if (c === '\\') { resto += c + (cmd[i + 1] ?? ''); i++; continue; }
    if (c === "'" && !comillasDobles(resto)) { simple = true; resto += c; continue; }
    if (c === '$' && cmd[i + 1] === '(' && cmd[i + 2] !== '(') {
      let nivel = 1; let j = i + 2; let q = null;
      for (; j < cmd.length && nivel; j++) {
        const d = cmd[j];
        if (q) { if (d === q) q = null; else if (d === '\\' && q === '"') j++; continue; }
        if (d === '"' || d === "'") q = d; else if (d === '(') nivel++; else if (d === ')') nivel--;
      }
      dentro.push(cmd.slice(i + 2, j - 1));
      resto += '__SUSTITUCION__';
      i = j - 1;
      continue;
    }
    if (c === '`') {
      const fin = cmd.indexOf('`', i + 1);
      if (fin > i) { dentro.push(cmd.slice(i + 1, fin)); resto += '__SUSTITUCION__'; i = fin; continue; }
    }
    resto += c;
  }
  return { resto, dentro };
}
function comillasDobles(texto) {
  let q = null;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (q) { if (c === '\\' && q === '"') i++; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c; else if (c === '\\') i++;
  }
  return q === '"';
}

/** Quita palabras de control, asignaciones y envoltorios; null si no ejecuta nada (o es `command -v`). */
function pelar(palabras, crudas = null) {
  const w = [...palabras];
  let i = 0;
  while (i < w.length) {
    const t = w[i];
    if (PALABRAS_DE_CONTROL.has(t)) { i++; continue; }
    if (/^[({]./.test(t)) { w[i] = t.slice(1); continue; }
    if (ASIGNACION.test(t)) {
      // `arr=(a b c)`: las palabras hasta el `)` son valores, no una orden.
      // Se mira la palabra como se escribió: `X='(texto'` es una cadena, no un array.
      const cruda = crudas?.[i] ?? t;
      if (/^[A-Za-z_]\w*=\(/.test(cruda) && !cruda.endsWith(')')) { while (i < w.length && !(crudas?.[i] ?? w[i]).endsWith(')')) i++; }
      i++;
      continue;
    }
    const b = nombre(t);
    if (b === 'command' && /^-[vV]$/.test(w[i + 1] ?? '')) return null;
    if (Object.hasOwn(ENVOLTORIOS, b)) {
      i++;
      while (i < w.length && w[i].startsWith('-') && w[i] !== '-') {
        const o = w[i];
        i += ENVOLTORIOS[b].has(o) ? 2 : 1;
        if (o === '--') break;
      }
      if (b === 'timeout' && i < w.length) i++;
      continue;
    }
    break;
  }
  const argv = w.slice(i);
  while (argv.length && /^[)}]+;?$/.test(argv.at(-1))) argv.pop();
  if (argv.length) argv[argv.length - 1] = argv.at(-1).replace(/\)+$/, (m) => (argv.at(-1).includes('(') ? m : ''));
  return argv.length && argv[0] ? argv : null;
}

/** Cada orden que la shell ejecutaría, con sus palabras (`argv`) y el directorio en que corre (`cwd`, null si no se sabe). */
export function ordenes(cmd, cwd = process.cwd(), profundidad = 0) {
  const salida = [];
  if (profundidad > PROFUNDIDAD) return salida;
  const { resto: sinHeredocs, ejecutados } = heredocs(unirContinuaciones(String(cmd ?? '')));
  const { resto, dentro } = sustituciones(sinHeredocs);
  let dir = cwd;
  const subshells = []; // directorio al entrar en cada `( … )`: un `cd` dentro no sale de ella
  for (const segmento of SH.segments(resto)) {
    const texto = segmento.trim();
    const abre = /^\((?!\()/.test(texto);
    if (abre) subshells.push(dir);
    // Las sustituciones de este segmento corren antes que él y en su directorio.
    for (let k = (segmento.match(/__SUSTITUCION__/g) || []).length; k > 0 && dentro.length; k--) {
      salida.push(...ordenes(dentro.shift(), dir, profundidad + 1));
    }
    for (const m of segmento.matchAll(/__HEREDOC_(\d+)__/g)) {
      for (const c of ejecutados[Number(m[1])] ?? []) salida.push(...ordenes(c, dir, profundidad + 1));
      ejecutados[Number(m[1])] = [];
    }
    const cierres = cierresDeSubshell((abre ? texto.slice(1) : texto).replace(/\s*__HEREDOC_\d+__/g, ''));
    salida.push(...ordenSimple(segmento));
    for (let k = 0; k < cierres && subshells.length; k++) dir = subshells.pop();
  }
  for (const s of dentro) salida.push(...ordenes(s, dir, profundidad + 1));
  for (const lista of ejecutados) for (const c of lista) salida.push(...ordenes(c, dir, profundidad + 1));
  return salida;

  function ordenSimple(segmento) {
    let argv;
    try {
      const ws = SH.words(segmento).filter((x) => !HEREDOC.test(x.text));
      const crudas = ws.map((x, k) => segmento.slice(x.start, k + 1 < ws.length ? ws[k + 1].start : segmento.length).trimEnd());
      argv = pelar(ws.map((x) => x.text), crudas);
    } catch { argv = null; }
    if (!argv) return [];
    const b = nombre(argv[0]);
    if (b === 'eval') return ordenes(argv.slice(1).join(' '), dir, profundidad + 1);
    if (SHELLS.has(b)) {
      const k = argv.findIndex((a, j) => j > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
      if (k > 0 && argv[k + 1] !== undefined) return ordenes(argv[k + 1], dir, profundidad + 1);
    }
    if (b === 'cd') {
      const destino = argv.slice(1).find((a) => !/^-[LPe@]$/.test(a) && a !== '--');
      dir = destino === undefined ? home() : resolverRuta(dir, destino);
      return [];
    }
    if (b === 'pushd' && argv[1]) { dir = resolverRuta(dir, argv[1]); return []; }
    return [{ argv, cwd: dir }];
  }
}

/**
 * Cuántas subshells abiertas en segmentos anteriores cierra este: los `)` finales, menos los que cierran un `(` del propio
 * segmento (`$((1+2))`, `arr=(a b)`, `f() (…)`). Lo que va entre comillas no cuenta.
 */
function cierresDeSubshell(texto) {
  const t = texto.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""').replace(/;$/, '').trimEnd();
  const finales = /\)+$/.exec(t)?.[0].length ?? 0;
  const antes = t.slice(0, t.length - finales);
  const abiertos = Math.max(0, (antes.match(/\(/g) || []).length - (antes.match(/\)/g) || []).length);
  return Math.max(0, finales - abiertos);
}

/** Ruta absoluta de `ruta` desde `dir`; null si depende de algo que no se puede leer (`$VAR`, comodines, `-`). */
function resolverRuta(dir, ruta) {
  if (typeof ruta !== 'string' || /[$`*?[]/.test(ruta) || ruta === '-') return null;
  const r = ruta.replace(/^~(?=\/|$)/, home());
  if (path.isAbsolute(r)) return path.resolve(r);
  return dir ? path.resolve(dir, r) : null;
}

/** `git [-C dir] [-c k=v] <sub> args…` → {sub, args, cwd}; null si la orden no es git. */
function gitDe({ argv, cwd }) {
  if (nombre(argv[0]) !== 'git') return null;
  let i = 1;
  let dir = cwd;
  while (i < argv.length && argv[i].startsWith('-')) {
    const o = argv[i];
    if (o === '-C') { dir = resolverRuta(dir, argv[i + 1]); i += 2; continue; }
    if (['-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'].includes(o)) { i += 2; continue; }
    i++;
  }
  return { sub: argv[i], args: argv.slice(i + 1), cwd: dir };
}

const cortas = (args) => args.filter((a) => /^-[A-Za-z]/.test(a));
const tieneCorta = (args, letra) => cortas(args).some((a) => a.slice(1).includes(letra));

/** Contexto para un directorio: el de git para un cwd conocido; sin repo (todo responde «no sé») si no se sabe. */
function fabricaDeContexto(ctxDe) {
  if (ctxDe?.[FABRICA]) return ctxDe;
  const cache = new Map();
  const fabrica = typeof ctxDe !== 'function' ? () => ctxDe : (dir) => {
    if (!dir) return CONTEXTO_NULO;
    if (!cache.has(dir)) cache.set(dir, ctxDe(dir));
    return cache.get(dir);
  };
  fabrica[FABRICA] = true;
  return fabrica;
}
const FABRICA = Symbol('fábrica de contextos');
const CONTEXTO_NULO = {
  esRepo: () => false, ramaPorDefecto: () => 'main', ramaActual: () => null, esEtiqueta: () => false, raiz: () => null,
  destinoDelPush: () => null, pushDefault: () => null, git: () => ({ status: 1, stdout: '' }),
};

const OPCIONES_CON_VALOR = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);

/** Opciones y posicionales de un `git push`, iguales para todas las reglas: `-fn` son dos opciones y `-o` lleva valor. */
function leerPush(args) {
  const largas = new Set();
  const cortas = new Set();
  const posicionales = [];
  for (let j = 0; j < args.length; j++) {
    const w = args[j];
    if (w === '--') { posicionales.push(...args.slice(j + 1)); break; }
    if (OPCIONES_CON_VALOR.has(w)) { j++; continue; }
    if (w.startsWith('--')) { largas.add(w.split('=')[0]); continue; }
    if (/^-[^-]/.test(w)) {
      for (let k = 1; k < w.length; k++) {
        if (w[k] === 'o') { if (k === w.length - 1) j++; break; } // -o<valor> o -o <valor>
        cortas.add(w[k]);
      }
      continue;
    }
    posicionales.push(w);
  }
  const tiene = (larga, corta) => largas.has(larga) || Boolean(corta && cortas.has(corta));
  return { largas, cortas, posicionales, tiene, refspecs: posicionales.slice(1), simulado: tiene('--dry-run', 'n') };
}

/**
 * Destinos de un `git push` que reescriben o borran historia compartida: forzado (también con lease o `+refspec`) o
 * borrado (`--delete`, `:rama`) de la rama por defecto, main, master o etiquetas. Vacío si solo toca ramas de PR, y
 * también fuera de un repo (falla abierta). Acepta las palabras tras `push` o el texto de la orden.
 */
export function destinosProtegidos(orden, ctx) {
  let args = orden;
  if (typeof orden === 'string') {
    const g = ordenes(orden, null).map(gitDe).find((x) => x?.sub === 'push');
    if (!g) return [];
    args = g.args;
  }
  if (!ctx.esRepo()) return [];
  const { largas, refspecs, tiene, simulado } = leerPush(args);
  if (simulado) return []; // simulación: no cambia nada
  const borra = tiene('--delete', 'd');
  const forzado = tiene('--force', 'f') || largas.has('--force-with-lease') || largas.has('--force-if-includes')
    || refspecs.some((r) => r.startsWith('+'));
  if (largas.has('--mirror')) return ['todas las ramas y etiquetas (--mirror)'];
  if (forzado && ['--all', '--tags', '--branches'].some((o) => largas.has(o))) return ['todas las ramas o etiquetas'];
  const porDefecto = ctx.ramaPorDefecto();
  const protegido = (rama) => rama === porDefecto || rama === 'main' || rama === 'master';
  if (refspecs.length === 0) {
    if (!forzado) return [];
    // push.default=matching publica todas las ramas que existen en los dos lados: cuentan las protegidas que haya.
    if (ctx.pushDefault?.() === 'matching') {
      return [...new Set([porDefecto, 'main', 'master'])]
        .filter((b) => ctx.git(['show-ref', '--verify', '--quiet', `refs/heads/${b}`]).status === 0).map((b) => `la rama ${b}`);
    }
    const actual = ctx.ramaActual();
    if (!actual) return ['HEAD separado'];
    // Sin refspec, git publica en la rama remota que diga push.default (con «upstream», otra distinta de la local).
    const remota = ctx.destinoDelPush?.() ?? null;
    return [...new Set([actual, remota].filter((b) => b && protegido(b)))].map((b) => `la rama ${b}`);
  }
  const salida = [];
  for (const spec of refspecs) {
    const esBorrado = borra || spec.startsWith(':');
    if (!forzado && !esBorrado) continue;
    const destino = (spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec).replace(/^\+/, '');
    if (!destino) continue;
    const corto = destino.replace(/^refs\/heads\//, '');
    if (destino.startsWith('refs/tags/') || ctx.esEtiqueta(corto)) salida.push(`la etiqueta ${corto.replace(/^refs\/tags\//, '')}`);
    else if (corto === 'HEAD' ? protegido(ctx.ramaActual() || '') : protegido(corto)) salida.push(`la rama ${corto}`);
  }
  return salida;
}

// Destinos de `rm -rf` que borran la raíz, el HOME, el proyecto o su historia (como se escriben, sin resolver).
const RM_LITERALES = new Set(['/', '/*', '/.', '//', '~', '~/', '~/*', '$HOME', '${HOME}', '$HOME/', '${HOME}/', '$HOME/*',
  '${HOME}/*', '.', './', './*', '..', '../', '../*', '*', '.*', '.git', '.git/', './.git', './.git/']);

function rmPeligroso({ argv, cwd }, ctx) {
  if (nombre(argv[0]) !== 'rm') return false;
  const opciones = [];
  const destinos = [];
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--') { destinos.push(...argv.slice(i + 1)); break; }
    (argv[i].startsWith('-') && argv[i] !== '-' ? opciones : destinos).push(argv[i]);
  }
  const recursivo = opciones.some((o) => o === '--recursive' || (/^-[A-Za-z]/.test(o) && /[rR]/.test(o.slice(1))));
  const forzado = opciones.some((o) => o === '--force' || (/^-[A-Za-z]/.test(o) && o.slice(1).includes('f')));
  if (!recursivo || !forzado) return false;
  const raiz = ctx.raiz?.() ?? null;
  return destinos.some((d) => {
    if (RM_LITERALES.has(d)) return true;
    const abs = resolverRuta(cwd, d)?.replace(/\/+$/, '') || (resolverRuta(cwd, d) === '/' ? '/' : null);
    if (!abs) return false;
    return abs === '/' || abs === '' || abs === home().replace(/\/+$/, '') || (raiz && (abs === raiz || abs === `${raiz}/.git`));
  });
}

/** Reglas de peligro (lista FOR_EVERYONE de rsc) con la adaptación del push. Devuelve [{id, motivo}], cada id una vez. */
export function reglasDePeligro(cmd, ctxDe, cwd = null) {
  const contexto = fabricaDeContexto(ctxDe);
  const hallazgos = new Map();
  const anota = (id, motivo) => { if (!hallazgos.has(id)) hallazgos.set(id, motivo); };
  const destinos = new Set();
  for (const o of ordenes(cmd, cwd)) {
    const b = nombre(o.argv[0]);
    if (b === 'dd' && o.argv.some((a) => /^of=\/dev\//.test(a))) anota('dd-disk', 'sobrescribe un disco entero (dd of=/dev/…)');
    if (/^mkfs(\.\w+)?$/.test(b)) anota('mkfs', 'formatea un sistema de ficheros (mkfs)');
    if (rmPeligroso(o, contexto(o.cwd))) anota('rm-rf-root', 'borra de forma recursiva el proyecto, su .git, el HOME o la raíz');
    const g = gitDe(o);
    if (!g) continue;
    const { sub, args } = g;
    const posicionales = args.filter((a) => !a.startsWith('-'));
    if (sub === 'push') for (const d of destinosProtegidos(args, contexto(g.cwd))) destinos.add(d);
    if (sub === 'reset' && args.includes('--hard')) anota('git-reset-hard', 'tira el trabajo sin commit, y commits si retrocede, sin vuelta atrás (git reset --hard)');
    if (sub === 'clean' && (args.includes('--force') || tieneCorta(args, 'f')) && !(args.includes('--dry-run') || tieneCorta(args, 'n'))) {
      anota('git-clean', 'borra para siempre los ficheros sin seguimiento (git clean -f)');
    }
    const todo = posicionales.some((a) => ['.', './', ':/', '*'].includes(a));
    const soloIndice = (args.includes('--staged') || tieneCorta(args, 'S')) && !(args.includes('--worktree') || tieneCorta(args, 'W'));
    if ((sub === 'checkout' && todo) || (sub === 'restore' && todo && !soloIndice)) {
      anota('git-discard', 'descarta todos los cambios sin commit del árbol (git checkout -- . / git restore .)');
    }
    if (['commit', 'push', 'merge', 'rebase', 'am', 'cherry-pick', 'pull'].includes(sub)
      && (args.includes('--no-verify') || (sub === 'commit' && args.includes('-n')))) {
      anota('git-no-verify', 'se salta los hooks de git del proyecto (--no-verify)');
    }
    if (sub === 'branch' && (cortas(args).some((a) => a.includes('D'))
      || ((args.includes('--delete') || tieneCorta(args, 'd')) && (args.includes('--force') || tieneCorta(args, 'f'))))) {
      anota('git-branch-D', 'borra a la fuerza una rama aunque su trabajo no esté fusionado (git branch -D)');
    }
  }
  const salida = [];
  if (destinos.size) salida.push({ id: 'git-push-force', motivo: `hace un push forzado o un borrado en ${[...destinos].join(', ')} y reescribe historia compartida` });
  for (const [id, motivo] of hallazgos) salida.push({ id, motivo });
  return salida;
}

/** Lo que publica un `git push` (las fuentes de sus refspecs; HEAD sin refspec), como argumentos de `git log`. */
function origenesDelPush({ largas, refspecs }, ctx) {
  if (largas.has('--mirror')) return ['--all'];
  if (largas.has('--all') || largas.has('--branches')) return ['--branches'];
  const salida = [];
  for (let k = 0; k < refspecs.length; k++) {
    const s = refspecs[k];
    if (s === 'tag' && refspecs[k + 1]) { salida.push(`refs/tags/${refspecs[++k]}`); continue; } // `git push origin tag v1`
    const fuente = s.replace(/^\+/, '').split(':')[0];
    if (fuente) salida.push(fuente);
  }
  if (!refspecs.length) salida.push(ctx?.pushDefault?.() === 'matching' ? '--branches' : 'HEAD');
  if (largas.has('--tags')) salida.push('--tags');
  return [...new Set(salida)];
}

/**
 * Ficheros con nombre de credencial que un `git commit` o `git push` de la orden llevaría (de danger-guard v4.2.3), en el
 * repo de cada orden. Un `git add` anterior en la misma orden cuenta: lo que añade aún no está en el índice cuando la
 * guarda mira, así que se mira el árbol (`git status`, que respeta .gitignore).
 */
export function credencialesQueSeEntregan(cmd, ctxDe, cwd = null) {
  if (!/\bgit\b/.test(cmd) || !/\b(?:commit|push)\b/.test(cmd)) return [];
  const contexto = fabricaDeContexto(ctxDe);
  const encontrados = new Set();
  const añadidos = new Set();
  const vistos = new Set();
  for (const o of ordenes(cmd, cwd)) {
    const g = gitDe(o);
    if (!g || !['add', 'commit', 'push'].includes(g.sub)) continue;
    const ctx = contexto(g.cwd);
    if (!ctx.esRepo()) continue;
    const args = g.args;
    if (g.sub === 'add') {
      if (args.includes('--dry-run') || args.includes('-n')) continue;
      const rutas = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--') { rutas.push(...args.slice(i + 1)); break; }
        if (args[i] === '--chmod' || args[i] === '--pathspec-from-file') { i++; continue; }
        if (!args[i].startsWith('-')) rutas.push(args[i]);
      }
      const todo = args.some((a) => ['-A', '--all', '-u', '--update', '--pathspec-from-file'].includes(a));
      if (!rutas.length && !todo) continue;
      // Lo que añadiría de verdad, con sus opciones (-f añade ignorados, -u solo seguidos): git lo simula sin tocar nada.
      // -p, -i y -e no se simulan (abrirían un editor o tocarían el índice): se simula el add completo de esas rutas,
      // que es lo más que podrían elegir.
      const simulables = args.flatMap((a) => (['--patch', '--interactive', '--edit'].includes(a) ? []
        : /^-[A-Za-z]+$/.test(a) ? (a.replace(/[pie]/g, '') === '-' ? [] : [a.replace(/[pie]/g, '')]) : [a]));
      const r = ctx.git(['-c', 'core.quotepath=false', 'add', '--dry-run', '--ignore-missing', ...simulables]);
      for (const linea of String(r.stdout || '').split('\n')) {
        const m = /^add '(.*)'$/.exec(linea);
        if (m && esNombreDeCredencial(m[1])) añadidos.add(m[1]);
      }
      continue;
    }
    if (g.sub === 'commit') {
      for (const p of añadidos) encontrados.add(p);
      const seleccion = [];
      const rutas = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--') { rutas.push(...args.slice(i + 1)); break; }
        if (!a.startsWith('-')) { rutas.push(a); continue; }
        if (['--all', '--include', '--only'].includes(a)) seleccion.push(a);
        if (/^-[^-]/.test(a)) for (const f of ['a', 'i', 'o']) if (a.slice(1).split(/[mFCct]/)[0].includes(f)) seleccion.push('-' + f);
        if (/^-[^-]*[mFCct]$/.test(a) || ['--message', '--file', '--reuse-message', '--reedit-message', '--template',
          '--author', '--date', '--fixup', '--squash', '--cleanup', '--trailer'].includes(a)) i++;
      }
      const previa = ctx.git(['-c', 'status.renames=false', 'commit', '--dry-run', '--porcelain', '-z',
        '--untracked-files=no', ...seleccion, '--', ...rutas]);
      if (previa.status !== 0 && !previa.stdout) continue;
      for (const item of String(previa.stdout || '').split('\0')) {
        if (/^[AMTC]/.test(item) && esNombreDeCredencial(item.slice(3))) encontrados.add(item.slice(3));
      }
    } else {
      const push = leerPush(args);
      if (push.simulado || push.tiene('--delete', 'd')) continue;
      const origenes = origenesDelPush(push, ctx);
      const clave = `${g.cwd}\0${origenes.join('\0')}`;
      if (!origenes.length || vistos.has(clave)) continue;
      vistos.add(clave);
      const r = ctx.git(['log', '--format=', '--name-only', '-m', '--full-history', '--no-renames', '--diff-filter=ACMT',
        ...origenes, '--not', '--remotes', '--', ...PATHSPECS]);
      if (r.status === 0) for (const p of r.stdout.split('\n').filter(Boolean)) encontrados.add(p);
    }
  }
  return [...encontrados].sort();
}

// Gitmoji que corresponde a cada tipo de commit convencional (gitmoji.dev); sin tipo conocido, ✨.
const GITMOJI_DEL_TIPO = {
  feat: '✨', fix: '🐛', docs: '📝', refactor: '♻️', test: '✅', perf: '⚡️', chore: '🔧', build: '📦️', ci: '👷',
  style: '🎨', revert: '⏪️', security: '🔒️', deps: '⬆️', release: '🔖',
};
const TIPO = /^([a-zA-Z]+)(\([^)]*\))?!?:\s*/;
const TABLA = '(✨ funcionalidad · 🐛 arreglo · 📝 docs · ♻️ refactor · ✅ tests · ⚡️ rendimiento · 🔧 configuración · 👷 CI · 🔖 versión; tabla en gitmoji.dev)';

/** ¿Lleva gitmoji? También `Revert "<asunto con gitmoji>"`, el asunto que escribe `git revert` y el botón de GitHub. */
export function llevaGitmoji(asunto) {
  const t = String(asunto ?? '').split(/\r?\n/, 1)[0].trim();
  const revertido = /^Revert "(.+)"$/.exec(t);
  return hasGitmoji(t) || Boolean(revertido && llevaGitmoji(revertido[1]));
}

/** Las dos formas válidas de un asunto sin gitmoji, con el gitmoji de su tipo: [delante, tras el tipo]. */
export function conGitmoji(asunto) {
  const t = String(asunto ?? '').trim();
  const tipo = /^revert\b/i.test(t) ? 'revert' : TIPO.exec(t)?.[1]?.toLowerCase();
  const g = GITMOJI_DEL_TIPO[tipo] ?? '✨';
  return [`${g} ${t}`, TIPO.test(t) ? t.replace(TIPO, (m) => `${m.trimEnd()} ${g} `) : `${g} ${t}`];
}

/** Títulos legibles de `gh pr create|new|edit --title/-t` en la orden (sin variables de shell, que no se pueden leer). */
export function titulosDePr(cmd) {
  if (!/\bgh\b/.test(cmd) || !/\bpr\b/.test(cmd)) return [];
  const titulos = new Set();
  for (const { argv } of ordenes(cmd, null)) {
    if (nombre(argv[0]) !== 'gh') continue;
    const k = argv.findIndex((w, i) => w === 'pr' && ['create', 'new', 'edit'].includes(argv[i + 1]));
    if (k < 0) continue;
    const args = argv.slice(k + 2);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const v = a === '--title' || a === '-t' ? args[i + 1]
        : a.startsWith('--title=') ? a.slice('--title='.length)
          : /^-t[^-]/.test(a) ? a.slice(2) : undefined;
      if (typeof v === 'string' && v.trim() && !v.includes('$') && !v.includes('`') && !v.includes('__SUSTITUCION__')) titulos.add(v);
    }
  }
  return [...titulos];
}

/**
 * Asuntos de los commits que la orden escribe: el lector de rsc (que entiende `-m "$(cat <<EOF … EOF)"`) solo cuando
 * alguna orden es exactamente `git commit` (no `commit-tree`), más el nuestro, que lee `-m` por palabras de shell (un
 * `;` dentro de las comillas no corta el mensaje).
 */
export function asuntosDeCommit(cmd) {
  const commits = ordenes(cmd, null).map(gitDe).filter((g) => g?.sub === 'commit');
  if (!commits.length) return [];
  const asuntos = new Set();
  let ilegible = false; // un mensaje por fichero o heredoc (`-F -`, `-m "$(cat <<EOF …)"`): lo lee el lector de rsc
  for (const { args } of commits) {
    if (args.some((a) => ['-C', '-c', '--reuse-message', '--reedit-message', '--no-edit'].includes(a))) continue;
    if (args.some((a) => ['-F', '--file', '--template', '-t'].includes(a) || /^--(file|template)=/.test(a))) { ilegible = true; continue; }
    let leido = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const v = a === '--message' || /^-[A-Za-z]*m$/.test(a) ? args[i + 1]
        : a.startsWith('--message=') ? a.slice('--message='.length)
          : /^-m./.test(a) ? a.slice(2) : undefined;
      if (v === undefined) continue;
      // Solo cuenta el primer -m (el asunto); los siguientes son el cuerpo.
      if (typeof v === 'string' && v.trim() && !/[$`]/.test(v) && !v.includes('__SUSTITUCION__')) asuntos.add(v);
      else ilegible = true;
      leido = true;
      break;
    }
    if (!leido) ilegible = true;
  }
  if (ilegible) for (const m of commitMessages(String(cmd).replace(/\bcommit-(?=[a-z])/g, 'commit_'))) asuntos.add(m);
  return [...asuntos].filter((m) => !/^\s*\$/.test(m));
}

/** Decisión para una orden: {decision: 'deny'|'ask'|null, motivo}. deny gana a ask. `ctxDe`: contexto o fábrica por cwd. */
export function evaluar(cmd, ctxDe, cwd = null) {
  const sinGitmoji = asuntosDeCommit(cmd).filter((m) => !llevaGitmoji(m));
  if (sinGitmoji.length) {
    const asunto = sinGitmoji[0].split(/\r?\n/, 1)[0].trim();
    const [delante, tras] = conGitmoji(asunto);
    return {
      decision: 'deny',
      motivo: `${PREFIJO}: el mensaje del commit no lleva gitmoji («${asunto}»). Repite el commit con el gitmoji delante `
        + `o tras el tipo: «${delante}» o «${tras}» ${TABLA}.`,
    };
  }
  const titulo = titulosDePr(cmd).find((t) => !llevaGitmoji(t));
  if (titulo !== undefined) {
    const [delante, tras] = conGitmoji(titulo.trim());
    return {
      decision: 'deny',
      motivo: `${PREFIJO}: el título del PR no lleva gitmoji («${titulo.trim()}») y es el asunto del squash; «Riesgo del PR» `
        + `lo dejaría en rojo. Repite la orden con «${delante}» o «${tras}» ${TABLA}.`,
    };
  }
  const contexto = fabricaDeContexto(ctxDe);
  const motivos = reglasDePeligro(cmd, contexto, cwd).map((h) => h.motivo);
  const credenciales = credencialesQueSeEntregan(cmd, contexto, cwd);
  if (credenciales.length) motivos.push(`entregaría ficheros con nombre de credencial (${credenciales.slice(0, 5).join(', ')}); revisa qué se sube`);
  if (!motivos.length) return { decision: null, motivo: '' };
  return { decision: 'ask', motivo: `${PREFIJO}: esta orden ${motivos.join('; ')}. No tiene vuelta atrás: la confirma la persona.` };
}

function salidaHook(asistente, { decision, motivo }) {
  if (!decision) return null;
  // Codex no admite «ask» en PreToolUse (lo marca como fallo del hook y sigue): pedir confirmación es denegar y explicarlo.
  const final = asistente === 'codex' && decision === 'ask' ? 'deny' : decision;
  const texto = asistente === 'codex' && decision === 'ask'
    ? `${motivo} Codex no puede pedir esa confirmación: explícale el riesgo a la persona y, si la quiere, que la ejecute ella.`
    : motivo;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: final, permissionDecisionReason: texto } };
}

export function hook(asistente, entrada, ctxDe = contextoGit) {
  const herramienta = entrada?.tool_name ?? entrada?.toolName;
  const cmd = entrada?.tool_input?.command ?? entrada?.toolInput?.command;
  if (herramienta !== 'Bash' || typeof cmd !== 'string' || !cmd) return null;
  return salidaHook(asistente, evaluar(cmd, ctxDe, entrada.cwd || process.cwd()));
}

/** CI: ficheros con nombre de credencial que el PR añade o cambia entre base y head. */
export function credencialesDelPr(base, head, cwd = process.cwd()) {
  const r = spawnSync('git', ['-C', cwd, 'diff', '--name-only', '--no-renames', '--diff-filter=ACMT', `${base}...${head}`],
    { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git diff ${base}...${head} falló: ${(r.stderr || '').trim()}`);
  return r.stdout.split('\n').filter(Boolean).filter(esNombreDeCredencial);
}

/** Título del PR: gitmoji como en los commits (el squash usa el título). Los PR de bots y de la App no se comprueban. */
export function problemaDelTitulo(titulo, tipoAutor) {
  if (tipoAutor === 'Bot') return null;
  return llevaGitmoji(titulo ?? '') ? null
    : `el título del PR no lleva gitmoji («${String(titulo ?? '').trim()}»): edítalo a «${conGitmoji(titulo)[0]}» o «${conGitmoji(titulo)[1]}»`;
}

/** GET a la API de GitHub con hasta tres intentos ante un 5xx o un fallo de red (la API tiene caídas cortas). */
async function api(url, token, fetchImpl, esperar) {
  let ultimo;
  for (let intento = 1; intento <= 3; intento++) {
    if (intento > 1) await esperar((intento - 1) * 2000);
    let r;
    try {
      r = await fetchImpl(url, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
      });
    } catch (e) { ultimo = e; continue; }
    if (r.ok) return r.json();
    ultimo = new Error(`GitHub respondió ${r.status} a ${url.replace('https://api.github.com', '')}`);
    if (r.status < 500) throw ultimo;
  }
  throw ultimo;
}

// La API de ficheros de un PR devuelve como mucho 3000 (30 páginas de 100); `changed_files` del PR dice cuántos hay.
const MAX_FICHEROS = 3000;

/** Entrada del PR por la API (sin ejecutar nada del PR): ficheros de credenciales añadidos o cambiados y título. */
export async function entradaDelPr({ repo, pr, token, titulo, tipoAutor, fetchImpl = fetch, esperar = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const problemas = [];
  const t = problemaDelTitulo(titulo, tipoAutor);
  if (t) problemas.push(t);
  const datos = await api(`https://api.github.com/repos/${repo}/pulls/${pr}`, token, fetchImpl, esperar);
  if (!Number.isInteger(datos?.changed_files)) throw new Error('GitHub no dijo cuántos ficheros cambia el PR');
  if (datos.changed_files > MAX_FICHEROS) throw new Error(`el PR cambia ${datos.changed_files} ficheros y la API solo lista ${MAX_FICHEROS}: no se puede comprobar entero`);
  const vistos = new Set(); // rutas únicas: si la lista cambia entre páginas, una repetida no tapa una que falta
  for (let pagina = 1; pagina <= MAX_FICHEROS / 100; pagina++) {
    const lote = await api(`https://api.github.com/repos/${repo}/pulls/${pr}/files?per_page=100&page=${pagina}`, token, fetchImpl, esperar);
    if (!Array.isArray(lote)) throw new Error('GitHub devolvió una lista de ficheros no válida');
    for (const f of lote) {
      if (f.status !== 'removed' && esNombreDeCredencial(f.filename)) problemas.push(`${f.filename}: nombre de credencial (.env, .pem, .key o secrets/); si es un ejemplo, usa .env.example`);
    }
    for (const f of lote) vistos.add(f.filename);
    if (lote.length < 100) break;
  }
  if (vistos.size < datos.changed_files) throw new Error(`GitHub listó ${vistos.size} de los ${datos.changed_files} ficheros del PR: no se puede comprobar entero`);
  return problemas;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const modo = process.argv[2];
  if (modo === 'ci') {
    const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
    if (!arg('--base') || !arg('--head')) { console.log('Uso: node .harness/guarda.mjs ci --base <sha> --head <sha>'); process.exit(2); }
    const ficheros = credencialesDelPr(arg('--base'), arg('--head'));
    if (ficheros.length === 0) console.log('[OK]    El PR no añade ni cambia ficheros con nombre de credencial.');
    for (const f of ficheros) console.log(`::error title=Ficheros de credenciales::${f.replace(/[\r\n%]/g, ' ')}: nombre de credencial (.env, .pem, .key o secrets/); si es un ejemplo, usa .env.example`);
    process.exitCode = ficheros.length ? 1 : 0;
  } else if (modo === 'entrada') {
    const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (!arg('--repo') || !arg('--pr') || !token) { console.log('Uso: GITHUB_TOKEN=… PR_TITLE=… node .harness/guarda.mjs entrada --repo o/r --pr N'); process.exit(2); }
    entradaDelPr({ repo: arg('--repo'), pr: arg('--pr'), token, titulo: process.env.PR_TITLE, tipoAutor: process.env.PR_AUTOR_TIPO })
      .then((problemas) => {
        if (problemas.length === 0) console.log('[OK]    Título con gitmoji y sin ficheros con nombre de credencial.');
        for (const p of problemas) console.log(`::error title=Entrada del PR::${p.replace(/[\r\n%]/g, ' ')}`);
        process.exitCode = problemas.length ? 1 : 0;
      })
      .catch((e) => { console.log(`::error title=Entrada del PR::${e.message}`); process.exitCode = 2; });
  } else if (modo === 'claude' || modo === 'codex') {
    try {
      const salida = hook(modo, JSON.parse(readFileSync(0, 'utf8') || '{}'));
      if (salida) process.stdout.write(JSON.stringify(salida));
    } catch { /* falla abierta: nunca rompe la shell */ }
  } else {
    console.log('Uso: node .harness/guarda.mjs claude|codex (hook, JSON por stdin) | ci --base <sha> --head <sha>');
    process.exitCode = 2;
  }
}
