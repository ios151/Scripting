// 预缓存：把整集下到本机（Scripting 的 VideoPlaybackCache），开播时本机有就放本机的。
// 2026-11-18 用户要「预缓存功能」。播放器的预读缓冲 Scripting 没开放设置，能做的是把整个文件下到本机：
//   - 自动预缓存下一集：看剧时后台把下一集整集下好，点开就是本机文件（开得快、不卡）
//   - 缓存后播放：在线打不开（比如转封装读到一半「Input/output error」）或者很卡时，先整个下到本机再放
// 缓存的地址用不带 PlaySessionId 的直放地址（每次取播放信息 PlaySessionId 都变，带上就永远对不上）；
// 请求头只带 User-Agent（按 UA 拦播放器的服务器，下载也一样拦）。文档：地址 + 请求头一起认文件，换了请求头不复用。
// 同一时间只下一个，其余排队；进度读 getStatus() 的 pendingBytes（还在下的字节数）。
// 纯逻辑（缓存本身注入），离线自测见 _selftest/emby-cache.test.ts。

import { isDirectContainer } from "./delivery";
import { formatBytes } from "./mediainfo";
import { scrubUrls } from "./server";
import type { KeyValueStore } from "./store";
import type { MediaSource } from "./types";

/** 本机缓存里一个下好的文件（VideoPlaybackCachedSource 的子集）：交给播放器 open，用完 dispose */
export interface CachedSource {
  readonly key: string;
  readonly bytes: number;
  dispose(): Promise<void>;
}

/** VideoPlaybackCacheStatus（文档：已完成 / 准备中字节数、预留容量、条目数量和上限） */
export interface CacheStatus {
  /** 下好的文件一共多大 */
  bytes: number;
  /** 正在下载的已下字节数 */
  pendingBytes: number;
  /** 正在下载预留的容量 */
  reservedBytes?: number;
  entries: number;
  /** 被播放器或句柄占用的条目数（这些清不掉） */
  activeLeases?: number;
  /** 正在下载的条目数 */
  preparing?: number;
  maximumBytes: number;
  maximumEntryBytes: number;
}

/** VideoPlaybackCacheEntry：一个下好的文件 */
export interface CacheEntry {
  key: string;
  bytes: number;
  /** Unix 秒 */
  createdAt: number;
  lastAccess: number;
}

/** VideoPlaybackCacheStore 用得到的那几样（自测里换成假的） */
export interface CacheBackend {
  resolve(url: string, options?: { headers?: Record<string, string> }): Promise<CachedSource | null>;
  prepare(url: string, options?: { headers?: Record<string, string> }): Promise<CachedSource>;
  getStatus(): Promise<CacheStatus>;
  getEntries(): Promise<readonly CacheEntry[]>;
  /** 被占用的条目返回 false */
  remove(key: string): Promise<boolean>;
  clear(): Promise<number>;
  cancel(): void;
}

/** 设置页「存储」：占用、文件列表；读不出来时 error 是原因 */
export interface StorageReport {
  status: CacheStatus | null;
  /** 新的在前；name 是下载时记下的片名（之前下的没有，用「未命名」） */
  files: Array<CacheEntry & { name: string }>;
  error: string;
}

/** 下好的文件 → 片名，存在 Storage（缓存条目本身只有 key 和大小） */
export const CACHE_NAMES_KEY = "emby.cacheNames";
const UNNAMED = "未命名";

/** 持久缓存只给已保存的脚本（文档：临时代码须先保存为脚本）；从调试页运行时原生拒开 */
export const CACHE_UNSAVED = "当前运行方式不支持，从脚本列表打开后可用";

/** 原生的「Save the script before opening a persistent media cache.」 */
export function isUnsavedScriptError(error: unknown): boolean {
  return /save the script/i.test(error instanceof Error ? error.message : String(error));
}

/** 缓存出错给人看：没保存的脚本换成说明；别的去掉地址（里面有令牌） */
export function cacheErrorText(error: unknown): string {
  if (isUnsavedScriptError(error)) return CACHE_UNSAVED;
  return scrubUrls(error instanceof Error ? error.message : String(error));
}

/** 「1.2 GB / 16 GB」 */
export function usageText(s: Pick<CacheStatus, "bytes" | "maximumBytes">): string {
  const used = formatBytes(s.bytes) || "0 MB";
  return s.maximumBytes > 0 ? `${used} / ${formatBytes(s.maximumBytes)}` : used;
}

