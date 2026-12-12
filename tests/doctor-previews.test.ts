/**
 * devhq doctor's phone previews check (decision #38): the mode, the
 * listener, the LAN address, DNS answering it, the certificate in domain
 * mode, the port; each failure with its fix. And the readers' parsers.
 */
import { describe, expect, test } from "bun:test";
import { NO_PREVIEW, PREVIEW_DOWN, type PreviewSites } from "../src/core/caddy";
import { checkPreviews, fixParts, type CaddyFacts, type DataFacts, type Fact, type Listener, type PreviewFacts } from "../src/core/doctor";
import { parseGetent, probeAnswerOf } from "../src/core/doctor-facts";
import { previewOrigin, previewSetupOf, type PreviewSetup, type PreviewsOn } from "../src/core/previews";

const LAN = "192.168.0.10";
const ok = <T>(value: T): Fact<T> => ({ ok: true, value });
const no = (reason: string): Fact<never> => ({ ok: false, reason });
const base = { previews: true, preview_domain: "", preview_port: null, base_domain: "dev.localhost" };
const SSLIP = previewSetupOf(base, LAN) as PreviewsOn;
const DOMAIN = previewSetupOf({ ...base, preview_domain: "dev.example.com" }, LAN) as PreviewsOn;
const TOKEN = "/h/.devhq/caddy.env";

function facts(setup: PreviewSetup, over: Partial<PreviewFacts> = {}): Fact<PreviewFacts> {
  const host = setup.on ? `devhq-doctor.${setup.domain}` : null;
  return ok({
    setup,
    token: { path: TOKEN, mode: 0o600, problem: null },
    probeHost: host,
    dns: setup.on ? ok([LAN]) : null,
    probe: setup.on ? ok({ status: 404, body: NO_PREVIEW }) : null,
    ...over,
  });
}

function sites(setup: PreviewsOn, held: PreviewSites["held"] = null): PreviewSites {
  return {
    setup,
    served: [{ label: "devhq-12--web", host: `devhq-12--web.${setup.domain}`, url: previewOrigin(setup, `devhq-12--web.${setup.domain}`), port: 30001, workspace: "w1", service: "web", ticket: "devhq-12" }],
    unserved: [{ label: "devhq-12--web", service: "web", workspace: "w0", ticket: "devhq-12", why: "devhq-12 has a newer workspace, whose services have its previews." }],
    held,
  };
}

const data = (previews: PreviewSites | null): Fact<DataFacts> => ok({ projects: [], workspaces: [], devices: [], routes: [], previews, domain: "dev.localhost", caddyfile: "" });

function caddy(over: Partial<CaddyFacts> = {}): Fact<CaddyFacts> {
  return ok({ binary: { path: "/usr/bin/caddy", version: "v2.11.2" }, pid: 4242, caddyfile: { path: "/h/.devhq/Caddyfile", content: ok(null) }, ...over });
}

const listening = (port: number, pid: number, name = "caddy"): Listener => ({ address: "*", port, processes: [{ pid, name, argv: null, cwd: null, env: null }] });

const check = (p: Fact<PreviewFacts>, setup: PreviewSetup, o: { held?: PreviewSites["held"]; caddy?: Fact<CaddyFacts>; listeners?: Fact<Listener[]> } = {}) =>
  checkPreviews(p, data(setup.on ? sites(setup, o.held ?? null) : null), o.caddy ?? caddy(), o.listeners ?? ok([]));

