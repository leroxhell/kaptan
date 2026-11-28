import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { aiConnectionStore, loadAiConnection, normalizeAiConnection, sameAiEndpoint, saveAiConnection, type AiConnection } from "../src/lib/aiConnection";
import { AI_SETTINGS_KEY } from "../src/lib/aiChat";
import { capturePreferences, restorePreferences } from "../src/lib/preferences";
import preferenceKeys from "../src/data/preferenceKeys.json";

function stubStorage(t: TestContext, storage: MemoryStorage) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
}

class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
}
const connection: AiConnection = { base_url: "https://llm.example/v1", model: "qwen", api_key: "fake-test-key" };

test("AI connection survives restarting with a fresh UI and key never enters local preferences", async (t) => {
  const storage = new MemoryStorage();
  stubStorage(t, storage);
  let localFile: AiConnection | null = null;
  t.mock.method(aiConnectionStore, "desktop", () => true);
  t.mock.method(aiConnectionStore, "save", async (value) => { localFile = structuredClone(value); });
  t.mock.method(aiConnectionStore, "load", async () => structuredClone(localFile));
  await saveAiConnection(connection);
  assert.deepEqual(await loadAiConnection(), connection);
  assert.equal(storage.getItem(AI_SETTINGS_KEY)!.includes(connection.api_key), false);
  assert.equal(JSON.stringify(capturePreferences(storage)).includes(connection.api_key), false);
  storage.setItem(AI_SETTINGS_KEY, JSON.stringify({ base_url: "https://other.example/v1", model: "other" }));
  assert.deepEqual(await loadAiConnection(), connection);
});

test("clearing the API key persists an empty key and a local file error does not silently reset settings", async (t) => {
  const storage = new MemoryStorage(); stubStorage(t, storage);
  let localFile = structuredClone(connection);
  t.mock.method(aiConnectionStore, "desktop", () => true);
  t.mock.method(aiConnectionStore, "save", async (value) => { localFile = structuredClone(value); });
  t.mock.method(aiConnectionStore, "load", async () => structuredClone(localFile));
  await saveAiConnection({ ...connection, api_key: "" });
  assert.equal((await loadAiConnection()).api_key, "");
  const before = storage.getItem(AI_SETTINGS_KEY);
  t.mock.method(aiConnectionStore, "save", async () => { throw new Error("Could not write AI connection file"); });
  await assert.rejects(saveAiConnection({ ...connection, model: "new-model" }), /connection file/);
  assert.equal(storage.getItem(AI_SETTINGS_KEY), before);
  t.mock.method(aiConnectionStore, "load", async () => { throw new Error("Could not read AI connection file"); });
  await assert.rejects(loadAiConnection(), /connection file/);
});

test("initial migration restores legacy URL/model; browser preview never writes the key", async (t) => {
  const storage = new MemoryStorage(); stubStorage(t, storage);
  storage.setItem(AI_SETTINGS_KEY, JSON.stringify({ base_url: connection.base_url, model: connection.model }));
  t.mock.method(aiConnectionStore, "desktop", () => true);
  t.mock.method(aiConnectionStore, "load", async () => null);
  assert.deepEqual(await loadAiConnection(), { ...connection, api_key: "" });
  t.mock.method(aiConnectionStore, "desktop", () => false);
  t.mock.method(aiConnectionStore, "save", async () => { throw new Error("must not invoke from a browser"); });
  await saveAiConnection(connection);
  assert.deepEqual(await loadAiConnection(), { ...connection, api_key: "" });
});

test("failed display copy does not lose a successfully saved native connection", async (t) => {
  const storage = new MemoryStorage(); stubStorage(t, storage);
  t.mock.method(storage, "setItem", () => { throw new Error("quota"); });
  t.mock.method(aiConnectionStore, "desktop", () => true);
  t.mock.method(aiConnectionStore, "save", async () => {});
  const saved = await saveAiConnection(connection);
  assert.deepEqual(saved.connection, connection);
  assert.ok(saved.warning);
});

test("endpoint identity and key validation prevent accidental reuse on a changed endpoint", () => {
  assert.equal(sameAiEndpoint("https://LLM.example/v1/", "https://llm.example/v1"), true);
  for (const other of ["http://llm.example/v1", "https://other.example/v1", "https://llm.example/v2"]) assert.equal(sameAiEndpoint(connection.base_url, other), false);
  for (const key of ["bad\nheader", "x".repeat(8193)]) assert.throws(() => normalizeAiConnection({ ...connection, api_key: key }), /Некорректный API key/);
  assert.throws(() => normalizeAiConnection({ ...connection, base_url: "https://user:pass@llm/v1" }), /учётные данные/);
});

