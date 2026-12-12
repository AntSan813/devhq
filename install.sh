#!/usr/bin/env bash
# devhq installer — symlinks the binary, verifies Bun >= 1.4.3, optionally
# installs Caddy, builds the Chrome extension, and wires up the shell wrapper
# so `devhq workspace cd <branch>` changes directory in your current shell.
#
# Run from the repo root:
#   ./install.sh           # interactive
#   ./install.sh --yes     # accept all prompts
#   ./install.sh --help    # print this header

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_SRC="$REPO_ROOT/bin/devhq"
BIN_DEST_DIR="$HOME/.local/bin"
BIN_DEST="$BIN_DEST_DIR/devhq"
MARKER_BEGIN="# >>> devhq managed >>>"
MARKER_END="# <<< devhq managed <<<"
MIN_BUN_VERSION="1.4.3"

YES=0
for arg in "$@"; do
  case "$arg" in
    -y|--yes) YES=1 ;;
    -h|--help) sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

# ── helpers ────────────────────────────────────────────────────────────────────
say()  { printf '\033[1m▸\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

confirm() {
  [ "$YES" -eq 1 ] && return 0
  printf '  %s [y/N] ' "$1"
  read -r ans
  case "$ans" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

has() { command -v "$1" >/dev/null 2>&1; }

version_gte() {
  local current="$1" required="$2"
  local c1 c2 c3 r1 r2 r3
  IFS=. read -r c1 c2 c3 <<< "${current%%-*}"
  IFS=. read -r r1 r2 r3 <<< "$required"
  c1="${c1:-0}"; c2="${c2:-0}"; c3="${c3:-0}"
  r1="${r1:-0}"; r2="${r2:-0}"; r3="${r3:-0}"
  if [ "$c1" -gt "$r1" ]; then return 0; fi
  if [ "$c1" -lt "$r1" ]; then return 1; fi
  if [ "$c2" -gt "$r2" ]; then return 0; fi
  if [ "$c2" -lt "$r2" ]; then return 1; fi
  [ "$c3" -ge "$r3" ]
}

# ── sanity ─────────────────────────────────────────────────────────────────────
[ -f "$BIN_SRC" ] || die "Cannot find $BIN_SRC. Run this script from the devhq repo root."
[ -x "$BIN_SRC" ] || chmod +x "$BIN_SRC"

OS="$(uname -s)"
case "$OS" in Linux|Darwin) ;; *) die "Unsupported OS: $OS" ;; esac

# ── 1. Bun (>= 1.4.3) ──────────────────────────────────────────────────────────
if has bun; then
  BUN_VER="$(bun --version)"
  if version_gte "$BUN_VER" "$MIN_BUN_VERSION"; then
    ok "bun present ($BUN_VER)"
  else
    warn "bun $BUN_VER is older than required $MIN_BUN_VERSION (older versions can stall subprocess calls)"
    if confirm "Upgrade bun via 'bun upgrade'?"; then
      bun upgrade
      BUN_VER="$(bun --version)"
      version_gte "$BUN_VER" "$MIN_BUN_VERSION" || die "bun is still $BUN_VER (< $MIN_BUN_VERSION). Upgrade manually and re-run."
      ok "bun upgraded ($BUN_VER)"
    else
      die "bun >= $MIN_BUN_VERSION is required (found $BUN_VER). Run 'bun upgrade' and re-run."
    fi
  fi
else
  say "bun not found"
  if confirm "Install bun via the official installer (curl https://bun.sh/install | bash)?"; then
    curl -fsSL https://bun.sh/install | bash
    export PATH="$HOME/.bun/bin:$PATH"
    has bun || die "bun install ran but 'bun' is still not on PATH. Open a new shell and re-run."
    BUN_VER="$(bun --version)"
    version_gte "$BUN_VER" "$MIN_BUN_VERSION" || die "Installed bun $BUN_VER is below $MIN_BUN_VERSION."
    ok "bun installed ($BUN_VER)"
  else
    die "bun >= $MIN_BUN_VERSION is required. Install it from https://bun.sh and re-run."
  fi
fi

# ── 2. Caddy (optional) ────────────────────────────────────────────────────────
if has caddy; then
  ok "caddy present ($(caddy version | awk '{print $1}'))"
