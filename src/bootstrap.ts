function startupError(reason: unknown) {
  const title = document.getElementById("boot-title");
  const detail = document.getElementById("boot-detail");
  const recovery = document.getElementById("boot-recovery");
  const spinner = document.getElementById("boot-spinner");
  const message = reason instanceof Error ? reason.message : String(reason || "Неизвестная ошибка запуска");

  if (title) title.textContent = "Не удалось запустить Kaptan";
  if (detail) detail.textContent = message;
  if (spinner) spinner.style.display = "none";
  if (recovery) {
    recovery.style.animation = "none";
    recovery.style.opacity = "1";
    recovery.style.pointerEvents = "auto";
  }
}

void (async () => {
  const { initializePreferences, flushPreferences } = await import("./lib/preferences");
  try { await initializePreferences(); }
  catch { console.warn("Kaptan preferences backup could not be restored; using local settings."); }
  await import("./main");
  void flushPreferences().catch(() => {});
})().catch(startupError);
