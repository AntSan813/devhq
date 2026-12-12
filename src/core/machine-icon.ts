/**
 * Which picture stands for a machine, and what hovering it says: one
 * classification the Deck and the Chrome Side Panel share, so a machine
 * looks the same wherever it is named. Pure, and free of imports, so the
 * extension's bundle can take it as it is.
 *
 * hc tells devhq a machine's name and nothing about what it is, so a remote
 * one is read from its name: one that says Windows, then one that says a
 * Linux desktop or laptop, then one that says a server; any other is a
 * plain remote machine.
 */

export type MachineIconKind = "home" | "server" | "windows" | "linux" | "remote";

const WINDOWS = /win|wsl/i;
const LINUX = /laptop|thinkpad|framework|xps|linux|ubuntu|fedora|debian|arch|pop-?os|mint/i;
const SERVER = /server|srv|proxmox|pve|nas|rack|vps|node\d*$|host$/i;

export function machineIconKind(machine: string, isHome: boolean): MachineIconKind {
  if (isHome) return "home";
  if (WINDOWS.test(machine)) return "windows";
  if (LINUX.test(machine)) return "linux";
  if (SERVER.test(machine)) return "server";
  return "remote";
}

/** What each picture means, in words: the tooltip's and a screen reader's. */
export const MACHINE_ICON_WORDS: Readonly<Record<MachineIconKind, string>> = {
  home: "home machine",
  server: "server over SSH",
  windows: "Windows machine over SSH",
  linux: "Linux machine over SSH",
  remote: "remote machine over SSH",
};

/** "workstation (Linux machine over SSH)": the full name a machine's icon shows on hover. */
export const machineTitle = (machine: string, isHome: boolean): string => `${machine} (${MACHINE_ICON_WORDS[machineIconKind(machine, isHome)]})`;

/**
 * Each picture as one stroke-only path on a 16×16 grid, drawn in the ink
 * the page sets (stroke: currentColor, width 1.4, round caps and joins):
 * a house with a prompt for home, a two-unit rack, a monitor showing
 * Windows' four panes, a laptop with a prompt, and a terminal window.
 */
export const MACHINE_ICON_PATHS: Readonly<Record<MachineIconKind, string>> = {
  home: "M2.5 7.2 8 2.8l5.5 4.4v5.6a.7.7 0 0 1-.7.7H3.2a.7.7 0 0 1-.7-.7z M5.6 8.6l1.6 1.3-1.6 1.3 M8.6 11.2h2",
  server: "M2.8 2.6h10.4v4.6H2.8z M2.8 8.8h10.4v4.6H2.8z M5 4.9h.01 M5 11.1h.01 M8 4.9h3 M8 11.1h3",
  windows: "M1.8 2.6h12.4v8.4H1.8z M6 13.6h4 M8 11v2.6 M4.4 4.6h3v2h-3z M8.6 4.6h3v2h-3z M4.4 7.2h3v1.8h-3z M8.6 7.2h3v1.8h-3z",
  linux: "M3.2 3.2h9.6v7H3.2z M1.4 12.8h13.2 M5.6 5.4l1.5 1.3-1.5 1.3 M8.2 8.2h2",
  remote: "M1.8 3h12.4v10H1.8z M1.8 5.6h12.4 M4.4 7.8l1.6 1.4-1.6 1.4 M7.6 10.8h3.2",
};
