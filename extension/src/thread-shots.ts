/**
 * Side Panel thread screenshots: each message's saved crop / viewport PNGs,
 * fetched from the hub with the bearer token in a header (never the URL),
 * kept as object URLs for the life of one hub connection, shown as a
 * clickable thumbnail strip, and enlarged in an in-panel lightbox.
 */
import { chromeAttachmentPath, type AnnotationThreadMessage } from "../../src/core/chrome-protocol";

export interface ShotHub {
  /** `http://host:port` of the connected devhq serve. */
  base: string;
  token: string;
}

/** Object URLs for fetched attachments, scoped to one hub + token; `null` marks one that is gone. */
export class ThreadShotCache {
  private scope = "";
  private readonly urls = new Map<string, Promise<string | null>>();

  constructor(
    private readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
  ) {}

  /** The attachment's object URL, fetched once per hub connection; null when the hub has no such file. */
  load(hub: ShotHub, threadId: string, messageId: string, index: number): Promise<string | null> {
    this.rescope(hub);
    const path = chromeAttachmentPath(threadId, messageId, index);
    const cached = this.urls.get(path);
    if (cached) return cached;
    // A 404 (its capture was pruned) is remembered; any other failure may be a blip, so the next render tries again.
    const pending = this.fetchImpl(`${hub.base}${path}`, { headers: { Authorization: `Bearer ${hub.token}` } })
      .then(async (res) => {
        if (res.ok) return URL.createObjectURL(await res.blob());
        if (res.status === 404) return null;
        throw new Error(`HTTP ${res.status}`);
      })
      .catch(() => {
        if (this.urls.get(path) === pending) this.urls.delete(path);
        return null;
      });
    this.urls.set(path, pending);
    return pending;
  }

  /** Drop (and revoke) everything when the hub or its token changes, or the panel goes. */
  reset(): void {
    for (const pending of this.urls.values()) {
      void pending.then((url) => {
        if (url) URL.revokeObjectURL(url);
      });
    }
    this.urls.clear();
    this.scope = "";
  }

  private rescope(hub: ShotHub): void {
    const scope = `${hub.base}\n${hub.token}`;
    if (scope === this.scope) return;
    this.reset();
    this.scope = scope;
  }
}

export interface OpenShot {
  url: string;
  label: string;
  fileName: string;
}

const kindLabel = (kind: "crop" | "viewport"): string => (kind === "crop" ? "Crop" : "Viewport");

/**
 * A message's thumbnails (crop first, then viewport), or null when it has
 * none. Each appears once its image loads; one the hub no longer has is
 * removed, and the strip with it when none are left.
 */
export function renderShotStrip(
  m: AnnotationThreadMessage,
  cache: ThreadShotCache,
  hub: ShotHub,
  onOpen: (shot: OpenShot) => void,
): HTMLElement | null {
  const shots = m.attachments ?? [];
  if (shots.length === 0) return null;
  const strip = document.createElement("div");
  strip.className = "thread-shots";
  shots.forEach((a, i) => {
    const label = kindLabel(a.kind);
    const fileName = a.relPath.split("/").pop() ?? a.relPath;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "thread-shot";
    btn.dataset.loading = "true";
    btn.title = `${label} screenshot — click to enlarge`;
    const img = document.createElement("img");
    img.alt = `${label} screenshot`;
    const cap = document.createElement("span");
    cap.className = "thread-shot-k";
    cap.textContent = label;
    btn.append(img, cap);
    strip.appendChild(btn);
    void cache.load(hub, m.threadId, m.id, i).then((url) => {
      if (!url) {
        btn.remove();
        if (strip.childElementCount === 0) strip.remove();
        return;
      }
      img.src = url;
      delete btn.dataset.loading;
      btn.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        onOpen({ url, label, fileName });
      });
    });
  });
  return strip;
}

/** The in-panel full-size preview: Esc, the close button, or a backdrop click dismisses it. */
export function createShotLightbox(root: HTMLElement): { open: (shot: OpenShot) => void; close: () => void } {
  const overlay = document.createElement("div");
  overlay.className = "shot-lightbox";
  overlay.hidden = true;
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "Screenshot preview");

  const frame = document.createElement("div");
  frame.className = "shot-lightbox-frame";
  const head = document.createElement("div");
  head.className = "shot-lightbox-head";
  const title = document.createElement("span");
  title.className = "shot-lightbox-title";
  const openTab = document.createElement("a");
  openTab.className = "shot-lightbox-btn";
  openTab.target = "_blank";
  openTab.rel = "noopener";
  openTab.textContent = "Open in tab ↗";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "shot-lightbox-btn";
  closeBtn.setAttribute("aria-label", "Close preview");
  closeBtn.textContent = "✕";
  head.append(title, openTab, closeBtn);
  const img = document.createElement("img");
  img.className = "shot-lightbox-img";
  frame.append(head, img);
  overlay.appendChild(frame);
  root.appendChild(overlay);

  let returnFocus: HTMLElement | null = null;
  const close = () => {
    if (overlay.hidden) return;
    overlay.hidden = true;
    img.removeAttribute("src");
    returnFocus?.focus();
    returnFocus = null;
  };
  closeBtn.addEventListener("click", (e) => {
    if (e.isTrusted) close();
  });
  overlay.addEventListener("click", (e) => {
    if (e.isTrusted && e.target === overlay) close();
  });
  document.addEventListener(
    "keydown",
    (e) => {
      if (!overlay.hidden && e.key === "Escape" && e.isTrusted) {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    },
    true,
  );

  return {
    open: (shot) => {
      returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      title.textContent = `${shot.label} · ${shot.fileName}`;
      img.src = shot.url;
      img.alt = `${shot.label} screenshot, full size`;
      openTab.href = shot.url;
      overlay.hidden = false;
      closeBtn.focus();
    },
    close,
  };
}
