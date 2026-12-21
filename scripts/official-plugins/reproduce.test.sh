#!/usr/bin/env bash
# Exercise dispatch from a workspace where neither directory nor npm name matches the manifest.
set -euo pipefail
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
root=$PWD
loader=$(node -p "require('node:url').pathToFileURL(require.resolve('tsx')).href")
node --import tsx scripts/official-plugins/cli.ts schemas "$fixture/schemas"
jq '{packageManager}' package.json > "$fixture/package.json"
cd "$fixture"
mkdir -p plugins/{first,second}
cp schemas/examples/github.json plugins/first/plugin.json
cp schemas/examples/minimal.json plugins/second/plugin.json
jq '. + {name:"independent-tool",scripts:{build:"bash emit.sh"}}' package.json > plugins/second/package.json
cat > plugins/second/emit.sh <<'BUILD'
set -eu
out=$CHERRY_PLUGIN_OUT_DIR
echo "$out" >> runs
mkdir -p "$out/com.cherryai.studio/ui"
cp plugin.json "$out/plugin.json"
if [[ -f changed ]]; then echo >> "$out/plugin.json"; fi
echo 'export default {}' > "$out/com.cherryai.studio/ui/index.mjs"
if [[ -f unstable ]]; then echo "// $out" >> "$out/com.cherryai.studio/ui/index.mjs"; fi
BUILD

reproduce() { node --import "$loader" "$root/scripts/official-plugins/reproduce.ts" "$1" "$2"; }
reject() {
  if reproduce "$1" rejected > log 2>&1; then echo 'Unexpected release' >&2; exit 1; fi
  grep -F "$2" log
  test ! -e rejected
}

reject '../second' 'Expected exactly one matching plugin ID'
cp -R plugins/second plugins/duplicate
reject cherry.sample 'Expected exactly one matching plugin ID'
rm -r plugins/duplicate
test ! -f plugins/second/runs

reproduce cherry.sample unsigned
test -f unsigned/cherry.sample-1.0.0.cherry
test "$(sort -u plugins/second/runs | wc -l)" -eq 2
touch plugins/second/changed
reject cherry.sample 'Archive manifest differs'
rm plugins/second/changed
touch plugins/second/unstable
reject cherry.sample 'Plugin archives differ'
