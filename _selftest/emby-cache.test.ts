// 离线自测：预缓存（core/precache.ts）——缓存地址怎么算、下载排队、进度、上限、取消、失败、查本机有没有。
//   npx -y -p tsx tsx _selftest/emby-cache.test.ts
// 本机缓存（VideoPlaybackCache）换成假的；不验证：真的下载、真的存到本机、播放器能不能放本机文件——那些要真机。

import { formatBytes } from "../Emby/core/mediainfo";
import { CACHE_NAMES_KEY, CACHE_UNSAVED, PrecacheManager, cacheErrorText, cacheKeyOf, isUnsavedScriptError, cacheRequestFor, entryDetail, jobStateText, jobStatesKey, nextCacheCaption, progressText, usageFraction, usageText, type CacheBackend, type CacheJob, type CacheStatus, type CachedSource } from "../Emby/core/precache";
import type { KeyValueStore } from "../Emby/core/store";
import { PRELOAD_MIN_PLAYED_MS, networkKindOf, preloadAllowed, preloadDue } from "../Emby/core/preload";
import { RESUME_CACHE_BYTES, RESUME_CACHE_KEEP, ResumeCacheStore, resumeCacheText, resumeIdentity, resumeUsageText, touchRecord, type ResumeCacheIo } from "../Emby/core/resumecache";

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail !== undefined ? `  ← ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

class FakeClock {
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private nextId = 1;
  now = 0;
  setTimer = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.push({ at: this.now + ms, fn, id });
    return id;
  };
  clearTimer = (handle: unknown): void => {
    this.timers = this.timers.filter((t) => t.id !== handle);
  };
  get pending(): number {
    return this.timers.length;
  }
  advance(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const t = this.timers[0];
      if (!t || t.at > until) break;
      this.timers.shift();
      this.now = t.at;
      t.fn();
    }
    this.now = until;
  }
}

/** 假的本机缓存：prepare 挂着，测试里 finish / fail 决定结果 */
class FakeCache implements CacheBackend {
  files = new Map<string, number>();
  /** 每个文件下好的时刻（Unix 秒） */
  created = new Map<string, number>();
  /** 被播放器占着的（remove 返回 false、clear 不删） */
  leased = new Set<string>();
  private clockSeconds = 1_700_000_000;
  prepared: string[] = [];
  cancelled = 0;
  pendingBytes = 0;
  maximumEntryBytes = 1_000_000;
  private pending: { key: string; resolve: (s: CachedSource) => void; reject: (e: Error) => void } | null = null;

  private keyOf(url: string, options?: { headers?: Record<string, string> }): string {
    return `${url}|${options?.headers?.["User-Agent"] ?? ""}`;
  }
  private handle(key: string): CachedSource {
    return { key, bytes: this.files.get(key) ?? 0, dispose: async () => undefined };
  }
  async resolve(url: string, options?: { headers?: Record<string, string> }): Promise<CachedSource | null> {
    const key = this.keyOf(url, options);
    return this.files.has(key) ? this.handle(key) : null;
  }
  prepare(url: string, options?: { headers?: Record<string, string> }): Promise<CachedSource> {
    this.prepared.push(url);
    const key = this.keyOf(url, options);
    return new Promise((resolve, reject) => {
      this.pending = { key, resolve, reject };
    });
  }
  finish(bytes: number): void {
    const p = this.pending;
    if (!p) throw new Error("没有在下的");
    this.pending = null;
    this.add(p.key, bytes);
    p.resolve(this.handle(p.key));
  }
  /** 直接放一个下好的文件进来（不经过下载） */
  add(key: string, bytes: number): void {
    this.files.set(key, bytes);
    this.clockSeconds += 60;
    this.created.set(key, this.clockSeconds);
  }
  async getEntries(): Promise<readonly { key: string; bytes: number; createdAt: number; lastAccess: number }[]> {
    return [...this.files.entries()].map(([key, bytes]) => ({ key, bytes, createdAt: this.created.get(key) ?? 0, lastAccess: this.created.get(key) ?? 0 }));
  }
  async remove(key: string): Promise<boolean> {
    if (this.leased.has(key) || !this.files.has(key)) return false;
    this.files.delete(key);
    return true;
  }
  fail(message: string): void {
    const p = this.pending;
    this.pending = null;
    p?.reject(new Error(message));
  }
  async getStatus(): Promise<CacheStatus> {
    return { bytes: [...this.files.values()].reduce((a, b) => a + b, 0), pendingBytes: this.pendingBytes, entries: this.files.size, activeLeases: this.leased.size, preparing: this.pending ? 1 : 0, maximumBytes: 4_000_000, maximumEntryBytes: this.maximumEntryBytes };
  }
  async clear(): Promise<number> {
    let n = 0;
    for (const key of [...this.files.keys()]) {
      if (this.leased.has(key)) continue;
      this.files.delete(key);
      n++;
    }
    return n;
  }
  cancel(): void {
    this.cancelled++;
    this.fail("cancelled");
  }
}

const UA = "SenPlayer/6.2.2";
const staticUrl = (id: string, container: string | undefined) => `https://emby.example.test/emby/Videos/x/stream.${container}?static=true&MediaSourceId=${id}&api_key=t`;

