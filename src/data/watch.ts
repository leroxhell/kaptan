import { useEffect, useMemo, useState } from "react";
import { wsUrl, initApi, gvpQuery, type GvpRef, type K8sObject } from "../lib/api";

export interface WatchEntry {
  items: Map<string, K8sObject>;
  ready: boolean;
  error?: string;
  version: number;
}
type Listener = () => void;

export const WARM_MS = 30 * 60_000;
export const MAX_LINGERING = 16;
type Timer = ReturnType<typeof setTimeout>;

export class WatchPool {
  private sockets = new Map<string, WebSocket>();
  private connecting = new Set<string>();
  private entries = new Map<string, WatchEntry>();
  private listeners = new Map<string, Set<Listener>>();
  private pending = new Map<string, Map<string, K8sObject>>();
  private notifyTimer = new Map<string, Timer>();
  private retryTimer = new Map<string, Timer>();
  private lingerTimer = new Map<string, Timer>();
  private lingering = new Map<string, true>();
  private attempts = new Map<string, number>();
  private blocked = new Set<string>();

  key(ctx: string, g: GvpRef, ns?: string | null, fields?: string): string {
    return JSON.stringify([ctx, g.group, g.version, g.plural, g.kind, g.namespaced, g.namespaced ? ns || null : null, fields || null]);
  }
  private entry(key: string): WatchEntry {
    let e = this.entries.get(key);
    if (!e) { e = { items: new Map(), ready: false, version: 0 }; this.entries.set(key, e); }
    return e;
  }
  subscribe(ctx: string, g: GvpRef, fn: Listener, ns?: string | null, fields?: string): () => void {
    const key = this.key(ctx, g, ns, fields);
    clearTimeout(this.lingerTimer.get(key));
    this.lingerTimer.delete(key);
    this.lingering.delete(key);
    let set = this.listeners.get(key);
    if (!set) { set = new Set(); this.listeners.set(key, set); }
    set.add(fn);
    void this.ensure(ctx, g, ns, fields);
    return () => {
      set.delete(fn);
      if (!set.size) {
        clearTimeout(this.lingerTimer.get(key));
        this.lingering.delete(key);
        this.lingering.set(key, true);
        this.lingerTimer.set(key, setTimeout(() => this.teardown(key), WARM_MS));
        while (this.lingering.size > MAX_LINGERING) {
          const oldest = this.lingering.keys().next().value as string;
          this.teardown(oldest);
        }
      }
    };
  }
  private teardown(key: string) {
    const ws = this.sockets.get(key);
    if (ws) { ws.onclose = ws.onmessage = ws.onerror = null; ws.close(); }
    this.sockets.delete(key);
    this.entries.delete(key);
    this.listeners.delete(key);
    this.pending.delete(key);
    this.attempts.delete(key);
    this.blocked.delete(key);
    this.lingering.delete(key);
    for (const timers of [this.notifyTimer, this.retryTimer, this.lingerTimer]) {
      clearTimeout(timers.get(key)); timers.delete(key);
    }
  }
  restart(ctx: string) {
    for (const key of this.entries.keys()) {
      if (JSON.parse(key)[0] !== ctx) continue;
      this.blocked.delete(key);
      this.attempts.delete(key);
      const ws = this.sockets.get(key);
      if (ws) ws.close();
      else {
        const [, group, version, plural, kind, namespaced, ns, fields] = JSON.parse(key);
        clearTimeout(this.retryTimer.get(key)); this.retryTimer.delete(key);
        void this.ensure(ctx, { group, version, plural, kind, namespaced }, ns, fields);
      }
    }
  }
  resumeNow() {
    for (const [key, timer] of [...this.retryTimer]) {
      clearTimeout(timer);
      this.retryTimer.delete(key);
      this.attempts.delete(key);
      const [ctx, group, version, plural, kind, namespaced, ns, fields] = JSON.parse(key);
      void this.ensure(ctx, { group, version, plural, kind, namespaced }, ns, fields);
    }
  }
  private wanted(key: string): boolean {
    return !!this.listeners.get(key)?.size || this.lingering.has(key);
  }
  private notify(key: string) {
    const e = this.entries.get(key);
    if (e) e.version++;
    if (this.notifyTimer.has(key)) return;
    this.notifyTimer.set(key, setTimeout(() => {
      this.notifyTimer.delete(key);
      this.listeners.get(key)?.forEach((fn) => fn());
    }, 150));
  }
  private reconnect(ctx: string, g: GvpRef, ns?: string | null, fields?: string) {
    const key = this.key(ctx, g, ns, fields);
    if (!this.wanted(key) || this.blocked.has(key) || this.retryTimer.has(key)) return;
    const n = Math.min((this.attempts.get(key) ?? 0) + 1, 8);
    this.attempts.set(key, n);
    const delay = Math.min(30_000, 500 * 2 ** n) * (0.8 + Math.random() * 0.4);
    this.retryTimer.set(key, setTimeout(() => {
      this.retryTimer.delete(key);
      void this.ensure(ctx, g, ns, fields);
    }, delay));
  }
  private async ensure(ctx: string, g: GvpRef, ns?: string | null, fields?: string) {
    const key = this.key(ctx, g, ns, fields);
    if (this.sockets.has(key) || this.connecting.has(key) || this.blocked.has(key) || this.retryTimer.has(key) || !this.wanted(key)) return;
    this.connecting.add(key);
    try {
      await initApi();
      if (!this.wanted(key)) return;
      const entry = this.entry(key);
      const ws = new WebSocket(wsUrl(`/api/ctx/${encodeURIComponent(ctx)}/watch?${gvpQuery(g, ns)}${fields ? `&fields=${encodeURIComponent(fields)}` : ""}`));
      this.sockets.set(key, ws);
      ws.onmessage = (ev) => {
        if (this.sockets.get(key) !== ws) return;
        let msg: any;
        try { msg = JSON.parse(ev.data); } catch { return; }
        switch (msg.type) {
          case "snapshot": {
            entry.items = new Map((msg.objects ?? []).filter((o: K8sObject) => o.metadata?.uid).map((o: K8sObject) => [o.metadata.uid, o]));
            this.pending.delete(key);
            entry.ready = true; entry.error = undefined; this.attempts.delete(key);
            this.notify(key); break;
          }
          case "init": this.pending.set(key, new Map()); entry.ready = false; this.notify(key); break;
          case "apply": {
            const uid = msg.object?.metadata?.uid;
            if (!uid) break;
            (this.pending.get(key) ?? entry.items).set(uid, msg.object);
            if (!this.pending.has(key)) this.notify(key);
            break;
          }
          case "delete": {
            const uid = msg.object?.metadata?.uid;
            if (uid) (this.pending.get(key) ?? entry.items).delete(uid);
            this.notify(key); break;
          }
          case "ready": {
            const snapshot = this.pending.get(key);
            if (snapshot) entry.items = snapshot;
            this.pending.delete(key);
            entry.ready = true; entry.error = undefined; this.attempts.delete(key);
            this.notify(key); break;
          }
          case "error": {
            entry.error = msg.message; entry.ready = false;
            if (msg.retry === false) this.blocked.add(key);
            this.notify(key); break;
          }
        }
      };
      ws.onclose = () => {
        if (this.sockets.get(key) !== ws) return;
        this.sockets.delete(key);
        entry.ready = false;
        entry.error ||= "Соединение потеряно — переподключение…";
        this.notify(key);
        this.reconnect(ctx, g, ns, fields);
      };
      ws.onerror = () => { entry.error ||= "Ошибка соединения"; this.notify(key); };
    } catch (error) {
      const entry = this.entry(key);
      entry.ready = false; entry.error = error instanceof Error ? error.message : String(error);
      this.notify(key);
      this.reconnect(ctx, g, ns, fields);
    } finally { this.connecting.delete(key); }
  }
  get(ctx: string, g: GvpRef, ns?: string | null, fields?: string): WatchEntry {
    return this.entries.get(this.key(ctx, g, ns, fields)) ?? EMPTY_ENTRY;
  }
}
const EMPTY_ENTRY: WatchEntry = Object.freeze({ items: new Map<string, K8sObject>(), ready: false, version: 0 });
export const pool = new WatchPool();
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => { if (!document.hidden) pool.resumeNow(); });
}
export interface WatchResult {
  items: K8sObject[];
  byCtx: Map<string, K8sObject[]>;
  ready: boolean;
  errors: { ctx: string; error: string }[];
}