describe("doctor: phone previews", () => {
  test("off is passed, and says how to turn them on", () => {
    const off = previewSetupOf({ ...base, previews: false }, LAN);
    const r = check(facts(off), off);
    expect(r.state).toBe("passed");
    expect(r.detail).toContain("Off. With previews: true in ~/.devhq/config.yaml");
  });

  test("sslip mode serving: the mode, the LAN address, the previews, DNS and the listener, all passed", () => {
    const r = check(facts(SSLIP), SSLIP);
    expect(r.state).toBe("passed");
    expect(r.detail.split("\n")).toEqual([
      "On, without a domain: http://<ticket>--<service>.192-168-0-10.sslip.io:8580, sslip.io names that carry this machine's address.",
      "Served on this machine's address on the home network alone: 192.168.0.10:8580.",
      "1 preview: http://devhq-12--web.192-168-0-10.sslip.io:8580 → :30001.",
      "No preview for devhq-12--web.192-168-0-10.sslip.io (web): devhq-12 has a newer workspace, whose services have its previews.",
      "DNS: devhq-doctor.192-168-0-10.sslip.io resolves to 192.168.0.10 alone.",
      "devhq's Caddy answers for previews on 192.168.0.10:8580.",
    ]);
  });

  test("domain mode serving: the token kept private, and the certificate trusted", () => {
    const r = check(facts(DOMAIN), DOMAIN);
    expect(r.state).toBe("passed");
    expect(r.detail).toContain("On, under your domain: https://<ticket>--<service>.dev.example.com, with a wildcard certificate through Cloudflare's DNS.");
    expect(r.detail).toContain(`The Cloudflare token is in ${TOKEN}, readable by you alone.`);
    expect(r.detail).toContain("devhq's Caddy answers for previews on 192.168.0.10:443, with a certificate this machine trusts.");
  });

  test("a setup that can't serve says why, with its fix", () => {
    const bad = previewSetupOf({ ...base, preview_domain: "nope" }, LAN);
    const r = check(facts(bad), bad);
    expect(r.state).toBe("failed");
    expect(fixParts(r.fix!).run).toBe("devhq daemon reload");
    const noLan = previewSetupOf(base, null);
    expect(check(facts(noLan), noLan).fix).toContain("Connect this machine to the home network (its default route): previews are served on its private address there, and nowhere else.");
    const port = previewSetupOf({ ...base, preview_port: 8558 }, LAN);
    expect(check(facts(port), port).fix).toContain("Set preview_port in ~/.devhq/config.yaml to a free port, or take it out for the default");
  });

  test("domain mode, stock Caddy: exactly what to install, then restart Caddy with the new binary", () => {
    const r = check(facts(DOMAIN), DOMAIN, { held: { cause: "module", why: "this Caddy has no Cloudflare DNS module, which the wildcard certificate needs." } });
    expect(r.state).toBe("failed");
    expect(r.detail).toContain("Not served: this Caddy has no Cloudflare DNS module");
    expect(fixParts(r.fix!).run).toBe("sudo /usr/bin/caddy add-package github.com/caddy-dns/cloudflare\ndevhq daemon stop\ndevhq daemon reload\ndevhq daemon start");
    const none = check(facts(DOMAIN), DOMAIN, { held: { cause: "module", why: "x" }, caddy: caddy({ binary: null, pid: null }) });
    expect(fixParts(none.fix!).run).toBe("sudo apt install caddy\nsudo caddy add-package github.com/caddy-dns/cloudflare\ndevhq daemon reload\ndevhq daemon start");
  });

  test("domain mode: a missing token, one Caddy can't use, or one others can read, is a failure that never shows the token", () => {
    const missing = check(facts(DOMAIN, { token: { path: TOKEN, mode: null, problem: `${TOKEN} doesn't exist` } }), DOMAIN, { held: { cause: "token", why: "x" } });
    expect(missing.state).toBe("failed");
    expect(missing.detail).toContain(`${TOKEN} doesn't exist, so Caddy can't ask Cloudflare for the certificate.`);
    expect(missing.fix).toContain("as the line CLOUDFLARE_API_TOKEN=<the token>, with nothing around the = and no quotes");
    expect(fixParts(missing.fix!).run).toBe(`chmod 600 ${TOKEN}\ndevhq daemon stop\ndevhq daemon start`);
    const unset = check(facts(DOMAIN, { token: { path: TOKEN, mode: 0o600, problem: `${TOKEN} doesn't set CLOUDFLARE_API_TOKEN` } }), DOMAIN);
    expect(unset.detail).toContain("doesn't set CLOUDFLARE_API_TOKEN");
    const open = check(facts(DOMAIN, { token: { path: TOKEN, mode: 0o644, problem: null } }), DOMAIN);
    expect(open.state).toBe("failed");
    expect(fixParts(open.fix!).run).toBe(`chmod 600 ${TOKEN}`);
  });

  test("DNS that doesn't answer the LAN address: the wildcard record with a domain, the resolver without", () => {
    const wrong = check(facts(DOMAIN, { dns: ok(["203.0.113.9"]) }), DOMAIN);
    expect(wrong.state).toBe("failed");
    expect(wrong.detail).toContain("devhq-doctor.dev.example.com resolves to 203.0.113.9 here, not to 192.168.0.10");
    expect(wrong.fix).toContain("*.dev.example.com, type A, content 192.168.0.10, DNS only (not proxied), and no other A or AAAA record for it");
    expect(fixParts(wrong.fix!).run).toBe("getent ahosts devhq-doctor.dev.example.com");
    const dropped = check(facts(SSLIP, { dns: ok([]) }), SSLIP);
    expect(dropped.state).toBe("failed");
    expect(dropped.fix).toContain("DNS rebinding protection");
  });

  test("the listener: Caddy not running, the port someone else's, nothing answering, the wrong server, a certificate not trusted", () => {
    const down = check(facts(SSLIP, { probe: ok({ failed: "Failed to connect to 192.168.0.10 port 8580", tls: false }) }), SSLIP, {
      caddy: caddy({ pid: null }),
      listeners: ok([listening(8580, 999, "nginx")]),
    });
    expect(down.state).toBe("failed");
    expect(down.detail).toContain("devhq's Caddy isn't running, so nothing answers on 192.168.0.10:8580.");
    expect(down.detail).toContain("Port 8580 is held by pid 999 (nginx), and Caddy needs it.");
    expect(fixParts(down.fix!).run).toBe("devhq daemon start");

    const stale = check(facts(SSLIP, { probe: ok({ status: 200, body: "" }) }), SSLIP, { listeners: ok([listening(8580, 4242)]) });
    expect(stale.state).toBe("failed");
    expect(stale.detail).toContain("Something answers on 192.168.0.10:8580 (status 200), but not devhq's previews");
    expect(fixParts(stale.fix!).run).toBe("devhq daemon reload");

    // Another server (one root runs, so ss can't name it) has the previews' port, and devhq's Caddy isn't running.
    const taken = check(facts(SSLIP, { probe: ok({ status: 200, body: "<title>ntfy web</title>" }) }), SSLIP, {
      caddy: caddy({ pid: null }),
      listeners: ok([{ address: "*", port: 8580, processes: [] }]),
    });
    expect(taken.state).toBe("failed");
    expect(taken.detail).toContain("Another server answers on 192.168.0.10:8580 (status 200), and devhq's Caddy isn't running: it needs that port for previews. Port 8580 is held by a process ss can't name (another user's).");
    expect(fixParts(taken.fix!)).toEqual({ say: "Free port 8580 (see who holds it above), or move the previews to another: preview_port in ~/.devhq/config.yaml, then:", run: "devhq daemon start" });

    const silent = check(facts(SSLIP, { probe: ok({ failed: "Connection refused", tls: false }) }), SSLIP);
    expect(silent.detail).toContain("Nothing answers for previews on 192.168.0.10:8580: Connection refused");

    const cert = check(facts(DOMAIN, { probe: ok({ failed: "SSL certificate problem: unable to get local issuer certificate", tls: true }) }), DOMAIN);
    expect(cert.state).toBe("failed");
    expect(cert.detail).toContain("not with a certificate for devhq-doctor.dev.example.com that this machine trusts");
    expect(fixParts(cert.fix!).run).toBe("grep -i -E 'acme|certificate|cloudflare' /h/.devhq/caddy.log | tail -20");
  });

  test("what doctor couldn't read is unknown, never passed", () => {
    expect(checkPreviews(no("boom"), data(null), caddy(), ok([])).state).toBe("unknown");
    expect(check(facts(DOMAIN, { probe: null }), DOMAIN).state).toBe("unknown");
    expect(check(facts(SSLIP, { probe: no("curl isn't installed") }), SSLIP).state).toBe("unknown");
  });
});

