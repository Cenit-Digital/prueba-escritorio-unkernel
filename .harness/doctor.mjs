#!/usr/bin/env node
// doctor.mjs — Estado del arnés en este repo, sin red y sin LLM: versión de la plantilla, perfil, piezas que faltan,
// bloque gestionado de AGENTS.md, clasificador de riesgo y comandos del stack. Con --remote, además, compara con la
// plantilla publicada (scripts/harness-upgrade.mjs --check). Con --json, una línea JSON para la Consola u otro agregador.
//
//   node .harness/doctor.mjs [--json] [--remote]     (o `bin/harness doctor …`)
//
// Salida: 0 sano (puede haber avisos) · 1 algún fallo · 2 error de uso.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VERSION_FILE = '.harness/plantilla.json';
const COMPLETO = 'completo';
const MARK = /^ {0,3}<!--\s*harness:(begin|end)(?:\s.*)?-->\s*$/gm;
// Codex deja de añadir AGENTS.md al llegar a project_doc_max_bytes, 32 KiB por defecto (developers.openai.com/codex/guides/agents-md).
const LIMITE_CODEX = 32 * 1024;

const leer = (root, rel) => {
  const t = fs.readFileSync(path.join(root, rel), 'utf8');
  return t.charCodeAt(0) === 0xfeff ? t.slice(1) : t;
};
const json = (root, rel) => {
  try { return { ok: true, valor: JSON.parse(leer(root, rel)) }; } catch (e) { return { ok: false, error: e.code === 'ENOENT' ? 'no existe' : `no es JSON válido (${e.message})` }; }
};
const covers = (entry, file) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry);

/** Comprobaciones locales. Cada una: {id, estado: 'ok'|'aviso'|'fallo', detalle}. */
export function diagnosticar(root = process.cwd()) {
  const checks = [];
  const add = (id, estado, detalle) => checks.push({ id, estado, detalle });

  const v = json(root, VERSION_FILE);
  const version = v.ok ? v.valor.version ?? null : null;
  const perfil = v.ok ? v.valor.perfil ?? COMPLETO : COMPLETO;
  if (!v.ok) add('version', 'fallo', `${VERSION_FILE} ${v.error}: adopta o actualiza el arnés con scripts/harness-upgrade.mjs --plan`);
  else if (typeof version !== 'string' || !version) add('version', 'fallo', `${VERSION_FILE} sin "version"`);
  else add('version', 'ok', `plantilla ${version}, perfil «${perfil}»`);

  const man = json(root, 'harness.manifest.json');
  if (!man.ok) add('manifiesto', 'fallo', `harness.manifest.json ${man.error}`);
  else {
    const m = man.valor;
    const lista = perfil === COMPLETO ? null : m.perfiles?.[perfil];
    if (perfil !== COMPLETO && !Array.isArray(lista)) add('perfil', 'fallo', `el manifiesto no define el perfil «${perfil}»`);
    const entra = (e) => !lista || lista.some((x) => covers(x, e) || covers(e, x));
    const faltan = (m.template ?? []).filter(entra).filter((e) => !fs.existsSync(path.join(root, e)));
    if (faltan.length) add('piezas', 'fallo', `faltan ${faltan.length} pieza(s) de la plantilla: ${faltan.slice(0, 10).join(', ')}${faltan.length > 10 ? '…' : ''}`);
    else add('piezas', 'ok', 'están todas las piezas de la plantilla que tocan a este perfil');
    const sinBit = (m.executable ?? []).filter(entra).filter((e) => {
      if (!fs.existsSync(path.join(root, e))) return false;
      const ls = spawnSync('git', ['ls-files', '-s', '--', e], { cwd: root, encoding: 'utf8' });
      const modo = ls.status === 0 ? ls.stdout.trim().split(/\s+/)[0] : '';
      return modo ? modo !== '100755' : false;
    });
    if (sinBit.length) add('ejecutables', 'fallo', `sin bit ejecutable en git: ${sinBit.join(', ')}`);
  }

  if (!fs.existsSync(path.join(root, 'AGENTS.md'))) add('agents', 'fallo', 'no hay AGENTS.md');
  else {
    const marcas = [...leer(root, 'AGENTS.md').matchAll(MARK)].map((x) => x[1]);
    if (marcas.join(',') === 'begin,end') add('agents', 'ok', 'AGENTS.md con su bloque gestionado');
    else add('agents', 'fallo', `AGENTS.md: bloque gestionado ${marcas.length ? `mal formado (${marcas.join(', ')})` : 'ausente'}`);
  }
  const tamano = fs.existsSync(path.join(root, 'AGENTS.md')) ? fs.statSync(path.join(root, 'AGENTS.md')).size : 0;
  if (tamano > LIMITE_CODEX) {
    add('agents-tamano', 'aviso', `AGENTS.md ocupa ${Math.ceil(tamano / 1024)} KiB y Codex deja de leer instrucciones a partir de `
      + `${LIMITE_CODEX / 1024} KiB (project_doc_max_bytes por defecto): lo que pase de ahí no le llega. Lleva el detalle a docs/ y enlázalo`);
  }

  const riesgo = ['.harness/riesgo.mjs', '.github/workflows/riesgo.yml'].filter((f) => !fs.existsSync(path.join(root, f)));
  add('riesgo', riesgo.length ? 'fallo' : 'ok', riesgo.length ? `falta el clasificador de riesgo: ${riesgo.join(', ')}` : 'el PR se etiqueta con su nivel de riesgo');

  if (perfil === COMPLETO) {
    const cfg = json(root, 'harness.config.json');
    if (!cfg.ok) add('stack', 'fallo', `harness.config.json ${cfg.error}`);
    else {
      const vacios = ['install', 'lint', 'test', 'build'].filter((k) => !cfg.valor.commands?.[k]);
      add('stack', vacios.includes('test') ? 'fallo' : vacios.length ? 'aviso' : 'ok',
        vacios.length ? `comandos vacíos en harness.config.json: ${vacios.join(', ')}` : 'comandos del stack declarados');
    }
  }
  return { version, perfil, checks };
}

