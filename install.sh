#!/usr/bin/env sh
# Installs the deepcode CLI globally from this checkout (macOS / Linux / Git Bash).
# Usage:  ./install.sh [--skip-checks]
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE"

rm -f deepseek-deepcode-*.tgz
# The build needs TypeScript; no package scripts are run.
[ -d node_modules/typescript ] || npm ci --ignore-scripts
if [ "${1:-}" = "--skip-checks" ]; then
  echo "Building (checks skipped)..."
  npm run build
  npm pack --ignore-scripts >/dev/null
else
  echo "Packing (builds dist/, runs typecheck + tests)..."
  npm pack >/dev/null
fi
TGZ=$(ls -t deepseek-deepcode-*.tgz | head -n 1)
echo "Installing globally from $TGZ..."
npm install -g "$HERE/$TGZ"

echo "Installed. Verifying:"
deepcode --version
echo
echo "Next steps:"
echo '  export DEEPSEEK_API_KEY="sk-..."   # once per shell (https://platform.deepseek.com/api_keys)'
echo "  cd /path/to/project && deepcode"
echo "  deepcode plugins install graphics && deepcode plugins install gpu   # optional bundled plugins"