function helpers(): void {
  console.log("缓存地址、进度文字");
  const r = cacheRequestFor({ Id: "ms-1", Container: "mkv" }, staticUrl, UA);
  check("能直放的片源：直放地址 + 只带 User-Agent", r !== null && r.url === staticUrl("ms-1", "mkv") && JSON.stringify(r.headers) === JSON.stringify({ "User-Agent": UA }), r);
  check("…多个容器名取第一个（mkv,webm）", cacheRequestFor({ Id: "ms-1", Container: "mkv,webm" }, staticUrl, UA) !== null);
  check("本机放不了的（AVI、TS）、没有片源 Id：不缓存", cacheRequestFor({ Id: "ms-1", Container: "avi" }, staticUrl, UA) === null && cacheRequestFor({ Id: "ms-1", Container: "ts" }, staticUrl, UA) === null && cacheRequestFor({ Container: "mkv" }, staticUrl, UA) === null);
  check("没设 UA：不带请求头", cacheRequestFor({ Id: "ms-1", Container: "mp4" }, staticUrl, "")?.headers === undefined);
  check("同一个地址、不同 UA：算两个文件（文档：地址 + 请求头一起认）", cacheKeyOf({ url: "u" }) !== cacheKeyOf({ url: "u", headers: { "User-Agent": UA } }) && cacheKeyOf({ url: "u", headers: { "User-Agent": UA } }) === cacheKeyOf({ url: "u", headers: { "User-Agent": UA } }));
  check("进度：知道总大小写百分比", progressText({ done: 1024 * 1024, total: 2 * 1024 * 1024 }) === "1.0 MB / 2.0 MB · 50%", progressText({ done: 1024 * 1024, total: 2 * 1024 * 1024 }));
  check("…不知道总大小只写下了多少", progressText({ done: 1024 * 1024, total: 0 }) === "下载中 1.0 MB" && progressText({ done: 0, total: 0 }) === "下载中");
  check("…不会超过 100%", progressText({ done: 3 * 1024 * 1024, total: 2 * 1024 * 1024 }).endsWith("100%"));
  const job = (state: CacheJob["state"], extra: Partial<CacheJob> = {}): CacheJob => ({ key: "k", title: "t", total: 2 * 1024 * 1024, done: 0, state, error: "", ...extra });
  check("状态文字：排队 / 下载中 / 下好 / 失败 / 取消", jobStateText(job("waiting")) === "排队中" && jobStateText(job("downloading", { done: 1024 * 1024 })).endsWith("50%") && jobStateText(job("ready")) === "已下好（2.0 MB）" && jobStateText(job("failed", { error: "磁盘满了" })) === "没下成：磁盘满了" && jobStateText(job("cancelled")) === "已取消");
  check("进度条右下角：等待 / 百分比 / 已缓存 / 失败；取消了、没在下不写", nextCacheCaption(job("waiting")) === "下一集 等待缓存" && nextCacheCaption(job("downloading", { done: 1024 * 1024 })) === "下一集 缓存 50%" && nextCacheCaption(job("ready")) === "下一集 已缓存" && nextCacheCaption(job("failed", { error: "磁盘满了" })) === "下一集 缓存失败" && nextCacheCaption(job("cancelled")) === "" && nextCacheCaption(null) === "", nextCacheCaption(job("downloading", { done: 1024 * 1024 })));
  check("…百分比往下取整、不超过 100", nextCacheCaption(job("downloading", { done: 2 * 1024 * 1024 - 1 })) === "下一集 缓存 99%" && nextCacheCaption(job("downloading", { done: 3 * 1024 * 1024 })) === "下一集 缓存 100%" && nextCacheCaption(job("downloading")) === "下一集 缓存 0%");
  check("…不知道总大小：写下了多少，还没动静只写「缓存中」", nextCacheCaption(job("downloading", { total: 0, done: 1024 * 1024 })) === "下一集 缓存中 1.0 MB" && nextCacheCaption(job("downloading", { total: 0 })) === "下一集 缓存中");
  check("各项状态的键：进度变了不算、状态变了才算（播放页、设置页按它决定要不要重画 / 重读占用）", jobStatesKey([job("downloading", { done: 1 })]) === jobStatesKey([job("downloading", { done: 2 })]) && jobStatesKey([job("downloading")]) !== jobStatesKey([job("ready")]));
  check("请求头顺序不同也算同一个文件（缓存键按名字排好）", cacheKeyOf({ url: "u", headers: { "User-Agent": UA, "X-Emby-Token": "t" } }) === cacheKeyOf({ url: "u", headers: { "X-Emby-Token": "t", "User-Agent": UA } }));
  const withAuth = cacheRequestFor({ Id: "ms-1", Container: "mkv" }, staticUrl, UA, { "X-Emby-Token": "t" });
  check("开了「带上登录信息播放」：缓存也带登录请求头（不然下载 401 / 403）", withAuth?.headers?.["X-Emby-Token"] === "t" && withAuth?.headers?.["User-Agent"] === UA, withAuth);
  check("…没设 UA 时只带登录请求头", JSON.stringify(cacheRequestFor({ Id: "ms-1", Container: "mkv" }, staticUrl, "", { "X-Emby-Token": "t" })?.headers) === JSON.stringify({ "X-Emby-Token": "t" }));
}

