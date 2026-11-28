import { useEffect, useState } from "react";
import { customFontName, loadConsoleFont } from "../lib/consoleFonts";

export function useConsoleFont(fontFamily: string) {
  const [state, setState] = useState({ family: "", ready: false, error: "" });
  useEffect(() => {
    let cancelled = false;
    loadConsoleFont(fontFamily).then(
      () => { if (!cancelled) setState({ family: fontFamily, ready: true, error: "" }); },
      (error) => {
        if (cancelled) return;
        const message = customFontName(fontFamily) && error instanceof Error
          ? error.message
          : "Не удалось загрузить выбранный шрифт. Показан запасной шрифт; выберите другой или перезапустите приложение.";
        setState({ family: fontFamily, ready: false, error: message });
      },
    );
    return () => { cancelled = true; };
  }, [fontFamily]);
  return state.family === fontFamily ? state : { family: fontFamily, ready: false, error: "" };
}