else
  say "caddy not found (optional — used for *.dev.localhost HTTPS & LAN previews)"
  if [ "$OS" = "Darwin" ]; then
    if has brew; then
      if confirm "Install optional caddy via 'brew install caddy'?"; then
        brew install caddy || warn "caddy install failed; continuing without Caddy."
      else
        warn "Skipping Caddy. Install later with 'brew install caddy' to enable *.dev.localhost routes."
      fi
    else
      warn "Homebrew not found; continuing without optional Caddy (https://caddyserver.com/docs/install)."
    fi
  else
    if has apt-get; then
      if confirm "Install optional caddy via the official Cloudsmith apt repo (uses sudo)?"; then
        if sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl \
          && curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
            | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg \
          && curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
            | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null \
          && sudo apt-get update \
          && sudo apt-get install -y caddy; then
          ok "caddy installed ($(caddy version | awk '{print $1}'))"
        else
          warn "caddy install did not complete; continuing without Caddy."
        fi
      else
        warn "Skipping Caddy. Install later from https://caddyserver.com/docs/install to enable *.dev.localhost routes."
      fi
    else
      warn "Skipping Caddy auto-install (no apt-get). Install Caddy manually from https://caddyserver.com/docs/install if you want *.dev.localhost routes."
    fi
  fi
fi

# ── 3. Symlink the binary into ~/.local/bin ────────────────────────────────────
mkdir -p "$BIN_DEST_DIR"
if [ -L "$BIN_DEST" ] && [ "$(readlink "$BIN_DEST")" = "$BIN_SRC" ]; then
  ok "symlink already in place: $BIN_DEST → $BIN_SRC"
elif [ -e "$BIN_DEST" ]; then
  warn "$BIN_DEST exists and is not the expected symlink"
  if confirm "Replace it with a symlink to $BIN_SRC?"; then
    ln -sf "$BIN_SRC" "$BIN_DEST"
    ok "symlinked $BIN_DEST → $BIN_SRC"
  else
    die "Refusing to clobber $BIN_DEST."
  fi
else
  ln -s "$BIN_SRC" "$BIN_DEST"
  ok "symlinked $BIN_DEST → $BIN_SRC"
fi

# ── 4. Wire the shell wrapper into rc files ────────────────────────────────────
write_rc_block() {
  local rc="$1" shell="$2" create_if_missing="${3:-0}"
  if [ ! -f "$rc" ]; then
    if [ "$create_if_missing" -eq 1 ]; then
      touch "$rc"
    else
      return 0
    fi
  fi
  if grep -qF "$MARKER_BEGIN" "$rc"; then
    ok "${rc/#$HOME/~} already has devhq block"
    return 0
  fi
  if ! confirm "Append devhq shell wrapper to ${rc/#$HOME/~}?"; then
    warn "Skipping ${rc/#$HOME/~}. To activate manually, add: eval \"\$(devhq completion $shell)\""
    return 0
  fi
  {
    printf '\n%s\n' "$MARKER_BEGIN"
    printf '# Ensures ~/.local/bin is on PATH and loads the devhq cd wrapper.\n'
    printf '# Edit at your own risk — `./uninstall.sh` keys off these markers.\n'
    printf 'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac\n'
    printf 'eval "$(devhq completion %s)"\n' "$shell"
    printf '%s\n' "$MARKER_END"
  } >> "$rc"
  ok "appended devhq block to ${rc/#$HOME/~}"
}

CURRENT_SHELL="$(basename "${SHELL:-}")"
if [ "$OS" = "Darwin" ] && [ "$CURRENT_SHELL" = "zsh" ]; then
  write_rc_block "$HOME/.zshrc" zsh 1
else
  write_rc_block "$HOME/.zshrc" zsh 0
fi
write_rc_block "$HOME/.bashrc" bash 0
if [ "$OS" = "Darwin" ]; then
  write_rc_block "$HOME/.bash_profile" bash 0
fi

# ── 5. Install dependencies & build Chrome extension ───────────────────────────
say "installing dependencies"
(cd "$REPO_ROOT" && bun install --silent)
ok "dependencies installed"

if [ -f "$REPO_ROOT/extension/build.ts" ]; then
  say "building Chrome Canvas extension"
  (cd "$REPO_ROOT" && bun extension/build.ts >/dev/null)
  ok "built Chrome extension -> $REPO_ROOT/extension/dist"
fi