async function manager(): Promise<void> {
  console.log("下载排队、进度、上限、取消、失败");
  const clock = new FakeClock();
  const cache = new FakeCache();
  const m = new PrecacheManager(async () => cache, clock);
  const snapshots: CacheJob[][] = [];
  m.subscribe((jobs) => snapshots.push(jobs));
  const a = { url: "https://emby.example.test/a.mkv", headers: { "User-Agent": UA } };
  const b = { url: "https://emby.example.test/b.mkv" };

  m.request(a, { title: "第 1 集", total: 800_000 });
  await flush();
  check("开始下：状态是下载中，交给本机缓存去下", m.jobOf(a)?.state === "downloading" && cache.prepared.length === 1 && cache.prepared[0] === a.url, m.list);
  cache.pendingBytes = 400_000;
  clock.advance(1000);
  await flush();
  check("每秒读一次进度（下了多少）", m.jobOf(a)?.done === 400_000, m.jobOf(a));
  const seen = snapshots.length;
  clock.advance(1000);
  await flush();
  check("…进度没动的那一秒不通知（页面别白白重画）", snapshots.length === seen && clock.pending === 1, [snapshots.length, seen]);
  const again = m.request(a, { title: "第 1 集", total: 800_000 });
  check("同一个文件在下：不重复下", again.key === cacheKeyOf(a) && cache.prepared.length === 1);
  m.request(b, { title: "第 2 集", total: 100 });
  await flush();
  check("另一个排队等着（同一时间只下一个）", m.jobOf(b)?.state === "waiting" && cache.prepared.length === 1);
  const waiting = m.wait(a);
  cache.finish(800_000);
  await flush();
  check("下完：已下好，wait 等到 true", m.jobOf(a)?.state === "ready" && (await waiting) === true && m.jobOf(a)?.done === 800_000);
  check("…接着下排队的那个", m.jobOf(b)?.state === "downloading" && cache.prepared[1] === b.url);
  check("…本机能查到下好的（地址 + UA 都对上才算）", (await m.lookup(a)) !== null && (await m.lookup({ url: a.url })) === null);
  cache.fail("磁盘满了");
  await flush();
  check("下载失败：写出原因，进度定时器撤掉", m.jobOf(b)?.state === "failed" && m.jobOf(b)?.error === "磁盘满了" && clock.pending === 0, [m.jobOf(b), clock.pending]);

  const big = { url: "https://emby.example.test/big.mkv" };
  m.request(big, { title: "原盘", total: 5_000_000 });
  await flush();
  check("超过缓存单个文件的上限：不下，说清楚", m.jobOf(big)?.state === "failed" && (m.jobOf(big)?.error ?? "").includes("超过缓存单个文件的上限") && !cache.prepared.includes(big.url), m.jobOf(big));

  const c = { url: "https://emby.example.test/c.mkv" };
  const d = { url: "https://emby.example.test/d.mkv" };
  m.request(c, { title: "c", total: 10 });
  m.request(d, { title: "d", total: 10 });
  await flush();
  m.cancel(d);
  check("取消排着的：不下了", m.jobOf(d)?.state === "cancelled" && !cache.prepared.includes(d.url));
  const cWait = m.wait(c);
  m.cancel(c);
  await flush();
  check("取消正在下的：叫本机缓存停，状态是已取消，wait 等到 false", cache.cancelled === 1 && m.jobOf(c)?.state === "cancelled" && (await cWait) === false);
  check("状态变化都通知了订阅的（每次给的是新数组）", snapshots.length > 5 && snapshots[0] !== snapshots[1]);

  const e = { url: "https://emby.example.test/e.mkv" };
  m.request(e, { title: "e", total: 0 });
  await flush();
  cache.finish(1234);
  await flush();
  check("不知道总大小：下完按实际大小记", m.jobOf(e)?.state === "ready" && m.jobOf(e)?.total === 1234 && m.jobOf(e)?.done === 1234);
  const before = cache.files.size;
  check("清空缓存：返回删掉的个数", (await m.clear()) === before && cache.files.size === 0 && (await m.lookup(a)) === null);
  check("…查占用：读本机缓存的状态", (await m.readStorage()).status?.entries === 0);

  // 刚排上、还在等打开缓存 / 读上限时就点了取消：那时还没开始下（本机缓存的 cancel 叫不停它），要自己停
  let openCache: (b: CacheBackend) => void = () => undefined;
  const gate = new Promise<CacheBackend>((resolve) => (openCache = resolve));
  const gapCache = new FakeCache();
  const gm = new PrecacheManager(() => gate, clock);
  const g = { url: "https://emby.example.test/g.mkv" };
  gm.request(g, { title: "g", total: 10 });
  const gWait = gm.wait(g);
  gm.cancel(g);
  openCache(gapCache);
  await flush();
  check("刚排上就取消（还没开始下）：不下了，状态是已取消", gm.jobOf(g)?.state === "cancelled" && gapCache.prepared.length === 0 && (await gWait) === false, [gm.jobOf(g), gapCache.prepared]);

  // 系统的错误文字有时带着请求地址（地址里有令牌）：只留域名
  const leaky = { url: "https://emby.example.test/leak.mkv?api_key=SECRET" };
  m.request(leaky, { title: "leak", total: 10 });
  await flush();
  cache.fail(`The operation couldn’t be completed: ${leaky.url}`);
  await flush();
  check("下载失败的原因里夹着地址：只留域名，令牌不露", m.jobOf(leaky)?.state === "failed" && !(m.jobOf(leaky)?.error ?? "").includes("SECRET") && (m.jobOf(leaky)?.error ?? "").includes("emby.example.test"), m.jobOf(leaky)?.error);

  const none = new PrecacheManager(async () => null, clock);
  const job = none.request(a, { title: "x", total: 1 });
  await flush();
  check("这版 Scripting 没有缓存：说清楚，查也查不到", job.key === cacheKeyOf(a) && none.jobOf(a)?.state === "failed" && (none.jobOf(a)?.error ?? "").includes("不能缓存") && (await none.lookup(a)) === null && (await none.readStorage()).status === null);
}

