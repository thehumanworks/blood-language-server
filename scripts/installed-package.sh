#!/usr/bin/env bash
# Real release CLI, private process cache and disposable fixture. No user workspace changes.
set -euo pipefail
blood="${1:?absolute Blood 0.0.30 binary}"
nvim="${2:?absolute Neovim binary}"
here="$(cd "$(dirname "$0")/.." && pwd)"
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
export BLOOD_TOOLCHAIN=local BLOOD_JOBS=1
export BLOOD_PKG_CACHE="$dir/cache-packages" BLOOD_CACHE_DIR="$dir/cache"
export XDG_STATE_HOME="$dir/state" XDG_CACHE_HOME="$dir/xdg-cache" XDG_DATA_HOME="$dir/data"
cd "$dir"
"$blood" new project
cd project
cp package.blood ../before
if "$blood" pkg add http > ../approval.log 2>&1; then exit 1; else test "$?" -eq 3; fi
cmp ../before package.blood
test ! -e package.lock
grep -q 'authority approval required' ../approval.log
cat > package.blood <<'EOF'
Package {
    name: "project"
    entry: "project.main"
    grants: [
      Grant { via:["http","schedule"], source:.Blood, caps:[.Clock] }
      Grant { via:["http","tls"], source:.Blood, caps:[.Fs] }
      Grant { via:["http","tls.io"], source:.Blood, caps:[.Fs,.Net] }
    ]
}
EOF
cp package.blood "$dir/approved-manifest.blood"
"$blood" pkg add http --offline --caps Clock,Fs,Net,Process,Random,Scheduler
"$blood" pkg info http --json | node -e '
const d=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
if(d.ok!==true || d.cached!==true || d.source.hash!=="blake3:5b107830bbc0b97d96ddcebf7ebe692a9e31ed70d28d3b88a320bdb50f7ab366") process.exit(1)'
"$nvim" --clean --headless -l "$here/scripts/neovim-package-completion.lua" "${BLOOD_LSP_UNDER_TEST:-$here/dist/cli.js}" "$PWD" watchless "$blood" "$dir/approved-manifest.blood"
