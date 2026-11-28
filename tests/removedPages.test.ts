import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { useApp, type SavedWorkspace, type View } from "../src/store/app";
import { keepKnownFavorites } from "../src/store/app/workspaces";

function memoryStorage(t: TestContext) {
  const values = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
}

function isolate(t: TestContext) {
  const before = useApp.getState();
  t.after(() => useApp.setState(before, true));
  t.mock.method(useApp.getState(), "toast", () => {});
}

const POD_TAB = { res: "pods", pinned: true, search: "", searchRegex: false, searchAllFields: false, namespaces: [] };
const workspace = (view: unknown, resourceTabs: object[]): SavedWorkspace =>
  ({ id: "old", name: "Old", savedAt: "", active: [], view, resourceTabs, objects: [], columnWidths: {} }) as unknown as SavedWorkspace;

test("a workspace saved on a page the app no longer has opens its first tab, or Overview, instead of nothing", (t) => {
  memoryStorage(t);
  isolate(t);
  useApp.setState({ contexts: [], active: [], savedWorkspaces: [workspace({ type: "databases" }, [POD_TAB])] });
  useApp.getState().applyWorkspace("old");
  assert.deepEqual(useApp.getState().view, { type: "list", res: "pods" });

  useApp.setState({ savedWorkspaces: [workspace({ type: "databases" }, [])] });
  useApp.getState().applyWorkspace("old");
  assert.deepEqual(useApp.getState().view, { type: "overview" });

  useApp.setState({ savedWorkspaces: [workspace({ type: "problems" }, [POD_TAB])] });
  useApp.getState().applyWorkspace("old");
  assert.deepEqual(useApp.getState().view, { type: "problems" });
  const views: View[] = useApp.getState().history;
  assert.deepEqual(views, [{ type: "problems" }]);
});

test("a favourite saved for a page that is gone is dropped; everything else keeps its order", () => {
  assert.deepEqual(keepKnownFavorites(["pods", "databases", "deployments", "helm"]), ["pods", "deployments", "helm"]);
  assert.deepEqual(keepKnownFavorites([]), []);
  assert.deepEqual(keepKnownFavorites(["secrets", "crd:example.com/v1/widgets", "nodes"]), ["secrets", "crd:example.com/v1/widgets", "nodes"]);
});
