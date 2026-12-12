/**
 * OffscreenCanvas image helpers for the MV3 background worker:
 * - Crop a padded thumbnail around a picked element, group, or region.
 * - Paint crisp numbered badges and outlines onto a full-viewport PNG so the
 *   agent immediately sees spatial context across every pin in the batch.
 */
import type { ElementRect, FeedbackPin } from "../../src/core/chrome-protocol";

const ACCENT = "#a3238e";
const BADGE_TEXT = "#fdfdf8";
const BADGE_STROKE = "#0c0c0c";

async function dataUrlToBitmap(dataUrl: string): Promise<ImageBitmap> {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return createImageBitmap(blob);
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:image/png;base64,${btoa(binary)}`;
}

/** Pure pixel-space crop rectangle calculation (strictly clamped inside `[0, imgWidth] × [0, imgHeight]`). */
export function computeCropBox(
  rect: ElementRect,
  dpr: number,
  imgWidth: number,
  imgHeight: number,
  paddingCss = 24,
): { sx: number; sy: number; sw: number; sh: number } {
  const safeW = Math.max(1, Math.floor(imgWidth));
  const safeH = Math.max(1, Math.floor(imgHeight));
  const scale = dpr > 0 ? dpr : 1;
  const pad = Math.round(paddingCss * scale);
  const rawSx = Math.round(rect.x * scale) - pad;
  const rawSy = Math.round(rect.y * scale) - pad;
  const rawEx = Math.round((rect.x + Math.max(rect.width, 16)) * scale) + pad;
  const rawEy = Math.round((rect.y + Math.max(rect.height, 16)) * scale) + pad;
  const sx = Math.min(safeW - 1, Math.max(0, rawSx));
  const sy = Math.min(safeH - 1, Math.max(0, rawSy));
  const ex = Math.min(safeW, Math.max(sx + 1, rawEx));
  const ey = Math.min(safeH, Math.max(sy + 1, rawEy));
  return {
    sx,
    sy,
    sw: Math.max(1, ex - sx),
    sh: Math.max(1, ey - sy),
  };
}

/** Crop a padded PNG around `rect` from `captureVisibleTab`'s data URL. */
export async function cropElementPng(
  fullPngDataUrl: string,
  rect: ElementRect,
  dpr: number,
  paddingCss = 24,
): Promise<string | null> {
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") return null;
  const bitmap = await dataUrlToBitmap(fullPngDataUrl);
  try {
    const { sx, sy, sw, sh } = computeCropBox(rect, dpr, bitmap.width, bitmap.height, paddingCss);
    const canvas = new OffscreenCanvas(sw, sh);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
    const out = await canvas.convertToBlob({ type: "image/png" });
    return blobToDataUrl(out);
  } finally {
    bitmap.close();
  }
}

/**
 * Pixel-space centre of a screenshot's `#N` badge: a `2 * radius` square pin
 * whose pointed bottom-left tip sits on the callout box's top-right corner, so
 * it blooms up and to the right off the target like the live page pin. Clamped
 * so the whole badge stays inside the image.
 */
export function annotationBadgeCenter(
  rect: ElementRect,
  scale: number,
  imgWidth: number,
  imgHeight: number,
  radius: number,
): { cx: number; cy: number } {
  const minX = Math.min(imgWidth / 2, radius + 2);
  const maxX = Math.max(minX, imgWidth - radius - 2);
  const minY = Math.min(imgHeight / 2, radius + 2);
  const maxY = Math.max(minY, imgHeight - radius - 2);
  return {
    cx: Math.min(maxX, Math.max(minX, Math.round((rect.x + rect.width) * scale) + radius)),
    cy: Math.min(maxY, Math.max(minY, Math.round(rect.y * scale) - radius)),
  };
}

/** Draw numbered badges and highlight rectangles for all pins matching `currentUrl` onto a full-viewport PNG. */
export async function annotateViewportPng(
  fullPngDataUrl: string,
  pins: readonly FeedbackPin[],
  currentUrl: string,
  dpr: number,
): Promise<string> {
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") {
    return fullPngDataUrl;
  }
  const onPage = pins.filter((p) => p.url === currentUrl);
  if (onPage.length === 0) return fullPngDataUrl;

  const bitmap = await dataUrlToBitmap(fullPngDataUrl);
  try {
    const scale = dpr > 0 ? dpr : 1;
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return fullPngDataUrl;
    ctx.drawImage(bitmap, 0, 0);

    for (const pin of onPage) {
      // Draw element highlights (dashed for grouped items, solid for single/region).
      const targets = pin.elements.length > 0 ? pin.elements.map((e) => e.rect) : [pin.regionRect];
      ctx.save();
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = Math.max(2, Math.round(2 * scale));
      ctx.fillStyle = "rgba(163, 35, 142, 0.12)";
      if (pin.kind === "group" || pin.kind === "region") {
        ctx.setLineDash([Math.round(6 * scale), Math.round(4 * scale)]);
      }
      for (const r of targets) {
        const x = Math.round(r.x * scale);
        const y = Math.round(r.y * scale);
        const w = Math.max(4, Math.round(r.width * scale));
        const h = Math.max(4, Math.round(r.height * scale));
        ctx.fillRect(x, y, w, h);
        ctx.strokeRect(x, y, w, h);
      }
      ctx.restore();

      const radius = Math.round(13 * scale);
      const { cx, cy } = annotationBadgeCenter(pin.regionRect, scale, bitmap.width, bitmap.height, radius);
      ctx.save();
      ctx.beginPath();
      // Teardrop matching the live pin: round everywhere except the bottom-left tip.
      ctx.roundRect(cx - radius, cy - radius, radius * 2, radius * 2, [radius, radius, radius, Math.round(3 * scale)]);
      ctx.fillStyle = ACCENT;
      ctx.fill();
      ctx.lineWidth = Math.max(1.5, 1.5 * scale);
      ctx.strokeStyle = BADGE_STROKE;
      ctx.stroke();

      ctx.fillStyle = BADGE_TEXT;
      ctx.font = `700 ${Math.round(12 * scale)}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(pin.index), cx, cy + Math.round(0.5 * scale));
      ctx.restore();
    }

    const out = await canvas.convertToBlob({ type: "image/png" });
    return blobToDataUrl(out);
  } finally {
    bitmap.close();
  }
}
