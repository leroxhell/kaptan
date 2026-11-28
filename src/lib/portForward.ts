import { openUrl } from "@tauri-apps/plugin-opener";
import type { PortForward } from "./api";

export type PortForwardScheme = "http" | "https";

const selectedSchemes = new Map<number, PortForwardScheme>();

export function suggestedPortForwardScheme(remotePort: number): PortForwardScheme {
  return [443, 6443, 8443, 9443].includes(remotePort) ? "https" : "http";
}

export function rememberPortForwardScheme(id: number, scheme: PortForwardScheme) {
  selectedSchemes.set(id, scheme);
}

export function forgetPortForwardScheme(id: number) {
  selectedSchemes.delete(id);
}

export function portForwardUrl(
  forward: Pick<PortForward, "local_port" | "remote_port"> & Partial<Pick<PortForward, "id">>,
  scheme: PortForwardScheme =
    (forward.id === undefined ? undefined : selectedSchemes.get(forward.id)) ?? suggestedPortForwardScheme(forward.remote_port),
) {
  return `${scheme}://127.0.0.1:${forward.local_port}`;
}

export async function openPortForward(
  forward: Pick<PortForward, "local_port" | "remote_port"> & Partial<Pick<PortForward, "id">>,
  scheme?: PortForwardScheme,
) {
  const url = portForwardUrl(forward, scheme);
  try {
    await openUrl(url);
  } catch (error) {
    const opened = window.open(url, "_blank", "noopener,noreferrer");
    if (!opened) throw error;
  }
}
