import assert from "node:assert/strict";
import { test } from "node:test";
import { buildResourceDeepLink, inspectResourceLinkInput, OPEN_RESOURCE_LINK_EVENT, parseResourceDeepLink, requestResourceLinkOpen } from "../src/lib/deepLinks";

test("palette link input preserves the copied resource and destination tab", async () => {
  const ref = { ctx: "sender-context", ns: "prod", name: "web-0", gvp: { group: "", version: "v1", plural: "pods", kind: "Pod", namespaced: true } };
  const raw = await buildResourceDeepLink(ref, { server: "https://cluster.example" }, { tab: "logs", container: "web" });
  const input = inspectResourceLinkInput(`  ${raw}\n`);
  assert.deepEqual(input?.link, parseResourceDeepLink(raw));
  assert.equal(input?.link?.ref.name, "web-0");
  assert.equal(input?.link?.tab, "logs");
  assert.equal(input?.link?.container, "web");
  assert.equal(inspectResourceLinkInput("web-0"), null);
  assert.equal(inspectResourceLinkInput("https://example.com"), null);
});

test("invalid Kaptan input reports an error instead of becoming a resource search", () => {
  for (const raw of ["kaptan:", "kaptan://resource", "kaptan://other", "KAPTAN://resource?name=test"]) {
    assert.ok(inspectResourceLinkInput(raw)?.error, raw);
  }
});

test("manual link opening delivers repeated requests and rejects invalid input", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const events = new EventTarget();
  Object.defineProperty(globalThis, "window", { configurable: true, value: events });
  try {
    const received: string[] = [];
    events.addEventListener(OPEN_RESOURCE_LINK_EVENT, (event) => received.push((event as CustomEvent<string>).detail));
    const raw = await buildResourceDeepLink({ ctx: "local", ns: null, name: "worker", gvp: { group: "", version: "v1", plural: "nodes", kind: "Node", namespaced: false } }, { server: "https://cluster.example" });
    requestResourceLinkOpen(` ${raw} `);
    requestResourceLinkOpen(raw);
    assert.throws(() => requestResourceLinkOpen("kaptan://resource"));
    assert.deepEqual(received, [raw, raw]);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
