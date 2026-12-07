// Copiado de rsc-harness v4.2.3 (https://github.com/ericrisco/rsc-harness, targets/gitmoji-guard.mjs): la tabla oficial de gitmoji y la lectura del mensaje de un `git commit`. Solo se ha quitado lo que no usamos (emoji-policy, mensajes y CLI) y el analizador se importa estático.
// Absorción de rsc en la plantilla (plantilla v0.8.4). Licencia original:
//
// MIT License
//
// Copyright (c) 2026 Eric Risco
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
//
import * as SH from './shell-unwrap.mjs';

// The official gitmoji set (gitmoji.dev/api/gitmojis), as data: [emoji, code, semver, meaning].
// A table, not a chain of ifs — so a test can iterate it and the reference doc can be
// checked against it instead of drifting apart in prose.
export const GITMOJIS = [
  ['🎨', ':art:', null, "Improve structure / format of the code."],
  ['⚡️', ':zap:', 'patch', "Improve performance."],
  ['🔥', ':fire:', null, "Remove code or files."],
  ['🐛', ':bug:', 'patch', "Fix a bug."],
  ['🚑️', ':ambulance:', 'patch', "Critical hotfix."],
  ['✨', ':sparkles:', 'minor', "Introduce new features."],
  ['📝', ':memo:', null, "Add or update documentation."],
  ['🚀', ':rocket:', null, "Deploy stuff."],
  ['💄', ':lipstick:', 'patch', "Add or update the UI and style files."],
  ['🎉', ':tada:', null, "Begin a project."],
  ['✅', ':white_check_mark:', null, "Add, update, or pass tests."],
  ['🔒️', ':lock:', 'patch', "Fix security or privacy issues."],
  ['🔐', ':closed_lock_with_key:', null, "Add or update secrets."],
  ['🔖', ':bookmark:', null, "Release / Version tags."],
  ['🚨', ':rotating_light:', null, "Fix compiler / linter warnings."],
  ['🚧', ':construction:', null, "Work in progress."],
  ['💚', ':green_heart:', null, "Fix CI Build."],
  ['⬇️', ':arrow_down:', 'patch', "Downgrade dependencies."],
  ['⬆️', ':arrow_up:', 'patch', "Upgrade dependencies."],
  ['📌', ':pushpin:', 'patch', "Pin dependencies to specific versions."],
  ['👷', ':construction_worker:', null, "Add or update CI build system."],
  ['📈', ':chart_with_upwards_trend:', 'patch', "Add or update analytics or track code."],
  ['♻️', ':recycle:', null, "Refactor code."],
  ['➕', ':heavy_plus_sign:', 'patch', "Add a dependency."],
  ['➖', ':heavy_minus_sign:', 'patch', "Remove a dependency."],
  ['🔧', ':wrench:', 'patch', "Add or update configuration files."],
  ['🔨', ':hammer:', null, "Add or update development scripts."],
  ['🌐', ':globe_with_meridians:', 'patch', "Internationalization and localization."],
  ['✏️', ':pencil2:', 'patch', "Fix typos."],
  ['💩', ':poop:', null, "Write bad code that needs to be improved."],
  ['⏪️', ':rewind:', 'patch', "Revert changes."],
  ['🔀', ':twisted_rightwards_arrows:', null, "Merge branches."],
  ['📦️', ':package:', 'patch', "Add or update compiled files or packages."],
  ['👽️', ':alien:', 'patch', "Update code due to external API changes."],
  ['🚚', ':truck:', null, "Move or rename resources (e.g.: files, paths, routes)."],
  ['📄', ':page_facing_up:', null, "Add or update license."],
  ['💥', ':boom:', 'major', "Introduce breaking changes."],
  ['🍱', ':bento:', 'patch', "Add or update assets."],
  ['♿️', ':wheelchair:', 'patch', "Improve accessibility."],
  ['💡', ':bulb:', null, "Add or update comments in source code."],
  ['🍻', ':beers:', null, "Write code drunkenly."],
  ['💬', ':speech_balloon:', 'patch', "Add or update text and literals."],
  ['🗃️', ':card_file_box:', 'patch', "Perform database related changes."],
  ['🔊', ':loud_sound:', null, "Add or update logs."],
  ['🔇', ':mute:', null, "Remove logs."],
  ['👥', ':busts_in_silhouette:', null, "Add or update contributor(s)."],
  ['🚸', ':children_crossing:', 'patch', "Improve user experience / usability."],
  ['🏗️', ':building_construction:', null, "Make architectural changes."],
  ['📱', ':iphone:', 'patch', "Work on responsive design."],
  ['🤡', ':clown_face:', null, "Mock things."],
  ['🥚', ':egg:', 'patch', "Add or update an easter egg."],
  ['🙈', ':see_no_evil:', null, "Add or update a .gitignore file."],
  ['📸', ':camera_flash:', null, "Add or update snapshots."],
  ['⚗️', ':alembic:', 'patch', "Perform experiments."],
  ['🔍️', ':mag:', 'patch', "Improve SEO."],
  ['🏷️', ':label:', 'patch', "Add or update types."],
  ['🌱', ':seedling:', null, "Add or update seed files."],
  ['🚩', ':triangular_flag_on_post:', 'patch', "Add, update, or remove feature flags."],
  ['🥅', ':goal_net:', 'patch', "Catch errors."],
  ['💫', ':dizzy:', 'patch', "Add or update animations and transitions."],
  ['🗑️', ':wastebasket:', 'patch', "Deprecate code that needs to be cleaned up."],
  ['🛂', ':passport_control:', 'patch', "Work on code related to authorization, roles and permissions."],
  ['🩹', ':adhesive_bandage:', 'patch', "Simple fix for a non-critical issue."],
  ['🧐', ':monocle_face:', null, "Data exploration/inspection."],
  ['⚰️', ':coffin:', null, "Remove dead code."],
  ['🧪', ':test_tube:', null, "Add a failing test."],
  ['👔', ':necktie:', 'patch', "Add or update business logic."],
  ['🩺', ':stethoscope:', null, "Add or update healthcheck."],
  ['🧱', ':bricks:', null, "Infrastructure related changes."],
  ['🧑‍💻', ':technologist:', null, "Improve developer experience."],
  ['💸', ':money_with_wings:', null, "Add sponsorships or money related infrastructure."],
  ['🧵', ':thread:', null, "Add or update code related to multithreading or concurrency."],
  ['🦺', ':safety_vest:', null, "Add or update code related to validation."],
  ['✈️', ':airplane:', null, "Improve offline support."],
  ['🦖', ':t-rex:', null, "Code that adds backwards compatibility."],];

