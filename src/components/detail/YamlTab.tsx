import { draftKey, useDrafts, type YamlDraft } from "../../store/drafts";
import { useApp, objSessionId } from "../../store/app";
import { useEffect, useMemo, useState } from "react";
import { parseAllDocuments } from "yaml";
import { useQuery } from "@tanstack/react-query";
import { ApiHttpError, api, objectQueryKey, type K8sObject } from "../../lib/api";
import { compactDiff, diffYaml, type YamlDiff } from "../../lib/yamlDiff";
import { rebaseEdit } from "../../lib/yamlRebase";
import { reportFrontend } from "../../lib/report";
import { stringifyResource } from "../../lib/resourceYaml";
import { toast, type ObjRef } from "../../store/app";
import { Btn, Modal, Spinner } from "../../ui/prims";
import { YamlEditor } from "./YamlEditor";
import { AlertTriangle, GitCompareArrows, RefreshCw, Save, ShieldCheck, Undo2 } from "lucide-react";

interface Review {
  object: K8sObject;
  diff: YamlDiff;
  draft: YamlDraft | null;
}

function cleanObject(object: K8sObject): K8sObject {
  const clean = { ...object };
  delete clean.__ctx;
  return clean;
}

function parseOneObject(value: string): K8sObject {
  const documents = parseAllDocuments(value);
  const errors = documents.flatMap((document) => document.errors);
  if (errors.length) throw new Error(errors.map((error) => error.message).join("\n"));
  const objects = documents.map((document) => document.toJS()).filter(Boolean);
  if (objects.length !== 1) {
    throw new Error("Редактор сохраняет только один существующий ресурс. Оставьте здесь ровно один YAML-документ.");
  }
  return objects[0] as K8sObject;
}