# ── 6. Enable automatic background service (systemd user unit on Linux) ────────
if [ "$OS" = "Linux" ] && has systemctl && systemctl --user show-environment >/dev/null 2>&1; then
  if [ -n "${DEVHQ_HOME:-}" ] && [ "$DEVHQ_HOME" != "$HOME" ]; then
    warn "DEVHQ_HOME ($DEVHQ_HOME) differs from HOME ($HOME); skipping systemd user service setup so the real user service is not touched."
  else
    UNIT_FILE="$HOME/.config/systemd/user/devhq.service"
    LOADED_UNIT="$(systemctl --user show -p FragmentPath --value devhq.service 2>/dev/null || true)"
    LOADED_EXEC="$(systemctl --user show -p ExecStart --value devhq.service 2>/dev/null || true)"
    LOADED_DROPINS="$(systemctl --user show -p DropInPaths --value devhq.service 2>/dev/null || true)"
    UNIT_OWNED=1
    OTHER_UNIT_DESC=""
    if [ -f "$UNIT_FILE" ] && ! grep -qxF "ExecStart=\"$BIN_SRC\" serve" "$UNIT_FILE"; then
      UNIT_OWNED=0
      OTHER_UNIT_DESC="$(grep -m1 '^ExecStart=' "$UNIT_FILE" || echo "$UNIT_FILE")"
    elif [ -n "$LOADED_UNIT" ] && [ "$LOADED_UNIT" != "$UNIT_FILE" ]; then
      UNIT_OWNED=0
      OTHER_UNIT_DESC="loaded unit at $LOADED_UNIT"
    elif [ -n "$LOADED_DROPINS" ] || { [ -d "${UNIT_FILE}.d" ] && ls "${UNIT_FILE}.d"/*.conf >/dev/null 2>&1; }; then
      UNIT_OWNED=0
      OTHER_UNIT_DESC="systemd drop-in overrides"
    elif [ -n "$LOADED_EXEC" ]; then
      case "$LOADED_EXEC" in
        *"{ path=$BIN_SRC ; argv[]=$BIN_SRC serve ;"*) ;;
        *) UNIT_OWNED=0; OTHER_UNIT_DESC="running $LOADED_EXEC" ;;
      esac
    fi

    PROCEED_SERVICE=0
    if [ "$UNIT_OWNED" -eq 0 ]; then
      warn "Existing devhq.service points at another checkout or custom drop-in ($OTHER_UNIT_DESC)."
      if [ "$YES" -eq 1 ]; then
        warn "Leaving $UNIT_FILE alone (--yes never repoints a service owned by another checkout or drop-in). Run ./install.sh interactively to replace it."
      elif confirm "Replace existing devhq.service ($OTHER_UNIT_DESC) with $BIN_SRC and restart it?"; then
        PROCEED_SERVICE=1
      else
        warn "Leaving existing devhq.service alone."
      fi
    else
      if confirm "Install and enable the devhq background service (devhq.service on 127.0.0.1:8558)?"; then
        PROCEED_SERVICE=1
      else
        warn "Skipped devhq.service. Enable later with: devhq serve install && systemctl --user enable --now devhq"
      fi
    fi

    if [ "$PROCEED_SERVICE" -eq 1 ]; then
      if "$BIN_SRC" serve install >/dev/null 2>&1; then
        systemctl --user daemon-reload
        RELOADED_EXEC="$(systemctl --user show -p ExecStart --value devhq.service 2>/dev/null || true)"
        RELOADED_DROPINS="$(systemctl --user show -p DropInPaths --value devhq.service 2>/dev/null || true)"
        if [ -n "$RELOADED_DROPINS" ]; then
          warn "Skipped starting devhq.service: systemd drop-in overrides ($RELOADED_DROPINS) remain active after daemon-reload."
        elif [ -n "$RELOADED_EXEC" ] && case "$RELOADED_EXEC" in *"{ path=$BIN_SRC ; argv[]=$BIN_SRC serve ;"*) false ;; *) true ;; esac; then
          warn "Skipped starting devhq.service: reloaded ExecStart ($RELOADED_EXEC) does not match $BIN_SRC serve."
        else
          systemctl --user enable devhq.service >/dev/null 2>&1 || true
          if systemctl --user is-active --quiet devhq.service; then
            systemctl --user restart devhq.service
            ok "updated and restarted devhq.service (enabled at login)"
          else
            systemctl --user start devhq.service
            ok "enabled and started devhq.service (starts automatically at login)"
          fi
          if [ -d /var/lib/systemd/linger ] && [ ! -e "/var/lib/systemd/linger/$(id -un)" ]; then
            warn "linger is off for $(id -un); run 'loginctl enable-linger' to keep devhq.service running after logout"
          fi
        fi
      else
        warn "Skipped devhq.service (if migrations are pending, run 'devhq db backup && devhq db rehearse && devhq db migrate', then 'devhq serve install && systemctl --user enable --now devhq')."
      fi
    fi
  fi
elif [ "$OS" = "Darwin" ]; then
  warn "macOS detected: start the Control Room in a terminal with 'devhq serve' (or run it under launchd)."
fi

# ── done ───────────────────────────────────────────────────────────────────────
echo
ok "devhq installed."
echo
echo "Next steps:"
echo "  1. Reload your shell:   exec \$SHELL"
echo "  2. Verify setup:        devhq doctor"
echo "  3. Start Control Room:  devhq serve"
echo "  4. Bootstrap a repo:    cd <your-project> && devhq init"