// Some official gitmojis carry U+FE0F (⚡️, 🔒️, 🗑️ …). A human typing the bare
// code point means the same emoji, so compare with the variation selector stripped —
// otherwise the guard would reject a correct commit over an invisible byte.
const bare = (s) => s.replace(/️/g, '');
export const EMOJI_SET = new Set(GITMOJIS.map(([e]) => bare(e)));
export const CODE_SET = new Set(GITMOJIS.map(([, c]) => c));

// git's own functional prefixes: these messages are consumed by `rebase --autosquash`,
// not read by humans, and the final message is the target commit's. Nothing to enforce.
const GIT_MAGIC = /^(fixup|squash|amend)!/;
// A Conventional Commits header, optionally present before the emoji.
const CONVENTIONAL = /^[a-zA-Z]+(\([^)\n]*\))?!?:\s*/;

// Does this subject line open with a gitmoji — either before the conventional prefix
// or immediately after it? An emoji buried mid-sentence is not an intention marker.
export function hasGitmoji(message) {
  const subject = String(message ?? '').split(/\r?\n/, 1)[0].trim();
  if (!subject) return false;
  if (GIT_MAGIC.test(subject)) return true;
  const candidates = [subject, subject.replace(CONVENTIONAL, '')];
  for (const c of candidates) {
    const head = bare(c);
    for (const e of EMOJI_SET) if (head.startsWith(e)) return true;
    const code = head.match(/^:[a-z0-9_+-]+:/);
    if (code && CODE_SET.has(code[0])) return true;
  }
  return false;
}

// ---- reading the message out of a shell command --------------------------------
// Shell is not parseable in a regex and we do not pretend otherwise: this recognizes
// the forms an agent or a human actually types, and returns null ("cannot tell") for
// everything else so the caller allows it.