/** 已用占容量的比例（0–1） */
export function usageFraction(s: Pick<CacheStatus, "bytes" | "maximumBytes">): number {
  return s.maximumBytes > 0 ? Math.min(1, Math.max(0, s.bytes / s.maximumBytes)) : 0;
}

/** 文件那一行的小字：「2.3 GB · 11月19日」 */
export function entryDetail(e: Pick<CacheEntry, "bytes" | "createdAt">): string {
  const size = formatBytes(e.bytes) || "0 MB";
  if (!(e.createdAt > 0)) return size;
  const d = new Date(e.createdAt * 1000);
  return `${size} · ${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 认一个缓存文件：地址 + 请求头 */
export interface CacheRequest {
  url: string;
  headers?: Record<string, string>;
}

export type CacheJobState = "waiting" | "downloading" | "ready" | "failed" | "cancelled";

export interface CacheJob {
  key: string;
  title: string;
  /** 文件总大小（服务器说的）；0 = 不知道 */
  total: number;
  /** 已经下了多少 */
  done: number;
  state: CacheJobState;
  error: string;
}

export interface CacheClock {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

/** 缓存键：地址 + 请求头（按名字排好，同一套请求头顺序不同也算一个） */
export function cacheKeyOf(request: CacheRequest): string {
  const entries = Object.entries(request.headers ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.length > 0 ? `${request.url}#${JSON.stringify(entries)}` : request.url;
}

