// App 里共用的几个对象：接口客户端、账号、设置；以及轻提示、读播放能力。
// 这里碰宿主对象（Device / UUID / Storage / Keychain / VideoPlaybackController），所以放 pages 里、不进自测。

import { VideoPlaybackPlayer, VideoPlaybackView, useEffect, useState } from "scripting";

import { AccountStore, accountKey, type AccountEntry, type SavedAccount } from "../core/account";
import { deviceLabel } from "../core/auth";
import { NO_CAPS, capsFrom, type DeviceCaps } from "../core/capabilities";
import { EmbyClient, type Session } from "../core/client";
import { DirectHistory } from "../core/direct";
import { WallStore } from "../core/wall";
import { SearchHistory } from "../core/search";
import { HomeLayoutStore } from "../core/home";
import { scriptingTransport } from "../core/http";
import { PrecacheManager, cacheKeyOf, isUnsavedScriptError, type CacheBackend, type CacheJob, type CacheRequest } from "../core/precache";
import { RedirectResolver, scriptingRedirectFetch } from "../core/redirect";
import { networkKindOf, type NetworkKind } from "../core/preload";
import { PlaybackAudio } from "../core/playbackAudio";
import { RESUME_CACHE_KEY, ResumeCacheStore } from "../core/resumecache";
import { LEGACY_CACHES, SettingsStore, cacheEntryBytes, cacheIdentifier, userAgentOf } from "../core/settings";
import { Signal } from "../core/signal";
import { scriptingSecrets, scriptingStore } from "../core/store";

interface Runtime {
  accounts: AccountStore;
  settings: SettingsStore;
  client: EmbyClient;
  home: HomeLayoutStore;
}

let shared: Runtime | null = null;

export function runtime(): Runtime {
  if (!shared) {
    const store = scriptingStore();
    const accounts = new AccountStore(store, scriptingSecrets(), () => UUID.string());
    const settings = new SettingsStore(store);
    const client = new EmbyClient(scriptingTransport(), { device: deviceLabel(Device.model, Device.systemVersion), deviceId: accounts.deviceId() }, accounts.load());
    // 所有接口请求都带设置的 User-Agent（选 SenPlayer 时是 SenPlayer/6.3.0）；设置里改了马上跟着变
    client.userAgent = userAgentOf(settings.value.playerUA);
    settings.subscribe((s) => (client.userAgent = userAgentOf(s.playerUA)));
    shared = { accounts, settings, client, home: new HomeLayoutStore(store) };
  }
  return shared;
}

// ---------- 本机缓存（预缓存下一集、缓存后播放） ----------