function preloadRules(): void {
  console.log("预加载下一集：什么网络、什么时候（11-18 用户：Wi-Fi / 流量分开设，按进度开始）");
  const net = (interfaces: string[], extra: Partial<{ status: string; isExpensive: boolean; isConstrained: boolean }> = {}) => ({ status: "satisfied", interfaces, isExpensive: false, isConstrained: false, ...extra });
  check("Wi-Fi、有线：算 Wi-Fi", networkKindOf(net(["wifi"])) === "wifi" && networkKindOf(net(["wiredEthernet"])) === "wifi");
  check("蜂窝、个人热点（isExpensive）、低数据模式（isConstrained）：算流量", networkKindOf(net(["cellular"])) === "cellular" && networkKindOf(net(["wifi"], { isExpensive: true })) === "cellular" && networkKindOf(net(["wifi"], { isConstrained: true })) === "cellular");
  check("只有 VPN 这类「其他」接口：认不出底下是什么，按流量算（宁可少下）；VPN 加 Wi-Fi、Wi-Fi 加蜂窝：按 Wi-Fi 算", networkKindOf(net(["other"])) === "cellular" && networkKindOf(net(["other", "wifi"])) === "wifi" && networkKindOf(net(["wifi", "cellular"])) === "wifi");
  check("没网、读不到：不预加载", networkKindOf(net(["wifi"], { status: "unsatisfied" })) === "offline" && networkKindOf(null) === "offline");
  const on = { cacheEnabled: true, preloadWifi: true, preloadCellular: false };
  check("按设置：Wi-Fi 下预加载、流量下不、没网不", preloadAllowed("wifi", on) && !preloadAllowed("cellular", on) && !preloadAllowed("offline", on));
  check("…流量下也打开了就下；磁盘缓存关了一律不下", preloadAllowed("cellular", { ...on, preloadCellular: true }) && !preloadAllowed("wifi", { ...on, cacheEnabled: false }));
  const min = PRELOAD_MIN_PLAYED_MS;
  check("至少播一分钟才开始（别和起播抢网速）", !preloadDue(min - 1, 3000, 3600, 0) && preloadDue(min, 0, 3600, 0));
  check("按进度：放到 50% 才开始", !preloadDue(min, 1799, 3600, 50) && preloadDue(min, 1800, 3600, 50));
  check("…续播时已经过了那个进度：照样先播满一分钟", !preloadDue(1000, 3000, 3600, 50) && preloadDue(min, 3000, 3600, 50));
  check("…时长不知道：按进度的等不到；「开播一分钟后」照常", !preloadDue(min * 10, 3000, null, 50) && !preloadDue(min * 10, 3000, 0, 50) && preloadDue(min, 3000, null, 0));
}

