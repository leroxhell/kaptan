import { useQuery } from "@tanstack/react-query";
import { clsx } from "clsx";
import { ArrowUp, Copy, Download, Eye, File as FileIcon, FileCode2, Folder, Home, Link2, Plus, RefreshCw, ScrollText, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { api, type K8sObject, type PodFile, type PodFileQuery } from "../../lib/api";
import { writeClipboardText } from "../../lib/clipboard";
import { saveResponse } from "../../lib/download";
import { fmtBytes } from "../../lib/format";
import {
  DEFAULT_HELPER_IMAGE, HELPER_MOUNT, browsingPod, downloadName, firstContainer, helperPlan, helperPodFor, helperPodName,
  joinPath, looksLike, parentPath, pickMount, podContainers, podIsRunning, pvcMounts, resolvePath, shortModified,
  NO_PLAN, type HelperPlan, type VolumeMount,
} from "../../lib/podFiles";
import { RES } from "../../data/registry";
import { toast, useApp, type ObjRef } from "../../store/app";
import { FilterSelect } from "../../ui/FilterSelect";
import { Btn, Empty, Field, IconBtn, Modal, Pill, Spinner, inputCls } from "../../ui/prims";
import { targetLabel, useDialogs } from "../actions";

const FOLDER_STAYS_FRESH = 15_000;
const REMEMBERED_FOR = 5 * 60_000;
const ROWS_SHOWN = 500;

const lastFolder = new Map<string, string>();
const lastContainer = new Map<string, string>();

interface Target {
  ctx: string;
  ns: string;
  pod: string;
  container: string;
  root?: string;
}

const iconOf = (file: PodFile) => (file.isDir ? Folder : { code: FileCode2, log: ScrollText, file: FileIcon }[looksLike(file.name)]);

function decode(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

function FileBrowser({ target, active, leading }: { target: Target; active: boolean; leading?: ReactNode }) {
  const root = target.root ?? "/";
  const place = `${target.ctx}\n${target.ns}\n${target.pod}\n${target.container}\n${root}`;
  const [path, setPath] = useState(() => lastFolder.get(place) ?? root);
  const [typed, setTyped] = useState(path);
  const [filter, setFilter] = useState("");
  const [preview, setPreview] = useState<PodFile | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  useEffect(() => setTyped(path), [path]);
  useEffect(() => {
    lastFolder.set(place, path);
  }, [place, path]);
  useEffect(() => setFilter(""), [path]);

  const inFolder: PodFileQuery = { ns: target.ns, pod: target.pod, container: target.container, path, ...(target.root ? { root: target.root } : {}) };
  const q = useQuery({
    queryKey: ["pod-files", target.ctx, target.ns, target.pod, target.container, path],
    queryFn: ({ signal }) => api.podFiles(target.ctx, inFolder, signal),
    enabled: active,
    retry: false,
    staleTime: FOLDER_STAYS_FRESH,
    gcTime: REMEMBERED_FOR,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const go = (asked: string) => {
    const next = resolvePath(root, asked);
    if (!next) {
      toast("err", "Такого пути здесь нет", root === "/" ? "Путь должен начинаться с /." : `Путь должен начинаться с / и лежать внутри ${root}.`);
      setTyped(path);
      return;
    }
    setPath(next);
  };

  const download = async (file: PodFile, at: string) => {
    const name = downloadName(file);
    setDownloading(name);
    try {
      const bytes = await saveResponse(await api.podFileDownload(target.ctx, { ...inFolder, path: at }, file.isDir), name);
      toast("ok", `Скачано: ${name}`, `${fmtBytes(bytes)} · папка загрузок`);
    } catch (error: any) {
      toast("err", `Не удалось скачать: ${name}`, error?.message ?? String(error));
    } finally {
      setDownloading(null);
    }
  };

  const files = q.data?.items ?? [];
  const needle = filter.trim().toLowerCase();
  const shown = needle ? files.filter((file) => file.name.toLowerCase().includes(needle)) : files;
  const fresh = !!q.data && q.data.path === path;

  return (
    <div className="@container flex h-full min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 px-5 py-2">
        {leading}
        <IconBtn className="h-7 w-7 shrink-0" title="На уровень выше" disabled={path === root} onClick={() => go(parentPath(path))}>
          <ArrowUp size={13} />
        </IconBtn>
        <IconBtn className="h-7 w-7 shrink-0" title={root === "/" ? "В корень" : `В начало тома: ${root}`} disabled={path === root} onClick={() => go(root)}>
          <Home size={13} />
        </IconBtn>
        <input
          aria-label="Путь в container"
          className={`${inputCls} mono h-7 min-w-0 flex-1`}
          value={typed}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") go(typed);
            else if (event.key === "Escape") {
              setTyped(path);
              event.currentTarget.blur();
            }
          }}
        />
        {files.length > 50 && (
          <input
            aria-label="Фильтр файлов"
            placeholder="Фильтр…"
            className={`${inputCls} h-7 w-[130px] shrink-0`}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        )}
        <IconBtn className="h-7 w-7 shrink-0" title="Обновить" disabled={!active || q.isFetching} onClick={() => void q.refetch()}>
          <RefreshCw size={13} className={q.isFetching ? "animate-spin" : undefined} />
        </IconBtn>
      </div>

      {q.error && (
        <div role="alert" className="mx-5 mb-2 flex items-center gap-3 rounded-lg bg-[var(--red-soft)] px-3 py-2 text-[12px] text-[var(--red)]">
          <span className="min-w-0 flex-1">Не удалось прочитать папку: {q.error.message}</span>
          <Btn onClick={() => void q.refetch()}>Повторить</Btn>
        </div>
      )}
      {fresh && q.data.truncated && <div className="mx-5 mb-2 text-[11.5px] text-[var(--yellow)]">Папка слишком большая — показана только часть.</div>}
      {fresh && shown.length > ROWS_SHOWN && <div className="mx-5 mb-2 text-[11.5px] text-[var(--text-3)]">Показаны первые {ROWS_SHOWN} из {shown.length} — уточните фильтром.</div>}

      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-left whitespace-nowrap">
          <thead className="sticky top-0 z-10 bg-[var(--bg-raised)]">
            <tr>
              <th className="h-8 px-5 text-[11.5px] font-medium text-[var(--text-3)]">ИМЯ</th>
              <th className="h-8 px-3 text-right text-[11.5px] font-medium text-[var(--text-3)]">РАЗМЕР</th>
              <th className="h-8 px-3 text-[11.5px] font-medium text-[var(--text-3)]">ИЗМЕНЁН</th>
              <th className="hidden h-8 px-3 text-[11.5px] font-medium text-[var(--text-3)] @[600px]:table-cell">ПРАВА</th>
              <th className="hidden h-8 px-3 text-[11.5px] font-medium text-[var(--text-3)] @[740px]:table-cell">ВЛАДЕЛЕЦ</th>
              <th className="h-8 w-[62px]" />
            </tr>
          </thead>
          <tbody>
            {q.isLoading && (
              <tr>
                <td colSpan={6} className="py-10 text-center text-[12px] text-[var(--text-3)]"><Spinner size={13} /> Чтение папки…</td>
              </tr>
            )}
            {fresh && !shown.length && (
              <tr>
                <td colSpan={6} className="text-[var(--text-3)]"><Empty icon={<Folder size={20} />} title={needle ? "Ничего не найдено" : "Папка пуста"} /></td>
              </tr>
            )}
            {fresh && shown.slice(0, ROWS_SHOWN).map((file) => {
              const at = joinPath(path, file.name);
              const Icon = iconOf(file);
              const name = downloadName(file);
              return (
                <tr key={file.name} className={clsx("border-t border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]", preview?.name === file.name && "bg-[var(--accent-soft)]")}>
                  <td className="w-full max-w-0 px-5 py-1.5">
                    {file.isDir ? (
                      <button type="button" className="flex max-w-full items-center gap-2 text-[12.5px] text-[var(--accent)] hover:underline" title={`${file.name} · ${file.mode} · ${file.owner}`} onClick={() => at && go(at)}>
                        <Icon size={14} className="shrink-0 text-[var(--yellow)]" />
                        <span className="truncate">{file.name}</span>
                      </button>
                    ) : (
                      <button type="button" className="group flex max-w-full items-center gap-2 text-[12.5px] hover:text-[var(--accent)]" title={`${file.name} · ${file.mode} · ${file.owner} — открыть`} onClick={() => setPreview(file)}>
                        <Icon size={14} className="shrink-0 text-[var(--text-3)]" />
                        <span className="selectable truncate">{file.name}</span>
                        {file.link && <span className="min-w-0 truncate text-[11.5px] text-[var(--text-3)]">→ {file.link}</span>}
                      </button>
                    )}
                  </td>
                  <td className="px-3 py-1.5 text-right text-[12px] tabular-nums text-[var(--text-2)]">{file.isDir ? "—" : file.size}</td>
                  <td className="px-3 py-1.5 text-[11.5px] text-[var(--text-2)] tabular-nums">{shortModified(file.modified)}</td>
                  <td className="hidden px-3 py-1.5 text-[11.5px] text-[var(--text-2)] mono @[600px]:table-cell">{file.mode}</td>
                  <td className="hidden px-3 py-1.5 text-[11.5px] text-[var(--text-2)] mono @[740px]:table-cell" title={file.owner}>{file.owner}</td>
                  <td className="px-2 py-1.5">
                    <div className="flex items-center justify-end gap-0.5">
                      {file.link && (
                        <IconBtn className="h-6 w-6" title={`Перейти по ссылке в ${file.name}`} onClick={() => at && go(at)}>
                          <Link2 size={12} />
                        </IconBtn>
                      )}
                      {!file.isDir && (
                        <IconBtn className="h-6 w-6" title="Открыть" onClick={() => setPreview(file)}>
                          <Eye size={13} />
                        </IconBtn>
                      )}
                      <IconBtn className="h-6 w-6" title={file.isDir ? "Скачать папку архивом tar" : "Скачать"} disabled={!active || downloading !== null} onClick={() => at && void download(file, at)}>
                        {downloading === name ? <Spinner size={12} /> : <Download size={13} />}
                      </IconBtn>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {preview && (
        <FilePreview
          target={target}
          path={joinPath(path, preview.name) ?? path}
          file={preview}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
}

function FilePreview({ target, path, file, onClose }: { target: Target; path: string; file: PodFile; onClose: () => void }) {
  const q = useQuery({
    queryKey: ["pod-file", target.ctx, target.ns, target.pod, target.container, path],
    queryFn: ({ signal }) => api.podFileRead(target.ctx, { ns: target.ns, pod: target.pod, container: target.container, path }, signal),
    retry: false,
    staleTime: FOLDER_STAYS_FRESH,
    gcTime: REMEMBERED_FOR,
  });
  const text = useMemo(() => (q.data && !q.data.binary ? new TextDecoder().decode(decode(q.data.data)) : ""), [q.data]);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    try {
      const bytes = await saveResponse(await api.podFileDownload(target.ctx, { ns: target.ns, pod: target.pod, container: target.container, path }, false), file.name);
      toast("ok", `Скачано: ${file.name}`, `${fmtBytes(bytes)} · папка загрузок`);
    } catch (error: any) {
      toast("err", `Не удалось скачать: ${file.name}`, error?.message ?? String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={file.name}
      width={880}
      footer={
        <>
          <Btn onClick={onClose}>Закрыть</Btn>
          <Btn
            disabled={!text}
            onClick={() =>
              void writeClipboardText(text).then(
                () => toast("ok", "Содержимое скопировано", file.name),
                (error) => toast("err", "Не удалось скопировать", error?.message),
              )
            }
          >
            <Copy size={12} />
            Копировать
          </Btn>
          <Btn variant="primary" onClick={() => void save()}>
            {saving ? <Spinner size={11} /> : <Download size={12} />}
            Скачать
          </Btn>
        </>
      }
    >
      <div className="select-none break-all text-[11.5px] text-[var(--text-3)] mono">
        {target.pod} · {target.container} · {path}
      </div>
      {q.isLoading && (
        <div className="flex h-32 items-center justify-center">
          <Spinner />
        </div>
      )}
      {q.error && (
        <div role="alert" className="mt-3 flex items-center gap-3 text-[12px] text-[var(--red)]">
          <span className="min-w-0 flex-1">Не удалось прочитать файл: {q.error.message}</span>
          <Btn onClick={() => void q.refetch()}>Повторить</Btn>
        </div>
      )}
      {q.data?.binary && <p className="mt-3 text-[12.5px] text-[var(--text-2)]">Двоичный файл — показать его нельзя, скачать можно.</p>}
      {q.data && !q.data.binary && !text && <p className="mt-3 text-[12.5px] text-[var(--text-2)]">Файл пуст.</p>}
      {text && (
        <>
          {q.data?.truncated && <p className="mt-2 rounded-md bg-[var(--yellow-soft)] px-3 py-2 text-[12px] text-[var(--yellow)]">Файл большой — показано начало. Целиком его забирает кнопка «Скачать».</p>}
          <pre className="mt-3 max-h-[54vh] overflow-auto whitespace-pre-wrap break-words rounded-[10px] bg-[var(--panel-bg)] p-3 text-[12px] leading-[1.55] selectable hairline mono">{text}</pre>
        </>
      )}
    </Modal>
  );
}

export function FilesTab({ objRef, obj, active }: { objRef: ObjRef; obj: K8sObject | null; active: boolean }) {
  return objRef.gvp.kind === "Pod" ? <PodFilesTab objRef={objRef} obj={obj} active={active} /> : <PvcFilesTab objRef={objRef} obj={obj} active={active} />;
}

function PodFilesTab({ objRef, obj, active }: { objRef: ObjRef; obj: K8sObject | null; active: boolean }) {
  const containers = useMemo(() => (obj ? podContainers(obj) : []), [obj]);
  const place = `${objRef.ctx}\n${objRef.ns}\n${objRef.name}`;
  const [chosen, setChosen] = useState<string | null>(() => lastContainer.get(place) ?? null);
  const remember = (name: string) => {
    lastContainer.set(place, name);
    setChosen(name);
  };
  if (!obj) {
    return (
      <div className="flex h-40 items-center justify-center">
        <Spinner />
      </div>
    );
  }
  if (!podIsRunning(obj)) {
    return <Empty icon={<Folder size={20} />} title="Файлы недоступны" hint={`Pod в статусе ${obj.status?.phase ?? "Unknown"}: читать файлы можно только в запущенном Pod.`} />;
  }
  const container = containers.find((entry) => entry.name === chosen && entry.running)?.name ?? firstContainer(obj);
  const running = containers.find((entry) => entry.name === container)?.running === true;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {running ? (
        <FileBrowser
          key={container}
          active={active}
          target={{ ctx: objRef.ctx, ns: objRef.ns!, pod: objRef.name, container }}
          leading={
            <>
              <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">Container</span>
              <FilterSelect aria-label="Container" className="h-7 max-w-[190px]" value={container} onChange={(event) => remember(event.target.value)}>
                {containers.map((entry) => (
                  <option key={entry.name} value={entry.name}>
                    {entry.name}
                    {entry.running ? "" : " · не запущен"}
                  </option>
                ))}
              </FilterSelect>
            </>
          }
        />
      ) : (
        <Empty icon={<Folder size={20} />} title="Container не запущен" hint={`В container «${container}» сейчас ничего не выполняется — читать файлы можно только из запущенного.`} />
      )}
    </div>
  );
}

const BLOCKED: Record<NonNullable<HelperPlan["blocked"]>, string> = {
  block: "У PVC в режиме Block нет файловой системы — показать файлы нельзя.",
  gone: "PVC удаляется или потерян — файлы недоступны.",
  single: "Том ReadWriteOncePod уже подключён к другому Pod: второй Pod подключить к нему нельзя.",
};

function PvcFilesTab({ objRef, obj, active }: { objRef: ObjRef; obj: K8sObject | null; active: boolean }) {
  const ns = objRef.ns ?? obj?.metadata.namespace;
  const [chosen, setChosen] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [image, setImage] = useState(DEFAULT_HELPER_IMAGE);
  const [busy, setBusy] = useState<"create" | "remove" | null>(null);
  const q = useQuery({
    queryKey: ["pvc-mounts", objRef.ctx, ns, objRef.name],
    queryFn: ({ signal }) => api.list(objRef.ctx, RES.pods.gvp, { ns, view: "mounts", signal, maxItems: 10_000 }),
    enabled: active && !!ns && obj?.spec?.volumeMode !== "Block",
    retry: false,
    staleTime: FOLDER_STAYS_FRESH,
    gcTime: REMEMBERED_FOR,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const pods = useMemo(() => (q.data ? [...q.data.items] : []), [q.data]);
  const mounts = useMemo(() => (obj ? pvcMounts(obj, pods) : []), [obj, pods]);
  const plan = useMemo(() => (obj ? helperPlan(obj, pods) : NO_PLAN), [obj, pods]);
  const helper = obj ? helperPodFor(obj, pods) : undefined;
  const starting = !!helper && !["Running", "Succeeded", "Failed"].includes(helper.status?.phase ?? "");
  const settled = !!helper && helper.status?.phase === "Running" && mounts.some((mount) => mount.podName === helper.metadata.name && mount.running);
  useEffect(() => {
    if (!active || !starting || settled) return;
    const timer = setInterval(() => void q.refetch(), 5000);
    return () => clearInterval(timer);
  }, [active, starting, settled, q.refetch]);

  const helperMount = mounts.find((mount) => mount.podName === helper?.metadata.name);
  const selected = mounts.find((mount) => mount.id === chosen) ?? helperMount ?? pickMount(mounts, "");
  const canCreate = !!obj && !!ns && !plan.blocked && !helper && !q.isFetching && !q.error;

  const createHelper = async () => {
    if (!obj || !ns || plan.blocked) return;
    setBusy("create");
    try {
      const result = await api.apply(objRef.ctx, [browsingPod(obj, image.trim(), plan)], ns);
      const failure = result.results.find((item) => !item.ok);
      if (failure) throw new Error(failure.error ?? "Kubernetes не принял объект");
      setCreateOpen(false);
      toast("ok", `Apply выполнен: ${helperPodName(obj)}`, "Pod запускается — файлы откроются, когда он станет Running.");
      await q.refetch();
    } catch (error: any) {
      toast("err", "Apply не выполнен", error?.message ?? String(error));
    } finally {
      setBusy(null);
    }
  };

  const askRemove = () => {
    if (!obj || !helper || !ns) return;
    const name = helper.metadata.name ?? "";
    useDialogs.getState().setConfirm({
      title: `Delete Pod`,
      message: `Удалить служебный Pod ${targetLabel({ ctx: objRef.ctx, ns, name })}? PVC и его файлы это не затрагивает.`,
      confirmLabel: "Delete",
      danger: true,
      run: async () => {
        await api.delete(objRef.ctx, RES.pods.gvp, name, ns, helper.metadata.uid ?? "");
        toast("ok", `Delete выполнен: ${name}`);
        await q.refetch();
      },
    });
  };

  if (!obj || !ns) {
    return (
      <div className="flex h-40 items-center justify-center">
        <Spinner />
      </div>
    );
  }
  if (plan.blocked === "block") {
    return <Empty icon={<Folder size={20} />} title="Файлы недоступны" hint={BLOCKED.block} />;
  }

  const helperName = helper?.metadata.name ?? "";
  const selectedMount: VolumeMount | undefined = selected;
  const stillToCome = helperMount && selectedMount?.id === helperMount.id
    ? helper?.status?.phase === "Failed" || helper?.status?.phase === "Succeeded"
      ? "Служебный Pod остановился, не открыв том. Причина — в его Events."
      : "Как только он станет Running, папка тома откроется сама."
    : undefined;
  const nothingRunning = q.error
    ? { title: "Не удалось найти Pod с этим PVC", hint: q.error.message }
    : mounts.length
      ? { title: "Нет запущенного Pod с этим PVC", hint: "Файлы лежат на томе, и прочитать их можно только из запущенного Pod, который его монтирует." }
      : { title: "Нет Pod с этим PVC", hint: "Файлы лежат на томе, и прочитать их можно только из Pod, который его монтирует. Можно запустить для этого служебный Pod — кнопкой выше." };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-2 px-5 pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11.5px] text-[var(--text-3)]">Открыть через</span>
          {mounts.length ? (
            <FilterSelect aria-label="Pod и точка монтирования" className="h-7 min-w-0 max-w-full flex-1" value={selectedMount?.id ?? ""} onChange={(event) => setChosen(event.target.value)}>
              {mounts.map((mount) => (
                <option key={mount.id} value={mount.id}>
                  {mount.podName} / {mount.container} / {mount.path}
                  {mount.readOnly ? " · ro" : ""}
                  {mount.running ? "" : " · не запущен"}
                </option>
              ))}
            </FilterSelect>
          ) : (
            <span className="text-[12px] text-[var(--text-2)]">{q.isLoading || q.isFetching ? "Поиск Pod с этим PVC…" : "нет Pod с этим PVC"}</span>
          )}
          {helper ? (
            <Btn disabled={busy !== null || !!helper.metadata?.deletionTimestamp} onClick={askRemove}>
              <Trash2 size={12} />
              Удалить служебный Pod
            </Btn>
          ) : (
            <Btn variant={selectedMount?.running ? "default" : "primary"} disabled={!canCreate || busy !== null} onClick={() => setCreateOpen(true)}>
              <Plus size={12} />
              Создать служебный Pod
            </Btn>
          )}
        </div>
        {plan.blocked && <p className="text-[12px] text-[var(--yellow)]">{BLOCKED[plan.blocked]}</p>}
        {helper && (
          <p className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-2)]">
            <span>
              Служебный Pod <span className="selectable">{helperName}</span>
              {starting ? " запускается…" : helper.status?.phase === "Failed" || helper.status?.phase === "Succeeded" ? " остановился" : ""}
            </span>
            <Btn onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.pods.gvp, ns, name: helperName }, "events")}>Events</Btn>
          </p>
        )}
        {selectedMount?.readOnly && <div><Pill tone="gray">Только чтение</Pill></div>}
        {selectedMount?.subPath && <p className="text-[12px] text-[var(--text-2)]">Pod монтирует только подпуть {selectedMount.subPath} — остальное в томе отсюда не видно.</p>}
      </div>
      {selectedMount?.running ? (
        <FileBrowser
          key={selectedMount.id}
          active={active}
          target={{ ctx: objRef.ctx, ns, pod: selectedMount.podName, container: selectedMount.container, root: selectedMount.path }}
        />
      ) : (
        <Empty
          icon={<Folder size={20} />}
          title={selectedMount ? `Pod ${selectedMount.podName} не запущен` : nothingRunning.title}
          hint={selectedMount ? stillToCome ?? `Container «${selectedMount.container}» сейчас ничего не выполняется. Выберите другой Pod в списке выше или запустите служебный.` : nothingRunning.hint}
        />
      )}

      <Modal
        open={createOpen}
        onClose={() => (busy ? undefined : setCreateOpen(false))}
        title="Создать служебный Pod"
        footer={
          <>
            <Btn disabled={busy !== null} onClick={() => setCreateOpen(false)}>Отмена</Btn>
            <Btn variant="primary" disabled={busy !== null || !image.trim() || !canCreate} onClick={() => void createHelper()}>
              {busy === "create" ? <Spinner size={11} /> : null}
              Apply
            </Btn>
          </>
        }
      >
        <p className="text-[12.5px] leading-relaxed text-[var(--text-2)]">
          В namespace {ns} будет создан Pod <span className="selectable text-[var(--text)]">{helperPodName(obj)}</span>: он монтирует PVC {objRef.name} в {HELPER_MOUNT} и больше ничего не делает.
          Когда файлы перестанут быть нужны, удалите его кнопкой «Удалить служебный Pod». Сам PVC и его данные это не затрагивает.
        </p>
        {plan.node && <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--text-2)]">Том ReadWriteOnce подключён к одной ноде — Pod будет запущен на ноде {plan.node}.</p>}
        <div className="mt-3">
          <Field label="Образ" htmlFor="pvc-helper-image">
            <input id="pvc-helper-image" className={`${inputCls} mono`} value={image} spellCheck={false} autoComplete="off" onChange={(event) => setImage(event.target.value)} />
          </Field>
          <p className="mt-1.5 text-[11.5px] text-[var(--text-3)]">В образе нужны sleep, ls, cat и tar. Если из кластера недоступен Docker Hub, укажите такой же образ из своего registry.</p>
        </div>
      </Modal>
    </div>
  );
}
