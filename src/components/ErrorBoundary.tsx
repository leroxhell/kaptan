import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { queryClient } from "../lib/queryClient";
import { reportFrontend } from "../lib/report";
import { useActivity } from "../store/activity";
import { hasDrafts, useDrafts } from "../store/drafts";
import { Btn } from "../ui/prims";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportFrontend("crash", "Kaptan упал", `${error.message}\n${info.componentStack ?? ""}`);
    console.error("Kaptan crashed:", error, info.componentStack);
  }

  carryOn = () => {
    queryClient.clear();
    this.setState({ error: null });
  };

  reload = () => {
    useDrafts.setState({ drafts: {} });
    useActivity.setState({ pending: {} });
    window.location.reload();
  };

  render() {
    if (!this.state.error) return this.props.children;
    const drafts = hasDrafts();
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-[var(--bg-content)] p-8 text-center">
        <AlertTriangle size={28} className="text-[var(--red)]" />
        <div className="text-[14px] font-semibold">В Kaptan произошла непредвиденная ошибка</div>
        <div className="max-w-md text-[12.5px] text-[var(--text-2)]">Кластеры не затронуты — ничего не изменено.</div>
        <pre className="max-w-lg overflow-auto rounded-md bg-[var(--bg-raised)] px-3 py-2 text-left text-[11px] text-[var(--text-3)]">
          {this.state.error.message}
        </pre>
        <div className="flex items-center gap-2">
          <Btn onClick={this.carryOn}>Попробовать продолжить</Btn>
          <Btn variant="primary" onClick={this.reload}>{drafts ? "Удалить черновики и перезагрузить" : "Перезагрузить"}</Btn>
        </div>
        <div className="max-w-md text-[11.5px] text-[var(--text-3)]">
          {drafts ? "Несохранённые черновики YAML не переживут перезагрузку." : "Продолжить — открыть всё заново из кластера, не перезапуская приложение."}
        </div>
      </div>
    );
  }
}
