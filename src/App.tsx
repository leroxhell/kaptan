import { preserveTextSelection } from "./lib/textSelection";
import { DraftGuard } from "./components/DraftGuard";
import { lazy, Suspense, useEffect } from "react";
import { useBootstrap } from "./data/queries";
import { frontOrNewTerminal, objSessionId, useApp } from "./store/app";
import { Sidebar } from "./components/Sidebar";
import { Topbar } from "./components/Topbar";
import { StatusBar } from "./components/StatusBar";
import { CommandPalette } from "./components/CommandPalette";
import { Dialogs } from "./components/dialogs";
import { DetailDrawer } from "./components/DetailDrawer";
import { Toasts } from "./ui/Toasts";
import { Spinner } from "./ui/prims";
import { applyAppAppearance } from "./lib/appAppearance";
import { MainResourceTabs } from "./components/MainResourceTabs";
import { DeepLinkHandler } from "./components/DeepLinkHandler";
import { IslandBridge } from "./components/IslandBridge";
import AiChat from "./components/AiChat";

const DetailPage = lazy(() => import("./components/detail/DetailPage").then((m) => ({ default: m.DetailPage })));
const OverviewPage = lazy(() => import("./components/OverviewPage").then((m) => ({ default: m.OverviewPage })));
const ProblemsPage = lazy(() => import("./components/ProblemsPage").then((m) => ({ default: m.ProblemsPage })));
const RolloutPage = lazy(() => import("./components/RolloutPage").then((m) => ({ default: m.RolloutPage })));
const HelmPage = lazy(() => import("./components/HelmPage").then((m) => ({ default: m.HelmPage })));
const HelmDetailPage = lazy(() => import("./components/HelmPage").then((m) => ({ default: m.HelmDetailPage })));
const Dock = lazy(() => import("./components/Dock").then((m) => ({ default: m.Dock })));
const GraphView = lazy(() => import("./components/GraphView").then((m) => ({ default: m.GraphView })));
const ResourceComparePage = lazy(() =>
  import("./components/ResourceComparePage").then((m) => ({ default: m.ResourceComparePage })),
);

function PageFallback() {
  return (
    <div className="flex items-center justify-center h-full">
      <Spinner />
    </div>
  );
}

export default function App() {
  useBootstrap();
  const view = useApp((s) => s.view);
  const themeMode = useApp((s) => s.themeMode);
  const colorTheme = useApp((s) => s.colorTheme);
  const syncSystemTheme = useApp((s) => s.syncSystemTheme);

  const dismissDrawerFromEmptySpace = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("[data-detail-drawer]")) return;
    if (
      target.closest(
        "button, a, input, select, textarea, summary, [contenteditable='true'], [role='button'], [role='menuitem'], [role='tab'], [data-detail-keep-open]",
      )
    ) {
      return;
    }
    const state = useApp.getState();
    if (state.objDrawerOpen) state.hideObjectDrawer();
  };

  useEffect(() => {
    applyAppAppearance(themeMode, colorTheme);
  }, [themeMode, colorTheme]);

  useEffect(() => {
    if (themeMode !== "system") return;
    const preference = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => syncSystemTheme();
    preference.addEventListener("change", handleChange);
    return () => preference.removeEventListener("change", handleChange);
  }, [themeMode, syncSystemTheme]);

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (e.button === 3) useApp.getState().back();
      if (e.button === 4) useApp.getState().forward();
    };
    window.addEventListener("mouseup", h);
    return () => window.removeEventListener("mouseup", h);
  }, []);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.ctrlKey && (e.key === "`" || e.code === "Backquote")) {
        e.preventDefault();
        const s = useApp.getState();
        if (s.dockOpen && s.dock.length) s.setDockOpen(false);
        else frontOrNewTerminal();
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  return (
    <div className="flex h-full" onClickCapture={preserveTextSelection} onDoubleClickCapture={preserveTextSelection}>
      <DraftGuard />
      <Sidebar />
      <main className="relative flex h-full min-w-0 flex-1 flex-col bg-[var(--bg-content)]">
        <Topbar />
        <div className="flex min-h-0 flex-1" onClick={dismissDrawerFromEmptySpace}>
          <div className="flex min-w-0 flex-1 flex-col">
            <MainResourceTabs>
              <Suspense fallback={<PageFallback />}>
                {view.type === "detail" && <DetailPage key={objSessionId(view.ref)} objRef={view.ref} initialTab={view.tab} />}
                {view.type === "compare" && (
                  <ResourceComparePage
                    key={view.refs.map(objSessionId).join("|")}
                    initialRefs={view.refs}
                  />
                )}
                {view.type === "overview" && <OverviewPage />}
                {view.type === "problems" && <ProblemsPage />}
                {view.type === "rollouts" && <RolloutPage />}
                {view.type === "helm" && <HelmPage />}
                {view.type === "helm-detail" && (
                  <HelmDetailPage
                    key={`${view.ctx}/${view.ns}/${view.name}/${view.revision ?? "latest"}`}
                    ctx={view.ctx}
                    ns={view.ns}
                    name={view.name}
                    revision={view.revision}
                    storageKey={view.storageKey}
                  />
                )}
              </Suspense>
            </MainResourceTabs>
          </div>
          <DetailDrawer hidden={view.type === "compare"} />
        </div>
        <Suspense fallback={null}>
          <Dock />
        </Suspense>
        <StatusBar />
      </main>
      <CommandPalette />
      <Dialogs />
      <GraphOverlay />
      <Toasts />
      <DeepLinkHandler />
      <IslandBridge />
      <AiChat />
    </div>
  );
}

function GraphOverlay() {
  const graph = useApp((s) => s.graph);
  if (!graph) return null;
  return (
    <Suspense fallback={null}>
      <GraphView key={objSessionId(graph)} target={graph} />
    </Suspense>
  );
}