/** 缓存时的请求头：User-Agent（空串 = 不带）+ 要带的登录请求头（开了「带上登录信息播放」时） */
export function cacheHeaders(userAgent: string, extra?: Record<string, string>): Record<string, string> | undefined {
  const headers = { ...(extra ?? {}), ...(userAgent ? { "User-Agent": userAgent } : {}) };
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * 一个片源的缓存地址：不带 PlaySessionId 的直放地址（staticUrl 由接口层拼，见 client.ts staticStreamUrl）。
 * 片源不能直接放（容器本机不认）返回 null
 */
export function cacheRequestFor(
  source: Pick<MediaSource, "Id" | "Container">,
  staticUrl: (mediaSourceId: string, container: string | undefined) => string,
  userAgent: string,
  extraHeaders?: Record<string, string>,
): CacheRequest | null {
  // 本机能直接放的容器才值得缓存原文件（别的反正要服务器转码）
  if (!source.Id || !isDirectContainer(source.Container)) return null;
  const headers = cacheHeaders(userAgent, extraHeaders);
  return { url: staticUrl(source.Id, source.Container), ...(headers ? { headers } : {}) };
}

/** 各项下载「是什么状态」的摘要：页面只在状态变了时才重画（进度每秒变，交给显示进度的小组件自己订阅） */
export function jobStatesKey(jobs: readonly CacheJob[]): string {
  return jobs.map((j) => `${j.key}=${j.state}`).join("|");
}

/** 下了百分之几（往下取整，最多 100）；总大小不知道是 null */
function percentOf(job: Pick<CacheJob, "done" | "total">): number | null {
  return job.total > 0 ? Math.min(100, Math.floor((job.done / job.total) * 100)) : null;
}

/** 进度给人看：「1.2 GB / 23.4 GB · 5%」「下载中 1.2 GB」 */
export function progressText(job: Pick<CacheJob, "done" | "total">): string {
  const pct = percentOf(job);
  if (pct !== null) return `${formatBytes(job.done) || "0 MB"} / ${formatBytes(job.total)} · ${pct}%`;
  return job.done > 0 ? `下载中 ${formatBytes(job.done)}` : "下载中";
}

/**
 * 进度条下面右边那行小字：下一集预加载到哪了（看得出预加载有没有在下、下没下好）——
 * 「下一集 等待缓存」「下一集 缓存 42%」「下一集 已缓存」「下一集 缓存失败」（原因在播放信息「下一集缓存」）；没在下、取消了是空串
 */
export function nextCacheCaption(job: Pick<CacheJob, "state" | "done" | "total"> | null): string {
  if (!job) return "";
  switch (job.state) {
    case "waiting":
      return "下一集 等待缓存";
    case "downloading": {
      const pct = percentOf(job);
      if (pct !== null) return `下一集 缓存 ${pct}%`;
      return job.done > 0 ? `下一集 缓存中 ${formatBytes(job.done)}` : "下一集 缓存中";
    }
    case "ready":
      return "下一集 已缓存";
    case "failed":
      return "下一集 缓存失败";
    default:
      return "";
  }
}

/** 一项下载的状态给人看：「排队中」「1.2 GB / 2.3 GB · 52%」「已下好（2.3 GB）」「没下成：原因」「已取消」 */
export function jobStateText(job: CacheJob): string {
  switch (job.state) {
    case "waiting":
      return "排队中";
    case "downloading":
      return progressText(job);
    case "ready": {
      const size = formatBytes(job.total || job.done);
      return size ? `已下好（${size}）` : "已下好";
    }
    case "failed":
      return `没下成：${job.error || "原因不明"}`;
    default:
      return "已取消";
  }
}

const RECENT_JOBS = 10;

interface Queued {
  key: string;
  request: CacheRequest;
}

export class PrecacheManager {
  private jobs: CacheJob[] = [];
  private readonly queue: Queued[] = [];
  private running: string | null = null;
  private cancelling = false;
  private readonly listeners = new Set<(jobs: CacheJob[]) => void>();

  /** backend：打开本机缓存（这版 Scripting 没有缓存功能时给 null，打不开时 reject）；names：记片名用的存储 */
  constructor(
    private readonly backend: () => Promise<CacheBackend | null>,
    private readonly clock: CacheClock,
    private readonly pollMs = 1000,
    private readonly names: KeyValueStore | null = null,
  ) {}

  get list(): CacheJob[] {
    return this.jobs;
  }

  jobOf(request: CacheRequest): CacheJob | null {
    const key = cacheKeyOf(request);
    return this.jobs.find((j) => j.key === key) ?? null;
  }

  subscribe(listener: (jobs: CacheJob[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 本机有这个文件就返回它（播放器 open 用，open 之后 dispose）；没有 / 查不了返回 null */
  async lookup(request: CacheRequest): Promise<CachedSource | null> {
    try {
      const b = await this.backend();
      if (!b) return null;
      return await b.resolve(request.url, request.headers ? { headers: request.headers } : undefined);
    } catch {
      return null;
    }
  }

  /** 排队下载；同一个文件已经在排 / 在下就不重复，返回它的状态 */
  request(request: CacheRequest, meta: { title: string; total: number }): CacheJob {
    const key = cacheKeyOf(request);
    const existing = this.jobs.find((j) => j.key === key && (j.state === "waiting" || j.state === "downloading"));
    if (existing) return existing;
    const job: CacheJob = { key, title: meta.title, total: Math.max(0, meta.total || 0), done: 0, state: "waiting", error: "" };
    this.jobs = [job, ...this.jobs.filter((j) => j.key !== key)].slice(0, RECENT_JOBS);
    this.queue.push({ key, request });
    this.emit();
    void this.pump();
    return job;
  }

  /** 等这个文件下完：true = 下好了；false = 失败 / 取消了 */
  wait(request: CacheRequest): Promise<boolean> {
    const key = cacheKeyOf(request);
    const settled = (j: CacheJob | undefined) => !j || j.state === "ready" || j.state === "failed" || j.state === "cancelled";
    const now = this.jobs.find((j) => j.key === key);
    if (settled(now)) return Promise.resolve(now?.state === "ready");
    return new Promise((resolve) => {
      const off = this.subscribe((jobs) => {
        const j = jobs.find((x) => x.key === key);
        if (!settled(j)) return;
        off();
        resolve(j?.state === "ready");
      });
    });
  }

  /** 取消：给了地址只取消这一个，不给就全部取消（正在下的、排着的） */
  cancel(request?: CacheRequest): void {
    const key = request ? cacheKeyOf(request) : null;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (key === null || this.queue[i].key === key) {
        this.update(this.queue[i].key, { state: "cancelled" });
        this.queue.splice(i, 1);
      }
    }
    if (this.running && (key === null || this.running === key)) {
      this.cancelling = true;
      void this.backend()
        .then((b) => b?.cancel())
        .catch(() => undefined);
    }
  }

  /** 设置页「存储」：占用 + 文件列表（顺手清掉已经不在缓存里的片名）；读不出来时带原因 */
  async readStorage(): Promise<StorageReport> {
    try {
      const b = await this.backend();
      if (!b) return { status: null, files: [], error: "这版 Scripting 没有本机缓存" };
      const [status, entries] = await Promise.all([b.getStatus(), b.getEntries()]);
      const names = this.readNames();
      const kept: Record<string, string> = {};
      const files = [...entries]
        .sort((x, y) => y.createdAt - x.createdAt)
        .map((e) => {
          const name = names[e.key];
          if (name) kept[e.key] = name;
          return { ...e, name: name || UNNAMED };
        });
      if (Object.keys(kept).length !== Object.keys(names).length) this.names?.set(CACHE_NAMES_KEY, kept);
      return { status, files, error: "" };
    } catch (error) {
      return { status: null, files: [], error: cacheErrorText(error) || "读取失败" };
    }
  }

  /** 删一个下好的文件；正被播放器占用时返回 false */
  async remove(key: string): Promise<boolean> {
    const b = await this.backend();
    if (!b) return false;
    const ok = await b.remove(key);
    if (ok) {
      const names = this.readNames();
      if (key in names) {
        delete names[key];
        this.names?.set(CACHE_NAMES_KEY, names);
      }
    }
    return ok;
  }

  /** 全部取消并清空本机缓存（被占用的保留）；返回删掉的文件数 */
  async clear(): Promise<number> {
    this.cancel();
    const b = await this.backend();
    if (!b) return 0;
    const n = await b.clear();
    this.jobs = this.jobs.filter((j) => j.state === "waiting" || j.state === "downloading");
    this.emit();
    return n;
  }

  private readNames(): Record<string, string> {
    const raw = this.names?.get<Record<string, string>>(CACHE_NAMES_KEY);
    return raw && typeof raw === "object" ? { ...raw } : {};
  }

  private rememberName(key: string, title: string): void {
    if (!this.names || !key || !title) return;
    this.names.set(CACHE_NAMES_KEY, { ...this.readNames(), [key]: title });
  }

  /** 改一项；什么都没变就不通知（进度没动的那几秒别让页面白白重画） */
  private update(key: string, patch: Partial<CacheJob>): void {
    const current = this.jobs.find((j) => j.key === key);
    if (!current) return;
    const keys = Object.keys(patch) as (keyof CacheJob)[];
    if (keys.every((k) => current[k] === patch[k])) return;
    this.jobs = this.jobs.map((j) => (j.key === key ? { ...j, ...patch } : j));
    this.emit();
  }

  private emit(): void {
    const snapshot = this.jobs;
    for (const listener of [...this.listeners]) listener(snapshot);
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    const next = this.queue.shift();
    if (!next) return;
    this.running = next.key;
    this.cancelling = false;
    const { key, request } = next;
    let timer: unknown;
    try {
      const b = await this.backend();
      if (!b) {
        this.update(key, { state: "failed", error: "这版 Scripting 不能缓存到本机" });
        return;
      }
      const total = this.jobs.find((j) => j.key === key)?.total ?? 0;
      const limit = await b.getStatus().then(
        (s) => s.maximumEntryBytes,
        () => 0,
      );
      if (total > 0 && limit > 0 && total > limit) {
        this.update(key, { state: "failed", error: `文件 ${formatBytes(total)}，超过缓存单个文件的上限 ${formatBytes(limit)}` });
        return;
      }
      // 上面等打开缓存、读上限的这会儿可能已经点了取消：那时还没开始下，cancel 叫不停，这里自己停
      if (this.cancelling) {
        this.update(key, { state: "cancelled" });
        return;
      }
      this.update(key, { state: "downloading" });
      const poll = () => {
        timer = this.clock.setTimer(() => {
          void b
            .getStatus()
            .then((s) => {
              if (this.running !== key) return;
              const job = this.jobs.find((j) => j.key === key);
              const done = job && job.total > 0 ? Math.min(job.total, s.pendingBytes) : s.pendingBytes;
              this.update(key, { done });
              poll();
            })
            .catch(() => {
              if (this.running === key) poll();
            });
        }, this.pollMs);
      };
      poll();
      const source = await b.prepare(request.url, request.headers ? { headers: request.headers } : undefined);
      await source.dispose().catch(() => undefined);
      const job = this.jobs.find((j) => j.key === key);
      this.rememberName(source.key, job?.title ?? "");
      const size = source.bytes || job?.total || 0;
      this.update(key, { state: "ready", done: size, total: job?.total || size });
    } catch (error) {
      if (this.cancelling) this.update(key, { state: "cancelled" });
      // 系统的错误文字有时带请求地址（里面有令牌）：只留域名
      else this.update(key, { state: "failed", error: cacheErrorText(error) });
    } finally {
      if (timer !== undefined) this.clock.clearTimer(timer);
      this.running = null;
      this.cancelling = false;
      void this.pump();
    }
  }
}
