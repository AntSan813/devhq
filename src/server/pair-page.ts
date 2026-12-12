import type { CodeProblem, Device } from "../core/devices";
import { html, type Html } from "../web/html";
import { page as shell } from "../web/shell";
import { PAIR_PATH } from "./guard";

/**
 * The /pair pages: confirm a code, say why a code can't be used, or say
 * that the device is paired. Pure: each returns a whole HTML document, in
 * the pages' own frame and stylesheet. They load nothing from elsewhere,
 * so the code in the URL never leaves in a Referer.
 */
function page(title: string, body: Html): string {
  return shell({
    heading: "Pair",
    current: null,
    waiting: 0,
    titleName: title,
    banners: html``,
    main: html`<div class="settings"><section class="sec" aria-labelledby="h-pair"><div class="sec-h"><h2 id="h-pair">${title}</h2></div>${body}</section></div>`,
    toast: null,
    gen: null,
  });
}

const runPair = (machine: string): Html => html`run <code>devhq pair</code> on ${machine}`;

/** The page that asks before a code is used: opening a link alone must never pair. */
export function confirmPage(code: string, suggestedName: string, machine: string): string {
  return page(
    "Pair this device",
    html`<div class="pad"><p>This device will be able to make changes in devhq on ${machine}: move tickets, create workspaces, start agents.</p></div>
  <form method="post" action="${PAIR_PATH}" class="pad settings-form">
    <input type="hidden" name="code" value="${code}">
    <div class="field"><label for="name">Device name</label><input type="text" id="name" name="name" value="${suggestedName}" maxlength="60" required></div>
    <div><button class="btn" type="submit">Pair</button></div>
  </form>`,
  );
}

const PROBLEMS: Record<CodeProblem, { title: string; why: string }> = {
  unknown: { title: "Unknown pairing code", why: "This link doesn't hold a code devhq made." },
  expired: { title: "Pairing code expired", why: "A pairing code lasts 10 minutes." },
  used: { title: "Pairing code already used", why: "Each code pairs one device, once." },
};

export function problemPage(problem: CodeProblem, machine: string): string {
  const { title, why } = PROBLEMS[problem];
  return page(title, html`<div class="pad"><p>${why} For a new one, ${runPair(machine)} and open the link it prints.</p></div>`);
}

export function noCodePage(machine: string): string {
  return page("Pair a device", html`<div class="pad"><p>To pair this device, ${runPair(machine)} and open the link it prints.</p></div>`);
}

export function pairedPage(device: Pick<Device, "id" | "name">, machine: string): string {
  return page(
    "Paired",
    html`<div class="pad"><p>This device is paired as <code>${device.name}</code> (device ${device.id}) and can now make changes.
  To unpair it, run <code>devhq pair --revoke ${device.id}</code> on ${machine}.</p>
  <p><a class="btn ghost" href="/">Open devhq</a></p></div>`,
  );
}

/** A name to suggest for a device that `devhq pair` didn't name, from its browser's User-Agent. */
export function guessDeviceName(userAgent: string | null): string {
  const ua = userAgent ?? "";
  const known: [RegExp, string][] = [
    [/iPhone/, "iPhone"],
    [/iPad/, "iPad"],
    [/Android/, "Android"],
    [/Macintosh|Mac OS X/, "Mac"],
    [/Windows/, "Windows"],
    [/CrOS/, "Chromebook"],
    [/Linux/, "Linux"],
  ];
  return known.find(([re]) => re.test(ua))?.[1] ?? "Device";
}
