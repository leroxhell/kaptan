import { terminalBytes } from "./terminalBytes";

export type DecodedSecretValue =
  | { kind: "text"; text: string }
  | { kind: "binary"; bytes: number }
  | { kind: "invalid" };

export function decodeSecretValue(base64: string): DecodedSecretValue {
  let bytes: Uint8Array;
  try {
    bytes = terminalBytes(base64);
  } catch {
    return { kind: "invalid" };
  }
  try {
    return { kind: "text", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { kind: "binary", bytes: bytes.length };
  }
}