const TIMERS = {
  setTimer: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimer: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** 这版 Scripting 有没有本机缓存（VideoPlaybackCache） */
export function cacheAvailable(): boolean {
  return typeof VideoPlaybackCache !== "undefined";
}

/** 打开着的缓存：按上限分开（文档：同一个名字要用同样的上限，所以改上限 = 换一个缓存） */
let openedCache: { mb: number; store: Promise<CacheBackend | null> } | null = null;
let migrated = false;

/** 以前版本的缓存（按 GB 分的那几个名字）清掉一次：换了名字和单个文件上限，旧的留着只占地方 */
async function clearOldCaches(): Promise<void> {
  if (migrated || Storage.get<boolean>("emby.cacheV3")) return;
  migrated = true;
  for (const spec of LEGACY_CACHES) {
    try {
      const old = await VideoPlaybackCache.open(spec);
      await old.clear();
      await old.dispose();
    } catch (error) {
      // 这次运行开不了缓存（从调试页运行）：不算清过，下次能开时再清
      if (isUnsavedScriptError(error)) {
        migrated = false;
        return;
      }
      /* 没有这个旧缓存 / 打不开：不管 */
    }
  }
  Storage.set("emby.cacheV3", true);
}

/** 这次运行开不了缓存（脚本没保存：从调试页运行）：整次运行都不会变，记下原因、不再去开 */
const cacheBlock = new Signal<Error | null>(null);

export function cacheBlockSignal(): Signal<Error | null> {
  return cacheBlock;
}

/** 打开缓存：没有这个功能给 null；打不开时 reject（设置页能显示原因），下次再调重新打开 */
function cacheBackend(): Promise<CacheBackend | null> {
  if (cacheBlock.value) return Promise.reject(cacheBlock.value);
  const mb = runtime().settings.value.cacheLimitMB;
  if (!openedCache || openedCache.mb !== mb) {
    const store: Promise<CacheBackend | null> = cacheAvailable()
      ? clearOldCaches()
          .catch(() => undefined)
          .then(() => VideoPlaybackCache.open({ identifier: cacheIdentifier(mb), maximumBytes: mb * 1024 * 1024, maximumEntryBytes: cacheEntryBytes(mb) }))
          .then((s): CacheBackend => s)
          .catch((error: unknown) => {
            if (openedCache?.store === store) openedCache = null;
            if (isUnsavedScriptError(error)) cacheBlock.set(error instanceof Error ? error : new Error(String(error)));
            throw error;
          })
      : Promise.resolve(null);
    openedCache = { mb, store };
  }
  return openedCache.store;
}

/** 启动时试开一次：开不了的话各页一开始就知道（不显示缓存相关的按钮） */
export function probeCache(): void {
  if (cacheOn()) void cacheBackend().catch(() => undefined);
}

/** 现在是 Wi-Fi 还是流量（个人热点、低数据模式算流量）；读不到网络状态算没网（不预加载） */
export async function networkKind(): Promise<NetworkKind> {
  try {
    if (typeof Device.getNetworkState !== "function") return "offline";
    return networkKindOf(await Device.getNetworkState());
  } catch {
    return "offline";
  }
}

/** 磁盘缓存能不能用：这版 Scripting 有、这次运行开得了、设置里没关 */
export function cacheOn(): boolean {
  return cacheAvailable() && !cacheBlock.value && runtime().settings.value.cacheEnabled;
}

/** 订阅一项下载（缓存后播放的进度、下一集预缓存的状态）：只有用到它的小组件跟着重画 */
export function useCacheJob(request: CacheRequest | null): CacheJob | null {
  const pick = () => (request ? precache().jobOf(request) : null);
  const [job, setJob] = useState<CacheJob | null>(pick);
  useEffect(() => {
    setJob(pick());
    return precache().subscribe(() => setJob(pick()));
  }, [request ? cacheKeyOf(request) : ""]);
  return job;
}

// ---------- 直链（服务器把播放请求 302 到网盘 / CDN 时，先跳一次把直链交给播放器） ----------

let resolver: RedirectResolver | null = null;

export function redirects(): RedirectResolver {
  if (!resolver) resolver = new RedirectResolver(scriptingRedirectFetch(), Date.now);
  return resolver;
}

/**
 * 这个服务器、这个账号能不能「不等服务器回答」（从详情页点播放时）：
 *   true = 直接播放成功过；false = 服务器后来说过要卡码率（以后都先问，不再改回来）；没有 = 不知道
 */
function directKey(): string {
  const s = runtime().client.current;
  return s ? `emby.directOk.${s.serverId}.${s.userId}` : "";
}

export function directProven(): boolean {
  const key = directKey();
  return key ? Storage.get<boolean>(key) === true : false;
}

/** ok：直接播放成功了；unknown：没等服务器那次没打开（下次照常问，之后成功了再记上）；never：服务器卡码率，以后都先问 */
export function setDirectProven(next: "ok" | "unknown" | "never"): void {
  const key = directKey();
  if (!key) return;
  if (next === "never") Storage.set(key, false);
  else if (Storage.get<boolean>(key) === false) return; // 服务器卡过码率：不再改回来
  else if (next === "ok") Storage.set(key, true);
  else Storage.remove(key);
}

let precacheManager: PrecacheManager | null = null;

/** 整个脚本一个：下载排队、进度，播放页和设置页都看它 */
export function precache(): PrecacheManager {
  if (!precacheManager) precacheManager = new PrecacheManager(cacheBackend, TIMERS, 1000, scriptingStore());
  return precacheManager;
}

/** 宿主有没有新播放器（旧版 Scripting 没有 VideoPlaybackController 这一套） */
export function playbackAvailable(): boolean {
  return typeof VideoPlaybackController !== "undefined" && typeof VideoPlaybackView !== "undefined";
}

/** 宿主有没有官方播放界面 VideoPlaybackPlayer（11-05 那批 TF 只有旧的 VideoPlaybackControls） */
export function officialPlayerAvailable(): boolean {
  return typeof VideoPlaybackPlayer !== "undefined";
}

/** 读到过的播放能力：脚本运行期间不会变，只读一次（点播放时预取播放信息要用，别每次都建一个临时控制器） */
let capsCache: DeviceCaps | null = null;

/** 读播放能力：读过就用读过的；传了控制器就读它的；都没有就临时建一个，读完释放 */
export function readCaps(controller?: VideoPlaybackController): DeviceCaps {
  if (capsCache) return capsCache;
  if (!playbackAvailable()) return NO_CAPS;
  let temp: VideoPlaybackController | null = null;
  try {
    const source = controller ?? (temp = new VideoPlaybackController());
    capsCache = capsFrom(source.getCapabilities());
    return capsCache;
  } catch {
    return NO_CAPS;
  } finally {
    if (temp) void temp.dispose().catch(() => undefined);
  }
}

/** 系统大版本号（读不出来当 0） */
export function iosMajor(): number {
  const major = parseInt(String(Device.systemVersion ?? ""), 10);
  return isFinite(major) ? major : 0;
}

/** 有没有液态玻璃（iOS 26 起；旧系统用磨砂材质代替） */
export function glassAvailable(): boolean {
  return iosMajor() >= 26 && typeof UIGlass !== "undefined";
}

/** 有没有逐指触摸（onTouchGesture，iOS 18 起）：播放页的双击 / 滑动 / 长按靠它；iOS 17 只有单击 */
export function touchAvailable(): boolean {
  return iosMajor() >= 18;
}

/** 订阅一个 Signal：只有用到它的这个小组件跟着重画 */
export function useSignal<T>(signal: Signal<T>): T {
  const [value, setValue] = useState(signal.value);
  useEffect(() => {
    setValue(signal.value); // 挂上之前它可能已经变了
    return signal.subscribe(setValue);
  }, [signal]);
  return value;
}

// ---------- 海报墙：每个媒体库的排序筛选显示 ----------

let searches: SearchHistory | null = null;

/** 搜索记录（只存本机） */
export function searchHistory(): SearchHistory {
  if (!searches) searches = new SearchHistory(scriptingStore());
  return searches;
}

let walls: WallStore | null = null;

export function wallStore(): WallStore {
  if (!walls) walls = new WallStore(scriptingStore());
  return walls;
}

// ---------- 直接播放（链接 / 本机文件）的播放记录 ----------

let history: DirectHistory | null = null;

export function directHistory(): DirectHistory {
  // 记录删掉 / 挤出去时，它的文件书签（本机文件的持久访问权）也删掉，别越攒越多
  if (!history)
    history = new DirectHistory(scriptingStore(), Date.now, (entry) => {
      if (!entry.bookmark) return;
      try {
        FileManager.removeFileBookmark(entry.bookmark);
      } catch {
        /* 删不掉就算了 */
      }
    });
  return history;
}

// ---------- 续播缓存（open 的 resumeCache，见 core/resumecache.ts）和播放用的音频会话（见 core/playbackAudio.ts） ----------

let resumeStore: ResumeCacheStore | null = null;

export function resumeCache(): ResumeCacheStore {
  if (!resumeStore) {
    const store = scriptingStore();
    resumeStore = new ResumeCacheStore({
      documents: FileManager.documentsDirectory,
      exists: (path) => FileManager.exists(path),
      createDirectory: (path) => FileManager.createDirectory(path, true),
      remove: (path) => FileManager.remove(path),
      list: (path, recursive) => FileManager.readDirectory(path, recursive),
      fileSize: async (path) => {
        const stat = await FileManager.stat(path);
        return stat.type === "file" ? stat.size : 0;
      },
      load: () => store.get<Record<string, unknown>>(RESUME_CACHE_KEY) ?? {},
      save: (record) => store.set(RESUME_CACHE_KEY, record),
      sha256: (text) => {
        const data = Data.fromString(text);
        if (!data) throw new Error("编码失败");
        return Crypto.sha256(data).toHexString();
      },
      now: Date.now,
    });
  }
  return resumeStore;
}

let audio: PlaybackAudio | null = null;

export function playbackAudio(): PlaybackAudio {
  if (!audio) audio = new PlaybackAudio(() => SharedAudioSession);
  return audio;
}

// ---------- 媒体库账号：打开不用先登录，媒体库是「添加」进来的（能存多个、能切换） ----------

let sessionSig: Signal<Session | null> | null = null;

/** 正在用的媒体库会话（没添加、登录失效是 null）：App 按它换整套页面 */
export function sessionSignal(): Signal<Session | null> {
  if (!sessionSig) sessionSig = new Signal<Session | null>(runtime().client.current);
  return sessionSig;
}

/** 账号列表变了（添加、切换、删掉、登录失效）就加一：设置页、媒体库页订阅它重读列表 */
const accountsVersion = new Signal(0);

/** 订阅账号列表 */
export function useAccounts(): AccountEntry[] {
  useSignal(accountsVersion);
  return runtime().accounts.list();
}

function setActiveSession(session: Session | null): void {
  runtime().client.setSession(session);
  sessionSignal().set(session);
  accountsVersion.set(accountsVersion.value + 1);
}

/**
 * 账号编辑页关掉之后怎么收尾（编辑页的父页面可能会被换会话重建，所以等它关了再改）：
 *   added：新添加的，换成用它；relogged：重新登录过（可能换了用户），原来是正在用的、或者要它当正在用的就换上；
 *   updated：只改了名字、图标、线路（没登录），正在用的就按存好的重读一遍（线路可能换了）
 */
export interface AccountEditResult {
  kind: "added" | "relogged" | "updated";
  key: string;
  session?: Session;
  /** 要不要顺手换成用它（重新登录失效的账号时） */
  activate?: boolean;
  /** 要提示的一句（「备用线路不是同一台服务器，没加」） */
  note?: string;
}

export function applyAccountEdit(result: AccountEditResult): void {
  const rt = runtime();
  const current = rt.client.current;
  const wasActive = current !== null && (accountKey(current) === result.key || (result.session !== undefined && accountKey(current) === accountKey(result.session)));
  if (result.kind === "added" && result.session) {
    precache().cancel();
    setActiveSession(result.session);
  } else if (result.kind === "relogged" && result.session && (wasActive || result.activate || !current)) {
    if (!wasActive) precache().cancel();
    rt.accounts.activate(accountKey(result.session));
    setActiveSession(result.session);
  } else if (result.kind === "updated" && wasActive) {
    setActiveSession(rt.accounts.load());
  } else {
    accountsVersion.set(accountsVersion.value + 1);
  }
  if (result.note) showToast(result.note);
}

/** 换线路：正在用的就马上用新地址（令牌照用：同一台服务器）；不是正在用的只改存的 */
export function switchLine(key: string, url: string): void {
  const rt = runtime();
  rt.accounts.update(key, { server: url });
  const current = rt.client.current;
  if (current && accountKey(current) === key) setActiveSession({ ...current, server: url });
  else accountsVersion.set(accountsVersion.value + 1);
}

/** 改不用登录的几项（名字、图标、线路）；正在用的线路被删掉了也在这里换（见 applyAccountEdit） */
export function updateAccount(key: string, patch: Partial<Pick<SavedAccount, "server" | "lines" | "displayName" | "icon">>): void {
  runtime().accounts.update(key, patch);
  applyAccountEdit({ kind: "updated", key });
}

/** 按键找账号（编辑页、服务器页用） */
export function accountByKey(key: string): AccountEntry | null {
  return runtime().accounts.list().find((a) => a.key === key) ?? null;
}

/** 测速、核对线路用的客户端：不带会话（失败不连累正在用的），User-Agent 和设置一样 */
export function probeClient(): EmbyClient {
  const rt = runtime();
  const client = new EmbyClient(scriptingTransport(), { device: deviceName(), deviceId: rt.accounts.deviceId() });
  client.userAgent = rt.client.userAgent;
  return client;
}

/** 换成用这个媒体库（还在下的缓存停掉：下载地址里带着原来那台服务器的令牌） */
export function switchAccount(key: string): void {
  const rt = runtime();
  if (rt.client.current && accountKey(rt.client.current) === key) return;
  precache().cancel();
  setActiveSession(rt.accounts.activate(key));
}

/** 设备名（放进授权头，服务器的「设备」列表里显示） */
function deviceName(): string {
  return deviceLabel(Device.model, Device.systemVersion);
}

/**
 * 添加媒体库 / 重新登录用的客户端：不带任何会话（登录失败的 401 不会连累正在用的媒体库），
 * 设备标识按账号来（见 AccountStore.deviceIdFor），User-Agent 和设置一样
 */
export function loginClient(servers: readonly string[], userName: string): EmbyClient {
  const rt = runtime();
  const client = new EmbyClient(scriptingTransport(), { device: deviceName(), deviceId: rt.accounts.deviceIdFor(servers, userName) });
  client.userAgent = rt.client.userAgent;
  return client;
}

/** 删掉这个媒体库（退出登录）：在后台告诉服务器作废它的令牌（不等网络；不是正在用的那个也告诉） */
export function removeAccount(key: string): void {
  const rt = runtime();
  const active = rt.client.current;
  if (active && accountKey(active) === key) {
    precache().cancel();
    void rt.client.logout();
  } else {
    const session = rt.accounts.sessionFor(key);
    if (session) {
      const other = new EmbyClient(scriptingTransport(), { device: deviceName(), deviceId: session.deviceId ?? rt.accounts.deviceId() }, session);
      other.userAgent = rt.client.userAgent;
      void other.logout();
    }
  }
  setActiveSession(rt.accounts.remove(key));
}

/**
 * 某个媒体库的登录失效了（服务器回 401，发请求的就是它）：删它的令牌（账号留着，重新登录时地址和用户名直接带上）。
 * 是正在用的那个就换成「没有媒体库」并提示一句；不是的（比如播放页绑着的旧会话）只在列表上标「要重新登录」
 */
export function sessionExpired(session: Session): void {
  const rt = runtime();
  const key = accountKey(session);
  rt.accounts.expire(key);
  const current = rt.client.current;
  if (current && accountKey(current) === key) {
    precache().cancel();
    setActiveSession(null);
    showToast("登录已失效，请重新登录");
  } else {
    accountsVersion.set(accountsVersion.value + 1);
  }
}

// ---------- 看完一段之后（关掉播放页）：首页的继续观看、详情页的进度都要刷新 ----------

const watchedListeners = new Set<() => void>();

export function notifyWatched(): void {
  for (const listener of [...watchedListeners]) listener();
}

export function useWatched(listener: () => void): void {
  useEffect(() => {
    watchedListeners.add(listener);
    return () => {
      watchedListeners.delete(listener);
    };
  }, []);
}

// ---------- 轻提示 ----------
// 宿主是一摞（照 JavBus 的 kit/toast.ts）：提示交给最后登记的那个。TabView 是一个；全屏弹出的播放页会盖住它，
// 所以播放页自己也登记一个（在页面里画）。它关掉后自动交回给 TabView。

const toastHosts: Array<(message: string) => void> = [];

export function showToast(message: string): void {
  toastHosts[toastHosts.length - 1]?.(message);
}

/** 登记一个提示宿主（挂载时登记，卸载时取消） */
export function useToastListener(listener: (message: string) => void): void {
  useEffect(() => {
    toastHosts.push(listener);
    return () => {
      const i = toastHosts.lastIndexOf(listener);
      if (i >= 0) toastHosts.splice(i, 1);
    };
  }, []);
}

export function useToastHost() {
  const [state, setState] = useState({ message: "", shown: false });
  useToastListener((message) => setState({ message, shown: true }));
  return {
    message: state.message,
    isPresented: state.shown,
    onChanged: (shown: boolean) => setState((s) => ({ ...s, shown })),
    duration: 2,
    position: "bottom" as const,
  };
}