/** 内存里的 KeyValueStore（记片名用） */
function memoryStore(): KeyValueStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: <T>(key: string) => (data.has(key) ? (JSON.parse(JSON.stringify(data.get(key))) as T) : null),
    set: <T>(key: string, value: T) => void data.set(key, value),
    remove: (key: string) => void data.delete(key),
  };
}

async function storage(): Promise<void> {
  console.log("设置页「存储」：占用、文件列表、单个删除、读不出来的原因");
  const clock = new FakeClock();
  const cache = new FakeCache();
  const names = memoryStore();
  const m = new PrecacheManager(async () => cache, clock, 1000, names);
  cache.add("old-file", 300_000); // 以前下的（没记片名）
  const req = { url: "https://emby.example.test/a.mkv", headers: { "User-Agent": "UA" } };
  m.request(req, { title: "第 1 集", total: 500_000 });
  await flush();
  cache.finish(500_000);
  await flush();
  const r = await m.readStorage();
  const fileKey = "https://emby.example.test/a.mkv|UA";
  check("读出占用和文件：新的在前，下载时记下片名，以前下的写「未命名」", r.error === "" && r.status?.entries === 2 && r.files.length === 2 && r.files[0].key === fileKey && r.files[0].name === "第 1 集" && r.files[1].name === "未命名", r);
  check("…片名存起来了（重开脚本也有）", (names.get<Record<string, string>>(CACHE_NAMES_KEY) ?? {})[fileKey] === "第 1 集", names.data.get(CACHE_NAMES_KEY));
  check("占用写成「已用 / 上限」，比例对", usageText({ bytes: 800_000, maximumBytes: 4_000_000 }) === `${formatBytes(800_000)} / ${formatBytes(4_000_000)}` && usageFraction({ bytes: 1_000_000, maximumBytes: 4_000_000 }) === 0.25 && usageFraction({ bytes: 9, maximumBytes: 0 }) === 0 && usageFraction({ bytes: 9e9, maximumBytes: 1 }) === 1);
  check("…上限不知道只写已用；什么都没有写 0 MB", usageText({ bytes: 1_048_576, maximumBytes: 0 }) === "1.0 MB" && usageText({ bytes: 0, maximumBytes: 0 }) === "0 MB");
  const when = new Date(2026, 10, 19, 12).getTime() / 1000;
  check("文件那一行的小字：大小 · 月日；没有时间只写大小", entryDetail({ bytes: 1_048_576, createdAt: when }) === "1.0 MB · 11月19日" && entryDetail({ bytes: 1_048_576, createdAt: 0 }) === "1.0 MB", entryDetail({ bytes: 1_048_576, createdAt: when }));

  cache.leased.add(fileKey);
  check("被播放器占着的删不掉（返回 false），片名留着", !(await m.remove(fileKey)) && cache.files.has(fileKey) && (names.get<Record<string, string>>(CACHE_NAMES_KEY) ?? {})[fileKey] === "第 1 集");
  cache.leased.delete(fileKey);
  check("没占着的删掉，片名也忘掉", (await m.remove(fileKey)) && !cache.files.has(fileKey) && !((names.get<Record<string, string>>(CACHE_NAMES_KEY) ?? {}) as Record<string, string>)[fileKey]);

  names.set(CACHE_NAMES_KEY, { gone: "早就不在了", "old-file": "补记的名字" });
  const pruned = await m.readStorage();
  check("读的时候顺手清掉已经不在缓存里的片名", JSON.stringify(names.get(CACHE_NAMES_KEY)) === JSON.stringify({ "old-file": "补记的名字" }) && pruned.files[0].name === "补记的名字", names.data.get(CACHE_NAMES_KEY));

  const broken = new PrecacheManager(() => Promise.reject(new Error("Matching identifiers require matching limits: https://emby.example.test/x?api_key=secret")), clock, 1000, names);
  const bad = await broken.readStorage();
  check("缓存打不开：带上原因（地址只留域名，不漏令牌）", bad.status === null && bad.files.length === 0 && bad.error.includes("Matching identifiers") && !bad.error.includes("secret"), bad);
  const none = await new PrecacheManager(async () => null, clock).readStorage();
  check("这版 Scripting 没有缓存功能：说清楚", none.status === null && none.error === "这版 Scripting 没有本机缓存", none);

  // 从调试页运行（脚本没保存）：原生拒开持久缓存（11-19 真机报的原文）
  const UNSAVED = "Save the script before opening a persistent media cache.";
  check("认出「脚本没保存」的原生报错（Error 和字符串都认），别的不算", isUnsavedScriptError(new Error(UNSAVED)) && isUnsavedScriptError(UNSAVED) && !isUnsavedScriptError(new Error("Matching identifiers require matching limits")) && !isUnsavedScriptError(""));
  check("…给人看的是中文说明；别的错照旧只去掉地址", cacheErrorText(new Error(UNSAVED)) === CACHE_UNSAVED && cacheErrorText("磁盘满了") === "磁盘满了" && !cacheErrorText(new Error("https://emby.example.test/x?api_key=secret")).includes("secret"));
  const unsaved = new PrecacheManager(() => Promise.reject(new Error(UNSAVED)), clock);
  const blocked = await unsaved.readStorage();
  check("设置页读存储：脚本没保存 → 中文说明，不显示英文原文", blocked.status === null && blocked.error === CACHE_UNSAVED, blocked);
  unsaved.request(req, { title: "x", total: 1 });
  await flush();
  check("…这时去下载：失败原因也是这句说明", unsaved.jobOf(req)?.state === "failed" && unsaved.jobOf(req)?.error === CACHE_UNSAVED, unsaved.jobOf(req));
}