function fixture(key: string): unknown {
  if (["kaptan.active", "kaptan.recentCtxs", "kaptan.favorites"].includes(key)) return [`${key}-item`];
  if (key === "kaptan.filterMemory") return "shared";
  if (key === "kaptan.island") return true;
  if (["kaptan.workspaces", "kaptan.portForwardProfiles"].includes(key)) return [{ fixture: key }];
  if (key === "kaptan.columnWidths") return { pods: { name: 240 } };
  if (key === "kaptan.clusterAliases") return { prod: { name: key } };
  return { fixture: key };
}

test("stored settings of the wrong shape are neither restored nor backed up", () => {
  const storage = new MemoryStorage();
  storage.setItem("kaptan.active", "{}");
  storage.setItem("kaptan.favorites", '["pods", 3]');
  storage.setItem("kaptan.columnWidths", '{"pods": {"name": "wide"}}');
  storage.setItem("kaptan.recentCtxs", '["prod"]');
  const values = capturePreferences(storage).values;
  assert.equal(values["kaptan.active"], undefined);
  assert.equal(values["kaptan.favorites"], undefined);
  assert.equal(values["kaptan.columnWidths"], undefined);
  assert.equal(values["kaptan.recentCtxs"], '["prod"]');
  const fresh = new MemoryStorage();
  restorePreferences(fresh, { schema: 1, values: { "kaptan.active": "null", "kaptan.workspaces": '[1, 2]' } });
  assert.equal(fresh.getItem("kaptan.active"), null);
  assert.equal(fresh.getItem("kaptan.workspaces"), null);
});

test("preferences restore after an update without overwriting newer local choices", () => {
  const before = new MemoryStorage();
  for (const key of preferenceKeys) before.setItem(key, JSON.stringify(fixture(key)));
  before.setItem(AI_SETTINGS_KEY, JSON.stringify(connection));
  before.setItem("unrelated", "do not copy");
  before.setItem("kaptan.apiKey", "do not copy");
  const snapshot = capturePreferences(before);
  const after = new MemoryStorage();
  after.setItem("kaptan.theme", '"light"');
  restorePreferences(after, snapshot);
  for (const key of preferenceKeys) assert.notEqual(after.getItem(key), null, key);
  assert.equal(after.getItem("kaptan.theme"), '"light"');
  assert.equal(after.getItem("unrelated"), null);
  assert.equal(after.getItem("kaptan.apiKey"), null);
  assert.equal(after.getItem(AI_SETTINGS_KEY)!.includes(connection.api_key), false);
  assert.deepEqual(capturePreferences(after).values, { ...snapshot.values, "kaptan.theme": '"light"' });
});

test("corrupt and unknown preferences are not imported or backed up", () => {
  const storage = new MemoryStorage();
  storage.setItem("kaptan.theme", "bad JSON");
  storage.setItem(AI_SETTINGS_KEY, JSON.stringify({ base_url: "https://user:secret@llm/v1", model: "qwen" }));
  assert.deepEqual(capturePreferences(storage), { schema: 1, values: {} });
  restorePreferences(storage, { schema: 1, values: { "unknown": '"secret"', "kaptan.favorites": "bad JSON" } });
  assert.equal(storage.getItem("unknown"), null);
  assert.equal(storage.getItem("kaptan.favorites"), null);
});

test("model tuning survives restart and settings backup without accepting hidden keys", async (t) => {
  const storage = new MemoryStorage(); stubStorage(t, storage);
  let localFile: AiConnection | null = null;
  t.mock.method(aiConnectionStore, "desktop", () => true);
  t.mock.method(aiConnectionStore, "save", async (value) => { localFile = structuredClone(value); });
  t.mock.method(aiConnectionStore, "load", async () => structuredClone(localFile));
  const tuned: AiConnection = { ...connection, options: { context_tokens: 8192, thinking: "qwen_off" } };
  await saveAiConnection(tuned);
  assert.deepEqual(await loadAiConnection(), tuned);
  const backup = capturePreferences(storage);
  assert.ok(backup.values[AI_SETTINGS_KEY].includes('"context_tokens":8192'));
  assert.ok(!JSON.stringify(backup).includes(connection.api_key));
  const afterUpdate = new MemoryStorage(); restorePreferences(afterUpdate, backup);
  assert.deepEqual(JSON.parse(afterUpdate.getItem(AI_SETTINGS_KEY)!), { base_url: connection.base_url, model: connection.model, options: tuned.options });
});
