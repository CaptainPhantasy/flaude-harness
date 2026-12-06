#!/bin/sh
# FLAUDE installer for macOS and Ubuntu.
#
# It finds Node.js 22 or newer and hands over to dist/src/install/cli.js, which does the
# work the same way on every platform. Nothing here is asked of you: the destination is
# probed first, and the result is printed.
#
#   sh install.sh                 install (the default)
#   sh install.sh update          replace the program, keeping the previous one
#   sh install.sh rollback        return to the previous program
#   sh install.sh uninstall       remove what the installer wrote (to quarantine)
#   sh install.sh doctor          probe this machine; change nothing
#   sh install.sh --help          every option
set -u

# The shell's own expansion locates this script; nothing outside it has to be found first.
case "$0" in
  */*) HERE=${0%/*} ;;
  *) HERE=. ;;
esac
HERE=$(CDPATH= cd -- "$HERE" && pwd -P) || {
  echo "flaude install: cannot locate the installer's own folder" >&2
  exit 1
}

KERNEL=$(uname -s 2>/dev/null)
if [ "$KERNEL" = "Darwin" ]; then
  OS="macOS $(sw_vers -productVersion 2>/dev/null)"
else
  OS="Linux$( [ -r /etc/os-release ] && . /etc/os-release && printf ' (%s)' "${PRETTY_NAME:-${NAME:-Linux}}" )"
fi
printf 'FLAUDE installer: %s, %s\n' "$OS" "$(uname -m)"
printf 'Folder: %s\n' "$HERE"

fail() {
  printf 'flaude install: %s\n' "$1" >&2
  exit 1
}

NODE=""
if [ -n "${FLAUDE_NODE:-}" ]; then
  command -v "$FLAUDE_NODE" >/dev/null 2>&1 || fail "FLAUDE_NODE names a program that was not found: $FLAUDE_NODE"
  NODE="$FLAUDE_NODE"
else
  for candidate in node nodejs; do
    if command -v "$candidate" >/dev/null 2>&1; then
      NODE="$candidate"
      break
    fi
  done
fi

if [ -z "$NODE" ]; then
  case "$KERNEL" in
    Darwin)
      fail "Node.js was not found. FLAUDE needs Node.js 22 or newer.
  Install it with Homebrew (brew install node), or with the macOS installer from https://nodejs.org/
  Then open a new terminal and run this installer again."
      ;;
    *)
      fail "Node.js was not found. FLAUDE needs Node.js 22 or newer, which is newer than
  Debian and Ubuntu install by default. On Ubuntu, NodeSource publishes current builds:
  https://github.com/nodesource/distributions
  Or download the Linux binary from https://nodejs.org/ and put its bin folder on your PATH.
  Then run this installer again."
      ;;
  esac
fi

if ! "$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' >/dev/null 2>&1; then
  fail "Node.js $("$NODE" --version 2>/dev/null) is installed. FLAUDE needs Node.js 22 or newer.
  Update it (brew upgrade node on macOS; https://github.com/nodesource/distributions on Ubuntu),
  or set FLAUDE_NODE to the path of a Node.js 22 or newer."
fi

# Only the commands that install something may build from source. `doctor` promises to change
# nothing and `--help` is a question, so neither may run npm or write node_modules/.
CMD="${1:-install}"
case "$CMD" in
  install|update) BUILD_OK=1 ;;
  *) BUILD_OK=0 ;;
esac

if [ ! -f "$HERE/dist/src/install/cli.js" ] && [ "$BUILD_OK" = "1" ] && [ -f "$HERE/package.json" ] && command -v npm >/dev/null 2>&1; then
  printf 'No compiled program yet; building it from source with npm.\n'
  ( cd "$HERE" && npm ci --silent && npm run build --silent ) || fail "building from source failed; the npm output above names the cause"
fi

if [ ! -f "$HERE/dist/src/install/cli.js" ]; then
  case "$CMD" in
    --help|-h)
      printf '%s\n' \
        "FLAUDE installer" \
        "  install            install (the default command)" \
        "  update             replace the program, keeping the previous one" \
        "  rollback           return to the previous program" \
        "  uninstall          remove what the installer wrote (to quarantine)" \
        "  doctor             probe the machine; change nothing" \
        "  --dry-run  --no-providers  --source DIR"
      exit 0 ;;
  esac
  fail "this folder holds no compiled program (dist/src/install/cli.js). Build FLAUDE first, or run the installer from a release folder."
fi

exec "$NODE" "$HERE/dist/src/install/cli.js" "$@"