export function YamlTab({ objRef }: { objRef: ObjRef }) {
  const key = draftKey(objRef);
  const draft = useDrafts((s) => s.drafts[key]) ?? null;
  const setDraft = (value: YamlDraft | null | ((current: YamlDraft | null) => YamlDraft | null)) => {
    const next = typeof value === "function" ? value(useDrafts.getState().drafts[key] ?? null) : value;
    useDrafts.getState().set(key, next);
    if (next && next.text !== next.baseText) useApp.getState().pinObject(objSessionId(objRef));
  };
  const [discarding, setDiscarding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [validating, setValidating] = useState(false);
  const [validatedText, setValidatedText] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);

  const q = useQuery({
    queryKey: objectQueryKey(objRef.ctx, objRef.gvp, objRef.name, objRef.ns),
    queryFn: () => api.get(objRef.ctx, objRef.gvp, objRef.name, objRef.ns),
    refetchOnWindowFocus: false,
  });

  const live = useMemo(() => {
    if (!q.data) return null;
    const object = cleanObject(q.data);
    return { object, text: stringifyResource(object) };
  }, [q.data]);

  useEffect(() => {
    setReview(null);
    setValidatedText(null);
  }, [objRef.ctx, objRef.name, objRef.ns, objRef.gvp.group, objRef.gvp.version, objRef.gvp.plural]);

  const base = draft?.base ?? live?.object ?? null;
  const baseText = draft?.baseText ?? live?.text ?? "";
  const value = draft?.text ?? live?.text ?? "";
  const dirty = draft !== null && value !== baseText;
  const stale = !!draft && !!live && draft.base.metadata.resourceVersion !== live.object.metadata.resourceVersion;
  const serverValidated = dirty && validatedText === value;

  const openReview = () => {
    if (!base) return;
    try {
      const object = parseOneObject(value);
      setReview({ object, diff: diffYaml(base, object), draft });
    } catch (error: any) {
      toast("err", "Некорректный YAML", error.message);
    }
  };

  const discard = () => {
    setDraft(null);
    setReview(null);
    setDiscarding(false);
    void q.refetch();
  };

  const carryOver = () => {
    if (!review || !draft || !live) return;
    const { value, overridden } = rebaseEdit(draft.base, review.object, live.object);
    const next: YamlDraft = { ref: objRef, text: stringifyResource(value), baseText: live.text, base: live.object };
    setDraft(next);
    setReview({ object: value, diff: diffYaml(live.object, value), draft: next });
    toast(
      overridden.length ? "info" : "ok",
      "Правка перенесена на новую версию",
      overridden.length
        ? `Кластер изменил эти поля тоже — оставлены ваши значения: ${overridden.join(", ")}`
        : "Проверите diff и сохраните.",
    );
  };

  const save = async () => {
    if (!review || !base || !review.diff.changed) return;
    if (review.draft !== (useDrafts.getState().drafts[key] ?? null)) {
      toast("err", "Черновик изменился", "Закройте предпросмотр и проверьте актуальный черновик перед сохранением.");
      return;
    }
    setBusy(true);
    try {
      await api.edit(objRef.ctx, base, review.object, true);
      if (review.draft !== (useDrafts.getState().drafts[key] ?? null)) throw new Error("Черновик изменился во время проверки. Проверьте актуальный черновик перед сохранением.");
      const result = await api.edit(objRef.ctx, base, review.object);
      toast("ok", `Изменения сохранены: ${objRef.name}`, `Применено изменений: ${result.changed}`);
      setReview(null);
      useDrafts.getState().clearIfCurrent(key, review.draft);
      await q.refetch();
    } catch (error: any) {
      const message = error?.message ?? String(error);
      if (error instanceof ApiHttpError && error.status === 409) {
        await q.refetch().catch(() => undefined);
        toast("err", "Ресурс изменился в кластере", "Правку можно перенести на новую версию и сохранить.");
      } else {
        reportFrontend("warning", "YAML не сохранён", `${objRef.ctx} · ${objRef.gvp.kind} ${objRef.ns ? `${objRef.ns}/` : ""}${objRef.name}: ${message}`);
        toast("err", "Не удалось сохранить", message);
      }
    } finally {
      setBusy(false);
    }
  };

  const validate = async () => {
    if (!base || !dirty || stale) return;
    setValidating(true);
    try {
      const object = parseOneObject(value);
      const result = await api.edit(objRef.ctx, base, object, true);
      setValidatedText(value);
      toast("ok", `Validate выполнен: ${objRef.name}`, `Изменений принято server-side dry run: ${result.changed}`);
    } catch (error: any) {
      setValidatedText(null);
      toast("err", "Validate не выполнен", error?.message);
    } finally {
      setValidating(false);
    }
  };

  if (q.isLoading && !draft)
    return (
      <div className="flex items-center justify-center h-40">
        <Spinner />
      </div>
    );

  return (
    <div className="flex h-full flex-col">
      <div className="@container flex flex-wrap items-center gap-2 px-5 py-2 shrink-0">
        <span className="basis-full text-[11.5px] text-[var(--text-3)] @3xl:basis-0 @3xl:grow">
          {stale
            ? "В кластере более новая версия — в Diff правку можно перенести на неё"
            : serverValidated
              ? "Kubernetes принял изменения — пока ничего не сохранено"
              : dirty
              ? "Изменено — сохранятся только изменённые поля"
              : "Live-просмотр — при сохранении меняются только отредактированные поля"}
        </span>
        <Btn onClick={() => void q.refetch()} disabled={busy} title="Загрузить заново из кластера; правка остаётся" aria-label="Обновить">
          <RefreshCw size={12} />
          <span className="hidden @[540px]:inline">Обновить</span>
        </Btn>
        {dirty && (
          <Btn disabled={busy} onClick={() => setDiscarding(true)} title="Отбросить все изменения и вернуться к тому, что в кластере" aria-label="Отменить изменения">
            <Undo2 size={12} />
            <span className="hidden @[540px]:inline">Отменить изменения</span>
          </Btn>
        )}
        <Btn disabled={!dirty} onClick={openReview} title="Показать изменения без сохранения">
          <GitCompareArrows size={12} />
          Diff
        </Btn>
        <Btn disabled={!dirty || stale || validating || busy} onClick={() => void validate()} title="Проверить admission и схему без сохранения">
          {validating ? <Spinner size={11} /> : <ShieldCheck size={12} />}
          {validating ? "Проверка…" : "Validate"}
        </Btn>
        <Btn
          variant="primary"
          disabled={!dirty || busy}
          onClick={openReview}
        >
          <Save size={12} />
          Сохранить
        </Btn>
      </div>
      {q.error && <div className="px-5 py-2 text-[12px] text-[var(--red)]">Не удалось загрузить текущий ресурс: {q.error.message}. Черновик сохранён.</div>}
      <Modal open={discarding} onClose={() => setDiscarding(false)} title="Отменить изменения?" footer={<>
        <Btn onClick={() => setDiscarding(false)}>Оставить изменения</Btn>
        <Btn variant="danger" onClick={discard}>Отменить изменения</Btn>
      </>}>Несохранённые изменения в {objRef.ctx} · {objRef.ns}/{objRef.name} будут потеряны. Редактор вернётся к тому, что сейчас в кластере.</Modal>
      <div className="flex-1 min-h-0 border-t border-[var(--border-subtle)] overflow-hidden">
        <YamlEditor
          value={value}
          readOnly={busy || !base}
          onChange={(text) => {
            setDraft((current) => {
              if (current) return { ...current, text };
              if (!live) return null;
              return { ref: objRef, text, baseText: live.text, base: live.object };
            });
          }}
          basicSetup={{ foldGutter: true, highlightActiveLine: true, lineNumbers: true }}
        />
      </div>

      <Modal
        open={!!review}
        onClose={() => { if (!busy) setReview(null); }}
        title="Проверка изменений YAML"
        width={880}
        footer={
          <>
            <Btn disabled={busy} onClick={() => setReview(null)}>Закрыть</Btn>
            <Btn disabled={busy} onClick={discard} title="Отбросить все изменения и вернуться к тому, что в кластере">Отменить изменения</Btn>
            {stale && (
              <Btn variant="primary" disabled={busy} onClick={carryOver}>
                Перенести правку на новую версию
              </Btn>
            )}
            <Btn variant="primary" disabled={busy || !review?.diff.changed || stale} onClick={save}>
              <Save size={12} />
              Сохранить изменения
            </Btn>
          </>
        }
      >
        {review && <DiffViewer diff={review.diff} stale={stale} />}
      </Modal>
    </div>
  );
}

