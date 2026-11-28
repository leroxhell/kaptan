import assert from "node:assert/strict";
import { test } from "node:test";
import { islandClustersOf, toggled } from "../src/components/IslandBridge";
import { validPreference } from "../src/lib/preferences";

const context = (name: string, extra: Record<string, unknown> = {}) =>
  ({ name, cluster: name, server: "https://127.0.0.1", user: "admin", namespace: null, current: false, source: "system", removable: false, ...extra }) as never;

test("the island lists the clusters the way the sidebar does: its names, colours, status and the ones shown", () => {
  const clusters = islandClustersOf([
    [context("prod-east"), context("dev-sandbox"), context("gone-later")],
    { "prod-east": { name: "Production", color: "#0ea5e9" } },
    ["dev-sandbox"],
    { "prod-east": { ok: false, version: "v1.31.4", error: "403" }, "dev-sandbox": { ok: true } },
  ]);
  assert.deepEqual(clusters, [
    { name: "prod-east", label: "Production", color: "#0ea5e9", active: false, ok: false, version: "v1.31.4" },
    { name: "dev-sandbox", label: "dev-sandbox", color: clusters[1].color, active: true, ok: true, version: null },
    { name: "gone-later", label: "gone-later", color: clusters[2].color, active: false, ok: null, version: null },
  ]);
  assert.match(clusters[1].color, /^#[0-9a-f]{6}$/);
  assert.notEqual(clusters[1].color, clusters[2].color, "two clusters without a colour of their own do not look alike");
  assert.deepEqual(islandClustersOf([[], {}, [], {}]), []);
});

test("the modifier click puts a cluster among the ones shown, or takes it out", () => {
  assert.deepEqual(toggled(["prod"], "stage"), ["prod", "stage"]);
  assert.deepEqual(toggled(["prod", "stage"], "prod"), ["stage"]);
  assert.deepEqual(toggled(["prod"], "prod"), [], "the last one can go too, as in the sidebar");
  assert.deepEqual(toggled([], "prod"), ["prod"]);
});

test("the island setting is stored only as on or off", () => {
  assert.equal(validPreference("kaptan.island", true), true);
  assert.equal(validPreference("kaptan.island", false), true);
  for (const value of ["true", 1, null, { enabled: true }, ["on"]]) assert.equal(validPreference("kaptan.island", value), false, JSON.stringify(value));
});
