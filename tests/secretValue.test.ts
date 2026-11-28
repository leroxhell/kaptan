import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeSecretValue } from "../src/lib/secretValue";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

test("Secret values decode as UTF-8, not Latin-1", () => {
  for (const text of ["plain-ascii", "пароль-Ёж", "naïve café", "🔑 key"]) {
    assert.deepEqual(decodeSecretValue(b64(text)), { kind: "text", text });
  }
  assert.deepEqual(decodeSecretValue(""), { kind: "text", text: "" });
});

test("binary and malformed values are reported, never shown as garbled text", () => {
  assert.deepEqual(decodeSecretValue(Buffer.from([0xfe, 0xed, 0xfe, 0xed, 0x00, 0x02]).toString("base64")), { kind: "binary", bytes: 6 });
  assert.deepEqual(decodeSecretValue("not base64!"), { kind: "invalid" });
});