/** 续播缓存的目录（core/resumecache.ts）：名字、最多留几部、清空、占了多少；文件和存储是假的（内存里） */
async function resumeCacheStore(): Promise<void> {
  console.log("续播缓存（11-28 新包 open 的 resumeCache）：一个版本一个目录，最多留 8 部");
  check("身份：主人 + 条目 + 版本（目录名再算哈希，不带地址）", resumeIdentity(["emby", "https://emby.example.test", "srv", "u1"], "i1", "ms1") === JSON.stringify(["emby", "https://emby.example.test", "srv", "u1", "i1", "ms1"]));
  const empty = touchRecord({}, "a", 10, 2, new Set());
  check("记最近用过的：没超过不删", JSON.stringify(empty) === JSON.stringify({ record: { a: 10 }, evict: [] }), empty);
  const over = touchRecord({ a: 1, b: 5, c: 3 }, "d", 10, 3, new Set());
  check("…超过了删最久没用的（不删刚用的）", JSON.stringify(over.evict) === JSON.stringify(["a"]) && !("a" in over.record) && over.record.d === 10, over);
  const busy = touchRecord({ a: 1, b: 5, c: 3 }, "d", 10, 2, new Set(["a"]));
  check("…正在用的不删，往后挑", JSON.stringify(busy.evict) === JSON.stringify(["c", "b"]) && "a" in busy.record && "d" in busy.record, busy);
  const junk = touchRecord({ a: "x", b: 5 }, "c", 10, 2, new Set());
  check("…记录里的乱值当成很久没用", JSON.stringify(junk.evict) === JSON.stringify(["a"]), junk);
  check("常数：每部 256 MB、最多 8 部", RESUME_CACHE_BYTES === 256 * 1024 * 1024 && RESUME_CACHE_KEEP === 8);
  check("播放信息里怎么写：本机读 / 网络读；没用上；写入失败；没有不写", resumeCacheText({ state: "hit", hitBytes: 120 * 1024 * 1024, networkBytes: 1536 * 1024 * 1024, writeFailed: false }) === `本机读 ${formatBytes(120 * 1024 * 1024)} · 网络读 ${formatBytes(1536 * 1024 * 1024)}` && resumeCacheText({ state: "bypassed", hitBytes: 0, networkBytes: 0, writeFailed: false }) === "这次没用上" && resumeCacheText({ state: "enabled", hitBytes: 0, networkBytes: 0, writeFailed: true }).endsWith("写入失败") && resumeCacheText(null) === "");
  check("设置页：「3 部 · 420 MB」；一部没有写「没有」", resumeUsageText({ count: 3, bytes: 420 * 1024 * 1024 }) === `3 部 · ${formatBytes(420 * 1024 * 1024)}` && resumeUsageText({ count: 0, bytes: 0 }) === "没有");

  // 假的文件系统：目录和文件都记在 Map 里（路径 → 大小；目录是 -1）
  const files = new Map<string, number>();
  let saved: Record<string, number> = {};
  let clock = 100;
  const removed: string[] = [];
  const io: ResumeCacheIo = {
    documents: "/docs",
    exists: async (path) => files.has(path),
    createDirectory: async (path) => void files.set(path, -1),
    remove: async (path) => {
      removed.push(path);
      for (const k of [...files.keys()]) if (k === path || k.startsWith(`${path}/`)) files.delete(k);
    },
    list: async (path, recursive) => [...files.keys()].filter((k) => k.startsWith(`${path}/`) && (recursive || !k.slice(path.length + 1).includes("/"))).map((k) => k.slice(path.length + 1)),
    fileSize: async (path) => Math.max(0, files.get(path) ?? 0),
    load: () => saved,
    save: (record) => void (saved = record),
    sha256: (text) => `h${text.length}${text.charCodeAt(text.length - 3)}`,
    now: () => clock,
  };
  files.set("/docs/EmbyResumeCache", -1);
  const store = new ResumeCacheStore(io);
  const first = await store.prepare(resumeIdentity(["emby", "s", "id", "u"], "item-1", "ms-1"));
  check("要目录：建在 Documents/EmbyResumeCache/哈希 下，额度 256 MB，记下用过", first !== null && first.options.directory.startsWith("/docs/EmbyResumeCache/h") && first.options.maxBytes === RESUME_CACHE_BYTES && files.get(first.options.directory) === -1 && Object.keys(saved).length === 1, [first?.options, saved]);
  const dir1 = first?.options.directory ?? "";
  files.set(`${dir1}/ranges/0`, 100 * 1024 * 1024);
  files.set(`${dir1}/index`, 1024);
  const again = await store.prepare(resumeIdentity(["emby", "s", "id", "u"], "item-1", "ms-1"));
  check("同一个版本再要：还是那个目录", again?.options.directory === dir1);
  const usage = await store.usage();
  check("占了多少：几部、多少字节（连子目录里的文件）", usage.count === 1 && usage.bytes === 100 * 1024 * 1024 + 1024, usage);
  // 再要 8 部（共 9 部）：最久没用的那部（第一部）删掉——但它还在用（两次 prepare 没还），删的是下一部
  const others: string[] = [];
  for (let i = 2; i <= 9; i++) {
    clock += 10;
    const got = await store.prepare(resumeIdentity(["emby", "s", "id", "u"], `item-${i}`, `ms-${i}`));
    if (got) others.push(got.options.directory);
    got?.release();
  }
  check("超过 8 部：删最久没用的；正在用的那部不删", files.has(dir1) && removed.length === 1 && removed[0] === others[0] && Object.keys(saved).length === 8, [removed, others[0], Object.keys(saved).length]);
  first?.release();
  again?.release();
  first?.release(); // 还两次不会多减
  const cleared = await store.clear();
  check("清空：没在用的都删掉，记录跟着清", cleared === 8 && (await store.usage()).count === 0 && Object.keys(saved).length === 0, [cleared, saved]);
  const busyStore = new ResumeCacheStore(io);
  const held = await busyStore.prepare("held");
  await busyStore.prepare("other").then((g) => g?.release());
  const kept = await busyStore.clear();
  check("…正在用的留着（记录也留着）", kept === 1 && held !== null && files.has(held.options.directory) && Object.keys(saved).length === 1, [kept, saved]);
  const broken = new ResumeCacheStore({ ...io, createDirectory: async () => Promise.reject(new Error("没权限")) });
  check("建不了目录：给 null（照常放，不用续播缓存）", (await broken.prepare("x")) === null);
  const bare = new ResumeCacheStore({ ...io, exists: async () => false });
  check("还没有根目录：占用 0 部、清空 0 部", (await bare.usage()).count === 0 && (await bare.clear()) === 0);
}

async function main(): Promise<void> {
  helpers();
  preloadRules();
  await manager();
  await storage();
  await resumeCacheStore();
  console.log(`\n${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
