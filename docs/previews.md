# Workspaces, Caddy Routing & LAN Previews

`devhq` isolates every parallel branch in its own git worktree with non-overlapping allocated ports (`30000..30999`), optional local HTTPS (HyperText Transfer Protocol Secure) hostnames via Caddy, and optional Local Area Network (LAN) previews for testing from a laptop or phone on your private network.

## 1. Local `*.dev.localhost` Routing (Caddy)

When a service in `devhq.yaml` sets `addressable: true`, `devhq` allocates a dedicated port per workspace and renders a reverse-proxy entry in `~/.devhq/Caddyfile`:

```
https://<service>.<workspace-slug>.dev.localhost  →  127.0.0.1:<allocated-port>
```

Because `*.localhost` resolves to loopback automatically in modern browsers and operating systems (RFC 6761), zero `/etc/hosts` edits are required:

```bash
devhq daemon start    # start Caddy with ~/.devhq/Caddyfile
devhq svc start       # boot services and reload routes
devhq svc urls        # print local HTTPS URLs for this workspace
```

Caddy is completely optional: `devhq svc urls` prints both the HTTPS Caddy hostname and the direct upstream address (`127.0.0.1:<allocated-port>`). Without Caddy running, open `http://127.0.0.1:<allocated-port>` directly in your browser (the Ticket page `/t/:slug` automatically links to the direct `http://127.0.0.1:<allocated-port>` URL when Caddy is not running, whereas `devhq svc open` opens the Caddy HTTPS URL).

## 2. Optional LAN Previews

LAN previews expose each ticket's running services exclusively on your machine's private RFC 1918 LAN IPv4 address (never on public interfaces). Because enabling previews puts dev services on your local network, `previews: true` can **only** be enabled by editing `~/.devhq/config.yaml` directly on disk.

### Mode A: Zero-Config `sslip.io` (Plain HTTP on Port `8580`)

Add to `~/.devhq/config.yaml`:

```yaml
previews: true
# Optional: override default port 8580
# preview_port: 8580
```

Then reload Caddy:

```bash
devhq daemon reload
devhq doctor
```

Services become reachable on your private LAN at:

```
http://<ticket>--<service>.192-168-0-10.sslip.io:8580
```

### Mode B: Wildcard HTTPS with Cloudflare DNS (Domain Name System) Challenge

If you own a domain and want trusted HTTPS certificates (no port number, real Let's Encrypt wildcard Transport Layer Security (TLS) without exposing any port to the internet):

1. Create a DNS `A` record at Cloudflare pointing `*.dev.example.com` to your machine's private LAN IP address (for example `192.168.0.10`), **DNS only (not proxied)**.
2. Create a scoped Cloudflare API (Application Programming Interface) token with `Zone → DNS → Edit` on that zone.
3. Save the token to `~/.devhq/caddy.env` (see [examples/caddy.env.example](examples/caddy.env.example)) and lock permissions:
   ```bash
   chmod 600 ~/.devhq/caddy.env
   ```
4. Install Caddy with the Cloudflare DNS module (`caddy add-package github.com/caddy-dns/cloudflare`).
5. Enable domain mode in `~/.devhq/config.yaml`:
   ```yaml
   previews: true
   preview_domain: dev.example.com
   ```
6. Restart Caddy and verify with `devhq doctor`:
   ```bash
   devhq daemon stop && devhq daemon start
   devhq doctor
   ```

### Rewriting Frontend API URLs (`browser_env`)

If a frontend service talks to an API service via an environment variable (such as `VITE_API_URL=http://127.0.0.1:{{api.port}}`), list that key under `browser_env` in `devhq.yaml`:

```yaml
services:
  web:
    path: ./web
    port: 3000
    addressable: true
    browser_env:
      - VITE_API_URL
    env:
      VITE_API_URL: "http://127.0.0.1:{{api.port}}"
```

When LAN previews are enabled, `devhq` rewrites loopback origins inside `browser_env` keys to the API's preview origin so a phone or laptop browser calls the preview API instead of its own `127.0.0.1`. Server-to-server variables stay untouched.

## 3. Accessing the Web Deck from Another LAN Device

By default, `devhq serve` binds `127.0.0.1:8558`. To open the Deck from a laptop or phone on your trusted home network or Virtual Private Network (VPN):

1. Set `serve_host: "0.0.0.0"` in `~/.devhq/config.yaml` and restart `devhq serve`.
2. (Recommended on shared LANs) Enable `require_pairing: true` in `~/.devhq/config.yaml`, restart `devhq serve`, and pair each device via QR code:
   ```bash
   devhq pair --name "laptop"
   devhq pair --list
   devhq pair --revoke <id>
   ```
