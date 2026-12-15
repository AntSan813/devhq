# Security Policy

`devhq` runs a local web server, launches coding agents in isolated git worktrees, attaches a Chrome Manifest Version 3 (MV3) extension over WebSocket/HTTP (HyperText Transfer Protocol), and optionally serves Local Area Network (LAN) previews via Caddy. This document explains its threat model, security boundaries, and how to report vulnerabilities.

## Threat Model & Security Boundaries

### 1. Loopback-First Server & Network Access (`devhq serve`)
- By default, `devhq serve` binds exclusively to `127.0.0.1:8558` (loopback only).
- Persistent network binding (`serve_host: "0.0.0.0"` or a private LAN IP address) in `~/.devhq/config.yaml` is **file-only** — it cannot be changed from the web UI (User Interface). Passing `--host <addr>` on the CLI (Command Line Interface) (`devhq serve --host ...` or `devhq ui --host ...`) explicitly overrides the configured bind address for that process.
- `devhq` is designed for **localhost and trusted private LANs / Virtual Private Networks (VPNs)** (such as Tailscale or WireGuard). **Do not expose port `8558` directly to the public internet.**
- For shared networks, enable `require_pairing: true` in `~/.devhq/config.yaml` (file-only) so mutating requests and terminal WebSockets from non-loopback devices require a QR-paired device cookie (`devhq pair`). Revoking a paired device (`devhq pair --revoke <id>` or from Settings) immediately invalidates its cookie and disconnects any open terminal WebSocket for that device.

### 2. Cross-Site Request Forgery (CSRF), Host & Content Security Policy (CSP) Guards
- `src/server/guard.ts` enforces strict `Host` header validation (stopping DNS rebinding) and `Origin` header validation on every mutating HTTP request and every WebSocket upgrade (requiring an exact scheme, host, and port match on terminal upgrades) before any route executes.
- Every web Deck page ships with a strict CSP (`default-src 'self'`, zero external script/font/image fetches).
- Destructive UI actions (`Stop`, `Remove`, `Revoke`) require signed, 10-second double-press confirmation tokens (`src/web/sign.ts`).

### 3. Chrome Extension Authentication & Origin Pinning
- The extension authenticates to `/chrome/*` using a 256-bit bearer token stored at `~/.devhq/chrome-token` with mode `0600` (user read/write only). Rotate it anytime via `devhq chrome token --rotate`.
- HTTP endpoints (`/chrome/status`, `/chrome/rpc`, `/chrome/file`, `/chrome/file/raw`) accept the token **only** via the `Authorization: Bearer ...` header (never query strings). WebSocket endpoints (`/chrome/ws`, `/chrome/terminal/*`) authenticate inside the initial `hello` / `hold` JSON frame after upgrade so the token never travels in URLs or server logs.
- Chrome HTTP and WebSocket bridge routes pin the extension's expected `chrome-extension://<id>` origin (`~/.devhq/chrome-origin`), rejecting regular web pages and unrelated extensions.
- **Note on `extension/manifest.json` `"key"` field:** `extension/manifest.json` contains a Base64-encoded DER SubjectPublicKeyInfo **RSA public key** (`MIIBIjAN...`). This is **not a private key or secret** — Chrome MV3 uses a public key in unpacked extensions to derive a deterministic extension ID across macOS, Linux, and Windows so origin pinning and local storage persist across rebuilds.

### 4. Chrome DevTools Protocol (CDP) Browser Driving (`chrome.debugger`)
- Agents can inspect and drive browser tabs via `devhq mcp` / `devhq chrome` only through the extension's CDP driver (`extension/src/cdp-driver.ts`).
- **Actual tab boundary (`extension/src/agent-access.ts`, `src/core/chrome-actions.ts`):**
  - **Local by default:** `localhost`, loopback IPs (`127.0.0.1`, `[::1]`), `*.localhost`, private RFC 1918 / IPv6 ULA LAN IPs, and `.local` hostnames are treated as local and can be attached directly. Because this includes private-LAN admin panels (such as routers, NAS dashboards, or local hypervisors), click **Stop** on any sensitive local tab to block agent access on that tab, or avoid keeping sensitive LAN admin tabs open while running browser-driving agents.
  - **External sites require per-tab opt-in:** Non-local `http(s)` websites — **including** external domains listed in `preview_domains` (which allow Canvas binding and visual annotation, *not* automatic CDP driving) — are off by default and require explicit per-tab user opt-in in the Side Panel. Grants live in `chrome.storage.session` only and are revoked on cross-origin navigation, tab close, browser restart, or **Stop**.
  - **Hard-blocked pages:** Browser internal pages (`chrome://`, `chrome-extension://`, `edge://`, `about:`, `file://`) and the Chrome Web Store can never be attached.
- **Hard refusals:** Both `browser_type` and `browser_press` refuse entering input into payment/credit-card fields, and captured network diagnostics redact secret URL (Uniform Resource Locator) query parameters.
- **Instant kill switch:** While an agent drives a tab, a glowing visual cursor and Stop pill are shown; pressing **`Esc`** or clicking **Stop** detaches `chrome.debugger` immediately.

### 5. Read-Only File Preview Confinement (`/chrome/file`)
- The Side Panel file drawer serves read-only previews **only** inside explicitly allowed roots: registered project repos, local workspaces, active local session folders, the Canvas feedback directory, and optional `preview_roots` configured manually in `~/.devhq/config.yaml` (empty by default).
- Every root (including configured `preview_roots`) is canonicalized via `realpath` and checked against canonical `$HOME`, rejecting roots that resolve to `$HOME` or any ancestor (`~`, `/home`, `/`, or symlink escapes such as `~/link -> /`).
- Target paths are verified both lexically and after symlink resolution, re-verified on open (`openFenced`), and secret filenames/paths (`.env`, `.env.*` except `.env.example`/`.sample`/`.template`, `chrome-token`, `*.pem`, `*.key`, `id_rsa`/`id_ed25519`, `credentials.json`, `.ssh/`, `.aws/`, `.gnupg/`, `.kube/`, `.git/config`) are unconditionally refused with HTTP `403`.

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
