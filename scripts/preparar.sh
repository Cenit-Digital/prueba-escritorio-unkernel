#!/usr/bin/env bash
# Clona unkernel en el commit del release, coloca los artefactos publicados
# donde la página espera una compilación local (vendor/build/...) y compila
# web/ con pnpm. No compila el núcleo: usa el unkernel.wasm del release.
#
#   UNKERNEL_SHA=... UNKERNEL_TAG=... RESULTADOS=... scripts/preparar.sh <dir>
set -euo pipefail

DIR=${1:?directorio de destino}
SHA=${UNKERNEL_SHA:?}
TAG=${UNKERNEL_TAG:?}
RES=${RESULTADOS:?}
mkdir -p "$RES"

git init -q "$DIR"
git -C "$DIR" remote add origin https://github.com/pithings/unkernel.git
git -C "$DIR" fetch -q --depth 1 origin "$SHA"
git -C "$DIR" checkout -q FETCH_HEAD
git -C "$DIR" log -1 --format='unkernel %H %cI %s' | tee "$RES/unkernel-commit.txt"

REL="$DIR/.release"
mkdir -p "$REL"
gh release download "$TAG" -R pithings/unkernel -D "$REL" \
  -p unkernel.wasm -p debian.erofs -p alpine.erofs -p distros.json -p page.json \
  -p virgl.mjs -p virgl.wasm -p kwvk-naga.wasm
(cd "$REL" && sha256sum ./* | tee "$RES/artefactos.sha256")

# Comprobación contra page.json del propio release (tamaño y sha256 de cada fichero que nombra).
node -e '
const fs = require("fs"), crypto = require("crypto"), path = require("path");
const dir = process.argv[1];
const p = JSON.parse(fs.readFileSync(path.join(dir, "page.json"), "utf8"));
const want = [...(p.gl || []), p.vk, ...p.distros].filter(Boolean);
let bad = 0;
for (const f of want) {
  const b = fs.readFileSync(path.join(dir, f.file));
  const h = crypto.createHash("sha256").update(b).digest("hex");
  const ok = h === f.sha256 && b.length === f.size;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "MAL "} ${f.file} ${b.length} ${h.slice(0, 16)}`);
}
if (bad) process.exit(1);
' "$REL" | tee "$RES/artefactos-verificados.txt"

B="$DIR/vendor/build"
mkdir -p "$B/bundle" "$B/distro" "$B/gl-wasm" "$B/vk"
cp "$REL/unkernel.wasm" "$B/bundle/unkernel.wasm"
cp "$REL/debian.erofs" "$REL/alpine.erofs" "$REL/distros.json" "$B/distro/"
cp "$REL/virgl.mjs" "$REL/virgl.wasm" "$B/gl-wasm/"
cp "$REL/kwvk-naga.wasm" "$B/vk/"

cd "$DIR"
pnpm --version | tee "$RES/pnpm-version.txt"
pnpm install --frozen-lockfile 2>&1 | tail -n 25
# KW_LOCAL=1: GitHub define CI, y sin esto la página iría al release por mirror.unkernel.dev.
# KW_WISP=/wisp/: el Wisp en el propio origen de la página (el frente), no el del proyecto.
KW_LOCAL=1 KW_WISP=/wisp/ pnpm -C web build 2>&1 | tee "$RES/build-web.log" | tail -n 40
grep -A12 'PAGE BUILD' "$RES/build-web.log" | tee "$RES/build-kernel-bloque.txt"
grep -q 'PAGE BUILD: a local build' "$RES/build-web.log" || { echo "::error::la página no usa la compilación local (vendor/build)"; exit 1; }
grep -q 'GL renderer: yes' "$RES/build-web.log" || { echo "::error::la página se compiló sin el renderer GL"; exit 1; }
grep -q 'Vulkan translator: yes' "$RES/build-web.log" || { echo "::error::la página se compiló sin el traductor Vulkan"; exit 1; }
ls -la web/.output/public/distros/ | tee "$RES/output-distros.txt"
