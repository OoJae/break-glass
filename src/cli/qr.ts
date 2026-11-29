/** Terminal QR codes, from the same vendored module the UI uses (src/ui/public/vendor/uqr.mjs, W4). */
import { networkInterfaces } from "node:os";
import { renderUnicodeCompact } from "../ui/public/vendor/uqr.mjs";

export function terminalQr(text: string): string {
  return renderUnicodeCompact(text, { ecc: "M", border: 2 });
}

/** The fridge card's link: the door, with the capability in the fragment (never sent to a server log). */
export function scanUrl(doorUrl: string, capability: string): string {
  return `${doorUrl.replace(/\/+$/, "")}/#c=${capability}`;
}

/** The laptop's first LAN IPv4 address (the Setup B door is http://<LAN ip>:8080, §2.3), or 127.0.0.1. */
export function lanIp(): string {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return "127.0.0.1";
}
