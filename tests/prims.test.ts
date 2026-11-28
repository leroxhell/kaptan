import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Field } from "../src/ui/prims";

test("a Field caption never forwards clicks to the buttons it contains", () => {
  const group = renderToStaticMarkup(h(Field, { label: "Replicas" }, h("button", null, "−"), h("input")));
  assert.doesNotMatch(group, /<label/);
  assert.match(group, /role="group"/);
  const [, id] = group.match(/aria-labelledby="([^"]+)"/)!;
  assert.match(group, new RegExp(`id="${id}"[^>]*>Replicas<`));

  const input = renderToStaticMarkup(h(Field, { label: "Local port", htmlFor: "pf-local-port" }, h("input", { id: "pf-local-port" })));
  assert.match(input, /<label for="pf-local-port"[^>]*>Local port<\/label>/);
});