const COMMIT = /\bgit\b(?:\s+-{1,2}\S+(?:\s+\S+)?)*\s+commit\b/;
const NO_MESSAGE_TO_READ = /(?:^|\s)(?:-F|--file|--template|-C\s+\S*HEAD|--reuse-message|--reedit-message)\b/;
const AMEND_NO_EDIT = /--no-edit\b/;
const HAS_INLINE_M = /(?:^|\s)(?:-[a-zA-Z]*m|--message)(?:=|\s|$)/;
// `git` must be the command being RUN, not text inside someone else's argument —
// otherwise `echo "git commit -m x"` or `grep "git commit -m"` gets denied, and a guard
// that blocks the discussion of commits is exactly the kind that gets switched off.
const RUNS_GIT = /^\s*(?:(?:sudo|env|command|exec|nohup)\s+|[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*git\b/;

// A commit handed to a shell as a string (`bash -c "git commit -m …"`, `eval …`) is read inside
// that string (E2E defect 15). shell-unwrap.mjs is a sibling under `.rsc/`; without it, as before.
// What counts as a symbol with emoji off lives in one place, a sibling (also read by the CLI output).

const SEPARATORS = /&&|\|\||[;\n]/;

// Is this segment a `git commit` that carries its message inline and readably?
function readableCommit(segment) {
  return RUNS_GIT.test(segment)
    && COMMIT.test(segment)
    && HAS_INLINE_M.test(segment)
    && !NO_MESSAGE_TO_READ.test(segment)
    && !AMEND_NO_EDIT.test(segment);
}

// `-m "$(cat <<'EOF' … EOF)"` — the multi-line form. The heredoc body IS the message,
// and it may contain && or ; so it must be lifted out before any splitting.
function heredocBody(command) {
  const m = command.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\r?\n([\s\S]*?)\r?\n[ \t]*\1\b/);
  return m ? m[2] : null;
}

// -m/--message value, quoted or bare.
// Every -m is a paragraph of the message; the first one is the subject. `full` joins them all.
function inlineMessage(segment, full) {
  const found = [...segment.matchAll(/(?:^|\s)(?:-[a-zA-Z]*m|--message)(?:=|\s+)("([^"]*)"|'([^']*)'|([^\s'"][^\s]*))/g)]
    .map((m) => m[2] ?? m[3] ?? m[4] ?? '');
  if (!found.length) return null;
  return full ? found.join('\n\n') : found[0];
}

// Every commit message this command would write, or null when nothing is checkable.
// `full`: the whole message (every -m, the whole heredoc body) instead of its subject line. The emoji
// ban reads all of it; the gitmoji rule only ever judges the subject.
export function commitMessages(command, { full = false } = {}) {
  const cmd = String(command ?? '');
  if (!COMMIT.test(cmd)) return [];
  const inner = SH ? SH.innerScripts(cmd) : [];
  if (!inner.length) return directMessages(cmd, full);
  // The wrapped strings are read on their own; the rest of the chain without them, so a commit is
  // never read twice (once naively through the quotes, once unwrapped).
  const rest = SH.segments(SH.withoutHeredocs(cmd)).filter((seg) => SH.unwrap(seg)?.inner === undefined).join('\n');
  return [...directMessages(rest, full), ...inner.flatMap((c) => commitMessages(c, { full }))];
}

// Split a command line at && || ; and newlines, except inside quotes: a message with a body is one
// argument, and its blank lines are not the end of the command.
function commandSegments(cmd) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) { if (ch === quote) quote = null; cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||') { out.push(cur); cur = ''; i++; continue; }
    if (ch === ';' || ch === '\n') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function directMessages(cmd, full) {

  // The heredoc form must be handled before any splitting: its body is the message and
  // may legitimately contain && or ;. The command that owns it is whatever runs just
  // before the `<<`.
  const hIdx = cmd.search(/<<-?\s*['"]?[A-Za-z_]/);
  if (hIdx !== -1) {
    const owner = cmd.slice(0, hIdx).split(SEPARATORS).pop() || '';
    if (!readableCommit(owner)) return [];
    const body = heredocBody(cmd);
    if (body === null) return [];
    const first = body.split(/\r?\n/).find((l) => l.trim() !== '');
    return first === undefined ? [] : [full ? body.replace(/^\s*\r?\n/, '') : first];
  }

  const out = [];
  // Quote-aware only for the emoji ban (which reads whole messages); the gitmoji rule keeps the
  // plain split it always had, so with emoji on every decision is the one it always was.
  for (const segment of full ? commandSegments(cmd) : cmd.split(SEPARATORS)) {
    if (!readableCommit(segment)) continue;
    const msg = inlineMessage(segment, full);
    if (msg === null) continue;                       // editor commit — cannot read it here
    if (/^\$/.test(msg.trim())) continue;             // a variable/substitution, not a literal
    out.push(msg);
  }
  return out;
}

// ---- the deny message (P6: the recovery lives inside the refusal) ---------------

