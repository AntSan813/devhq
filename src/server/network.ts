import { createSocket } from "dgram";
import { networkInterfaces } from "os";

/** The dashboard's port when `devhq ui` isn't given --port. */
export const DEFAULT_PORT = 8558;

/**
 * This machine's address on the home network: the one its default route
 * leaves from. Connecting a UDP socket picks that route without sending a
 * packet, which skips the Docker bridges a first-interface guess would find.
 * Falls back to the first non-loopback IPv4 address, then null.
 */
export async function lanAddress(): Promise<string | null> {
  const routed = await new Promise<string | null>((resolve) => {
    const socket = createSocket("udp4");
    const done = (address: string | null) => {
      socket.close();
      resolve(address);
    };
    socket.on("error", () => done(null));
    // 192.0.2.1 is TEST-NET-1: never a real host, always routed by default.
    socket.connect(9, "192.0.2.1", () => done(socket.address().address));
  });
  if (routed && routed !== "0.0.0.0") return routed;
  const first = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === "IPv4" && !i.internal);
  return first?.address ?? null;
}

/** Whether anything answers HTTP at `url` within `timeoutMs`. Any status counts. */
export async function answers(url: string, timeoutMs = 1500): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    return true;
  } catch {
    return false;
  }
}
