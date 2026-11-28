import { Eraser, FilePlus2, ShieldCheck, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import { parseAllDocuments } from "yaml";
import { api } from "../lib/api";
import { kbd } from "../lib/platform";
import { hasRemovableLiveFields, hasServerManagedFields, removeLiveResourceFields, stringifyResource } from "../lib/resourceYaml";
import { toast, useApp } from "../store/app";
import { Btn, inputCls, Spinner } from "../ui/prims";
import { YamlEditor } from "./detail/YamlEditor";

const TEMPLATES: Record<string, string> = {
  Deployment: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: my-app
  namespace: default
spec:
  replicas: 1
  selector:
    matchLabels:
      app: my-app
  template:
    metadata:
      labels:
        app: my-app
    spec:
      containers:
        - name: app
          image: nginx:latest
          ports:
            - containerPort: 80
`,
  Service: `apiVersion: v1
kind: Service
metadata:
  name: my-service
  namespace: default
spec:
  selector:
    app: my-app
  ports:
    - port: 80
      targetPort: 80
`,
  ConfigMap: `apiVersion: v1
kind: ConfigMap
metadata:
  name: my-config
  namespace: default
data:
  key: value
`,
  Secret: `apiVersion: v1
kind: Secret
metadata:
  name: my-secret
  namespace: default
type: Opaque
stringData:
  username: admin
`,
  Ingress: `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: my-ingress
  namespace: default
spec:
  rules:
    - host: example.local
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: my-service
                port:
                  number: 80
`,
  CronJob: `apiVersion: batch/v1
kind: CronJob
metadata:
  name: my-cron
  namespace: default
spec:
  schedule: "*/5 * * * *"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: Never
          containers:
            - name: job
              image: busybox:1.36
              command: ["sh", "-c", "date"]
`,
};

export function CreateDialog() {
  const open = useApp((s) => s.createOpen);
  const setOpen = useApp((s) => s.setCreateOpen);
  const request = useApp((s) => s.createRequest);
  const active = useApp((s) => s.active);
  const contexts = useApp((s) => s.contexts);
  const [ctx, setCtx] = useState(active[0] ?? "");
  const [text, setText] = useState(TEMPLATES.Deployment);
  const textRef = useRef(text);
  textRef.current = text;
  const initialText = useRef(text);
  const [source, setSource] = useState<string>();
  const [busy, setBusy] = useState<"validate" | "apply" | null>(null);
  const [validation, setValidation] = useState<{ key: string; ok: boolean; detail?: string } | null>(null);
  const editor = useRef<EditorView | null>(null);

  const parsed = useMemo(() => {
    try {
      const documents = parseAllDocuments(text);
      const errors = documents.flatMap((document) => document.errors);
      if (errors.length) throw new Error(errors.map((error) => error.message).join("\n"));
      const objects = documents.map((document) => document.toJS()).filter(Boolean);
      if (!objects.length) throw new Error("Добавьте хотя бы один YAML-документ");
      return { objects, error: "" };
    } catch (error: any) {
      return { objects: [] as any[], error: error?.message ?? String(error) };
    }
  }, [text]);
  const hasManagedFields = parsed.objects.some(hasServerManagedFields);
  const hasRemovableFields = parsed.objects.some(hasRemovableLiveFields);
  const validationKey = `${ctx}:${fingerprint(text)}`;
  const validated = validation?.key === validationKey ? validation : null;

  const validateWithServer = async (showSuccess: boolean) => {
    const result = await api.apply(ctx, parsed.objects, undefined, true);
    const failures = result.results.filter((item) => !item.ok);
    if (failures.length) {
      const detail = failures.map((failure) => `${failure.kind ?? "Ресурс"} ${failure.name ?? ""}: ${failure.error}`).join("\n");
      setValidation({ key: validationKey, ok: false, detail });
      toast("err", "Validate не выполнен", detail);
      return false;
    }
    setValidation({ key: validationKey, ok: true });
    if (showSuccess) toast("ok", "Validate выполнен", `Объектов принято при server-side dry run: ${result.results.length}`);
    return true;
  };

  const removeServerFields = () => {
    if (parsed.error || !hasRemovableFields) return;
    const cleaned = parsed.objects
      .map((object) => stringifyResource(removeLiveResourceFields(object)))
      .join("---\n");
    const view = editor.current;
    if (!view) {
      setText(cleaned);
      return;
    }
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: cleaned },
    });
    view.focus();
  };

  useEffect(() => {
    if (!open) return;
    setCtx(request?.ctx ?? active[0] ?? "");
    initialText.current = request?.text ?? TEMPLATES.Deployment;
    setText(initialText.current);
    setSource(request?.source);
  }, [open, request?.id]);

  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.target instanceof Element && event.target.closest(".cm-editor")) return;
      if (textRef.current !== initialText.current) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape, true);
    return () => window.removeEventListener("keydown", closeOnEscape, true);
  }, [open, setOpen]);

  if (!open) return null;
  return createPortal(
    <section
      className="fixed bottom-0 right-0 top-0 left-[var(--sidebar-width)] z-50 flex min-w-0 flex-col bg-[var(--bg-content)] shadow-[-12px_0_32px_rgba(0,0,0,0.18)]"
      data-modal-open
      aria-label="Создание ресурсов Kubernetes"
    >
      <header className="flex h-[46px] shrink-0 items-center gap-3 border-b border-[var(--border-subtle)] px-4">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent)]">
          <FilePlus2 size={15} />
        </span>
        <div className="min-w-0">
          <div className="text-[13.5px] font-semibold">{source ? "Копирование ресурса" : "Создание ресурсов"}</div>
          <div className="truncate text-[11px] text-[var(--text-3)]">
            {source
              ? hasManagedFields
                ? `На основе ${source} · полный live YAML, удалите серверные поля перед Apply`
                : `На основе ${source} · готово к проверке и Apply`
              : "Опишите один или несколько YAML-документов Kubernetes"}
          </div>
        </div>
        <div className="flex-1" />
        <button
          type="button"
          title="Закрыть (Esc)" aria-label="Закрыть"
          onClick={() => setOpen(false)}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
        >
          <X size={15} />
        </button>
      </header>

      <div className="flex h-10 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--border-subtle)] px-4">
        <span className="mr-1 shrink-0 text-[11.5px] font-semibold text-[var(--text-2)]">Шаблоны</span>
        {Object.keys(TEMPLATES).map((name) => (
          <Btn
            key={name}
            onClick={() => {
              setText(TEMPLATES[name]);
              setSource(undefined);
            }}
            className="h-6 shrink-0 px-2 text-[11.5px]"
          >
            {name}
          </Btn>
        ))}
        <div className="flex-1" />
        <Btn
          disabled={!!parsed.error || !hasRemovableFields}
          onClick={removeServerFields}
          title={`Удалить status, серверные идентификаторы и назначенные сервером поля · ${kbd("Z")} — отменить`}
          className="h-6 shrink-0 px-2 text-[11.5px]"
        >
          <Eraser size={12} />
          Удалить серверные поля
        </Btn>
        <span className="shrink-0 text-[10.5px] text-[var(--text-3)]">{kbd("Z")} — отменить</span>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden bg-[var(--bg-content)]">
        <YamlEditor
          value={text}
          onChange={setText}
          onCreateEditor={(view) => {
            editor.current = view;
          }}
          autoFocus
          basicSetup={{ foldGutter: true, highlightActiveLine: true, lineNumbers: true }}
        />
      </div>

      <footer className="flex min-h-[52px] shrink-0 items-center gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg-content)] px-4">
        <div className="min-w-0 flex-1">
          {parsed.error ? (
            <div className="truncate text-[11.5px] text-[var(--red)]" title={parsed.error}>
              Некорректный YAML: {parsed.error}
            </div>
          ) : hasManagedFields ? (
            <div className="truncate text-[11.5px] text-[var(--yellow)]">
              Найдены поля, которыми управляет сервер, — удалите их перед Apply
            </div>
          ) : (
            <div className={`text-[11.5px] ${validated?.ok === false ? "text-[var(--red)]" : "text-[var(--green)]"}`} title={validated?.detail}>
              {validated?.ok === true
                ? `Validate выполнен · ресурсов: ${parsed.objects.length}`
                : validated?.ok === false
                  ? `Validate не выполнен · ${validated.detail}`
                  : `Готово к Validate · ресурсов: ${parsed.objects.length}`}
            </div>
          )}
        </div>
        <label className="flex shrink-0 items-center gap-2 text-[11.5px] text-[var(--text-3)]">
          Кластер
          <select className={inputCls + " w-[210px]"} value={ctx} onChange={(event) => setCtx(event.target.value)}>
            {contexts.map((context) => (
              <option key={context.name} value={context.name}>
                {context.name}
              </option>
            ))}
          </select>
        </label>
        <Btn onClick={() => setOpen(false)}>Отмена</Btn>
        <Btn
          disabled={!!busy || !!parsed.error || hasManagedFields || !ctx}
          onClick={async () => {
            setBusy("validate");
            try {
              await validateWithServer(true);
            } catch (error: any) {
              toast("err", "Validate не выполнен", error?.message ?? String(error));
            } finally {
              setBusy(null);
            }
          }}
        >
          {busy === "validate" ? <Spinner size={11} /> : <ShieldCheck size={12} />}
          {busy === "validate" ? "Проверка…" : "Validate"}
        </Btn>
        <Btn
          variant="primary"
          disabled={!!busy || !!parsed.error || hasManagedFields || !ctx}
          onClick={async () => {
            setBusy("apply");
            try {
              if (!validated?.ok && !(await validateWithServer(false))) return;
              const result = await api.apply(ctx, parsed.objects);
              const failures = result.results.filter((item) => !item.ok);
              if (failures.length) {
                toast(
                  "err",
                  "Apply не выполнен для части объектов",
                  failures.map((failure) => `${failure.kind} ${failure.name}: ${failure.error}`).join("\n"),
                );
              } else {
                toast("ok", "Apply выполнен", `Объектов: ${result.results.length}`);
                setText(TEMPLATES.Deployment);
                setSource(undefined);
                setOpen(false);
              }
            } catch (error: any) {
              toast("err", "Apply не выполнен", error?.message ?? String(error));
            } finally {
              setBusy(null);
            }
          }}
        >
          {busy === "apply" && <Spinner size={11} />}
          {busy === "apply" ? "Validate и Apply…" : "Apply"}
        </Btn>
      </footer>
    </section>,
    document.body,
  );
}

function fingerprint(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${value.length}:${hash >>> 0}`;
}
