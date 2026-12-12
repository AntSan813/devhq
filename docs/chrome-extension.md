# Chrome Canvas Extension

The `devhq` Canvas extension (`extension/`) is a Manifest Version 3 (MV3) Chrome extension that bridges your running local or Local Area Network (LAN) web apps directly to `devhq serve`, your SQLite task ledger, and your live coding agents.

![Chrome Canvas and CDP security flow](assets/chrome-bridge-flow.svg)

## Installing the Extension

### Option A: One-Click Package from the Control Room (Recommended)

1. Start the Control Room: `devhq serve`
2. Open `http://127.0.0.1:8558/settings/chrome`
3. Click **Download Extension ZIP**, unzip it into a stable folder (for example `~/devhq-extension`), and copy the displayed **Host** and **Token**
4. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select that folder
5. Open the **devhq** Side Panel (`Alt+Shift+D`), open **Settings**, paste your Host (`127.0.0.1` or your private LAN IP address) and Token, and click **Save & Connect**

### Option B: Build from Source

```bash
bun run ext:build
# Load extension/dist/ via chrome://extensions -> Load unpacked
devhq chrome token
```

### Why `extension/manifest.json` Contains a `"key"` Field

`extension/manifest.json` includes a Base64-encoded DER SubjectPublicKeyInfo **RSA public key** (`MIIBIjAN...`). **This is a public key, not a secret or private key.** Chrome uses it so unpacked installs on macOS, Linux, and Windows all receive the same deterministic extension ID (`chrome-extension://<id>`). That deterministic ID lets `devhq serve` pin the extension's origin and preserves your saved host/token settings across rebuilds.

## Core Features

### 1. Live DOM (Document Object Model) Visual Pinning & Region Dragging
- Press `Alt+Shift+P` (or click **Pin** in the Side Panel) on any running local, `*.dev.localhost`, LAN, or configured preview-domain app.
- Click an element or drag a bounding region inside the isolated closed Shadow DOM overlay.
- The extension captures a cropped `OffscreenCanvas` thumbnail plus a numbered viewport screenshot, attaches passive console/network errors from the tab, and files a **Task** (`source = 'human'`) directly under the workspace's Ticket.
- If the bound agent is currently blocked waiting for input, the note queues safely instead of colliding with the prompt.

### 2. Automatic URL → Workspace → Ticket → Agent Binding
- Visiting a workspace URL automatically resolves the matching Workspace, Ticket, and running Agent session in the background service worker.
- Clicking **Open workspace in Chrome** on `/t/:slug` opens or focuses the app tab and pulls up the Side Panel bound directly to that workspace.

### 3. Side Panel Workspace (`Alt+Shift+D`)
- **Tasks tab:** Human visual pins and screenshots appear first, followed by the agent's collapsible dev-loop plan. Reply inline, resolve pins, or switch between current-tab and all-tickets scope.
- **Terminal tab:** Embedded `xterm.js` terminal with selectable color themes, zoom, drag/paste image path upload, and a clickable **File Drawer** (`GET /chrome/file`) that previews referenced source files inside allowed workspace roots.
- **Sea tab:** Compact live fleet overview showing active agents, project cards, and one-click tab focusing/grouping.
- **Blocked Prompt Banner:** Approve or respond to a blocked agent without leaving your browser tab.
- **Toolbar Badge & Alerts:** Shows waiting count on the extension icon with opt-in desktop notifications.

### 4. Chrome DevTools Protocol (CDP) Agent Browser Driving
Agents with `devhq mcp` or `devhq chrome` can inspect and interact with tabs through `chrome.debugger` (`extension/src/cdp-driver.ts`):

- **Accessibility-first refs:** `browser_snapshot` reads `Accessibility.getFullAXTree` and assigns deterministic element refs (`e1..eN`) for `browser_click`, `browser_type`, `browser_hover`, `browser_scroll`, and `browser_press`.
- **Trusted input events:** Dispatches real CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` events so modern React/Vue/Svelte inputs respond reliably.
- **Passive diagnostics:** Captures console errors/warnings and failed network requests from `document_start` with secret query parameters redacted (`browser_console`, `browser_network`).
- **Safety guardrails:**
  - External non-local tabs require explicit per-tab user opt-in before `chrome.debugger` attaches.
  - Refuses typing into credit-card / payment fields.
  - Displays a glowing visual cursor and status banner while active; pressing `Esc` or clicking **Stop** detaches immediately.

## Configuring Extra Preview Roots & External Domains

Both settings are **file-only** in `~/.devhq/config.yaml` (never modifiable from browser requests):

```yaml
# Allow binding/annotating external staging or preview subdomains
preview_domains:
  - dev.example.com

# Optional extra directories readable in the Side Panel File Drawer
preview_roots:
  - ~/notes
```

See [SECURITY.md](../SECURITY.md) for the complete authentication and file-confinement details.
