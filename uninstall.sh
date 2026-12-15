#!/usr/bin/env bash
# devhq uninstaller — undoes what install.sh did.
#
# Run from the repo root:
#   ./uninstall.sh           # interactive — leaves ~/.devhq/ data alone
#   ./uninstall.sh --yes     # accept all prompts
#   ./uninstall.sh --purge   # also delete ~/.devhq/ (db, registry, caddyfile)
#   ./uninstall.sh --help    # print this header

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_SRC="$REPO_ROOT/bin/devhq"
BIN_DEST="$HOME/.local/bin/devhq"
DATA_DIR="$HOME/.devhq"
MARKER_BEGIN="# >>> devhq managed >>>"
MARKER_END="# <<< devhq managed <<<"

YES=0
PURGE=0
for arg in "$@"; do
  case "$arg" in
    -y|--yes) YES=1 ;;
    --purge)  PURGE=1 ;;
    -h|--help) sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }

confirm() {
  [ "$YES" -eq 1 ] && return 0
  printf '  %s [y/N] ' "$1"
  read -r ans
  case "$ans" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

# ── 0. Stop & remove devhq.service if it points at this repo ───────────────────
UNIT_FILE="$HOME/.config/systemd/user/devhq.service"
if [ -f "$UNIT_FILE" ] && grep -qxF "ExecStart=\"$BIN_SRC\" serve" "$UNIT_FILE"; then
  if confirm "Stop and remove the devhq background service ($UNIT_FILE)?"; then
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now devhq.service 2>/dev/null || true
    fi
    rm -f "$UNIT_FILE"
    command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload 2>/dev/null || true
    ok "removed $UNIT_FILE"
  else
    warn "leaving $UNIT_FILE in place"
  fi
fi

# ── 1. Remove the symlink (only if it points at this repo) ─────────────────────
KEPT_OTHER_BIN=0
if [ -L "$BIN_DEST" ]; then
  target="$(readlink "$BIN_DEST")"
  if [ "$target" = "$BIN_SRC" ]; then
    rm -f "$BIN_DEST"
    ok "removed symlink $BIN_DEST"
  else
    KEPT_OTHER_BIN=1
    warn "leaving $BIN_DEST alone (points at $target, not this repo)"
  fi
elif [ -e "$BIN_DEST" ]; then
  KEPT_OTHER_BIN=1
  warn "leaving $BIN_DEST alone (not a symlink we created)"
fi

# ── 2. Strip the managed block from rc files (portable Linux + macOS BSD) ──────
strip_rc_block() {
  local rc="$1"
  [ -f "$rc" ] || return 0
  grep -qF "$MARKER_BEGIN" "$rc" || return 0
  local tmp; tmp="$(mktemp)"
  awk -v b="$MARKER_BEGIN" -v e="$MARKER_END" '
    $0 == b { in_block=1; next }
    in_block && $0 == e { in_block=0; next }
    in_block { next }
    { lines[++n] = $0 }
    END {
      while (n > 0 && lines[n] == "") n--
      for (i = 1; i <= n; i++) print lines[i]
    }
  ' "$rc" > "$tmp"
  # Overwrite through the target path instead of `mv` so dotfile symlinks
  # (e.g. ~/.zshrc -> ~/dotfiles/zshrc) remain symlinks and keep permissions.
  cat "$tmp" > "$rc"
  rm -f "$tmp"
  ok "stripped devhq block from ${rc/#$HOME/~}"
}

if [ "$KEPT_OTHER_BIN" -eq 1 ]; then
  warn "leaving shell integration in place (another devhq install owns $BIN_DEST)"
else
  strip_rc_block "$HOME/.zshrc"
  strip_rc_block "$HOME/.bashrc"
  strip_rc_block "$HOME/.bash_profile"
fi

# ── 3. Optionally purge user data ──────────────────────────────────────────────
if [ "$PURGE" -eq 1 ]; then
  if [ -d "$DATA_DIR" ]; then
    if confirm "Delete $DATA_DIR (registry, sqlite db, caddyfile, logs)? This cannot be undone."; then
      rm -rf "$DATA_DIR"
      ok "deleted $DATA_DIR"
    else
      warn "skipped $DATA_DIR"
    fi
  fi
else
  if [ -d "$DATA_DIR" ]; then
    warn "left $DATA_DIR in place (pass --purge to delete)"
  fi
fi

echo
ok "devhq uninstalled. Reload your shell to drop the wrapper: exec \$SHELL"
echo "(The repo at $REPO_ROOT was not touched. Delete it manually if desired.)"
