import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ShieldCheck } from "lucide-react";
import {
  AI_TIME_LIMIT_RANGE,
  AI_TOOL_CALLS_RANGE,
  DEFAULT_AI_OPTIONS,
  aiAutoBudget,
  aiBudget,
  aiSettingsProblems,
  knowledgeError,
  MAX_KNOWLEDGE_BYTES,
  type AiOptions,
  type AiSettings,
  type AiSettingsField,
} from "../lib/aiChat";
import { sameAiEndpoint, validateAiApiKey } from "../lib/aiConnection";
import { isTauri } from "../lib/api";
import { writeClipboardText } from "../lib/clipboard";
import { useAiPanel } from "../store/aiPanel";
import { useAiSettings } from "../store/aiSettings";
import { beginActivity } from "../store/activity";
import { Btn, Spinner } from "../ui/prims";

const LIMIT_FIELDS: AiSettingsField[] = ["context_tokens", "thinking", "max_tool_calls", "time_limit_minutes"];
const FIELD = "ai-chat-field";
const INPUT = `${FIELD} aria-invalid:border-[var(--red)]`;
const RESULT_TONE = { ok: "text-[var(--green)]", warn: "text-[var(--yellow)]", err: "text-[var(--red)]" } as const;

export function AiConnectionForm({ onSaved }: {
  onSaved?: (warning?: string) => void;
}) {
  const saved = useAiSettings((s) => s.settings);
  const savedKey = useAiSettings((s) => s.apiKey);
  const ready = useAiSettings((s) => s.ready);
  const loadError = useAiSettings((s) => s.loadError);
  const { load, save } = useAiSettings.getState();
  const chatBusy = useAiPanel((s) => s.busy);

  const [draft, setDraft] = useState<AiSettings>(saved);
  const [draftKey, setDraftKey] = useState(savedKey);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ tone: "ok" | "warn" | "err"; text: string } | null>(null);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [knowledgeOpen, setKnowledgeOpen] = useState(!!saved.options?.knowledge);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!ready) return;
    setDraft(saved);
    setDraftKey(savedKey);
    setAttempted(false);
    setResult(null);
  }, [ready, saved, savedKey]);

  const options = draft.options ?? DEFAULT_AI_OPTIONS;
  const setOptions = (next: AiOptions) => setDraft({ ...draft, options: next });
  const keyProblem = validateAiApiKey(draftKey.trim());
  const problems = [...aiSettingsProblems(draft), ...(keyProblem ? [{ field: "api_key" as const, message: keyProblem }] : [])];
  const problemFor = (field: AiSettingsField) => (attempted ? problems.find((problem) => problem.field === field)?.message : undefined);
  const urlProblem = problemFor("base_url");

  const revert = () => {
    setDraft(saved);
    setDraftKey(savedKey);
    setAttempted(false);
    setResult(null);
  };
  const dirty = ready && (draft.base_url !== saved.base_url || draft.model !== saved.model || draftKey !== savedKey || JSON.stringify(options) !== JSON.stringify(saved.options ?? DEFAULT_AI_OPTIONS));

  const submit = async () => {
    setAttempted(true);
    if (problems.length) {
      setResult(null);
      if (problems.some((problem) => LIMIT_FIELDS.includes(problem.field))) setLimitsOpen(true);
      if (problems.some((problem) => problem.field === "knowledge")) setKnowledgeOpen(true);
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    setSaving(true);
    setResult(null);
    const finish = beginActivity("Сохранение настроек AI");
    try {
      const { warning } = await save(draft, draftKey.trim());
      setDraftKey(useAiSettings.getState().apiKey);
      setResult({ tone: warning ? "warn" : "ok", text: warning ?? "Настройки сохранены." });
      onSaved?.(warning);
    } catch (cause) {
      setResult({ tone: "err", text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setSaving(false);
      finish();
    }
  };

  return (
    <form ref={formRef} noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <fieldset disabled={!ready || saving} className="space-y-4 disabled:opacity-60">
        <Field label="Базовый URL API" error={urlProblem}>
          {(ids) => (
            <input
              className={INPUT}
              value={draft.base_url}
              onChange={(event) => {
                const base_url = event.target.value;
                if (!sameAiEndpoint(base_url, draft.base_url)) setDraftKey("");
                setDraft({ ...draft, base_url });
              }}
              placeholder="http://localhost:8000/v1"
              autoComplete="off"
              spellCheck={false}
              aria-labelledby={ids.label}
              aria-invalid={!!urlProblem}
              aria-describedby={ids.error}
            />
          )}
        </Field>
        <Field label="Модель" error={problemFor("model")}>
          {(ids) => (
            <input
              className={INPUT}
              value={draft.model}
              onChange={(event) => setDraft({ ...draft, model: event.target.value })}
              placeholder="Имя модели на вашем сервере"
              autoComplete="off"
              spellCheck={false}
              aria-labelledby={ids.label}
              aria-invalid={!!problemFor("model")}
              aria-describedby={ids.error}
            />
          )}
        </Field>
        <Field
          label={<>API-ключ <span className="text-[var(--text-3)]">· необязательно</span></>}
          error={problemFor("api_key")}
          hint={isTauri() && !savedKey && !!draft.model.trim() ? "Если ключ был сохранён в более ранней версии, введите его ещё раз и сохраните настройки." : undefined}
        >
          {(ids) => (
            <input
              type="password"
              className={INPUT}
              value={draftKey}
              onChange={(event) => setDraftKey(event.target.value)}
              placeholder={savedKey ? "Сохранён · введите новый, чтобы заменить" : isTauri() ? "Сохраняется в локальных настройках приложения" : "В браузерном режиме хранится только в памяти"}
              autoComplete="off"
              aria-labelledby={ids.label}
              aria-invalid={!!problemFor("api_key")}
              aria-describedby={ids.error}
            />
          )}
        </Field>

        <details
          open={limitsOpen || problems.some((problem) => LIMIT_FIELDS.includes(problem.field))}
          onToggle={(event) => setLimitsOpen(event.currentTarget.open)}
          className="rounded-lg border border-[var(--border)] p-3"
        >
          <summary className="cursor-pointer font-medium">Настройка локальной модели</summary>
          <div className="mt-3 space-y-3">
            <Field
              label="Контекстное окно · токенов"
              error={problemFor("context_tokens")}
              hint="Укажите лимит, настроенный на сервере. По умолчанию: 16 384. Kaptan оценивает размер запроса, резервирует место для ответа и при необходимости сокращает старые данные. Полные собранные снимки остаются доступны."
            >
              {(ids) => (
                <input
                  type="number"
                  min={8192}
                  max={262144}
                  step={1}
                  className={INPUT}
                  value={options.context_tokens}
                  onChange={(event) => setOptions({ ...options, context_tokens: Number(event.target.value) })}
                  aria-labelledby={ids.label}
                  aria-invalid={!!problemFor("context_tokens")}
                  aria-describedby={ids.error}
                />
              )}
            </Field>
            <LimitFields options={options} onChange={setOptions} problemFor={problemFor} />
            <Field
              label="Рассуждения модели"
              error={problemFor("thinking")}
              hint="При выключенном thinking совместимый chat template Qwen отвечает сразу, без рассуждений. Выберите настройку сервера, если ваше развёртывание не поддерживает эту опцию."
            >
              {(ids) => (
                <select
                  className={INPUT}
                  value={options.thinking}
                  onChange={(event) => setOptions({ ...options, thinking: event.target.value as "server" | "qwen_off" })}
                  aria-labelledby={ids.label}
                  aria-invalid={!!problemFor("thinking")}
                  aria-describedby={ids.error}
                >
                  <option value="server">Настройка сервера · совместимый режим</option>
                  <option value="qwen_off">Qwen · thinking выключен</option>
                </select>
              )}
            </Field>
          </div>
        </details>

        <TeamKnowledge options={options} onChange={setOptions} open={knowledgeOpen} onToggle={setKnowledgeOpen} error={problemFor("knowledge")} />

        {draft.base_url.trim().startsWith("http://") && (
          <p className="rounded-md bg-[var(--yellow-soft)] p-2.5 text-[11px] text-[var(--yellow)]">По HTTP запросы, собранные данные и API-ключ передаются без TLS. Для сервера в сети используйте HTTPS.</p>
        )}

        {!ready && (
          <p role={loadError ? "alert" : "status"} className="text-[11.5px] text-[var(--text-2)]">
            {loadError
              ? <>{loadError}<button type="button" className="ml-2 text-[var(--accent)] underline" onClick={() => void load(true)}>Повторить</button></>
              : <span className="inline-flex items-center gap-2"><Spinner size={12} />Загрузка сохранённых настроек AI…</span>}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Btn variant="primary" type="submit" disabled={chatBusy} title={chatBusy ? "Дождитесь ответа AI: новые настройки начинают новый чат" : undefined}>
            {saving ? "Сохранение…" : "Сохранить настройки"}
          </Btn>
          {dirty && <Btn onClick={revert}>Вернуть сохранённые</Btn>}
          {result && (
            <span role={result.tone === "err" ? "alert" : "status"} className={`text-[11.5px] leading-relaxed ${RESULT_TONE[result.tone]}`}>
              {result.text}
            </span>
          )}
        </div>
      </fieldset>

      <details className="mt-4 rounded-lg border border-[var(--border)] p-3 leading-relaxed text-[var(--text-2)]">
        <summary className="cursor-pointer font-medium text-[var(--text)]">Хранение данных и доступ ассистента</summary>
        <p className="mt-2">
          {isTauri()
            ? "URL, модель, API-ключ и параметры настройки сохраняются без шифрования в локальных настройках приложения и восстанавливаются после перезапуска или обновления Kaptan. Системное хранилище паролей не используется, поэтому запросов доступа к нему не будет. Чтобы удалить ключ, очистите поле и сохраните настройки. При изменении URL API поле ключа очищается."
            : "В браузерном режиме сохраняются только URL, модель и параметры настройки. API-ключ хранится только в памяти."}
          {" "}Переписка и очищенные снимки хранятся только в памяти. Прерванную проверку можно продолжить в течение 5 минут. Сохранение настроек начинает новый чат.
        </p>
        <p className="mt-2 flex items-start gap-1.5"><ShieldCheck size={13} className="mt-0.5 shrink-0 text-[var(--accent)]" />
          <span>
            <strong className="font-semibold text-[var(--text)]">Только чтение.</strong> Ассистент читает метаданные ресурсов, очищенный YAML, статус, Events и ограниченные Logs container в области, показанной в чате, включая кластерные ресурсы в выбранных context. Он не может выполнять команды или изменять ресурсы кластера.
          </span>
        </p>
        <p className="mt-2">
          Значения Secret никогда не запрашиваются. Значения переменных окружения, значения ConfigMap, команды, аргументы, annotations и распознанные учётные данные скрываются. Чувствительный текст в других местах Logs или манифестов может остаться.
        </p>
        <p className="mt-2">Собранные данные отправляются на настроенный вами endpoint. Учётные данные Kubernetes никогда не передаются модели.</p>
      </details>
    </form>
  );
}

function Field({ label, error, hint, children }: {
  label: ReactNode;
  error?: string;
  hint?: ReactNode;
  children: (ids: { label: string; error?: string }) => ReactNode;
}) {
  const id = useId();
  const ids = { label: id, error: error ? `${id}-error` : undefined };
  return (
    <div>
      <span id={ids.label} className="mb-1 block text-[12px] text-[var(--text-2)]">{label}</span>
      {children(ids)}
      {hint && <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-3)]">{hint}</p>}
      {error && <p id={ids.error} role="alert" className="mt-1 text-[11.5px] leading-relaxed text-[var(--red)]">{error}</p>}
    </div>
  );
}

function LimitFields({ options, onChange, problemFor }: { options: AiOptions; onChange: (options: AiOptions) => void; problemFor: (field: AiSettingsField) => string | undefined }) {
  const auto = aiAutoBudget(options.context_tokens);
  const effective = aiBudget(options);
  const set = (key: "max_tool_calls" | "time_limit_minutes", raw: string) => {
    const next = { ...options };
    if (raw.trim() === "") delete next[key];
    else next[key] = Number(raw);
    onChange(next);
  };
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field label="Вызовов инструментов" error={problemFor("max_tool_calls")}>
        {(ids) => (
          <input
            type="number"
            min={AI_TOOL_CALLS_RANGE[0]}
            max={AI_TOOL_CALLS_RANGE[1]}
            step={1}
            className={INPUT}
            value={options.max_tool_calls ?? ""}
            placeholder={`Авто · ${auto.toolCalls}`}
            onChange={(event) => set("max_tool_calls", event.target.value)}
            aria-labelledby={ids.label}
            aria-invalid={!!problemFor("max_tool_calls")}
            aria-describedby={ids.error}
          />
        )}
      </Field>
      <Field label="Время, минут" error={problemFor("time_limit_minutes")}>
        {(ids) => (
          <input
            type="number"
            min={AI_TIME_LIMIT_RANGE[0]}
            max={AI_TIME_LIMIT_RANGE[1]}
            step={1}
            className={INPUT}
            value={options.time_limit_minutes ?? ""}
            placeholder={`Авто · ${auto.minutes}`}
            onChange={(event) => set("time_limit_minutes", event.target.value)}
            aria-labelledby={ids.label}
            aria-invalid={!!problemFor("time_limit_minutes")}
            aria-describedby={ids.error}
          />
        )}
      </Field>
      <p className="col-span-2 text-[11px] leading-relaxed text-[var(--text-3)]">
        Сейчас: до {effective.toolCalls} вызовов инструментов за расследование и {effective.minutes} мин. Пустое поле — автоматически по контекстному окну: чем больше окно, тем больше ресурсов модель успевает прочитать. Объём собранных данных, число снимков и размер ответа тоже растут вместе с окном.
      </p>
    </div>
  );
}

const KNOWLEDGE_EXAMPLE = `# Глоссарий
- DC (дата-центр) = метка ноды topology.kubernetes.io/zone; dc-a — Москва, dc-b — Питер
- prod — context-ы *-prod; stage — *-stage
- Команда платежей — namespace payments-*

# Runbook: OOMKilled
- Сначала сравнить memory limit с usage (query_cluster pod_usage)
- JVM-сервисы: проверить -Xmx относительно limit`;

function TeamKnowledge({ options, onChange, open, onToggle, error }: {
  options: AiOptions;
  onChange: (options: AiOptions) => void;
  open: boolean;
  onToggle: (open: boolean) => void;
  error?: string;
}) {
  const text = options.knowledge ?? "";
  const size = new TextEncoder().encode(text).length;
  const own = knowledgeError(text);
  const [copied, setCopied] = useState(false);
  const id = useId();
  const set = (value: string) => {
    const next = { ...options };
    if (value.trim()) next.knowledge = value; else delete next.knowledge;
    onChange(next);
  };
  return (
    <details open={open || !!error} onToggle={(event) => onToggle(event.currentTarget.open)} className="rounded-lg border border-[var(--border)] p-3">
      <summary className="cursor-pointer font-medium">Знания команды{text ? ` · ${Math.ceil(size / 1024)} KiB` : ""}</summary>
      <div className="mt-3 space-y-2">
        <p className="text-[11px] leading-relaxed text-[var(--text-3)]">Глоссарий и короткие runbook-и вашей команды: какие метки означают дата-центр или команду, какие context — production, что проверять при типовых проблемах. Модель учитывает их при каждом вопросе. Не храните здесь пароли и токены.</p>
        <span id={`${id}-label`} className="block text-[12px] text-[var(--text-2)]">Глоссарий и runbook-и</span>
        <textarea
          className={`${INPUT} min-h-[140px] font-mono text-[11.5px]`}
          value={text}
          placeholder={KNOWLEDGE_EXAMPLE}
          spellCheck={false}
          aria-labelledby={`${id}-label`}
          aria-invalid={!!error}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(event) => set(event.target.value)}
        />
        <div className="flex flex-wrap items-center gap-3 text-[11px]">
          <label className="cursor-pointer text-[var(--accent)] underline">Импорт из файла<input type="file" accept=".md,.txt,text/markdown,text/plain" className="hidden" onChange={async (event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) set(await file.text()); }} /></label>
          {text && <button type="button" className="text-[var(--accent)] underline" onClick={() => void writeClipboardText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>{copied ? "Скопировано" : "Копировать, чтобы поделиться"}</button>}
          {!text && <button type="button" className="text-[var(--accent)] underline" onClick={() => set(KNOWLEDGE_EXAMPLE)}>Вставить пример</button>}
          <span id={error ? `${id}-error` : undefined} role={error ? "alert" : undefined} className={own || error ? "text-[var(--red)]" : "text-[var(--text-3)]"}>{own ?? error ?? `${size.toLocaleString()} / ${MAX_KNOWLEDGE_BYTES.toLocaleString()} байт`}</span>
        </div>
      </div>
    </details>
  );
}
