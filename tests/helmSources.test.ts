import assert from "node:assert/strict";
import test from "node:test";
import { HELM_SOURCES_KEY, normalizeHelmSources } from "../src/lib/helmSources";
import { capturePreferences, restorePreferences } from "../src/lib/preferences";

test("Helm source bindings survive preferences restore without credentials or draft values", () => {
  const key = JSON.stringify(["stage", "apps", "api"]);
  const raw = { [key]: { reference: "team/chart", password: "private", values: { password: "other-private" } } };
  const before = new Map([[HELM_SOURCES_KEY, JSON.stringify(raw)]]);
  const snapshot = capturePreferences({ getItem: (k) => before.get(k) ?? null });
  assert.equal(JSON.stringify(snapshot).includes("private"), false);
  const after = new Map<string, string>();
  restorePreferences({ getItem: (k) => after.get(k) ?? null, setItem: (k,v) => { after.set(k,v); } }, snapshot);
  assert.deepEqual(JSON.parse(after.get(HELM_SOURCES_KEY)!), { [key]: { reference: "team/chart" } });
});

test("Helm source storage rejects URL credentials, ambiguous paths, and keeps scopes separate", () => {
  const stage = JSON.stringify(["stage", "apps", "api"]), prod = JSON.stringify(["prod", "apps", "api"]);
  assert.deepEqual(normalizeHelmSources({ [stage]: { reference: "oci://u:p@host/chart" }, [prod]: { reference: "../chart" } }), {});
  assert.equal(Object.keys(normalizeHelmSources({ [stage]: { reference: "team/chart" }, [prod]: { reference: "oci://registry/team/chart" } })).length, 2);
});
