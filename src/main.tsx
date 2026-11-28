import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import "./styles.css";
import { initApi } from "./lib/api";
import { queryClient } from "./lib/queryClient";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { IslandApp } from "./components/Island";
import { isIslandWindow } from "./lib/island";
import { applyAppAppearance, normalizeAppColorTheme, normalizeThemeMode } from "./lib/appAppearance";

try {
  const legacy = normalizeThemeMode(JSON.parse(localStorage.getItem("kaptan.theme") ?? '"system"'));
  const mode = normalizeThemeMode(JSON.parse(localStorage.getItem("kaptan.themeMode") ?? JSON.stringify(legacy)), legacy);
  const colorTheme = normalizeAppColorTheme(JSON.parse(localStorage.getItem("kaptan.colorTheme") ?? '"kaptan"'));
  applyAppAppearance(mode, colorTheme);
} catch {
  applyAppAppearance("system", "kaptan");
}

const islandWindow = isIslandWindow();
if (islandWindow) document.documentElement.dataset.kaptanWindow = "island";

void initApi().catch(() => {});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        {islandWindow ? <IslandApp /> : <App />}
      </QueryClientProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
