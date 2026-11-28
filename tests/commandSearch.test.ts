import assert from "node:assert/strict";
import { test } from "node:test";
import { commandScore, MAX_COMMAND_MATCHES, rankCommands } from "../src/lib/commandSearch";

const commands = [
  { id: "overview", label: "Overview", hint: "Cluster dashboard" },
  { id: "ctx-prod", label: "Switch to prod-eu", hint: "Cluster" },
  { id: "ctx-stage", label: "Switch to stage", hint: "Cluster" },
  { id: "new", label: "Create resource…", hint: "⌘N" },
  { id: "terminal", label: "Open cluster terminal", hint: "Ctrl+`" },
  { id: "crd", label: "Certificate", hint: "cert-manager.io" },
];
const ids = (query: string) => rankCommands(commands, query).map((c) => c.id);

test("palette commands stay reachable while typing", () => {
  assert.deepEqual(ids("switch prod"), ["ctx-prod"]);
  assert.equal(ids("terminal")[0], "terminal");
  assert.equal(ids("create")[0], "new");
  assert.equal(ids("cert")[0], "crd");
  assert.ok(ids("cluster").includes("ctx-stage"));
  assert.deepEqual(ids("zzz"), []);
  assert.deepEqual(ids("   "), []);
});

test("contiguous and earlier matches rank first, scattered letters still match", () => {
  assert.ok(commandScore("over", "Overview") > commandScore("over", "Rollover"));
  assert.ok(commandScore("rsrc", "Create resource") > 0);
  assert.equal(commandScore("xq", "Overview"), -1);
});

test("Russian-labelled commands are still found by their English names", () => {
  const localized = [
    { id: "terminal", label: "Открыть терминал кластера", keywords: "terminal shell kubectl console" },
    { id: "ctx", label: "Переключиться на prod", keywords: "switch context cluster prod" },
  ];
  assert.equal(rankCommands(localized, "terminal")[0].id, "terminal");
  assert.equal(rankCommands(localized, "терминал")[0].id, "terminal");
  assert.equal(rankCommands(localized, "switch prod")[0].id, "ctx");
});

test("command matches are capped so resource results remain visible", () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ label: `Switch to cluster-${i}` }));
  assert.equal(rankCommands(many, "switch").length, MAX_COMMAND_MATCHES);
});