describe("the readers' parsers", () => {
  test("getent ahosts: each address once, IPv4 and IPv6", () => {
    expect(parseGetent("192.168.0.10    STREAM devhq-doctor.192-168-0-10.sslip.io\n192.168.0.10    DGRAM  \n192.168.0.10    RAW    \n")).toEqual(["192.168.0.10"]);
    expect(parseGetent("")).toEqual([]);
    expect(parseGetent("2001:db8::1     STREAM devhq-doctor.dev.example.com\n2001:db8::1     DGRAM  \n192.168.0.10    STREAM \n")).toEqual(["2001:db8::1", "192.168.0.10"]);
  });

  test("curl: the status on its own line after the body; a TLS exit told apart", () => {
    expect(probeAnswerOf(0, `${NO_PREVIEW}\n404`, "")).toEqual({ status: 404, body: NO_PREVIEW });
    expect(probeAnswerOf(0, `${PREVIEW_DOWN}\n502`, "")).toEqual({ status: 502, body: PREVIEW_DOWN });
    expect(probeAnswerOf(7, "", "curl: (7) Failed to connect to 192.168.0.10 port 80\n")).toEqual({ failed: "curl: (7) Failed to connect to 192.168.0.10 port 80", tls: false });
    expect(probeAnswerOf(60, "", "curl: (60) SSL certificate problem\n")).toEqual({ failed: "curl: (60) SSL certificate problem", tls: true });
  });
});