export function watchScopes(g: GvpRef, namespaces: string[]): (string | undefined)[] {
  return g.namespaced && namespaces.length ? [...new Set(namespaces)].sort() : [undefined];
}

export function useWatch(ctxs: string[], g: GvpRef | null, nsFilter: string[] = [], enabled = true, fields?: string): WatchResult {
  const [, bump] = useState(0);
  const scopes = g ? watchScopes(g, nsFilter) : [];
  const identity = JSON.stringify([ctxs, g, scopes, fields]);
  useEffect(() => {
    if (!g || !enabled) return;
    const unsubs = ctxs.flatMap((ctx) => scopes.map((ns) => pool.subscribe(ctx, g, () => bump((v) => v + 1), ns, fields)));
    bump((v) => v + 1);
    return () => unsubs.forEach((u) => u());
  }, [identity, enabled]);
  const versions = JSON.stringify(g ? ctxs.flatMap((ctx) => scopes.map((ns) => pool.get(ctx, g, ns, fields).version)) : []);
  return useMemo(() => {
    const items: K8sObject[] = [], byCtx = new Map<string, K8sObject[]>();
    const errors: WatchResult["errors"] = [];
    let ready = !!g && ctxs.length > 0;
    if (g) for (const ctx of ctxs) {
      const arr: K8sObject[] = [];
      for (const ns of scopes) {
        const e = pool.get(ctx, g, ns, fields);
        if (!e.ready) ready = false;
        if (e.error) errors.push({ ctx, error: `${ns ? `${ns}: ` : ""}${e.error}` });
        for (const obj of e.items.values()) {
          const item = withContext(obj, ctx);
          arr.push(item); items.push(item);
        }
      }
      byCtx.set(ctx, arr);
    }
    return { items, byCtx, ready, errors };
  }, [identity, versions]);
}

const tagged = new WeakMap<K8sObject, K8sObject>();
export function withContext(obj: K8sObject, ctx: string): K8sObject {
  const hit = tagged.get(obj);
  if (hit && (hit as any).__ctx === ctx) return hit;
  const item = { ...obj, __ctx: ctx } as K8sObject;
  tagged.set(obj, item);
  return item;
}

export function useTick(intervalMs = 30_000, enabled = true) {
  const [tick, bump] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => bump((v) => v + 1), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, enabled]);
  return tick;
}

export function useWarm(visible: boolean, ms = WARM_MS): boolean {
  const [warm, setWarm] = useState(visible);
  useEffect(() => {
    if (visible) {
      setWarm(true);
      return;
    }
    const timer = setTimeout(() => setWarm(false), ms);
    return () => clearTimeout(timer);
  }, [visible, ms]);
  return visible || warm;
}
