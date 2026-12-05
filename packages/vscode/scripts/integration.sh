#!/bin/sh
# Runs test/integration.ts inside a fresh, isolated VS Code instance.
# With EXTENSION_PATH set (e.g. to an unpacked .vsix), tests that instead of the dev build.
set -e
cd "$(dirname "$0")/.."
# VS Code's own binary, not the `code` CLI wrapper where there's a choice: set VSCODE_BIN to use another.
CODE="$VSCODE_BIN"
if [ -z "$CODE" ]; then
  case "$(uname -s)" in
    Darwin) CODE="/Applications/Visual Studio Code.app/Contents/MacOS/Code" ;;
    *)
      if [ -x /usr/share/code/code ]; then CODE=/usr/share/code/code
      else
        # The `code` on PATH is a wrapper script in <install>/bin, which returns before the tests
        # run; the binary is <install>/code.
        WRAPPER="$(command -v code || true)"
        if [ -n "$WRAPPER" ]; then
          BINARY="$(dirname "$(dirname "$(readlink -f "$WRAPPER")")")/code"
          if [ -x "$BINARY" ] && [ -f "$BINARY" ]; then CODE="$BINARY"; fi
        fi
      fi
      ;;
  esac
fi
if [ -z "$CODE" ]; then
  echo "VS Code not found: set VSCODE_BIN to its binary." >&2
  exit 1
fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/workspace"
# Keep discovery files and the launcher out of the real ~/.ai-pair.
export AI_PAIR_HOME="$TMP/home"
if [ -z "$EXTENSION_PATH" ]; then
  npm run build --silent
  EXTENSION_PATH="$PWD"
fi
npx esbuild test/integration.ts --bundle --platform=node --format=cjs --target=node20 --external:vscode --outfile=dist-test/integration.js --log-level=warning
"$CODE" --user-data-dir="$TMP/user" --extensions-dir="$TMP/extensions" \
  --disable-workspace-trust --skip-welcome --skip-release-notes \
  --extensionDevelopmentPath="$EXTENSION_PATH" --extensionTestsPath="$PWD/dist-test/integration.js" \
  "$TMP/workspace"
