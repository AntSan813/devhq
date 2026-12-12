/**
 * A blocked agent's prompt, answerable in place: on the Deck's Blocked card
 * and in Peek's "What it's waiting for". Its answers are the prompt's own
 * (core/blocked-prompt.ts), each a form that posts to
 * /sessions/<target>/respond and comes back (F1); with the script,
 * devhq.js posts it, says how it went in the toast, and the live hub
 * redraws the card once the agent moves on. Each names hc's blocked message
 * it was drawn for, so a press never lands on a prompt that changed since.
 * Only a device that can change things gets them (the guard's changeRight).
 */
import type { BlockedPromptSnapshot } from "../core/blocked-prompt";
import { MAX_PROMPT_TEXT } from "../core/agents/terminal";
import { cls, html, type Html } from "./html";

export const respondPath = (target: string): string => `/sessions/${encodeURIComponent(target)}/respond`;

/** Where a response goes back to: the Deck, or a Peek path; anything else is the Deck. */
export const respondBack = (raw: unknown): string => (typeof raw === "string" && (raw === "/" || /^\/run\/[^/?#\s]+(?:\/[^/?#\s]+)?$/.test(raw)) ? raw : "/");

export interface PromptAnswersAsk {
  /** The word that names its session to Peek and the route: a ticket, a run, or a terminal. */
  target: string;
  prompt: BlockedPromptSnapshot;
  /** Where the post goes back to with scripts off. */
  back: string;
  /** The card it is drawn on, so a refusal is said beneath it (the Deck's flash). */
  card?: string;
}

const BUTTON: Readonly<Record<BlockedPromptSnapshot["options"][number]["tone"], string>> = {
  primary: "btn sm",
  default: "btn ghost sm",
  danger: "btn ghost sm danger",
};

export function promptAnswers(a: PromptAnswersAsk): Html {
  const { prompt } = a;
  const action = respondPath(a.target);
  const hidden = (fields: Record<string, string>) =>
    Object.entries({ ...fields, expected_message: prompt.message ?? "", back: a.back, ...(a.card ? { card: a.card } : {}) }).map(
      ([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`,
    );
  const answer = (o: BlockedPromptSnapshot["options"][number]) =>
    html`<form method="post" action="${action}" data-prompt-respond>${hidden({ action: "keys", keys: o.keys.join(",") })}<button type="submit" class="${cls(BUTTON[o.tone], o.selected && "at-cursor")}" title="Presses ${o.keys.join(", ")}">${o.label}</button></form>`;
  const typed =
    prompt.allowsFreeText &&
    html`<details class="fold prompt-reply"><summary>Reply with text…</summary><form method="post" action="${action}" data-prompt-respond>${hidden({ action: "text", keys: prompt.freeTextKeys.join(",") })}<label class="sr" for="answer-${a.target}">Your answer</label><input type="text" id="answer-${a.target}" name="text" required maxlength="${MAX_PROMPT_TEXT}" autocomplete="off" placeholder="Tell it what to do instead"><button type="submit" class="btn ghost sm">Send answer</button></form></details>`;
  return html`<div class="prompt" data-prompt>${
    prompt.excerpt && html`<details class="fold prompt-excerpt"><summary>The prompt on its screen</summary><pre class="cmd">${prompt.excerpt}</pre></details>`
  }<div class="acts prompt-answers" role="group" aria-label="Answer its prompt">${prompt.options.map(answer)}</div>${typed}</div>`;
}