/** Deriva frente a la plantilla publicada: 'ok' (0), 'fallo' (1) o 'aviso' si no se pudo comprobar (2, sin red…). */
export function remoto(root = process.cwd()) {
  const script = path.join(root, 'scripts', 'harness-upgrade.mjs');
  if (!fs.existsSync(script)) return { id: 'deriva', estado: 'fallo', detalle: 'falta scripts/harness-upgrade.mjs' };
  const r = spawnSync(process.execPath, [script, '--check'], { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' }, timeout: 120000 });
  const n = /Deriva en (\d+) comprobación/.exec(r.stdout ?? '')?.[1];
  if (r.status === 0) return { id: 'deriva', estado: 'ok', detalle: 'al día con la última versión de la plantilla' };
  if (r.status === 1) return { id: 'deriva', estado: 'fallo', detalle: `desfasado respecto a la plantilla (${n ?? '?'} comprobación(es)): scripts/harness-upgrade.mjs --plan` };
  return { id: 'deriva', estado: 'aviso', detalle: `no se pudo comparar con la plantilla: ${((r.stdout ?? '') + (r.stderr ?? '')).trim().split('\n').pop() || r.error?.message || 'sin salida'}` };
}

const estadoGlobal = (checks) => (checks.some((c) => c.estado === 'fallo') ? 'fallo' : checks.some((c) => c.estado === 'aviso') ? 'aviso' : 'ok');

export function main(argv = process.argv.slice(2), root = process.cwd()) {
  const malos = argv.filter((a) => !['--json', '--remote'].includes(a));
  if (malos.length) {
    console.error(`[FAIL]  Argumento desconocido: ${malos[0]}. Uso: node .harness/doctor.mjs [--json] [--remote]`);
    return 2;
  }
  const d = diagnosticar(root);
  if (argv.includes('--remote')) d.checks.push(remoto(root));
  const estado = estadoGlobal(d.checks);
  if (argv.includes('--json')) console.log(JSON.stringify({ estado, ...d }));
  else {
    const et = { ok: '[OK]  ', aviso: '[WARN]', fallo: '[FAIL]' };
    for (const c of d.checks) console.log(`${et[c.estado]}  ${c.id}: ${c.detalle}`);
    console.log(`\nDoctor: ${estado === 'ok' ? 'sano' : estado === 'aviso' ? 'sano, con avisos' : 'hay fallos'}.`);
  }
  return estado === 'fallo' ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
