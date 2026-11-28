import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AiAnswer } from "../src/components/AiAnswer";
import type { AiSource } from "../src/lib/aiChat";

const source: AiSource = { id: "R1", ctx: "test", ns: "demo", name: "api-0", uid: "pod-1", gvp: { group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true } };
const render = (text: string) => renderToStaticMarkup(createElement(AiAnswer, { text, sources: [source], onOpenSource: () => {} }));

test("AI answers format headings, emphasis, lists, tables and fenced logs", () => {
  const html = render('## Причина\n\n- OOMKill **нет**: `exit 1`.\n- Ошибка подключения.\n\n**Логи контейнера `api`**\n\n```text\nERROR database.go: invalid URI\n  retries: 3\n```\n\n| Проверка | Результат |\n| --- | --- |\n| Pod | BackOff |');
  for (const expected of ["<h3>Причина</h3>", "<ul>", "<li>", "<strong>нет</strong>", "<code>exit 1</code>", "<pre", "  retries: 3", "<table>", "<th>Проверка</th>"]) assert.ok(html.includes(expected), expected);
  assert.ok(!html.includes("**") && !html.includes("```"));
});

test("AI markdown cannot create images, HTML, external links, actions or network preloads", () => {
  const html = render('[click](https://outside.invalid/private) ![remote](https://outside.invalid/pixel)\n\n[run](javascript:alert%281%29) [open](kaptan://resource?x=1) <https://outside.invalid>\n\n<script>alert(1)</script>\n\n<img src="https://outside.invalid/pixel" onerror="alert(1)">\n\n<iframe src="https://outside.invalid"></iframe>\n\n<form action="/api/delete"><button>Delete</button></form>\n\n<svg onload="alert(1)"></svg>');
  assert.doesNotMatch(html, /<(?:a|img|script|iframe|svg|form|button|input|link|style)\b/);
  assert.doesNotMatch(html, /\s(?:href|src|srcset|onerror|onload|action|formaction)=/);
  assert.ok(html.includes("click"));
});

test("only known source references become buttons, including inside formatting", () => {
  const html = render('Evidence **[R1]** and [R99].\n\n- Events [R1-events]\n\n| Logs |\n| --- |\n| [R1-logs] |\n\n`[R1]`\n\n```yaml\nvalue: "[R1]"\n```\n\n[R1](https://outside.invalid)');
  assert.equal((html.match(/<button\b/g) ?? []).length, 3);
  assert.ok(html.includes("[R99]") && html.includes("<code>[R1]</code>"));
  assert.doesNotMatch(html, /<code>[^<]*<button/);
  assert.doesNotMatch(html, /<a\b/);
  assert.equal((html.match(/title="test · demo · api-0"/g) ?? []).length, 3);
});

test("incomplete markdown and long code remain readable plain text where needed", () => {
  const html = render('**Incomplete\n\n```yaml\nvalue: <script>never execute</script>\n' + 'x'.repeat(16000));
  assert.ok(html.includes("**Incomplete") && html.includes("&lt;script&gt;never execute&lt;/script&gt;") && html.includes("x".repeat(16000)));
  assert.doesNotMatch(html, /<script\b/);
});

test("snapshot citations open only collected evidence and valid line ranges", () => {
  const evidence = { id: "E1", resource_id: "R1", kind: "logs", title: "Previous logs · api", collected_at: "2026-09-08T10:00:00Z", text: "first\nconnection refused\nlast", truncated: false };
  const html = renderToStaticMarkup(createElement(AiAnswer, { text: "Cause [E1:2]. Details **[E1:1-3]**. Unknown [E9], invalid [E1:0], [E1:3-2], [E1:1-4]. `Do not link [E1]`. [R1]", sources: [source], evidence: [evidence], onOpenSource: () => {}, onOpenEvidence: () => {} }));
  assert.equal((html.match(/<button\b/g) ?? []).length, 3);
  assert.ok(html.includes("[E1:1-4]") && html.includes("[E9]"));
  const unbound = renderToStaticMarkup(createElement(AiAnswer, { text: "[E1]", sources: [], evidence: [evidence], onOpenSource: () => {}, onOpenEvidence: () => {} }));
  assert.doesNotMatch(unbound, /<button\b/);
});