function DiffViewer({ diff, stale }: { diff: YamlDiff; stale: boolean }) {
  const rows = useMemo(() => compactDiff(diff.lines), [diff.lines]);
  return (
    <div className="space-y-3">
      {stale && (
        <div className="flex gap-2.5 rounded-lg bg-[var(--yellow-soft)] px-3 py-2.5 text-[var(--yellow)]">
          <AlertTriangle size={15} className="mt-[1px] shrink-0" />
          <div className="text-[12.5px] leading-[1.45]">
            Ресурс изменился в кластере после начала редактирования. «Перенести правку на новую версию» соединит вашу
            правку с текущей версией: изменённые вами поля останутся, остальные возьмутся из кластера.
          </div>
        </div>
      )}

      {!diff.changed ? (
        <div className="rounded-[10px] bg-[var(--panel-bg)] px-4 py-8 text-center text-[12.5px] text-[var(--text-2)] hairline">
          Объект Kubernetes не изменился. Форматирование, порядок ключей и комментарии API server не хранит.
        </div>
      ) : (
        <>
          <div className="flex items-center gap-3 text-[12px]">
            <span className="text-[var(--green)]">Добавлено строк: +{diff.additions}</span>
            <span className="text-[var(--red)]">Удалено строк: −{diff.deletions}</span>
            <span className="text-[var(--text-3)]">Пока ничего не сохранено</span>
          </div>
          <div className="selectable max-h-[48vh] overflow-auto rounded-[10px] bg-[var(--panel-bg)] hairline mono text-[12px] leading-[1.55]">
            {rows.map((row, index) => {
              if (row.kind === "gap") {
                return (
                  <div key={`gap-${index}`} className="border-y border-[var(--border-subtle)] bg-[var(--bg-content)] px-3 py-1 text-[var(--text-3)]">
                    ··· строк без изменений: {row.count} ···
                  </div>
                );
              }
              const added = row.kind === "add";
              const removed = row.kind === "remove";
              return (
                <div
                  key={`${index}-${row.kind}`}
                  className={
                    added
                      ? "flex bg-[var(--green-soft)] text-[var(--green)]"
                      : removed
                        ? "flex bg-[var(--red-soft)] text-[var(--red)]"
                        : "flex text-[var(--text-2)]"
                  }
                >
                  <span className="w-11 shrink-0 border-r border-[var(--border-subtle)] px-2 text-right text-[var(--text-3)]">
                    {row.beforeLine ?? ""}
                  </span>
                  <span className="w-11 shrink-0 border-r border-[var(--border-subtle)] px-2 text-right text-[var(--text-3)]">
                    {row.afterLine ?? ""}
                  </span>
                  <span className="w-6 shrink-0 text-center">{added ? "+" : removed ? "−" : " "}</span>
                  <pre className="min-w-max whitespace-pre pr-3">{row.text || " "}</pre>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
