#!/usr/bin/env node
// Una incidencia persistente por workflow: reintentar actualiza, recuperar cierra.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function report(options, request) {
  const { event, branch, workflow, status, repo, token, runUrl, textoFallo, textoOk } = options;
  if (!['push', 'schedule'].includes(event) || branch !== 'main' || !['failure', 'success'].includes(status)) return { action: 'skipped' };
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo || '') || !token
      || typeof workflow !== 'string' || !workflow.trim() || workflow.length > 150 || /[\r\n]/.test(workflow)) throw new Error('Configuración del reportero no válida');
  if (!Number.isSafeInteger(options.attempt) || options.attempt < 1) throw new Error('Intento de origen no válido');
  const prefix = `/repos/${repo}`;
  const expected = `https://github.com/${repo}/actions/runs/`;
  if (typeof runUrl !== 'string' || !runUrl.startsWith(expected) || !/^[0-9]+$/.test(runUrl.slice(expected.length))) throw new Error('URL del run no válida');
  // Texto propio del workflow (p. ej. la deriva del arnés, que no es un fallo de tests): una línea, sin controles ni comentarios HTML.
  for (const t of [textoFallo, textoOk]) {
    if (t !== undefined && (typeof t !== 'string' || !t.trim() || t.length > 300 || /[\u0000-\u001f\u007f]|<!--|-->/.test(t))) throw new Error('Texto de la incidencia no válido');
  }
  const api = request || (async (method, route, body) => {
    const response = await fetch(`https://api.github.com${route}`, {
      method, headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) { const error = new Error(`GitHub API respondió ${response.status}`); error.status = response.status; throw error; }
    return response.status === 204 ? null : response.json();
  });
  const run = await api('GET', `${prefix}/actions/runs/${runUrl.slice(expected.length)}`);
  if (run.name !== workflow || run.event !== event || run.head_branch !== branch
      || run.repository?.full_name !== repo || run.head_repository?.full_name !== repo
      || !Number.isSafeInteger(run.workflow_id) || !Number.isSafeInteger(run.run_number) || !Number.isSafeInteger(run.run_attempt)) throw new Error('El run no pertenece al workflow de main indicado');
  if (run.run_attempt > options.attempt) return { action: 'stale' };
  if (run.run_attempt !== options.attempt) throw new Error('El intento de origen no coincide con Actions');
  const newerThan = (number, attempt) => number > run.run_number || (number === run.run_number && attempt > run.run_attempt);
  const history = await api('GET', `${prefix}/actions/workflows/${run.workflow_id}/runs?branch=main&per_page=100`);
  if (!Array.isArray(history.workflow_runs)) throw new Error('Historial de ejecuciones no válido');
  if (history.workflow_runs.some((entry) => entry.head_branch === 'main' && ['push', 'schedule'].includes(entry.event)
      && entry.head_repository?.full_name === repo && entry.status === 'completed'
      && ['success', 'failure', 'timed_out', 'action_required'].includes(entry.conclusion)
      && newerThan(entry.run_number, entry.run_attempt))) return { action: 'stale' };
  const marker = `<!-- harness-ci-workflow:${createHash('sha256').update(workflow).digest('hex')} -->`;
  let issue;
  for (let page = 1; page <= 100; page++) {
    const batch = await api('GET', `${prefix}/issues?state=all&labels=harness-ci&per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error('Listado de incidencias no válido');
    issue = batch.find((entry) => !entry.pull_request && entry.body?.startsWith(marker));
    if (issue || batch.length < 100) break;
    if (page === 100) throw new Error('No se pudo completar la búsqueda de incidencias');
  }
  if (!issue && status === 'success') return { action: 'unchanged' };
  const previous = issue?.body?.match(/<!-- harness-ci-run:([0-9]+):([0-9]+) -->/);
  if (previous && newerThan(Number(previous[1]), Number(previous[2]))) return { action: 'stale', issue: issue.number };
  if (issue?.state === 'closed' && status === 'success') return { action: 'unchanged', issue: issue.number };
  const title = `[CI] main · ${workflow}`;
  const body = `${marker}\n<!-- harness-ci-run:${run.run_number}:${run.run_attempt} -->\n\n${status === 'failure' ? textoFallo ?? 'La batería completa de main ha fallado. Corresponde revisar el registro y aplicar el arreglo o la reversión.' : textoOk ?? 'La batería completa de main vuelve a pasar.'}\n\n[Ver ejecución](${runUrl}) · intento ${run.run_attempt}.\n`;
  const state = status === 'failure' ? 'open' : 'closed';
  if (issue?.body === body && issue.state === state && issue.title === title) return { action: 'unchanged', issue: issue.number };
  if (issue) {
    await api('PATCH', `${prefix}/issues/${issue.number}`, { title, body, state });
    return { action: state === 'closed' ? 'closed' : 'updated', issue: issue.number };
  }
  try { await api('GET', `${prefix}/labels/harness-ci`); }
  catch (error) {
    if (error.status !== 404) throw error;
    try { await api('POST', `${prefix}/labels`, { name: 'harness-ci', color: 'B60205', description: 'Fallo de la batería completa de main' }); }
    catch (creationError) { if (creationError.status !== 422) throw creationError; }
  }
  const created = await api('POST', `${prefix}/issues`, { title, body, labels: ['harness-ci'] });
  return { action: 'created', issue: created.number };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = { repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN };
    const names = { '--event': 'event', '--branch': 'branch', '--workflow': 'workflow', '--status': 'status', '--run-url': 'runUrl', '--attempt': 'attempt', '--texto-fallo': 'textoFallo', '--texto-ok': 'textoOk' };
    for (let i = 2; i < process.argv.length; i += 2) {
      const name = names[process.argv[i]];
      if (!name || !process.argv[i + 1] || options[name] !== undefined) throw new Error('Opciones del reportero no válidas');
      options[name] = process.argv[i + 1];
    }
    if (options.attempt === undefined && process.env.GITHUB_EVENT_NAME === 'workflow_run') {
      const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
      if (payload.workflow_run?.html_url !== options.runUrl) throw new Error('El evento corresponde a otra ejecución');
      options.attempt = payload.workflow_run.run_attempt;
    } else {
      options.attempt = Number(options.attempt ?? process.env.GITHUB_RUN_ATTEMPT);
    }
    console.log(JSON.stringify(await report(options)));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
