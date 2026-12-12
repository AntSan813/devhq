# Security Policy

`devhq` runs a local web server, launches coding agents in isolated git worktrees, attaches a Chrome Manifest Version 3 (MV3) extension over WebSocket/HTTP (HyperText Transfer Protocol), and optionally serves Local Area Network (LAN) previews via Caddy. This document explains its threat model, security boundaries, and how to report vulnerabilities.

## Threat Model & Security Boundaries

### 1. Loopback-First Server & Network Access (`devhq serve`)
- By default, `devhq serve` binds exclusively to `127.0.0.1:8558` (loopback only).
- Setting `serve_host: "0.0.0.0"` (or a private LAN IP address) in `~/.devhq/config.yaml` is intentionally **file-only** — it cannot be changed from the web UI (User Interface) or CLI (Command Line Interface).
- `devhq` is designed for **localhost and trusted private LANs / Virtual Private Networks (VPNs)** (such as Tailscale or WireGuard). **Do not expose port `8558` directly to the public internet.**
- For shared networks, enable `require_pairing: true` in `~/.devhq/config.yaml` (file-only) so mutating requests from non-loopback devices require a QR-paired device cookie (`devhq pair`).

### 2. Cross-Site Request Forgery (CSRF), Host & Content Security Policy (CSP) Guards
- `src/server/guard.ts` enforces strict `Host` header validation and `Origin` / `Sec-Fetch-Site` checks on every mutating route before any handler executes.
- Every Control Room page ships with a strict CSP (`default-src 'self'`, zero external script/font/image fetches).
- Destructive UI actions (`Stop`, `Remove`, `Revoke`) require signed, 10-second double-press confirmation tokens (`src/web/sign.ts`).

### 3. Chrome Extension Authentication & Origin Pinning
- The extension authenticates to `/chrome/*` using a 256-bit bearer token stored at `~/.devhq/chrome-token` with mode `0600` (user read/write only). Rotate it anytime via `devhq chrome token --rotate`.
- The token is accepted only via the `Authorization: Bearer ...` header (never query strings on file endpoints) and Chrome HTTP/WebSocket bridge routes pin the extension's expected `chrome-extension://<id>` origin.
- **Note on `extension/manifest.json` `"key"` field:** `extension/manifest.json` contains a Base64-encoded DER SubjectPublicKeyInfo **RSA public key** (`MIIBIjAN...`). This is **not a private key or secret** — Chrome MV3 uses a public key in unpacked extensions to derive a deterministic extension ID across macOS, Linux, and Windows so origin pinning and local storage persist across rebuilds.

### 4. Chrome DevTools Protocol (CDP) Browser Driving (`chrome.debugger`)
- Agents can inspect and drive browser tabs via `devhq mcp` / `devhq chrome` only through the extension's CDP driver (`extension/src/cdp-driver.ts`).
- **Least privilege:** Localhost and configured workspace preview domains can be attached directly; external websites require explicit per-tab user opt-in.
- **Hard refusals:** The driver refuses typing into payment/card fields and redacts secret URL (Uniform Resource Locator) parameters in captured network diagnostics.
- **Instant kill switch:** While an agent drives a tab, a glowing visual cursor/banner is shown; pressing `Esc` or clicking **Stop** detaches `chrome.debugger` immediately.

### 5. Read-Only File Preview Confinement (`/chrome/file`)
- The Side Panel file drawer serves read-only previews **only** inside explicitly allowed roots: registered project repos, local workspaces, active local session folders, the Canvas feedback directory, and optional `preview_roots` configured manually in `~/.devhq/config.yaml` (empty by default).
- Paths at or above `$HOME` (`~`, `/home`, `/`) are always rejected, symlinks are resolved and re-verified on open (`openFenced`), and secret filenames/paths (`.env`, `.env.*` except `.env.example`/`.sample`/`.template`, `chrome-token`, `*.pem`, `*.key`, `id_rsa`/`id_ed25519`, `credentials.json`, `.ssh/`, `.aws/`, `.gnupg/`, `.kube/`, `.git/config`) are unconditionally refused with HTTP `403`.

### 6. Git Hooks & Secret Scanning
- Workspaces install chained git hooks (`src/core/githooks.ts`) without clobbering existing repo hooks (such as Husky or git-lfs):
  - `pre-commit`: runs TruffleHog when installed to block accidental credential commits.
  - `commit-msg`: appends an agent `Co-Authored-By` trailer for agent commits.

### 7. LAN Previews & Cloudflare Credentials
- Optional LAN previews (`previews: true` in `~/.devhq/config.yaml`, file-only) bind Caddy exclusively to this machine's private RFC 1918 LAN IPv4 address.
- In domain mode (`preview_domain`), the Cloudflare API (Application Programming Interface) token is read only from `~/.devhq/caddy.env` (must be `chmod 600`) and is never interpolated into the generated Caddyfile.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report security issues privately using [GitHub Security Advisories](https://github.com/AntSan813/devhq/security/advisories/new) on this repository. Include:
- Affected component (server, CLI, Chrome extension, git hooks, or Caddy config)
- Steps to reproduce or proof of concept
- Potential impact and any suggested remediation

You can expect an initial acknowledgement within 72 hours.
