#!/bin/bash
# Installs the two Chromium builds browsin drives, straight from Google's
# Chrome-for-Testing CDN. No Playwright, no npm, no Homebrew.
#
#   headless-shell-<version>/  the default: no UI layer, cannot appear on screen (~196 MB)
#   chromium-<version>/        only for `browsin login`, which needs a real window (~356 MB); without it,
#                    login falls back to an installed Google Chrome or Chromium
#
# Running it again updates: a newer stable is installed *beside* the current one
# and browsin picks the newest. Never replaced in place, because a running browser
# starts its helpers from its own path: swapping the files under it breaks every
# live session. `--prune` removes the older builds nothing is running from.
#
# Usage: scripts/install-browsers.sh [--force] [--shell-only] [--prune]
set -euo pipefail

DST="${BROWSIN_BROWSERS:-$HOME/Library/Caches/browsin}"
META="https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json"
FORCE=0; SHELL_ONLY=0; PRUNE=0
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    --shell-only) SHELL_ONLY=1 ;;
    --prune) PRUNE=1 ;;
    *) echo "unknown flag: $a" >&2; exit 2 ;;
  esac
done

case "$(uname -sm)" in
  "Darwin arm64") PLAT=mac-arm64 ;;
  "Darwin x86_64") PLAT=mac-x64 ;;
  *)
    cat >&2 <<MSG
este instalador cobre só macOS (arm64 ou x86_64); achei: $(uname -sm)

Em outro sistema, aponte o browsin para um Chromium que você já tenha:
  export BROWSIN_CHROME=/usr/bin/google-chrome
ou instale o chrome-headless-shell na mão e aponte a pasta:
  export BROWSIN_BROWSERS=/caminho/com/headless-shell
MSG
    exit 1 ;;
esac

say() { printf '  %s\n' "$*"; }

json=$(curl -fsSL "$META")
version=$(printf '%s' "$json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["channels"]["Stable"]["version"])')
url_for() {
  printf '%s' "$json" | python3 -c '
import json,sys
d=json.load(sys.stdin)["channels"]["Stable"]["downloads"][sys.argv[1]]
print(next(x["url"] for x in d if x["platform"]==sys.argv[2]))' "$1" "$PLAT"
}

echo "Chrome for Testing $version ($PLAT) -> $DST"
mkdir -p "$DST"
# On the same volume as the destination, so the final move is atomic.
tmp=$(mktemp -d "$DST/.install.XXXXXX"); trap 'rm -rf "$tmp"' EXIT

install_one() { # <download-key> <dest-subdir> <probe-relative-path>
  local key="$1" sub="$2-$version" probe="$3"
  if [ -e "$DST/$sub/$probe" ] && [ "$FORCE" -eq 0 ]; then
    say "$sub already installed (--force to replace)"
    return
  fi
  say "downloading ${key} ..."
  curl -fsSL -o "$tmp/$sub.zip" "$(url_for "$key")"
  say "extracting ..."
  # ditto, not unzip: it is the only copy that keeps an .app bundle's signature.
  ditto -x -k "$tmp/$sub.zip" "$tmp/$sub-raw"
  local got="$tmp/$sub-raw/$(ls "$tmp/$sub-raw" | head -1)"
  [ -e "$got/$probe" ] || { echo "install failed: $probe missing in the ${key} archive" >&2; exit 1; }
  rm -rf "$DST/$sub"
  mv "$got" "$DST/$sub"
  say "$sub ok ($(du -sh "$DST/$sub" | cut -f1))"
}

install_one chrome-headless-shell headless-shell chrome-headless-shell
if [ "$SHELL_ONLY" -eq 0 ]; then
  install_one chrome chromium "Google Chrome for Testing.app"
else
  say "skipping full chromium (--shell-only): browsin login falls back to an installed Google Chrome or"
  say "Chromium (its own profile), and is unavailable without one; browsin doctor shows which"
fi

printf '%s\n' "$version" > "$DST/VERSION"

# Compatibility shim (optional): a project that uses Playwright *as a library*
# resolves its
# browser by Playwright's own directory layout and pinned revision. Pointing
# PLAYWRIGHT_BROWSERS_PATH here lets it drive the browsers browsin already owns,
# instead of downloading a second ~1 GB copy. Revisions are just directory names
# to Playwright, so one symlink per name it might ask for is enough.
COMPAT="$DST/playwright-compat"
if [ "$SHELL_ONLY" -eq 0 ]; then
  say "playwright-compat shim ..."
  rm -rf "$COMPAT"
  for rev in 1228 1234 1240; do
    mkdir -p "$COMPAT/chromium_headless_shell-$rev" "$COMPAT/chromium-$rev"
    ln -sfn "$DST/headless-shell-$version" "$COMPAT/chromium_headless_shell-$rev/chrome-headless-shell-$PLAT"
    ln -sfn "$DST/chromium-$version" "$COMPAT/chromium-$rev/chrome-$PLAT"
  done
  say "  export PLAYWRIGHT_BROWSERS_PATH=$COMPAT"
fi

if [ "$PRUNE" -eq 1 ]; then
  running=$(ps -axo args=)
  for old in "$DST"/headless-shell "$DST"/headless-shell-* "$DST"/chromium "$DST"/chromium-*; do
    [ -d "$old" ] || continue
    case "$old" in *-"$version") continue ;; esac
    if printf '%s' "$running" | grep -qF "$old/"; then say "kept $(basename "$old"): a browser is running from it"
    else rm -rf "$old"; say "pruned $(basename "$old")"; fi
  done
fi

echo
"$DST/headless-shell-$version/chrome-headless-shell" --version
echo "Done. browsin will find these automatically."
