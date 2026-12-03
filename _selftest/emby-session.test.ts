// 离线自测：一次播放的流程（core/session.ts + core/reporter.ts），用真的接口层对着本机假服务器，播放器和时钟是假的。
//   npx -y -p tsx tsx _selftest/emby-session.test.ts
// 验证：直连 / 转码怎么选、不静默转码（先问）、打不开时一路退、续播定位、音轨 / 字幕、进度上报的时机和内容、过期的操作作废。
// 不验证：播放器真的能不能打开、杜比 / 全景声真的有没有输出——那些要真机。

import { NO_CAPS, type DeviceCaps } from "../Emby/core/capabilities";
import { EmbyClient } from "../Emby/core/client";
import { ProgressReporter, REPORT_INTERVAL_MS } from "../Emby/core/reporter";
import { DEFAULT_ROUTE_PREFS } from "../Emby/core/route";
import { SENPLAYER_UA } from "../Emby/core/settings";
import {
  PlaybackSession,
  errorCode,
  firstPlaybackInfoBody,
  isAccessDenied,
  isTransientOpenError,
  onlyNativeHint,
  resumeCacheEligible,
  timingLines,
  type OpenOptions,
  type OpenResult,
  type PlayerEvents,
  type PlayerLike,
  type SessionEnv,
  type SessionOptions,
  type SessionPrefs,
} from "../Emby/core/session";
import type { CacheRequest, CachedSource } from "../Emby/core/precache";
import { setLogSink } from "../Emby/core/log";
import { DirectApi, type ProbeInfo } from "../Emby/core/direct";
import { sourceFacts } from "../Emby/core/dolby";
import { GAVE_UP_MS, RECONNECT_PROGRESS_SECONDS, classifyOpenError, errorSignature, failureLine, failureLines, isRemuxBudgetError, likelyCause, mayReconnect, midPlayErrorText, readErrorDetail, retryable, type OpenFailure } from "../Emby/core/failure";
import type { PlayerTrack, SubtitleFormat } from "../Emby/core/tracks";
import type { MediaSource, PlaybackInfoResponse } from "../Emby/core/types";
import { FAKE_TOKEN, FAKE_USER, SOURCES, nodeTransport, startFakeServer, type FakeServer } from "./emby-fake-server";

let passed = 0;
let failed = 0;
// 日志（log.ts）自测里不出声；要看的话把下面这行注释掉
setLogSink(() => undefined);

function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail !== undefined ? `  ← ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** 等真网络 + 排队的微任务都跑完 */
async function settle(ms = 60): Promise<void> {
  await sleep(ms);
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

// ---------- 假的东西 ----------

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

type OpenPlan = "ok" | Error;

class FakePlayer implements PlayerLike {
  position = 0;
  duration: number | null = 7200;
  state = "idle";
  mediaInfo: OpenResult = {};
  playbackRate = 1;
  volume = 1;
  muted = false;
  subtitlesEnabled = false;
  opens: Array<{ url: string; options?: OpenOptions }> = [];
  plan: OpenPlan[] = [];
  seeks: number[] = [];
  plays = 0;
  audioSelected: string[] = [];
  subtitleSelected: Array<string | null> = [];
  loaded: Array<{ text: string; format: SubtitleFormat }> = [];
  cleared = 0;
  /** 测起播用时：打开 / 跳转时把假时钟往前拨 */
  onOpen?: () => void;
  onSeek?: () => void;
  /** play() 只进缓冲，测试里再手动报 playing（测「开始出画面」那一段） */
  holdPlaying = false;
  /** 新包的 playbackRequested；undefined = 旧包（没有这个属性） */
  playbackRequested: boolean | undefined = undefined;
  /** 跳转的结果（按顺序用完为止）：要抛的错；用完了都跳得过去 */
  seekPlan: Error[] = [];
  /** getResumeCacheStatus 回这个 */
  resumeStatus: VideoPlaybackResumeCacheStatus | null = null;
  tracks: PlayerTrack[] = [
    { id: "v", kind: "video" },
    { id: "a1", kind: "audio", language: "eng", selected: true },
    { id: "a2", kind: "audio", language: "chi" },
    { id: "s1", kind: "subtitle", language: "chi" },
    { id: "s2", kind: "subtitle", language: "eng" },
  ];
  private listeners = new Map<string, Set<(value: unknown) => void>>();

  on<E extends keyof PlayerEvents>(event: E, callback: (value: PlayerEvents[E]) => void): () => void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(callback as (value: unknown) => void);
    this.listeners.set(event, set);
    return () => set.delete(callback as (value: unknown) => void);
  }

  emit(event: keyof PlayerEvents, value: unknown): void {
    for (const cb of [...(this.listeners.get(event) ?? [])]) cb(value);
  }

  setState(state: string): void {
    this.state = state;
    this.emit("state", { state });
  }

  async open(source: string | CachedSource, options?: OpenOptions): Promise<OpenResult> {
    const url = typeof source === "string" ? source : `cache:${source.key}`; // 本机缓存的文件记成「cache:键」
    this.opens.push({ url, options });
    this.onOpen?.();
    const step = this.plan.shift() ?? "ok";
    if (step instanceof Error) throw step;
    this.position = options?.startTime ?? 0; // 新包：打开时就准备到续播位置
    this.setState("ready");
    this.mediaInfo = { backend: options?.backend === "native" ? "native" : options?.backend === "system" ? "system" : "remux", tracks: this.tracks };
    return this.mediaInfo;
  }
  async play(): Promise<void> {
    this.plays++;
    this.setState(this.holdPlaying ? "buffering" : "playing");
  }
  pause(): void {
    this.setState("paused");
  }
  async seek(seconds: number): Promise<number> {
    this.seeks.push(seconds);
    this.onSeek?.();
    const failure = this.seekPlan.shift();
    if (failure) throw failure;
    this.position = seconds;
    return seconds;
  }
  async getResumeCacheStatus(): Promise<VideoPlaybackResumeCacheStatus | null> {
    return this.resumeStatus;
  }
  async selectAudioTrack(id: string): Promise<void> {
    this.audioSelected.push(id);
  }
  async selectSubtitleTrack(id: string | null): Promise<void> {
    this.subtitleSelected.push(id);
  }
  async loadSubtitles(text: string, format: SubtitleFormat): Promise<void> {
    this.loaded.push({ text, format });
  }
  clearSubtitles(): void {
    this.cleared++;
  }
}

const FULL: DeviceCaps = { ...NO_CAPS, native: true, system: true, dualLayerDolby: true, trueHDAtmosSpatial: true, dtsXSpatial: true };
const PREFS: SessionPrefs = { ...DEFAULT_ROUTE_PREFS, maxBitrate: 200_000_000, askBeforeTranscode: true };

interface Rig {
  fake: FakeServer;
  client: EmbyClient;
  player: FakePlayer;
  clock: FakeClock;
  session: PlaybackSession;
  playbackInfos(): Array<Record<string, unknown>>;
  reports(path: string): Array<Record<string, unknown>>;
}

interface RigOptions {
  caps?: DeviceCaps;
  prefs?: Partial<SessionPrefs>;
  start?: number;
  plan?: OpenPlan[];
  /** 点播放时的预取（登录之后、建 session 之前发） */
  prefetch?: (client: EmbyClient) => Promise<PlaybackInfoResponse>;
  extra?: Partial<SessionOptions>;
  /** 本机缓存（假的） */
  cache?: SessionEnv["cache"];
  /** 直链解析（假的） */
  redirects?: SessionEnv["redirects"];
  /** 出声设备（假的） */
  audioRoute?: SessionEnv["audioRoute"];
  /** 续播缓存（假的） */
  resumeCache?: SessionEnv["resumeCache"];
  /** 等音频会话（假的） */
  waitForAudio?: SessionEnv["waitForAudio"];
}

/** 假的直链解析：记下每次要的（键、地址、请求头、reuse），回固定的结果 */
class FakeRedirects {
  calls: Array<{ key: string; url: string; headers: Record<string, string>; reuse?: string }> = [];
  forgotten: string[] = [];
  constructor(private readonly link: string | null) {}
  resolve = async (key: string, url: string, headers: Record<string, string>, options?: { reuse?: string }): Promise<string | null> => {
    this.calls.push({ key, url, headers, ...(options?.reuse ? { reuse: options.reuse } : {}) });
    return this.link;
  };
  forget = (key: string): void => void this.forgotten.push(key);
}

async function rig(fake: FakeServer, itemId: string, options: RigOptions = {}): Promise<Rig> {
  fake.requests.length = 0;
  const client = new EmbyClient(nodeTransport, { device: "test", deviceId: "dev-s" });
  await client.login(fake.url, FAKE_USER.name, FAKE_USER.password);
  const player = new FakePlayer();
  player.plan = options.plan ?? [];
  const clock = new FakeClock();
  const prefetched = options.prefetch?.(client);
  prefetched?.catch(() => undefined); // 和播放页一样：失败由 session 处理，这里别让它算「没处理的失败」
  const session = new PlaybackSession(
    player,
    {
      api: client,
      userId: FAKE_USER.id,
      caps: options.caps ?? FULL,
      prefs: { ...PREFS, ...options.prefs },
      clock,
      now: () => clock.now,
      ...(options.cache ? { cache: options.cache } : {}),
      ...(options.redirects ? { redirects: options.redirects } : {}),
      ...(options.audioRoute ? { audioRoute: options.audioRoute } : {}),
      ...(options.resumeCache ? { resumeCache: options.resumeCache } : {}),
      ...(options.waitForAudio ? { waitForAudio: options.waitForAudio } : {}),
    },
    { itemId, startSeconds: options.start ?? 0, autoplay: true, ...(prefetched ? { prefetched } : {}), ...options.extra },
  );
  return {
    fake,
    client,
    player,
    clock,
    session,
    playbackInfos: () => fake.requests.filter((r) => r.path.endsWith("/PlaybackInfo")).map((r) => r.body as Record<string, unknown>),
    reports: (path) => fake.requests.filter((r) => r.path === `/emby/Sessions/Playing${path}`).map((r) => r.body as Record<string, unknown>),
  };
}

async function reporterUnit(): Promise<void> {
  console.log("进度上报（单独测）");
  check("自动上报间隔 10 秒（官方 wiki：不必比 10 秒更频繁）", REPORT_INTERVAL_MS === 10_000);
  const calls: string[] = [];
  const api = {
    reportStart: async () => void calls.push("start"),
    reportProgress: async () => void calls.push("progress"),
    reportStopped: async () => void calls.push("stopped"),
  };
  const clock = new FakeClock();
  const r = new ProgressReporter(api, clock, { ItemId: "x", MediaSourceId: "m" }, () => ({ position: 1, paused: false, muted: false, rate: 1, volume: 1 }));
  r.event("Pause");
  await r.stop();
  check("没开始过：暂停、结束都不报", calls.length === 0 && r.isStopped);
  r.start();
  await settle(0);
  check("结束之后再开始也不报", calls.length === 0);
  const failing = new ProgressReporter(
    { reportStart: async () => Promise.reject(new Error("断网了")), reportProgress: async () => undefined, reportStopped: async () => undefined },
    clock,
    { ItemId: "x", MediaSourceId: "m" },
    () => ({ position: 1, paused: false, muted: false, rate: 1, volume: 1 }),
  );
  failing.start();
  await failing.stop();
  check("上报失败不抛错，只记下原因", failing.lastError === "断网了");

  // 换路 / 下一集：新的上报器排在旧的「结束」后面发，但建它（开播）不用等
  const order: string[] = [];
  let releaseStop: () => void = () => undefined;
  const slowApi = {
    reportStart: async (r: { ItemId: string }) => void order.push(`start:${r.ItemId}`),
    reportProgress: async () => undefined,
    reportStopped: (r: { ItemId: string }) =>
      new Promise<void>((resolve) => {
        releaseStop = () => {
          order.push(`stopped:${r.ItemId}`);
          resolve();
        };
      }),
  };
  const read = () => ({ position: 1, paused: false, muted: false, rate: 1, volume: 1 });
  const a = new ProgressReporter(slowApi, clock, { ItemId: "a", MediaSourceId: "m" }, read);
  a.start();
  await settle(0);
  const stopping = a.stop();
  const b = new ProgressReporter(slowApi, clock, { ItemId: "b", MediaSourceId: "m" }, read, stopping);
  b.start();
  await settle(0);
  check("新的「开始」排在旧的「结束」后面：旧的没发完，新的先不发", order.join(",") === "start:a", order);
  releaseStop();
  await settle(0);
  check("…旧的发完了，新的马上发", order.join(",") === "start:a,stopped:a,start:b", order);
  const afterFailure = new ProgressReporter(slowApi, clock, { ItemId: "c", MediaSourceId: "m" }, read, Promise.reject(new Error("旧的没报成")));
  afterFailure.start();
  await settle(0);
  check("…旧的「结束」报失败了也照样发新的", order[order.length - 1] === "start:c", order);
}

/** 本机没打开时卡片上的话（core/failure.ts）：11-19 真机看到「原生解码没打开：Cancelled.」，用户问到底什么原因、要改得好一点 */
function failureWords(): void {
  console.log("没打开时卡片上怎么说（等了多久、读的哪个地址、原话翻成大白话、多半是什么原因、值不值得再试）");
  const f = (message: string, waitedMs = 0, via: OpenFailure["via"] = "server"): OpenFailure => ({ label: "原生解码", via, waitedMs, message });
  check("「Cancelled.」：等得久的算播放器等不下去自己放弃，马上就取消的只说取消了", classifyOpenError("Cancelled.", GAVE_UP_MS) === "gaveUp" && classifyOpenError("Cancelled.", 2000) === "cancelled" && classifyOpenError("Operation was canceled", 30_000) === "gaveUp");
  check("网络上的：超时、读到一半断了；服务器拒绝、找不到；格式不支持、数据认不出、读到头", classifyOpenError("The request timed out.", 0) === "timedOut" && classifyOpenError("Input/output error", 0) === "cutOff" && classifyOpenError("Connection reset by peer", 0) === "cutOff" && classifyOpenError("Server returned 403 Forbidden", 0) === "denied" && classifyOpenError("HTTP 404", 0) === "notFound" && classifyOpenError("Codec not supported", 0) === "unsupported" && classifyOpenError("Invalid data found when processing input", 0) === "broken" && classifyOpenError("End of file", 0) === "truncated" && classifyOpenError("whatever", 0) === "unknown");
  const line = failureLine(f("Cancelled.", 31_000, "direct"));
  check("一行：哪条路（读的哪个地址）：等了几秒，大白话（原话）", line === "原生解码（直链）：等了 31 秒，播放器等不下去，自己放弃了（Cancelled.）", line);
  check("不到 1 秒不写「等了」；认不出的照原话写；本机缓存也写出来", failureLine(f("Input/output error", 400)) === "原生解码（服务器地址）：读到一半断了（Input/output error）" && failureLine(f("whatever", 0, "cache")) === "原生解码（本机缓存）：whatever", failureLine(f("Input/output error", 400)));
  const many = [f("a"), f("b"), f("c"), f("d"), f("e")];
  check("最多写几行：多出来的合成「还有 N 次也没打开」", JSON.stringify(failureLines(many, 4).slice(3)) === JSON.stringify(["还有 2 次也没打开"]) && failureLines(many, 4).length === 4 && failureLines(many.slice(0, 2), 4).length === 2, failureLines(many, 4));
  check("多半是：读不动 / 断了 / 超时（夹着被取消的）都算网络读不动", likelyCause([f("Cancelled.", 31_000), f("Input/output error"), f("Cancelled.", 100)]).startsWith("多半是网络读不动"), likelyCause([f("Cancelled.", 31_000)]));
  check("…只是马上取消、原因没说：不硬说是网络，叫人点「检查一下」", likelyCause([f("Cancelled.", 100)]).includes("检查一下"));
  check("…格式不支持 / 认不出：播放器放不了；读到头：文件不完整；找不到：可能被移走；混着别的：不说", likelyCause([f("Codec not supported"), f("Invalid data found")]).includes("放不了") && likelyCause([f("End of file")]).includes("不完整") && likelyCause([f("HTTP 404")]).includes("找不到") && likelyCause([f("Codec not supported"), f("Cancelled.", 31_000)]) === "" && likelyCause([]) === "");
  check("值不值得再试：网络上的、被取消的、认不出的值得；格式不支持、被拒、找不到、读到头的不值得", retryable([f("Cancelled.", 100)]) && retryable([f("whatever")]) && retryable([f("Codec not supported"), f("Input/output error")]) && !retryable([f("Codec not supported"), f("HTTP 404"), f("Server returned 403"), f("End of file")]));
  const vc1 = sourceFacts({ MediaStreams: [{ Index: 0, Type: "Video", Codec: "vc1", Width: 1920, Height: 1080 }, { Index: 1, Type: "Audio", Codec: "dts", Channels: 6 }] });
  const hevc = sourceFacts({ MediaStreams: [{ Index: 0, Type: "Video", Codec: "hevc", Width: 3840, Height: 2160 }] });
  const native = [{ backend: "native" as const, video: "sdr" as const, audio: "pcmStereo" as const }];
  check("只试了原生解码：画面是 VC-1 的说清楚为什么（系统播放、转封装都不认）", onlyNativeHint(native, vc1) === "画面是 VC-1，系统播放和转封装都放不了，只能用原生解码", onlyNativeHint(native, vc1));
  check("…HEVC 的、还试过别的路的、不知道画面的：不说", onlyNativeHint(native, hevc) === "" && onlyNativeHint([...native, { backend: "remux", video: "sdr", audio: "none" }], vc1) === "" && onlyNativeHint(native, null) === "" && onlyNativeHint([], vc1) === "");
  // 播放中途出错（11-19 用户「基本都这样」：播到一半 Input/output error）
  check("中途重连：读断了、超时、连接断开才重连；被拒、读到头（文件截断）、认不出的不重连", mayReconnect("Input/output error", 100, null) && mayReconnect("Operation timed out", 100, null) && mayReconnect("The network connection was lost.", 100, null) && !mayReconnect("Server returned 403 Forbidden", 100, null) && !mayReconnect("End of file", 100, null) && !mayReconnect("解码失败", 100, null));
  check(`…同一处反复断（离上次重连不到 ${RECONNECT_PROGRESS_SECONDS} 秒）不再重连；往后放出这么多、或者跳回前面这么多，又可以`, !mayReconnect("Input/output error", 110, 100) && !mayReconnect("Input/output error", 129.9, 100) && mayReconnect("Input/output error", 130, 100) && mayReconnect("Input/output error", 70, 100));
  check("中途出错卡片上的话：读断了 / 没回应 / 被拒翻成大白话，原话留在括号里；认不出的照原话；没原话写「播放出错了」", midPlayErrorText("Input/output error") === "播放中途读不到数据了：连接断了，或者网速跟不上（Input/output error）" && midPlayErrorText("Operation timed out") === "播放中途读片子一直没有回应（Operation timed out）" && midPlayErrorText("Server returned 403 Forbidden") === "被服务器拒绝了（Server returned 403 Forbidden）" && midPlayErrorText("解码失败") === "解码失败" && midPlayErrorText("") === "播放出错了", midPlayErrorText("Input/output error"));
  // 11-20 新包：error 事件带 readError（阶段、FFmpeg 错误码、HTTP 状态、读到第几个字节、脱敏的 FFmpeg 那行）
  const premature = { stage: "read", ffmpegCode: -5, httpStatus: 206, byteOffset: 536_870_912, line: "Stream ends prematurely at 536870912, should be 1181116006" };
  check("读取细节一行：阶段 · FFmpeg 错误码 · HTTP 状态 · 读到多少 · 那行日志", readErrorDetail(premature) === "read · FFmpeg -5 · HTTP 206 · 读到 512 MB · Stream ends prematurely at 536870912, should be 1181116006", readErrorDetail(premature));
  check("…缺的项不写；读到 0 字节照写；什么都没有是空串", readErrorDetail({ httpStatus: 403 }) === "HTTP 403" && readErrorDetail({ byteOffset: 0 }) === "读到 0 字节" && readErrorDetail({}) === "" && readErrorDetail(undefined) === "" && readErrorDetail(null) === "", [readErrorDetail({ byteOffset: 0 })]);
  const longLine = `failed https://cdn.example.test/v.mkv?sign=secret-sign ${"x".repeat(200)}`;
  check("…日志里的地址只留域名（签名不上卡片）、太长截断", !readErrorDetail({ line: longLine }).includes("secret-sign") && readErrorDetail({ line: longLine }).includes("cdn.example.test") && readErrorDetail({ line: longLine }).endsWith("…") && readErrorDetail({ line: longLine }).length === 121, readErrorDetail({ line: longLine }).length);
  check("认错误时带上 HTTP 状态和那行日志", errorSignature("Input/output error", premature) === "Input/output error HTTP 206 Stream ends prematurely at 536870912, should be 1181116006" && errorSignature("x") === "x" && errorSignature("x", {}) === "x");
  check("中途重连看整段：「Stream ends prematurely」算读断了；HTTP 403 / 404 不重连", mayReconnect("Stream ends prematurely at 1, should be 2", 100, null) && mayReconnect(errorSignature("Input/output error", premature), 100, null) && !mayReconnect(errorSignature("Input/output error", { httpStatus: 403 }), 100, null) && !mayReconnect(errorSignature("Input/output error", { httpStatus: 404 }), 100, null) && mayReconnect(errorSignature("Input/output error", { httpStatus: 500 }), 100, null));
  check("卡片：「Stream ends prematurely」写「连接被提前断开」，下一行是读取细节", midPlayErrorText("Input/output error", premature) === `播放中途连接被提前断开了（Input/output error）\n读取细节：${readErrorDetail(premature)}`, midPlayErrorText("Input/output error", premature));
  check("…HTTP 403 照被拒说；没原话也有细节；没细节和以前一样", midPlayErrorText("Input/output error", { httpStatus: 403 }) === "被服务器拒绝了（Input/output error）\n读取细节：HTTP 403" && midPlayErrorText("", { stage: "open" }) === "播放出错了\n读取细节：open" && midPlayErrorText("Input/output error", {}) === midPlayErrorText("Input/output error"));
  // 11-28 新包：续播缓存（open 的 resumeCache）只给服务器原文件的 https MKV / MP4，原生 / 转封装 / 自动
  const nat = { backend: "native" as const };
  check("续播缓存：https 直连的 MKV / MP4，原生、转封装、自动都给", resumeCacheEligible(nat, "https://cdn.example.test/v.mkv", "DirectPlay", "mkv") && resumeCacheEligible({ backend: "remux" }, "https://x.test/v.mp4", "DirectPlay", "mp4") && resumeCacheEligible({ backend: "auto" }, "HTTPS://x.test/v.mkv", "DirectPlay", "mkv"));
  check("…明文 http、系统播放、服务器转码 / 串流、别的容器、本机缓存：不给", !resumeCacheEligible(nat, "http://emby.example.test/v.mkv", "DirectPlay", "mkv") && !resumeCacheEligible({ backend: "system" }, "https://x.test/v.mp4", "DirectPlay", "mp4") && !resumeCacheEligible(nat, "https://x.test/master.m3u8", "Transcode", "mkv") && !resumeCacheEligible(nat, "https://x.test/v.mkv", "DirectStream", "mkv") && !resumeCacheEligible(nat, "https://x.test/v.avi", "DirectPlay", "avi") && !resumeCacheEligible(nat, "https://x.test/v.mkv", "DirectPlay", undefined) && !resumeCacheEligible(nat, { key: "k", bytes: 1, dispose: async () => undefined }, "DirectPlay", "mkv"));
  check("播放器拒绝时的错误码：有 code 取 code，没有 / 不是字串是空串", errorCode(Object.assign(new Error("x"), { code: "remuxTimeout" })) === "remuxTimeout" && errorCode(new Error("x")) === "" && errorCode({ code: 3 }) === "" && errorCode(null) === "" && errorCode("cancelled") === "");
  check("转封装撑不住（分片超限）：播放中的原话、打开时的错误码都认；别的不认", isRemuxBudgetError("Remux fragment input exceeds its memory/work budget.") && isRemuxBudgetError("remuxFragmentInputLimit") && !isRemuxBudgetError("Input/output error") && !isRemuxBudgetError(""));
}

async function main(): Promise<void> {
  failureWords();
  await reporterUnit();
  const fake = await startFakeServer();
  try {
    console.log("杜比视界 P8.1 + E-AC3 全景声：直连");
    {
      const r = await rig(fake, "m-dv81", { start: 600 });
      await r.session.start();
      await settle();
      const s = r.session.state;
      const body = r.playbackInfos()[0];
      check("播放信息带 DeviceProfile（MKV 能直放）和原画码率", JSON.stringify(body.DeviceProfile).includes("mkv") && body.MaxStreamingBitrate === 200_000_000 && body.IsPlayback === true && body.EnableDirectPlay === true);
      check("第一次不替用户定字幕（交给服务器按用户设置选）", !("SubtitleStreamIndex" in body), body);
      check("直连：用服务器给的地址并补上令牌", r.player.opens[0]?.url === `${fake.url}/emby/videos/m-dv81/original.mkv?MediaSourceId=ms-dv81&PlaySessionId=ps-1&api_key=${FAKE_TOKEN}`, r.player.opens[0]?.url);
      check("交给播放器选系统 / 转封装（保杜比视界）", r.player.opens[0]?.options?.backend === "auto" && r.player.opens.length === 1, r.player.opens.map((o) => o.options));
      check("接着上次的位置放：位置交给 open（startTime，打开时就准备到那儿），不再打开后跳", r.player.opens[0]?.options?.startTime === 600 && r.player.seeks.length === 0 && r.player.position === 600 && r.player.plays === 1, [r.player.opens[0]?.options, r.player.seeks]);
      check("就绪、方式是直接播放", s.phase === "ready" && s.method === "DirectPlay", s.phase);
      check("服务器说的画面 / 声音", s.videoText === "4K HEVC 10bit · 杜比视界 P8.1" && s.audioText === "英语 · E-AC3 全景声 5.1", [s.videoText, s.audioText]);
      check("音轨 / 字幕列表", s.audioChoices.length === 2 && s.subtitleChoices.length === 3 && s.audioIndex === 1 && s.subtitleIndex === -1);

      const start = r.reports("");
      check("播起来报「开始」：位置、方式、会话都对", start.length === 1 && start[0].PositionTicks === 6_000_000_000 && start[0].PlayMethod === "DirectPlay" && start[0].PlaySessionId === "ps-1" && start[0].MediaSourceId === "ms-dv81" && start[0].ItemId === "m-dv81", start);
      r.player.position = 610;
      r.clock.advance(REPORT_INTERVAL_MS);
      await settle();
      const tick = r.reports("/Progress");
      check("每 10 秒报一次 TimeUpdate", tick.length === 1 && tick[0].EventName === "TimeUpdate" && tick[0].PositionTicks === 6_100_000_000, tick);
      r.player.pause();
      await settle();
      const paused = r.reports("/Progress");
      check("暂停马上报 Pause", paused.length === 2 && paused[1].EventName === "Pause" && paused[1].IsPaused === true, paused.map((p) => p.EventName));
      r.clock.advance(REPORT_INTERVAL_MS * 3);
      await settle();
      check("暂停时不自动报", r.reports("/Progress").length === 2);
      await r.player.play();
      await settle();
      check("继续报 Unpause", r.reports("/Progress")[2]?.EventName === "Unpause");

      await r.session.selectAudio(2);
      await settle();
      check("换音轨（路子不变）：在播放器里切，不重新打开", r.player.audioSelected.includes("a2") && r.player.opens.length === 1 && r.session.state.audioIndex === 2, r.player.audioSelected);
      check("…报 AudioTrackChange，带新音轨序号", r.reports("/Progress").some((p) => p.EventName === "AudioTrackChange" && p.AudioStreamIndex === 2));

      // 交给别的播放器的地址：服务器的直放地址（带令牌、不带这次的 PlaySessionId）
      const external = r.session.externalUrl;
      check("交给别的播放器：服务器的直放地址，带令牌、不带这次的 PlaySessionId", external.startsWith(`${fake.url}/emby/Videos/m-dv81/stream.mkv?`) && external.includes("static=true") && external.includes("MediaSourceId=ms-dv81") && external.includes(`api_key=${FAKE_TOKEN}`) && !external.includes("PlaySessionId"), external);
      check("…没开字幕：不带字幕地址", r.session.externalSubtitleUrl === "");
      await r.session.selectSubtitle(3);
      check("内封文本字幕：播放器选轨", r.player.subtitleSelected[r.player.subtitleSelected.length - 1] === "s1" && r.player.subtitlesEnabled && r.session.state.subtitleIndex === 3);
      check("…内封的不带字幕地址（文件里本来就有）", r.session.externalSubtitleUrl === "");
      await r.session.selectSubtitle(5);
      await settle();
      check("外挂 ASS：取回文本 loadSubtitles(ass)", r.player.loaded.length === 1 && r.player.loaded[0].format === "ass" && r.player.loaded[0].text.includes("字幕 5") && r.session.state.subtitleStatus === "", r.player.loaded);
      check("…字幕请求走服务器给的地址", fake.requests.some((q) => q.path === "/emby/Videos/m-dv81/ms-dv81/Subtitles/5/0/Stream.ass" && q.query.api_key === FAKE_TOKEN));
      check("…报 SubtitleTrackChange", r.reports("/Progress").some((p) => p.EventName === "SubtitleTrackChange" && p.SubtitleStreamIndex === 5));
      check("…交给 SenPlayer 时带上这条外挂字幕的地址（带令牌）", r.session.externalSubtitleUrl === `${fake.url}/emby/Videos/m-dv81/ms-dv81/Subtitles/5/0/Stream.ass?api_key=${FAKE_TOKEN}`, r.session.externalSubtitleUrl);
      await r.session.selectSubtitle(-1);
      check("关字幕：清掉外挂、取消内封、关显示", r.player.subtitleSelected[r.player.subtitleSelected.length - 1] === null && !r.player.subtitlesEnabled && r.session.state.subtitleIndex === -1);

      r.player.position = 1234.5;
      await r.session.dispose();
      const stopped = r.reports("/Stopped");
      check("页面关了报「结束」，带当时的位置", stopped.length === 1 && stopped[0].PositionTicks === 12_345_000_000, stopped);
      check("结束后不再定时上报", r.clock.pending === 0);
    }

    console.log("双层杜比视界 P7 + TrueHD 全景声");
    {
      const r = await rig(fake, "m-dv7");
      await r.session.start();
      await settle();
      check("能重建：原生 + 7.1.4", r.player.opens[0]?.options?.backend === "native" && r.player.opens[0]?.options?.audioOutput === "spatial", r.player.opens[0]?.options);
      check("说明写着原生重建", r.session.state.notes.some((n) => n.includes("原生重建")), r.session.state.notes);
      await r.session.selectAudio(2);
      await settle();
      check("换到 AC3（不是对象音轨）：要换路，接着当前位置用原生立体声重开", r.player.opens.length === 2 && r.player.opens[1].options?.audioOutput === "stereo" && r.player.opens[1].options?.backend === "native", r.player.opens.map((o) => o.options));
      await r.session.dispose();

      // 11-20 真机：iPhone 扬声器上原生「多声道」放 TrueHD 全景声卡顿、爆音
      const speaker = { stereoOnly: true, label: "本机扬声器" };
      let route: { stereoOnly: boolean; label: string } | null = speaker;
      const sp = await rig(fake, "m-dv7", { prefs: { multichannel: true }, audioRoute: async () => route });
      await sp.session.start();
      await settle();
      check("从本机扬声器出声：原生重建照旧，声音按立体声出（不出 7.1.4 / 多声道），播放信息里写原因", sp.player.opens[0]?.options?.backend === "native" && sp.player.opens[0]?.options?.audioOutput === "stereo" && sp.session.state.notes.includes("本机扬声器只有两个声道：不渲染 7.1.4，按立体声输出"), [sp.player.opens[0]?.options, sp.session.state.notes]);
      await sp.session.audioRouteChanged();
      await settle();
      check("…已经是立体声：出声设备再变也不重开", sp.player.opens.length === 1, sp.player.opens.length);
      await sp.session.dispose();

      route = { stereoOnly: false, label: "AirPods Pro" };
      const ap = await rig(fake, "m-dv7", { prefs: { multichannel: true }, audioRoute: async () => route });
      await ap.session.start();
      await settle();
      check("蓝牙耳机（照设置）：7.1.4", ap.player.opens[0]?.options?.audioOutput === "spatial", ap.player.opens[0]?.options);
      ap.player.setState("playing");
      ap.player.position = 600;
      await ap.session.audioRouteChanged();
      await settle();
      check("…出声设备变了、但还能出多声道：不重开", ap.player.opens.length === 1, ap.player.opens.length);
      route = speaker;
      await ap.session.audioRouteChanged();
      await settle();
      check("…摘了耳机、改从本机扬声器出声：从当前位置按立体声重开，接着放", ap.player.opens.length === 2 && ap.player.opens[1].options?.audioOutput === "stereo" && ap.player.opens[1].options?.startTime === 600 && ap.session.state.phase === "ready", [ap.player.opens.map((o) => o.options), ap.session.state.phase]);
      await ap.session.dispose();

      const unnamed = await rig(fake, "m-dv7", { audioRoute: async () => ({ stereoOnly: true, label: "" }) });
      await unnamed.session.start();
      await settle();
      check("…认得是双声道、叫不出名字：写「出声设备只有两个声道」", unnamed.player.opens[0]?.options?.audioOutput === "stereo" && unnamed.session.state.notes.includes("出声设备只有两个声道：不渲染 7.1.4，按立体声输出"), unnamed.session.state.notes);
      await unnamed.session.dispose();

      const broken = await rig(fake, "m-dv7", { audioRoute: async () => { throw new Error("no session"); } });
      await broken.session.start();
      await settle();
      check("读不到出声设备：照设置选（7.1.4）", broken.player.opens[0]?.options?.audioOutput === "spatial", broken.player.opens[0]?.options);
      await broken.session.dispose();

      const no = await rig(fake, "m-dv7", { caps: { ...FULL, dualLayerDolby: false } });
      await no.session.start();
      await settle();
      const c = no.session.state;
      check("设备不能重建：不偷偷转码，先问", c.phase === "consent" && no.player.opens.length === 0 && c.consent?.reasons[0] === "这台设备不能重建双层杜比视界（P7）", c.consent);
      check("…说清会丢什么", (c.consent?.losses ?? []).some((l) => l.includes("杜比视界 P7.6")) && (c.consent?.losses ?? []).some((l) => l.includes("全景声")), c.consent?.losses);
      await no.session.accept();
      await settle();
      const forced = no.playbackInfos()[1];
      check("同意后：重新要播放信息，关掉直连", forced?.EnableDirectPlay === false && forced?.EnableDirectStream === false, forced);
      check("…打开服务器的 HLS，交给播放器选", (no.player.opens[0]?.url ?? "").includes("master.m3u8") && no.player.opens[0]?.options?.backend === "auto" && no.session.state.method === "Transcode" && no.session.state.phase === "ready", no.player.opens[0]);
      await no.session.dispose();
    }

    console.log("只能转码的（AVI）");
    {
      const r = await rig(fake, "m-avi");
      await r.session.start();
      await settle();
      check("服务器判转码：先问，说原因", r.session.state.phase === "consent" && r.session.state.consent?.title === "服务器要转码才能播放" && r.session.state.consent?.reasons[0] === "容器格式不支持" && r.player.opens.length === 0, r.session.state.consent);
      r.session.decline();
      check("不同意：停在出错、不播放", r.session.state.phase === "error" && r.player.opens.length === 0);
      await r.session.dispose();

      const ok = await rig(fake, "m-avi");
      await ok.session.start();
      await settle();
      await ok.session.accept();
      await settle();
      check("同意：直接用刚才那份转码地址（不再要一次播放信息）", ok.playbackInfos().length === 1 && (ok.player.opens[0]?.url ?? "").includes("master.m3u8") && ok.session.state.phase === "ready", ok.playbackInfos().length);
      await settle();
      check("…上报的方式是 Transcode", ok.reports("")[0]?.PlayMethod === "Transcode");
      await ok.session.dispose();

      const auto = await rig(fake, "m-avi", { prefs: { askBeforeTranscode: false } });
      await auto.session.start();
      await settle();
      check("关掉「转码前先问我」：直接转码播放", auto.session.state.phase === "ready" && auto.player.opens.length === 1);
      await auto.session.dispose();
    }

    console.log("打不开时一路退");
    {
      const r = await rig(fake, "m-dv81", { plan: [new Error("boom")] });
      await r.session.start();
      await settle();
      check("系统 / 转封装没打开 → 退到原生", r.player.opens.length === 2 && r.player.opens[1].options?.backend === "native" && r.session.state.phase === "ready", r.player.opens.map((o) => o.options));
      check("说明里写着哪条没走通、改用了什么", r.session.state.notes.some((n) => n.includes("没打开：boom")) && r.session.state.notes.some((n) => n.startsWith("改用原生解码")), r.session.state.notes);
      await r.session.dispose();

      check("认得「服务器拒绝」的几种写法", isAccessDenied("Server returned 403 Forbidden (access denied)") && isAccessDenied("HTTP 401") && isAccessDenied("Forbidden") && !isAccessDenied("Invalid data found when processing input") && !isAccessDenied("HTTP 404"));
      const denied = await rig(fake, "m-dv81", { plan: [new Error("Server returned 403 Forbidden (access denied)"), new Error("Server returned 403 Forbidden (access denied)")] });
      await denied.session.start();
      await settle();
      const dc = denied.session.state.consent;
      check("播放器取文件被拒（403）：不说「本机没打开」，说「服务器拒绝了」", denied.session.state.phase === "consent" && dc?.kind === "denied" && dc.title === "服务器拒绝了播放请求" && dc.reasons[0].includes("取片子文件时被拒") && dc.reasons.some((r) => r.includes("403")), dc);
      check("…「检查一下」要查的就是交给播放器的那个地址", denied.session.lastStreamUrl.includes("/emby/videos/m-dv81/original.mkv") && denied.session.lastStreamUrl.includes(`api_key=${FAKE_TOKEN}`));
      await denied.session.playWithAuthHeaders();
      await settle();
      const withHeaders = denied.player.opens[denied.player.opens.length - 1];
      check("带上登录信息再放：播放器带 X-Emby-Token / X-Emby-Authorization", withHeaders.options?.headers?.["X-Emby-Token"] === FAKE_TOKEN && (withHeaders.options?.headers?.["X-Emby-Authorization"] ?? "").startsWith("Emby ") && denied.session.sendsAuthHeaders, withHeaders.options);
      check("…单层杜比带头不走 auto（会走原生不按杜比显示），换显式转封装", withHeaders.options?.backend === "remux" && denied.session.state.phase === "ready" && denied.session.state.attempt?.video === "dolbyVision", withHeaders.options);
      await denied.session.retry();
      await settle();
      check("…之后重开也一直带着", denied.player.opens[denied.player.opens.length - 1].options?.headers?.["X-Emby-Token"] === FAKE_TOKEN);
      await denied.session.dispose();

      const senp = await rig(fake, "m-dv81", { prefs: { userAgent: SENPLAYER_UA } });
      await senp.session.start();
      await settle();
      const so = senp.player.opens[0];
      check("设置了 SenPlayer 的 UA：播放器请求头带上它", so.options?.headers?.["User-Agent"] === SENPLAYER_UA && senp.session.currentUserAgent === SENPLAYER_UA, so.options);
      check("…带了请求头，单层杜比不走 auto（auto 带头会走原生），换显式转封装、保杜比视界", so.options?.backend === "remux" && senp.session.state.attempt?.video === "dolbyVision", so.options);
      check("…只改 UA，不带 Emby 登录请求头", so.options?.headers?.["X-Emby-Token"] === undefined);
      await senp.session.dispose();

      const senpTc = await rig(fake, "m-avi", { prefs: { userAgent: SENPLAYER_UA, askBeforeTranscode: false } });
      await senpTc.session.start();
      await settle();
      const to = senpTc.player.opens[0];
      check("转码出来的 HLS 也带这个 UA（按 UA 拦的服务器，HLS 一样拦），不带登录请求头", to.options?.headers?.["User-Agent"] === SENPLAYER_UA && to.options?.backend === "auto" && to.options?.headers?.["X-Emby-Token"] === undefined, to.options);
      await senpTc.session.dispose();

      // 11-28 新包：缓冲交给 open 的 buffering（原来的 forwardBufferDuration、maxReadConnections 没了）
      const pre = await rig(fake, "m-dv81", { prefs: { maxBuffer: 60, rebuffer: true, quickStart: true } });
      await pre.session.start();
      await settle();
      check("缓冲设置交给播放器：往前最多读 60 秒、卡住后攒够 10 秒、起播更快", JSON.stringify(pre.player.opens[0]?.options?.buffering) === JSON.stringify({ maxBufferDuration: 60, preferredForwardBufferDuration: 10, fastStart: true }), pre.player.opens[0]?.options);
      check("…新包没了的两项一律不传", !JSON.stringify(pre.player.opens).includes("forwardBufferDuration") && !JSON.stringify(pre.player.opens).includes("maxReadConnections"));
      await pre.session.dispose();
      const auto0 = await rig(fake, "m-dv81", { prefs: { maxBuffer: 0 } });
      await auto0.session.start();
      await settle();
      check("…都照播放器默认（预读「自动」、不预缓冲、不起播更快）：不传 buffering", auto0.player.opens[0] !== undefined && !("buffering" in (auto0.player.opens[0].options ?? {})), auto0.player.opens[0]?.options);
      await auto0.session.dispose();
      const bufTc = await rig(fake, "m-avi", { prefs: { quickStart: true, askBeforeTranscode: false } });
      await bufTc.session.start();
      await settle();
      check("…服务器转码出来的也带上（系统播放把它当偏好）", bufTc.session.state.method === "Transcode" && bufTc.player.opens[0]?.options?.buffering?.fastStart === true, bufTc.player.opens[0]?.options);
      await bufTc.session.dispose();

      const uaFix = await rig(fake, "m-sdr", { plan: [new Error("Server returned 403 Forbidden (access denied)"), new Error("Server returned 403 Forbidden (access denied)")] });
      await uaFix.session.start();
      await settle();
      check("没设 UA 时被拒（403）", uaFix.session.state.consent?.kind === "denied" && uaFix.session.currentUserAgent === "");
      await uaFix.session.playWithUserAgent(SENPLAYER_UA);
      await settle();
      const uo = uaFix.player.opens[uaFix.player.opens.length - 1];
      check("「检查一下」后改用 SenPlayer 的 UA：接着放，MP4 也换成转封装（系统播放不收请求头）", uo.options?.headers?.["User-Agent"] === SENPLAYER_UA && uo.options?.backend === "remux" && uaFix.session.state.phase === "ready", uo.options);
      await uaFix.session.dispose();

      const all = await rig(fake, "m-sdr", { plan: [new Error("a"), new Error("b")] });
      await all.session.start();
      await settle();
      check("本机全都打不开：问要不要转码，原因是每次的错误", all.session.state.phase === "consent" && all.session.state.consent?.kind === "failed" && all.session.state.consent?.title === "本机没打开这个片源" && all.session.state.consent?.reasons.length === 2, all.session.state.consent);
      // 11-19 真机：等了半分钟报「Cancelled.」。卡片要写出等了多久、读的哪个地址、多半是什么原因，能再试一次
      const slow = await rig(fake, "m-sdr", { plan: [new Error("Cancelled."), new Error("Cancelled.")] });
      slow.player.onOpen = () => slow.clock.advance(31_000);
      await slow.session.start();
      await settle();
      const sc = slow.session.state.consent;
      check("等了 31 秒被取消：一行写清「（服务器地址）：等了 31 秒，播放器等不下去，自己放弃了（Cancelled.）」", sc?.kind === "failed" && (sc?.reasons ?? []).length === 2 && (sc?.reasons ?? []).every((r) => r.endsWith("（服务器地址）：等了 31 秒，播放器等不下去，自己放弃了（Cancelled.）")), sc?.reasons);
      check("…下面一句「多半是网络读不动」，能再试一次；H.264 的不说「只能原生」", (sc?.hints ?? []).length === 1 && (sc?.hints ?? [])[0].startsWith("多半是网络读不动") && sc?.retryable === true, sc);
      slow.player.onOpen = undefined;
      await slow.session.retry();
      await settle();
      check("…点「再试一次」：重新问一遍、这回打开了", slow.session.state.phase === "ready" && slow.player.opens.length === 3, [slow.session.state.phase, slow.player.opens.length]);
      await slow.session.dispose();
      const bad = await rig(fake, "m-sdr", { plan: [new Error("Codec not supported"), new Error("Codec not supported")] });
      await bad.session.start();
      await settle();
      check("格式不支持：说多半是播放器放不了，不给「再试一次」", bad.session.state.consent?.retryable === false && (bad.session.state.consent?.hints ?? [])[0]?.includes("放不了") === true, bad.session.state.consent);
      await bad.session.dispose();
      await all.session.accept();
      await settle();
      check("同意 → 强制转码", all.playbackInfos()[1]?.EnableDirectPlay === false && all.session.state.method === "Transcode" && all.session.state.phase === "ready");
      await all.session.dispose();
    }

    console.log("默认字幕是图形字幕");
    {
      const r = await rig(fake, "m-pgs");
      await r.session.start();
      await settle();
      const infos = r.playbackInfos();
      check("服务器只为烧字幕才转码：自动关掉字幕再要一次直连", infos.length === 2 && !("SubtitleStreamIndex" in infos[0]) && infos[1].SubtitleStreamIndex === -1, infos.map((b) => b.SubtitleStreamIndex));
      check("…直连播放，并提示一句", r.session.state.method === "DirectPlay" && r.session.state.phase === "ready" && r.session.state.subtitleIndex === -1 && r.session.state.subtitleStatus.includes("先关掉了"), [r.session.state.method, r.session.state.subtitleStatus]);
      await r.session.selectSubtitle(3);
      check("用户自己选这条：问要不要烧进画面", r.session.state.phase === "consent" && r.session.state.consent?.title === "这条字幕要服务器烧进画面");
      await r.session.accept();
      await settle();
      const burn = r.playbackInfos()[2];
      check("同意 → 带上字幕序号强制转码", burn?.SubtitleStreamIndex === 3 && burn?.EnableDirectPlay === false && r.session.state.method === "Transcode" && r.session.state.subtitleIndex === 3 && r.session.state.phase === "ready", [burn, r.session.state.phase]);
      await r.session.selectSubtitle(2);
      await settle();
      check("烧着字幕时换成文本字幕：让服务器重新出流（这回能直连）", r.playbackInfos()[3]?.SubtitleStreamIndex === 2 && r.session.state.method === "DirectPlay", r.playbackInfos()[3]);
      await r.session.dispose();
    }

    console.log("先问被拒 / 出错后，回到原来在播的");
    {
      const sub = await rig(fake, "m-pgs");
      await sub.session.start();
      await settle();
      const opens = sub.player.opens.length;
      await sub.session.selectSubtitle(3);
      check("播放中选图形字幕：先问，还能「接着看」", sub.session.state.phase === "consent" && sub.session.canGoBack);
      sub.session.decline();
      check("点「不了」：回到原来的播放，字幕没换、没重新打开", sub.session.state.phase === "ready" && sub.session.state.subtitleIndex === -1 && sub.player.opens.length === opens && !sub.session.canGoBack, [sub.session.state.phase, sub.session.state.subtitleIndex]);
      await sub.session.dispose();

      const multi = await rig(fake, "m-multi");
      await multi.session.start();
      await settle();
      const before = { ...multi.session.state };
      check("多版本：先放能直连的 A", before.sourceId === "ms-a" && before.method === "DirectPlay" && before.sources.length === 2 && multi.player.opens.length === 1, [before.sourceId, before.method]);
      await multi.session.selectSource("ms-b");
      await settle();
      const asking = multi.session.state;
      check("换到只能转码的 B：先问；正在播的 A 的信息不动", asking.phase === "consent" && asking.sourceId === "ms-a" && asking.videoText === before.videoText && asking.method === "DirectPlay" && multi.player.opens.length === 1, [asking.phase, asking.sourceId, asking.method]);
      multi.session.decline();
      check("不换了：回去接着看 A", multi.session.state.phase === "ready" && multi.session.state.sourceId === "ms-a" && multi.player.opens.length === 1);
      await multi.session.selectSource("ms-b");
      await settle();
      await multi.session.accept();
      await settle();
      check("再换一次、同意：B 转码播放，信息换成 B 的", multi.session.state.phase === "ready" && multi.session.state.sourceId === "ms-b" && multi.session.state.method === "Transcode" && multi.player.opens.length === 2 && (multi.player.opens[1].url ?? "").includes("master.m3u8"), [multi.session.state.sourceId, multi.session.state.method]);
      await multi.session.dispose();

      const swap = await rig(fake, "m-dv7");
      await swap.session.start();
      await settle();
      swap.player.plan = [new Error("a"), new Error("b"), new Error("c"), new Error("d")];
      await swap.session.selectAudio(2);
      await settle();
      check("换音轨要重开、结果全没打开：原来那条已经换掉了，不能「接着看」", swap.session.state.phase === "consent" && swap.session.state.consent?.title === "本机没打开这个片源" && !swap.session.canGoBack, [swap.session.state.phase, swap.session.canGoBack]);
      swap.session.decline();
      check("…这时点「不了」就是停在出错", swap.session.state.phase === "error");
      await swap.session.dispose();

      const err = await rig(fake, "m-sdr");
      await err.session.start();
      await settle();
      fake.failNext("/PlaybackInfo", 500);
      await err.session.retry();
      await settle();
      check("重新取播放信息失败：出错，但原来那条还在，能「接着看」", err.session.state.phase === "error" && err.session.canGoBack, [err.session.state.phase, err.session.state.error]);
      err.session.goBack();
      check("接着看：回到就绪，不重新打开", err.session.state.phase === "ready" && err.player.opens.length === 1);
      err.player.emit("error", { message: "解码失败" });
      check("播放器自己报错：流断了，不能「接着看」", err.session.state.phase === "error" && !err.session.canGoBack);
      await err.session.dispose();

      const again = await rig(fake, "m-sdr");
      await again.session.start();
      await settle();
      const startsBefore = again.reports("").length;
      again.player.emit("ended", {});
      await settle();
      const stopsAfterEnd = again.reports("/Stopped").length;
      await again.player.seek(0);
      await again.player.play();
      await settle();
      check("放完又从头播：重新报「开始」，后面照常上报", again.session.state.phase === "ready" && again.reports("").length === startsBefore + 1 && stopsAfterEnd === 1, [startsBefore, again.reports("").length, stopsAfterEnd]);
      again.player.position = 42;
      await again.session.dispose();
      check("…关页面时也报「结束」", again.reports("/Stopped").length === 2 && again.reports("/Stopped")[1].PositionTicks === 420_000_000);
    }

    console.log("播放中途读断了：悄悄从断的地方重连（11-19 用户「基本都这样」）");
    {
      const r = await rig(fake, "m-sdr");
      await r.session.start();
      await settle();
      r.player.setState("playing");
      r.player.position = 1200;
      const playsBefore = r.player.plays;
      r.player.emit("error", { message: "Input/output error" });
      await settle();
      check("读断了（Input/output error）：不弹出错，从断的地方重新打开、接着放，记一次中途重连", r.player.opens.length === 2 && r.player.opens[1].options?.startTime === 1200 && r.session.state.phase !== "error" && r.player.plays > playsBefore && r.session.state.reconnects === 1, [r.player.opens.map((o) => o.options?.startTime), r.session.state.phase, r.session.state.reconnects]);
      r.player.setState("playing");
      r.player.position = 1215;
      r.player.emit("error", { message: "Input/output error" });
      await settle();
      check("…同一处又断（离上次重连不到 30 秒）：不再重连，弹出错，写中文说明（原话在括号里）", r.player.opens.length === 2 && r.session.state.phase === "error" && r.session.state.error === "播放中途读不到数据了：连接断了，或者网速跟不上（Input/output error）", [r.player.opens.length, r.session.state.error]);
      await r.session.dispose();
    }
    {
      const r = await rig(fake, "m-sdr");
      await r.session.start();
      await settle();
      r.player.setState("playing");
      r.player.position = 600;
      r.player.emit("error", { message: "The network connection was lost." });
      await settle();
      r.player.setState("playing");
      r.player.position = 700;
      r.player.emit("error", { message: "Operation timed out" });
      await settle();
      check("隔了一段又断（又放出 30 秒以上）：再重连一次", r.player.opens.length === 3 && r.session.state.reconnects === 2 && r.session.state.phase !== "error", [r.player.opens.length, r.session.state.reconnects, r.session.state.phase]);
      r.player.setState("paused");
      r.player.position = 900;
      const plays = r.player.plays;
      r.player.emit("error", { message: "Input/output error" });
      await settle();
      check("暂停着读断了：从断的地方重连，还是暂停、不自己放", r.player.opens.length === 4 && r.player.plays === plays && r.player.opens[3].options?.startTime === 900 && r.session.state.phase !== "error", [r.player.opens.length, r.player.plays, plays, r.player.opens.map((o) => o.options?.startTime)]);
      r.player.emit("error", { message: "Server returned 403 Forbidden (access denied)" });
      await settle();
      check("被拒（403）这类不是网络上的问题：不重连，直接出错", r.player.opens.length === 4 && r.session.state.phase === "error" && r.session.state.error.startsWith("被服务器拒绝了"), [r.player.opens.length, r.session.state.error]);
      await r.session.dispose();
    }
    {
      // 11-20 新包：error 事件带 readError
      const r = await rig(fake, "m-sdr");
      await r.session.start();
      await settle();
      r.player.setState("playing");
      r.player.position = 300;
      const premature = { stage: "read", ffmpegCode: -5, byteOffset: 1_048_576, line: "Stream ends prematurely at 1048576, should be 2097152" };
      r.player.emit("error", { message: "Input/output error", readError: premature });
      await settle();
      check("读取细节说连接被提前断开：照样悄悄重连，播放信息记下这次的细节", r.player.opens.length === 2 && r.session.state.phase !== "error" && r.session.state.reconnects === 1 && r.session.state.lastReadError === readErrorDetail(premature), [r.player.opens.length, r.session.state.phase, r.session.state.lastReadError]);
      r.player.setState("playing");
      r.player.position = 600;
      r.player.emit("error", { message: "Input/output error", readError: { stage: "read", httpStatus: 403 } });
      await settle();
      check("…原话也是「Input/output error」、细节里是 HTTP 403：按被拒算，不重连；卡片下一行写读取细节", r.player.opens.length === 2 && r.session.state.phase === "error" && r.session.state.error === "被服务器拒绝了（Input/output error）\n读取细节：read · HTTP 403" && r.session.state.lastReadError === "read · HTTP 403", [r.player.opens.length, r.session.state.error]);
      await r.session.dispose();
    }

    console.log("出错 / 结束 / 过期");
    {
      const r = await rig(fake, "m-sdr");
      await r.session.start();
      await settle();
      check("普通 MP4：系统播放", r.player.opens[0]?.options?.backend === "system");
      r.player.emit("error", { message: "解码失败" });
      check("播放器报错 → 出错状态", r.session.state.phase === "error" && r.session.state.error === "解码失败");
      await r.session.retry();
      await settle();
      check("重试：重新要播放信息、重新打开", r.playbackInfos().length === 2 && r.player.opens.length === 2 && r.session.state.phase === "ready");
      await r.session.transcodeNow();
      await settle();
      check("出错后点「用服务器转码」：不再问", r.playbackInfos()[2]?.EnableDirectPlay === false && r.session.state.method === "Transcode" && r.session.state.phase === "ready");
      const stoppedBefore = r.reports("/Stopped").length;
      r.player.emit("ended", {});
      await settle();
      check("放完：状态 ended，并报一次「结束」", r.session.state.phase === "ended" && r.reports("/Stopped").length === stoppedBefore + 1, [stoppedBefore, r.reports("/Stopped").length]);
      await r.session.dispose();

      const none = await rig(fake, "m-none");
      await none.session.start();
      await settle();
      check("服务器说没有能播的格式 → 出错说明", none.session.state.phase === "error" && none.session.state.error.includes("找不到这台设备能播的格式"), none.session.state.error);
      await none.session.dispose();

      const early = await rig(fake, "m-dv81");
      const starting = early.session.start();
      await early.session.dispose();
      await starting;
      await settle();
      check("还在要播放信息时页面就关了：不再打开、不上报", early.player.opens.length === 0 && early.reports("").length === 0 && early.reports("/Stopped").length === 0);

      const twice = await rig(fake, "m-sdr");
      await twice.session.start();
      await settle();
      const opensBefore = twice.player.opens.length;
      const first = twice.session.retry();
      const second = twice.session.retry();
      await Promise.all([first, second]);
      await settle();
      check("连点两次重试：慢的那次回来时已经过期，只按后一次打开", twice.player.opens.length === opensBefore + 1 && twice.playbackInfos().length === 3, [opensBefore, twice.player.opens.length, twice.playbackInfos().length]);
      await twice.session.dispose();

      const gone = await rig(fake, "m-sdr");
      await gone.session.start();
      await settle();
      gone.player.position = 77;
      gone.clock.advance(REPORT_INTERVAL_MS);
      await settle();
      Object.defineProperty(gone.player, "position", {
        get() {
          throw new Error("controller disposed");
        },
      });
      await gone.session.dispose();
      const last = gone.reports("/Stopped");
      check("控制器先被释放了也照样报「结束」，用最后读到的位置", last.length === 1 && last[0].PositionTicks === 770_000_000, last);
    }

    console.log("起播快一点（预取、字幕不挡起播、上报不挡起播、各段用时）");
    {
      const firstBody = (c: EmbyClient) => c.playbackInfo("m-dv81", firstPlaybackInfoBody(FAKE_USER.id, FULL, PREFS.maxBitrate));
      const plain = await rig(fake, "m-dv81");
      await plain.session.start();
      await settle();
      const ownBody = plain.playbackInfos()[0];
      await plain.session.dispose();

      const pre = await rig(fake, "m-dv81", { prefetch: firstBody });
      await pre.session.start();
      await settle();
      const bodies = pre.playbackInfos();
      check("预取的请求体和 session 自己发的一模一样", JSON.stringify(bodies[0]) === JSON.stringify(ownBody), [bodies[0], ownBody]);
      check("用了预取：只问一次服务器，照常打开", bodies.length === 1 && pre.player.opens.length === 1 && pre.session.state.phase === "ready", [bodies.length, pre.session.state.phase]);
      check("正在放的版本写进状态（播放信息里的媒体信息用）", pre.session.state.mediaSource?.Id === "ms-dv81");
      await pre.session.retry();
      await settle();
      check("…预取只给第一次：重试时自己再问", pre.playbackInfos().length === 2);
      await pre.session.dispose();

      const failed = await rig(fake, "m-sdr", { prefetch: () => Promise.reject(new Error("断网了")) });
      await failed.session.start();
      await settle();
      check("预取失败：出错（不卡住）", failed.session.state.phase === "error" && failed.session.state.error === "断网了", failed.session.state.error);
      await failed.session.retry();
      await settle();
      check("…重试时自己问，能放", failed.session.state.phase === "ready" && failed.playbackInfos().length === 1);
      await failed.session.dispose();

      // 起播用时：点播放时就开始预取（比 start 早 0.4 秒）、打开 1.2 秒（续播位置交给 open，不用再跳）、开始出画面 0.5 秒
      const timed = await rig(fake, "m-dv81", { start: 600, prefetch: firstBody, extra: { startedAt: 600 } });
      timed.clock.now = 1000;
      timed.player.onOpen = () => void (timed.clock.now += 1200);
      timed.player.onSeek = () => void (timed.clock.now += 300);
      timed.player.holdPlaying = true;
      await timed.session.start();
      await settle();
      const beforePlaying = timed.session.state.timing;
      timed.clock.now += 500;
      timed.player.setState("playing");
      const t = timed.session.state.timing;
      check("起播用时：真正播起来之前不写", beforePlaying === null);
      check("…各段都记下来了；续播位置在打开时就准备好，没有单独跳的那段", JSON.stringify(t) === JSON.stringify({ info: 400, open: 1200, seek: 0, play: 500, total: 2100 }) && timed.player.seeks.length === 0, t);
      const lines = t ? timingLines(t) : null;
      check("…给人看的写法（一段一行）", lines?.total === "共 2.1 秒" && lines.parts.join("|") === "问服务器：0.4 秒|打开片源：1.2 秒|开始出画面：0.5 秒", lines);
      timed.player.pause();
      timed.clock.now += 5000;
      timed.player.setState("playing");
      check("…直接放的链接 / 文件：第一段叫「读取片源信息」", t !== null && timingLines(t, "读取片源信息").parts[0] === "读取片源信息：0.4 秒");
      check("…暂停后再播不重算", JSON.stringify(timed.session.state.timing) === JSON.stringify(t));
      await timed.session.dispose();
      // 服务器转码的照旧打开后再跳：跳的那段照样记
      const timedTc = await rig(fake, "m-avi", { start: 600, prefs: { askBeforeTranscode: false } });
      timedTc.clock.now = 1000;
      timedTc.player.onSeek = () => void (timedTc.clock.now += 300);
      timedTc.player.holdPlaying = true;
      await timedTc.session.start();
      await settle();
      timedTc.player.setState("playing");
      check("服务器转码的：续播位置打开后再跳（不交给 open），「跳到上次位置」那段照记", timedTc.player.opens[0]?.options?.startTime === undefined && timedTc.player.seeks[0] === 600 && timedTc.session.state.timing?.seek === 300, [timedTc.player.opens[0]?.options, timedTc.player.seeks, timedTc.session.state.timing]);
      await timedTc.session.dispose();
      // 离片尾不到 2 秒的续播位置交给 open 会打不开（文档：要短于片长）：照旧打开后再跳
      const nearEnd = await rig(fake, "m-dv81", { start: 7199 });
      await nearEnd.session.start();
      await settle();
      check("离片尾不到 2 秒的续播位置：不交给 open，照旧打开后再跳", nearEnd.player.opens[0]?.options?.startTime === undefined && nearEnd.player.seeks[0] === 7199, [nearEnd.player.opens[0]?.options, nearEnd.player.seeks]);
      await nearEnd.session.dispose();

      const reopen = await rig(fake, "m-dv7");
      await reopen.session.start();
      await settle();
      reopen.player.onOpen = () => void (reopen.clock.now += 800);
      await reopen.session.selectAudio(2);
      await settle();
      const rt = reopen.session.state.timing;
      check("换路重开：从换的那一刻重新计，没问服务器、没跳转", JSON.stringify(rt) === JSON.stringify({ info: 0, open: 800, seek: 0, play: 0, total: 800 }), rt);
      check("…没跳转就不写「跳到上次位置」", rt !== null && !timingLines(rt).parts.some((p) => p.startsWith("跳到")), rt ? timingLines(rt) : null);
      await reopen.session.dispose();

      // 字幕不挡起播：默认字幕是外挂 ASS（借预取拿一份默认字幕是第 5 条的回答），下载很慢——画面先出来
      const slow = await rig(fake, "m-dv81", { prefetch: (c) => c.playbackInfo("m-dv81", { ...firstPlaybackInfoBody(FAKE_USER.id, FULL, PREFS.maxBitrate), SubtitleStreamIndex: 5 }) });
      let release: (text: string) => void = () => undefined;
      slow.client.fetchText = () => new Promise<string>((resolve) => (release = resolve));
      const started = slow.session.start();
      await settle();
      check("外挂字幕还在下载：已经开播了", slow.player.plays === 1 && slow.session.state.phase === "ready" && slow.player.loaded.length === 0 && slow.session.state.subtitleStatus === "字幕加载中", [slow.player.plays, slow.session.state.subtitleStatus]);
      release("[Script Info]\n字幕 5");
      await started;
      await settle();
      check("…字幕到了再挂上", slow.player.loaded.length === 1 && slow.player.loaded[0].format === "ass" && slow.session.state.subtitleStatus === "" && slow.player.subtitlesEnabled);
      await slow.session.dispose();

      // 默认字幕要烧进画面、开播时自动关掉：上报器还没报「开始」也要记下新的字幕序号
      const crafted: PlaybackInfoResponse = {
        PlaySessionId: "ps-x",
        MediaSources: [{ ...(SOURCES["m-pgs"] as MediaSource), SupportsDirectPlay: true, SupportsDirectStream: true, DirectStreamUrl: "/videos/m-pgs/original.mkv?MediaSourceId=ms-pgs&PlaySessionId=ps-x", AddApiKeyToDirectStreamUrl: true }],
      };
      const pgs = await rig(fake, "m-pgs", { prefetch: async () => crafted });
      await pgs.session.start();
      await settle();
      const startReport = pgs.reports("")[0];
      check("默认字幕自动关掉：「开始」上报里的字幕序号也是 -1", pgs.session.state.subtitleIndex === -1 && startReport?.SubtitleStreamIndex === -1, [pgs.session.state.subtitleIndex, startReport]);
      await pgs.session.dispose();

      // 换路重开不等旧的「结束」发完；新的「开始」排在它后面
      const sw = await rig(fake, "m-dv7");
      await sw.session.start();
      await settle();
      let releaseStopped: () => void = () => undefined;
      const realStopped = sw.client.reportStopped.bind(sw.client);
      sw.client.reportStopped = (report) =>
        new Promise<void>((resolve) => {
          releaseStopped = () => void realStopped(report).then(resolve, resolve);
        });
      await sw.session.selectAudio(2);
      await settle();
      check("换路重开：不等旧的「结束」发完就开播", sw.player.opens.length === 2 && sw.player.plays === 2 && sw.reports("/Stopped").length === 0, [sw.player.opens.length, sw.player.plays]);
      check("…新的「开始」也先不发", sw.reports("").length === 1);
      sw.client.reportStopped = realStopped; // 只拖住这一次；之后关页面的「结束」照常发
      releaseStopped();
      await settle();
      const paths = fake.requests.filter((q) => q.path.startsWith("/emby/Sessions/Playing")).map((q) => q.path);
      check("…旧的「结束」发完，新的「开始」紧跟着发", JSON.stringify(paths.slice(-2)) === JSON.stringify(["/emby/Sessions/Playing/Stopped", "/emby/Sessions/Playing"]), paths);
      await sw.session.dispose();

      // 下一集：这一集的「开始」排在上一集的「结束」后面
      const prev = await rig(fake, "m-sdr");
      await prev.session.start();
      await settle();
      let releasePrev: () => void = () => undefined;
      const realPrev = prev.client.reportStopped.bind(prev.client);
      prev.client.reportStopped = (report) =>
        new Promise<void>((resolve) => {
          releasePrev = () => void realPrev(report).then(resolve, resolve);
        });
      const prevStopped = prev.session.dispose();
      const nextEp = await rig(fake, "m-dv81", { extra: { reportAfter: prevStopped } });
      await nextEp.session.start();
      await settle();
      check("下一集：开播不等上一集的「结束」", nextEp.player.plays === 1 && nextEp.reports("").length === 0);
      prev.client.reportStopped = realPrev;
      releasePrev();
      await prevStopped;
      await settle();
      const seq = fake.requests.filter((q) => q.path.startsWith("/emby/Sessions/Playing")).map((q) => q.path);
      check("…上一集的「结束」发完才发这一集的「开始」", JSON.stringify(seq) === JSON.stringify(["/emby/Sessions/Playing/Stopped", "/emby/Sessions/Playing"]), seq);
      await nextEp.session.dispose();
    }

    console.log("审查后补的（重复 dispose、字幕下载中又换字幕）");
    {
      // 换集时先 dispose、页面清理时又 dispose：第二次返回同一个，下一集的「开始」拿到的是真的「结束」
      const dd = await rig(fake, "m-sdr");
      await dd.session.start();
      await settle();
      let releaseDd: () => void = () => undefined;
      const realDd = dd.client.reportStopped.bind(dd.client);
      dd.client.reportStopped = (report) =>
        new Promise<void>((resolve) => {
          releaseDd = () => void realDd(report).then(resolve, resolve);
        });
      const d1 = dd.session.dispose();
      const d2 = dd.session.dispose();
      let d2Done = false;
      void d2.then(() => (d2Done = true));
      await settle();
      check("重复 dispose：返回同一个，还在等「结束」发完", d1 === d2 && !d2Done);
      dd.client.reportStopped = realDd;
      releaseDd();
      await d2;
      check("…发完才算完，「结束」只报一次", dd.reports("/Stopped").length === 1);

      // 默认外挂字幕还在下载，用户在菜单里关掉 / 换成内封字幕：下载完的那次作废
      const slowSubBody = (c: EmbyClient) => c.playbackInfo("m-dv81", { ...firstPlaybackInfoBody(FAKE_USER.id, FULL, PREFS.maxBitrate), SubtitleStreamIndex: 5 });
      for (const pick of [-1, 3]) {
        const race = await rig(fake, "m-dv81", { prefetch: slowSubBody });
        let releaseText: (text: string) => void = () => undefined;
        race.client.fetchText = () => new Promise<string>((resolve) => (releaseText = resolve));
        const starting = race.session.start();
        await settle();
        await race.session.selectSubtitle(pick);
        releaseText("[Script Info]\n字幕 5");
        await starting;
        await settle();
        const s = race.session.state;
        const ok = pick < 0 ? !race.player.subtitlesEnabled && s.subtitleIndex === -1 : race.player.subtitlesEnabled && s.subtitleIndex === 3 && race.player.subtitleSelected[race.player.subtitleSelected.length - 1] === "s1";
        check(pick < 0 ? "外挂字幕下载中关掉字幕：下载完的不挂回去" : "外挂字幕下载中换成内封字幕：下载完的不顶掉它", race.player.loaded.length === 0 && ok && s.subtitleStatus === "", [race.player.loaded.length, race.player.subtitlesEnabled, s.subtitleIndex, s.subtitleStatus]);
        await race.session.dispose();
      }
    }

    console.log("网络抖一下就重试、本机缓存（11-18 真机：杜比视界 P5 转封装 Input/output error）");
    {
      check("哪些错算「网络抖一下」", isTransientOpenError("Input/output error") && isTransientOpenError("The request timed out.") && isTransientOpenError("Connection reset by peer") && isTransientOpenError("The network connection was lost.") && !isTransientOpenError("Server returned 403 Forbidden (access denied)") && !isTransientOpenError("Invalid data found when processing input"));
      const flaky = await rig(fake, "m-dv81", { plan: [new Error("Input/output error")] });
      await flaky.session.start();
      await settle();
      check("第一次「Input/output error」：同一条路再试一次就开了", flaky.player.opens.length === 2 && JSON.stringify(flaky.player.opens[0].options) === JSON.stringify(flaky.player.opens[1].options) && flaky.session.state.phase === "ready", flaky.player.opens.map((o) => o.options));
      check("…播放信息里写着重试过", flaky.session.state.notes.some((n) => n.includes("又试了一次")), flaky.session.state.notes);
      await flaky.session.dispose();

      const twice = await rig(fake, "m-dv81", { plan: [new Error("Input/output error"), new Error("Input/output error")] });
      await twice.session.start();
      await settle();
      check("同一条路重试也没开：换下一条（只重试一次）", twice.player.opens.length === 3 && twice.player.opens[2].options?.backend === "native" && twice.session.state.notes.some((n) => n.includes("没打开：Input/output error")), twice.player.opens.map((o) => o.options?.backend));
      await twice.session.dispose();

      const refused = await rig(fake, "m-dv81", { plan: [new Error("Server returned 403 Forbidden (access denied)")] });
      await refused.session.start();
      await settle();
      check("被拒（403）不算抖一下：不重试，直接下一条", refused.player.opens.length === 2 && refused.player.opens[1].options?.backend === "native");
      await refused.session.dispose();

      // 本机缓存里有：放本机的文件，不带请求头（文档：缓存的源不接受请求头），所以也不用为请求头换转封装
      const released: string[] = [];
      const hit: CachedSource = { key: "local-1", bytes: 1000, dispose: async () => void released.push("local-1") };
      const asked: CacheRequest[] = [];
      const cached = await rig(fake, "m-dv81", { prefs: { userAgent: SENPLAYER_UA }, cache: { lookup: async (r) => (asked.push(r), hit) } });
      await cached.session.start();
      await settle();
      const o = cached.player.opens[0];
      check("本机缓存里有：直接放本机的文件", o?.url === "cache:local-1" && cached.session.state.fromCache && cached.session.state.phase === "ready", o);
      check("…不带请求头，杜比视界照常交给系统 / 转封装（auto）", o?.options?.headers === undefined && o?.options?.backend === "auto", o?.options);
      check("…查缓存用的是不带 PlaySessionId 的直放地址 + User-Agent", asked.length === 1 && asked[0].url.includes("/Videos/m-dv81/stream.mkv") && asked[0].url.includes("static=true") && !asked[0].url.includes("PlaySessionId") && asked[0].headers?.["User-Agent"] === SENPLAYER_UA, asked);
      check("…和「缓存后播放」要下的是同一个（地址、请求头都一样）", JSON.stringify(cached.session.cacheRequest) === JSON.stringify(asked[0]));
      check("…打开后放掉手里的文件句柄（播放器自己留着）", released.includes("local-1"));
      check("…「检查一下」查的还是在线地址", cached.session.lastStreamUrl.includes("original.mkv"));
      await cached.session.dispose();

      const miss = await rig(fake, "m-dv81", { cache: { lookup: async () => null } });
      await miss.session.start();
      await settle();
      check("本机没有：照常在线放", miss.player.opens[0]?.url.includes("original.mkv") && !miss.session.state.fromCache);
      await miss.session.dispose();

      let transcodeLookups = 0;
      const avi = await rig(fake, "m-avi", { cache: { lookup: async () => (transcodeLookups++, hit) } });
      await avi.session.start();
      await avi.session.accept();
      await settle();
      check("服务器转码的：不查本机缓存（缓存的是原文件）", transcodeLookups === 0 && avi.session.state.method === "Transcode" && !avi.player.opens[0]?.url.startsWith("cache:"));
      await avi.session.dispose();

      const broken = await rig(fake, "m-dv81", { plan: [new Error("Invalid data found when processing input"), new Error("Invalid data found when processing input")], cache: { lookup: async () => hit } });
      await broken.session.start();
      await settle();
      check("本机缓存的文件也打不开：卡片上第一句说清楚不是网络的问题", broken.session.state.phase === "consent" && (broken.session.state.consent?.reasons[0] ?? "").includes("不是网络的问题"), broken.session.state.consent);
      check("…记下试过本机文件（播放页就不再给「先缓存再播放」）", broken.session.state.triedCache && !miss.session.state.triedCache);
      await broken.session.dispose();

      const reroute = await rig(fake, "m-dv7", { cache: { lookup: async () => hit } });
      await reroute.session.start();
      await settle();
      await reroute.session.selectAudio(2);
      await settle();
      check("放本机文件时换音轨要换路：重开的还是本机文件", reroute.player.opens.length === 2 && reroute.player.opens.every((x) => x.url === "cache:local-1") && reroute.session.state.fromCache, reroute.player.opens.map((x) => x.url));
      await reroute.session.dispose();
    }

    console.log("直链先解析、不等服务器回答（11-18 用户：「能不要再每次问服务器了吗」）");
    {
      const LINK = "https://cdn.example.test/file.mkv?sign=secret-sign";
      const ua = { userAgent: SENPLAYER_UA };
      const key = `m-dv81|ms-dv81|${SENPLAYER_UA}`;

      const red = new FakeRedirects(LINK);
      const d = await rig(fake, "m-dv81", { prefs: ua, redirects: red });
      await d.session.start();
      await settle();
      const o = d.player.opens[0];
      check("拿到直链：交给播放器的是直链，只带 User-Agent", o?.url === LINK && JSON.stringify(o?.options?.headers) === JSON.stringify({ "User-Agent": SENPLAYER_UA }) && d.session.state.viaDirectLink && d.session.state.phase === "ready", o);
      check("…解析的是服务器地址、只带 UA；键是「条目|版本|UA」", red.calls.length === 1 && red.calls[0].key === key && red.calls[0].url.includes("original.mkv") && JSON.stringify(red.calls[0].headers) === JSON.stringify({ "User-Agent": SENPLAYER_UA }), red.calls);
      check("…只有一个版本：点播放时按「默认版本」预先解析的也能用", red.calls[0]?.reuse === `m-dv81||${SENPLAYER_UA}`, red.calls[0]);
      check("…「检查一下」查的还是服务器地址（直链不给人看）", d.session.lastStreamUrl.includes("original.mkv"));
      await d.session.playWithAuthHeaders();
      await settle();
      const o2 = d.player.opens[d.player.opens.length - 1];
      check("开了「带上登录信息」也只给直链带 UA：Emby 的登录请求头不给别人", o2?.url === LINK && JSON.stringify(o2?.options?.headers) === JSON.stringify({ "User-Agent": SENPLAYER_UA }), o2?.options);
      check("…缓存地址带上登录请求头（下载和查用同一套）", Object.keys(d.session.cacheRequest?.headers ?? {}).some((k) => k !== "User-Agent"), d.session.cacheRequest?.headers);
      await d.session.dispose();

      const multi = new FakeRedirects(LINK);
      const mv = await rig(fake, "m-multi", { prefs: ua, redirects: multi });
      await mv.session.start();
      await settle();
      check("有几个版本：不用「默认版本」那个（可能是别的版本的直链）", multi.calls.length === 1 && multi.calls[0].reuse === undefined, multi.calls);
      await mv.session.dispose();

      const red2 = new FakeRedirects(LINK);
      const fb = await rig(fake, "m-dv81", { prefs: ua, redirects: red2, plan: [new Error(`Server returned 403 Forbidden: ${LINK}`)] });
      await fb.session.start();
      await settle();
      const [first, second] = fb.player.opens;
      check("直链打不开：忘掉它，同一条路改走服务器地址", first?.url === LINK && (second?.url ?? "").includes("original.mkv") && first?.options?.backend === second?.options?.backend && red2.forgotten.join() === key && fb.session.state.phase === "ready" && !fb.session.state.viaDirectLink, fb.player.opens);
      check("…改走服务器地址时带回服务器那套请求头", second?.options?.headers?.["User-Agent"] === SENPLAYER_UA, second?.options);
      const note = fb.session.state.notes.find((n) => n.includes("直链没打开")) ?? "";
      check("…播放信息里写一句；错误原话里的直链只留域名（签名不露）", note.includes("cdn.example.test") && !note.includes("secret-sign") && !note.includes("https://"), fb.session.state.notes);
      await fb.session.dispose();

      // 直链和服务器地址都没打开：卡片上两次都写（分得清是直链那边还是服务器那边），直链的签名照样不露
      const redAll = new FakeRedirects(LINK);
      const both = await rig(fake, "m-dv81", { prefs: ua, redirects: redAll, plan: Array.from({ length: 8 }, () => new Error(`Cancelled. ${LINK}`)) });
      await both.session.start();
      await settle();
      const br = both.session.state.consent?.reasons ?? [];
      check("直链、服务器地址都没打开：第一行是直链那次，第二行是改走服务器地址那次", br[0]?.includes("（直链）") === true && br[1]?.includes("（服务器地址）") === true && br.length <= 4 && !br.join().includes("secret-sign"), br);
      await both.session.dispose();

      const red3 = new FakeRedirects(LINK);
      const noUa = await rig(fake, "m-dv81", { redirects: red3 });
      await noUa.session.start();
      await settle();
      check("没设 User-Agent（播放器用自己的）：不替它解析", red3.calls.length === 0 && (noUa.player.opens[0]?.url ?? "").includes("original.mkv"));
      await noUa.session.dispose();
      const hit: CachedSource = { key: "local-2", bytes: 1000, dispose: async () => undefined };
      const fromCache = await rig(fake, "m-dv81", { prefs: ua, redirects: red3, cache: { lookup: async () => hit } });
      await fromCache.session.start();
      await settle();
      check("本机缓存里有：放本机的，不解析直链", red3.calls.length === 0 && fromCache.player.opens[0]?.url === "cache:local-2");
      await fromCache.session.dispose();
      const tr = await rig(fake, "m-avi", { prefs: ua, redirects: red3 });
      await tr.session.start();
      await tr.session.accept();
      await settle();
      check("服务器转码的：不解析直链", red3.calls.length === 0 && tr.session.state.method === "Transcode");
      await tr.session.dispose();
      const remoteInfo: PlaybackInfoResponse = {
        PlaySessionId: "ps-r",
        MediaSources: [{ ...(SOURCES["m-dv81"] as MediaSource), Id: "ms-remote", Protocol: "Http", Path: "https://remote.example.test/a.mkv", RequiredHttpHeaders: { Referer: "https://remote.example.test/" }, SupportsDirectPlay: true }],
      };
      const remote = await rig(fake, "m-dv81", { prefs: ua, redirects: red3, prefetch: async () => remoteInfo });
      await remote.session.start();
      await settle();
      check("服务器要求带别的请求头的远程片源：不解析（播放器照原样带着请求头去连）", red3.calls.length === 0 && remote.player.opens[0]?.url === "https://remote.example.test/a.mkv" && remote.player.opens[0]?.options?.headers?.Referer === "https://remote.example.test/", remote.player.opens[0]);
      await remote.session.dispose();
      const none = new FakeRedirects(null);
      const plain = await rig(fake, "m-dv81", { prefs: ua, redirects: none });
      await plain.session.start();
      await settle();
      check("没解析出直链（服务器不跳）：照常放服务器地址", none.calls.length === 1 && (plain.player.opens[0]?.url ?? "").includes("original.mkv") && !plain.session.state.viaDirectLink);
      await plain.session.dispose();

      // 已经知道片源（详情页的完整条目）、这个服务器证明过能直连：服务器的回答回来之前就开播
      let answer: (info: PlaybackInfoResponse) => void = () => undefined;
      const known = await rig(fake, "m-dv81", { prefs: ua, prefetch: () => new Promise<PlaybackInfoResponse>((resolve) => (answer = resolve)), extra: { known: [SOURCES["m-dv81"] as MediaSource] } });
      await known.session.start();
      await settle();
      check("已经知道片源：服务器还没回答就开播了", known.session.state.phase === "ready" && known.session.state.skippedAsk && known.player.plays === 1 && known.playbackInfos().length === 0, [known.session.state.phase, known.playbackInfos().length]);
      const kUrl = known.player.opens[0]?.url ?? "";
      check("…按直放地址开（还没有 PlaySessionId）", kUrl.includes("/Videos/m-dv81/stream.mkv") && kUrl.includes("static=true") && kUrl.includes("MediaSourceId=ms-dv81") && !kUrl.includes("PlaySessionId"), kUrl);
      const startReport = known.reports("")[0];
      answer({ PlaySessionId: "ps-late", MediaSources: [{ Id: "ms-dv81" } as MediaSource] });
      await settle();
      known.player.position = 30;
      known.clock.advance(REPORT_INTERVAL_MS);
      await settle();
      const ticks = known.reports("/Progress");
      check("…服务器的回答回来了：之后的进度上报带上它给的 PlaySessionId", startReport !== undefined && startReport.PlaySessionId !== "ps-late" && ticks.length >= 1 && ticks[ticks.length - 1].PlaySessionId === "ps-late", [startReport?.PlaySessionId, ticks.map((t) => t.PlaySessionId)]);
      await known.session.retry();
      await settle();
      check("…只有第一次不等：重试时照常问服务器", known.playbackInfos().length === 1 && !known.session.state.skippedAsk, [known.playbackInfos().length, known.session.state.skippedAsk]);
      await known.session.dispose();

      // 服务器快、页面弹出慢：回答在开播流程选好版本之前就到了，也要补上
      const early = await rig(fake, "m-dv81", { prefs: ua, prefetch: async () => ({ PlaySessionId: "ps-early", MediaSources: [{ Id: "ms-dv81", SupportsDirectPlay: true } as MediaSource] }), extra: { known: [SOURCES["m-dv81"] as MediaSource] } });
      await settle();
      await early.session.start();
      await settle();
      early.player.position = 30;
      early.clock.advance(REPORT_INTERVAL_MS);
      await settle();
      const earlyTicks = early.reports("/Progress");
      check("…回答比选好版本还早到：照样补上 PlaySessionId", early.session.state.skippedAsk && earlyTicks.length >= 1 && earlyTicks[earlyTicks.length - 1].PlaySessionId === "ps-early", earlyTicks.map((t) => t.PlaySessionId));
      check("…服务器也说能直接放：不记「卡码率」", !early.session.state.serverBitrateLimit);
      await early.session.dispose();

      // 服务器其实因为码率上限要转码（账号 / 服务器设了上限）：没等它就直接开等于绕过了它，记下来（页面据此让这台服务器以后都先问）
      const answerWith = (reasons: string) => async (): Promise<PlaybackInfoResponse> => ({
        PlaySessionId: "ps-x",
        MediaSources: [{ Id: "ms-dv81", SupportsDirectPlay: false, SupportsDirectStream: false, SupportsTranscoding: true, TranscodingUrl: `/videos/m-dv81/master.m3u8?TranscodeReasons=${reasons}` } as MediaSource],
      });
      const limited = await rig(fake, "m-dv81", { prefs: ua, prefetch: answerWith("ContainerBitrateExceedsLimit"), extra: { known: [SOURCES["m-dv81"] as MediaSource] } });
      await limited.session.start();
      await settle();
      check("服务器后来回答超了码率上限要转码：记下来；这次照常放着", limited.session.state.serverBitrateLimit && limited.session.state.phase === "ready", [limited.session.state.serverBitrateLimit, limited.session.state.phase]);
      await limited.session.retry();
      await settle();
      check("…重试（问过服务器了）：清掉", !limited.session.state.serverBitrateLimit);
      await limited.session.dispose();
      let lateAnswer: (info: PlaybackInfoResponse) => void = () => undefined;
      const late = await rig(fake, "m-dv81", { prefs: ua, prefetch: () => new Promise<PlaybackInfoResponse>((resolve) => (lateAnswer = resolve)), extra: { known: [SOURCES["m-dv81"] as MediaSource] } });
      await late.session.start();
      await settle();
      await late.session.retry();
      await settle();
      await answerWith("ContainerBitrateExceedsLimit")().then(lateAnswer);
      await settle();
      check("…问过服务器之后才到的旧回答：不管它", !late.session.state.serverBitrateLimit && late.session.state.phase === "ready", late.session.state.serverBitrateLimit);
      await late.session.dispose();
      for (const [reasons, why] of [
        ["SubtitleCodecNotSupported", "只是为了烧默认字幕（字幕本来就会自动关掉）"],
        ["AudioCodecNotSupported", "服务器按 DeviceProfile 判音频不支持（本机按自己的能力开的，更准）"],
      ]) {
        const other = await rig(fake, "m-dv81", { prefs: ua, prefetch: answerWith(reasons), extra: { known: [SOURCES["m-dv81"] as MediaSource] } });
        await other.session.start();
        await settle();
        check(`…别的转码原因不算：${why}`, !other.session.state.serverBitrateLimit && other.session.state.phase === "ready");
        await other.session.dispose();
      }

      let otherAnswer: (info: PlaybackInfoResponse) => void = () => undefined;
      const mismatch = await rig(fake, "m-dv81", { prefs: ua, prefetch: () => new Promise<PlaybackInfoResponse>((resolve) => (otherAnswer = resolve)), extra: { known: [SOURCES["m-dv81"] as MediaSource] } });
      await mismatch.session.start();
      await settle();
      otherAnswer({ PlaySessionId: "ps-other", MediaSources: [{ Id: "ms-something-else" } as MediaSource] });
      await settle();
      mismatch.player.position = 30;
      mismatch.clock.advance(REPORT_INTERVAL_MS);
      await settle();
      check("服务器回答里没有正在放的这个版本：不拿它的 PlaySessionId", mismatch.reports("/Progress").every((t) => t.PlaySessionId !== "ps-other"), mismatch.reports("/Progress").map((t) => t.PlaySessionId));
      await mismatch.session.dispose();

      const knownAvi = await rig(fake, "m-avi", { prefs: ua, extra: { known: [SOURCES["m-avi"] as MediaSource] } });
      await knownAvi.session.start();
      await settle();
      check("知道片源但容器本机直放不了（AVI）：照样问服务器", knownAvi.playbackInfos().length === 1 && !knownAvi.session.state.skippedAsk && knownAvi.session.state.phase === "consent", [knownAvi.playbackInfos().length, knownAvi.session.state.phase]);
      await knownAvi.session.dispose();
    }

    console.log("直接播放链接 / 本机文件（DirectApi 接上同一套播放流程；11-18 用户要的）");
    {
      const DV_LINK = "https://cdn.example.test/dv.mkv";
      const target = { kind: "url" as const, location: DV_LINK, title: "dv" };
      const recorded: number[] = [];
      const dvProbe = async (): Promise<ProbeInfo> => ({
        duration: 7200,
        tracks: [
          { kind: "video", codec: "hvc1", width: 3840, height: 2160, bitDepth: 10, transferFunction: 16, dolbyVision: { profile: 8, level: 6, rpuPresent: true, enhancementLayerPresent: false, baseLayerPresent: true } },
          { kind: "audio", codec: "ec-3", channels: 6, sampleRate: 48000, spatialFormat: "eac3JOC" },
        ],
      });
      const clock = new FakeClock();
      const player = new FakePlayer();
      const s = new PlaybackSession(player, { api: new DirectApi(target, dvProbe, (pos) => void recorded.push(pos)), userId: "", caps: FULL, prefs: { ...PREFS, userAgent: SENPLAYER_UA }, clock, now: () => clock.now }, { itemId: DV_LINK, startSeconds: 120, autoplay: true });
      await s.start();
      await settle();
      const o = player.opens[0];
      check("杜比视界 P8 链接 + SenPlayer 的 UA：直接打开链接、显式转封装（保杜比）、带 UA", o?.url === DV_LINK && o.options?.backend === "remux" && o.options?.headers?.["User-Agent"] === SENPLAYER_UA && s.state.phase === "ready", o);
      check("…从上次的位置接着放（交给 open 的 startTime）、方式是直接播放", player.opens[0]?.options?.startTime === 120 && player.seeks.length === 0 && s.state.method === "DirectPlay", [player.opens[0]?.options, s.state.method]);
      check("…画面、声音照常认出来", s.state.videoText.includes("杜比视界 P8.1") && s.state.audioText.includes("全景声"), [s.state.videoText, s.state.audioText]);
      player.position = 130;
      clock.advance(REPORT_INTERVAL_MS);
      await settle();
      await s.dispose();
      check("…进度记进播放记录（开始、每 10 秒、结束）", recorded.length >= 2 && recorded[recorded.length - 1] === 130, recorded);

      const fileTarget = { kind: "file" as const, location: "/var/mobile/a.mp4", title: "a" };
      const sdrProbe = async (): Promise<ProbeInfo> => ({ duration: 60, tracks: [{ kind: "video", codec: "avc1", width: 1920, height: 1080, bitDepth: 8, transferFunction: 1 }, { kind: "audio", codec: "mp4a", channels: 2, sampleRate: 48000 }] });
      const fp = new FakePlayer();
      const fileSession = new PlaybackSession(fp, { api: new DirectApi(fileTarget, sdrProbe), userId: "", caps: FULL, prefs: { ...PREFS, userAgent: "" }, clock: new FakeClock(), now: () => 0 }, { itemId: fileTarget.location, startSeconds: 0, autoplay: true });
      await fileSession.start();
      await settle();
      check("本机文件（普通 MP4）：打开路径、不带请求头、交给系统播放", fp.opens[0]?.url === "/var/mobile/a.mp4" && fp.opens[0]?.options?.headers === undefined && fp.opens[0]?.options?.backend === "system" && fileSession.state.phase === "ready", fp.opens[0]);
      await fileSession.dispose();

      const up = new FakePlayer();
      const blind = new PlaybackSession(up, { api: new DirectApi({ kind: "url", location: "https://a.example.test/play?id=1", title: "a" }, async () => null), userId: "", caps: FULL, prefs: { ...PREFS, userAgent: SENPLAYER_UA }, clock: new FakeClock(), now: () => 0 }, { itemId: "x", startSeconds: 0, autoplay: true });
      await blind.start();
      await settle();
      check("读不出轨道（链接要特定请求头、格式认不出）：照样打开链接，带着 UA 先显式转封装", up.opens[0]?.url === "https://a.example.test/play?id=1" && up.opens[0]?.options?.backend === "remux" && blind.state.phase === "ready", up.opens[0]);
      await blind.transcodeNow();
      await settle();
      check("…要转码：没有服务器能转码，说清楚（不卡住）", blind.state.phase === "error" && blind.state.error.includes("给不出"), blind.state.error);
      await blind.dispose();

      const hp = new FakePlayer();
      const hls = new PlaybackSession(hp, { api: new DirectApi({ kind: "url", location: "https://a.example.test/live/master.m3u8", title: "live" }, async () => null), userId: "", caps: FULL, prefs: { ...PREFS, userAgent: "" }, clock: new FakeClock(), now: () => 0, serverless: true }, { itemId: "y", startSeconds: 0, autoplay: true });
      await hls.start();
      await settle();
      check("HLS 清单链接（播放页对清单不带 UA）：交给播放器自己选（auto）、不带请求头、一次就开", hp.opens.length === 1 && hp.opens[0]?.options?.backend === "auto" && hp.opens[0]?.options?.headers === undefined && hls.state.phase === "ready", hp.opens);
      await hls.dispose();

      // 用户点了「带上 UA 再试」：清单还是交给播放器自己选（转封装不收清单），换音轨也不因为带了请求头改走转封装
      const up2 = new FakePlayer();
      const hlsProbe = async (): Promise<ProbeInfo> => ({ duration: 600, tracks: [{ kind: "video", codec: "avc1", width: 1920, height: 1080, bitDepth: 8, transferFunction: 1 }, { kind: "audio", codec: "mp4a", channels: 2, sampleRate: 48000, language: "eng" }, { kind: "audio", codec: "mp4a", channels: 2, sampleRate: 48000, language: "chi" }] });
      const hlsUa = new PlaybackSession(up2, { api: new DirectApi({ kind: "url", location: "https://a.example.test/live/master.m3u8", title: "live" }, hlsProbe), userId: "", caps: FULL, prefs: { ...PREFS, userAgent: SENPLAYER_UA }, clock: new FakeClock(), now: () => 0, serverless: true }, { itemId: "z", startSeconds: 0, autoplay: true });
      await hlsUa.start();
      await settle();
      check("HLS 清单带着 UA：还是 auto（带 UA），不换成转封装", up2.opens.length === 1 && up2.opens[0]?.options?.backend === "auto" && up2.opens[0]?.options?.headers?.["User-Agent"] === SENPLAYER_UA, up2.opens);
      await hlsUa.selectAudio(2);
      await settle();
      check("…换音轨：在播放器里切，不重新打开", up2.opens.length === 1 && up2.audioSelected.includes("a2") && hlsUa.state.audioIndex === 2, [up2.opens.length, up2.audioSelected]);
      await hlsUa.dispose();

      const sp = new FakePlayer();
      sp.tracks = [{ id: "v", kind: "video" }, { id: "a", kind: "audio" }, { id: "s-srt", kind: "subtitle", language: "chi", codec: "srt" }];
      const subProbe = async (): Promise<ProbeInfo> => ({ duration: 60, tracks: [{ kind: "video", codec: "avc1", width: 1920, height: 1080, bitDepth: 8, transferFunction: 1 }, { kind: "audio", codec: "mp4a", channels: 2, sampleRate: 48000 }, { kind: "subtitle", codec: "srt", language: "chi" }, { kind: "subtitle", codec: "hdmv_pgs_subtitle", language: "chi" }] });
      const subTarget = { kind: "file" as const, location: "/var/mobile/b.mkv", title: "b" };
      const subs = new PlaybackSession(sp, { api: new DirectApi(subTarget, subProbe), userId: "", caps: FULL, prefs: { ...PREFS, userAgent: "" }, clock: new FakeClock(), now: () => 0, serverless: true }, { itemId: subTarget.location, startSeconds: 0, autoplay: true });
      await subs.start();
      await settle();
      const pgsIndex = (await new DirectApi(subTarget, subProbe).sourceInfo()).MediaStreams?.find((m) => m.Codec === "pgssub")?.Index ?? -1;
      await subs.selectSubtitle(pgsIndex);
      await settle();
      check("直接放的片子选了播放器里找不到的图形字幕：说找不到，不弹「要服务器烧进画面」", pgsIndex >= 0 && subs.state.phase === "ready" && subs.state.subtitleStatus.includes("没找到"), [pgsIndex, subs.state.phase, subs.state.subtitleStatus]);
      await subs.dispose();
    }

    console.log("卡了几次（rebuffer.ts 接进播放流程）：只记，不替播放器暂停（11-28 起攒够再放交给播放器的 buffering）");
    {
      const r = await rig(fake, "m-dv81", { prefs: { rebuffer: true } });
      await r.session.start();
      await settle();
      const p = r.player;
      const state = (s: string, position: number, ahead: number) => {
        p.state = s;
        p.position = position;
        p.emit("state", { state: s, position, bufferedUntil: position + ahead, duration: 7200 });
      };
      const plays = p.plays;
      p.emit("progress", { position: 100, bufferedUntil: 100.6, duration: 7200 });
      state("buffering", 100, 0.2);
      r.clock.now += 4000;
      state("playing", 100, 10);
      await settle();
      check("放着放着缓冲见底：记一次、记下卡了多久；不替它暂停、不叫它放", r.session.state.stalls.count === 1 && r.session.state.stalls.ms === 4000 && p.plays === plays && p.state === "playing", [r.session.state.stalls, p.plays, plays]);
      await r.session.playWithUserAgent("Test/1.0");
      await settle();
      check("…重新打开：从这次打开算起", r.session.state.stalls.count === 0 && r.session.state.stalls.ms === 0, r.session.state.stalls);
      p.emit("state", { state: "playing", position: 200, bufferedUntil: 200.3, duration: 7200 });
      p.emit("state", { state: "buffering", position: 200, bufferedUntil: 200.3, duration: 7200 });
      await settle();
      check("…重开后再卡：算第 1 次（不接着旧的数）", r.session.state.stalls.count === 1, r.session.state.stalls);
      await r.session.dispose();
    }

    console.log("头一回放起来时重读一次实际输出（有的要出声音之后才报）");
    {
      const r = await rig(fake, "m-dv7"); // P7 + TrueHD 全景声：原生 7.1.4，对象要解出来之后才报
      r.player.holdPlaying = true;
      await r.session.start();
      await settle();
      const beforeKept = r.session.state.output?.spatialKept;
      r.player.mediaInfo = { ...r.player.mediaInfo, objectAudioDecoded: true, outputSpatialLayout: "7.1.4", outputAudioChannels: 12 };
      r.player.setState("playing");
      await settle();
      check("打开时还没报、放起来后报了：自动重读，写成全景声已解出（不用点「刷新实际输出」）", beforeKept !== true && r.session.state.output?.spatialKept === true && r.session.state.output.audio.includes("7.1.4（12 声道）"), [beforeKept, r.session.state.output]);
      r.player.mediaInfo = { ...r.player.mediaInfo, objectAudioDecoded: false, outputSpatialLayout: undefined, outputAudioChannels: 2 };
      r.player.pause();
      r.player.setState("playing");
      await settle();
      check("…之后再暂停、再放不重读（只在头一回）", r.session.state.output?.spatialKept === true, r.session.state.output);
      await r.session.dispose();
    }

    console.log("要不要在放：新包看 playbackRequested（缓冲、跳转时也算）");
    {
      const r = await rig(fake, "m-dv81");
      await r.session.start();
      await settle();
      const p = r.player;
      p.playbackRequested = false; // 卡住缓冲时用户按了暂停
      p.position = 800;
      p.state = "buffering";
      p.emit("state", { state: "buffering", position: 800, bufferedUntil: 800.2, duration: 7200 });
      const plays = p.plays;
      p.emit("error", { message: "Input/output error" });
      await settle();
      check("缓冲时按了暂停再读断：重连后还是停着", p.opens.length === 2 && p.opens[1].options?.startTime === 800 && p.plays === plays, [p.opens.length, p.plays, plays]);
      await r.session.dispose();

      const r2 = await rig(fake, "m-dv81");
      await r2.session.start();
      await settle();
      const q = r2.player;
      q.pause();
      q.playbackRequested = true; // 暂停后又按了播放，还在缓冲
      q.position = 300;
      q.state = "buffering";
      q.emit("state", { state: "buffering", position: 300, bufferedUntil: 300.1, duration: 7200 });
      const plays2 = q.plays;
      q.emit("error", { message: "Input/output error" });
      await settle();
      check("…暂停后按了播放、还在缓冲就读断：重连后接着放", q.opens.length === 2 && q.plays === plays2 + 1, [q.opens.length, q.plays, plays2]);
      await r2.session.dispose();

      // 出错后播放器的 position 归零：用最近一次快照里的位置
      const r3 = await rig(fake, "m-dv81");
      await r3.session.start();
      await settle();
      r3.player.emit("progress", { position: 1500, bufferedUntil: 1510, duration: 7200 });
      r3.player.position = 0;
      r3.player.emit("error", { message: "Input/output error" });
      await settle();
      check("出错时播放器的位置归零了：按最近一次进度的位置重连", r3.player.opens.length === 2 && r3.player.opens[1].options?.startTime === 1500, r3.player.opens.map((o) => o.options?.startTime));
      await r3.session.dispose();
    }

    console.log("开播前等音频会话配好（waitForAudio）");
    {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const r = await rig(fake, "m-dv81", { waitForAudio: () => gate });
      const starting = r.session.start();
      await settle();
      check("音频会话还没配好：打开了，先不放", r.player.opens.length === 1 && r.player.plays === 0, [r.player.opens.length, r.player.plays]);
      release();
      await starting;
      await settle();
      check("…配好了马上放", r.player.plays === 1);
      await r.session.dispose();
    }

    console.log("续播缓存（11-28 新包 open 的 resumeCache）：https 直连的 MKV / MP4 带上，开播后读它这次的情况");
    {
      const prepared: string[] = [];
      const resumeCache = {
        prepare: async (id: string) => {
          prepared.push(id);
          return { directory: "/docs/EmbyResumeCache/abc", maxBytes: 256 };
        },
      };
      const r = await rig(fake, "m-dv81", { redirects: new FakeRedirects("https://cdn.example.test/v.mkv?sign=s"), resumeCache, prefs: { userAgent: SENPLAYER_UA } });
      r.player.resumeStatus = { state: "hit", hitBytes: 5_000_000, networkBytes: 1_000_000, writeFailed: false };
      await r.session.start();
      await settle();
      check("读直链（https）的 MKV：带上续播缓存的目录和额度，按版本要目录", JSON.stringify(r.player.opens[0]?.options?.resumeCache) === JSON.stringify({ directory: "/docs/EmbyResumeCache/abc", maxBytes: 256 }) && JSON.stringify(prepared) === JSON.stringify(["ms-dv81"]), [r.player.opens[0]?.options, prepared]);
      check("…开播后读它这次读了多少本机的、多少网络的", r.session.state.resumeCache?.state === "hit" && r.session.state.resumeCache.hitBytes === 5_000_000 && r.session.state.resumeCache.networkBytes === 1_000_000, r.session.state.resumeCache);
      r.player.resumeStatus = { state: "hit", hitBytes: 9_000_000, networkBytes: 2_000_000, writeFailed: false };
      r.session.refreshOutput();
      await settle();
      check("…刷新播放信息时再读一次", r.session.state.resumeCache?.hitBytes === 9_000_000, r.session.state.resumeCache);
      await r.session.dispose();

      const plainPrepared: string[] = [];
      const plain = await rig(fake, "m-dv81", {
        resumeCache: {
          prepare: async (id: string) => {
            plainPrepared.push(id);
            return { directory: "/d", maxBytes: 1 };
          },
        },
      });
      plain.player.resumeStatus = { state: "enabled", hitBytes: 0, networkBytes: 1, writeFailed: false };
      await plain.session.start();
      await settle();
      check("服务器地址是明文 http：不带、不建目录，播放信息里也不写", !("resumeCache" in (plain.player.opens[0]?.options ?? {})) && plainPrepared.length === 0 && plain.session.state.resumeCache === null, [plain.player.opens[0]?.options, plainPrepared]);
      await plain.session.dispose();

      const none = await rig(fake, "m-dv81", { redirects: new FakeRedirects("https://cdn.example.test/v.mkv"), resumeCache: { prepare: async () => null }, prefs: { userAgent: SENPLAYER_UA } });
      await none.session.start();
      await settle();
      check("要不到目录（缓存关了、建不了）：不带，照常放", !("resumeCache" in (none.player.opens[0]?.options ?? {})) && none.session.state.phase === "ready");
      await none.session.dispose();
    }

    console.log("跳转：跳坏了从要跳去的地方重开，跳不过去提示一句");
    {
      const redirects = new FakeRedirects("https://cdn.example.test/v.mkv?sign=s");
      const r = await rig(fake, "m-dv81", { redirects, prefs: { userAgent: SENPLAYER_UA } });
      await r.session.start();
      await settle();
      const p = r.player;
      check("跳得过去：不提示", (await r.session.seek(100)) === null && p.seeks.includes(100));
      p.seekPlan = [Object.assign(new Error("cancelled"), { code: "cancelled" })];
      check("被后来的跳转取代（cancelled）：不提示、不重开", (await r.session.seek(200)) === null && p.opens.length === 1);
      p.seekPlan = [new Error("Seek failed")];
      check("跳不过去、播放器还好着：提示原话，不重开", (await r.session.seek(300)) === "没跳过去：Seek failed" && p.opens.length === 1);
      p.seekPlan = [new Error("decoder died")];
      p.state = "failed";
      const seeking = r.session.seek(1500);
      p.emit("error", { message: "Input/output error" }); // 跳的时候它还报了错：交给 seek 处理，不当中途读断去重连
      await seeking;
      await settle();
      check("播放器跳坏了（state 变 failed）：从要跳去的地方重开（startTime）、接着放；不按中途读断重连", p.opens.length === 2 && p.opens[1].options?.startTime === 1500 && r.session.state.reconnects === 0 && r.session.state.phase === "ready" && p.state === "playing", [p.opens.map((o) => o.options?.startTime), r.session.state.reconnects, r.session.state.phase]);
      check("…直链可能过期了：先忘掉，下次重新问服务器", redirects.forgotten.length >= 1, redirects.forgotten);
      p.seekPlan = [Object.assign(new Error("timed out"), { code: "remuxTimeout" })];
      await r.session.seek(2000);
      await settle();
      check("转封装等分片超时（remuxTimeout）：播放器没坏也从要跳去的地方重开", p.opens.length === 3 && p.opens[2].options?.startTime === 2000, p.opens.map((o) => o.options?.startTime));
      p.pause();
      p.seekPlan = [Object.assign(new Error("timed out"), { code: "remuxTimeout" })];
      const plays = p.plays;
      await r.session.seek(2500);
      await settle();
      check("…暂停着跳坏的：重开后还是停着", p.opens.length === 4 && p.opens[3].options?.startTime === 2500 && p.plays === plays, [p.opens.length, p.plays, plays]);
      await r.session.dispose();
      check("关了之后跳：不理", (await r.session.seek(10)) === null);
    }

    console.log("续播没打开：重试按原位置，卡片上能「从头播放」");
    {
      const fail = () => new Error("Invalid data found when processing input");
      const r = await rig(fake, "m-dv81", { start: 1800, plan: Array.from({ length: 8 }, fail) });
      await r.session.start();
      await settle();
      check("续播（从 30 分钟开始）没打开：卡片上能「从头播放」", r.session.state.phase === "consent" && r.session.state.consent?.kind === "failed" && r.session.canStartOver, [r.session.state.phase, r.session.canStartOver]);
      r.player.plan = [];
      await r.session.retry();
      await settle();
      const last = r.player.opens[r.player.opens.length - 1];
      check("…「再试一次」：还是从 30 分钟开始；打开了就不再给「从头播放」", last.options?.startTime === 1800 && r.session.state.phase === "ready" && !r.session.canStartOver, [last.options, r.session.state.phase]);
      await r.session.dispose();

      const r2 = await rig(fake, "m-dv81", { start: 1800, plan: Array.from({ length: 8 }, fail) });
      await r2.session.start();
      await settle();
      r2.player.plan = [];
      await r2.session.retry(true);
      await settle();
      const last2 = r2.player.opens[r2.player.opens.length - 1];
      check("…「从头播放」：不带续播位置，也不跳", last2.options?.startTime === undefined && r2.player.seeks.length === 0 && r2.session.state.phase === "ready", [last2.options, r2.player.seeks]);
      await r2.session.dispose();

      const r3 = await rig(fake, "m-dv81", { plan: Array.from({ length: 8 }, fail) });
      await r3.session.start();
      await settle();
      check("从头开始的没打开：不给「从头播放」", r3.session.state.phase === "consent" && !r3.session.canStartOver);
      await r3.session.dispose();

      const r4 = await rig(fake, "m-dv81", { start: 1800, plan: Array.from({ length: 8 }, fail) });
      await r4.session.start();
      await settle();
      r4.player.plan = [];
      await r4.session.transcodeNow();
      await settle();
      check("…续播没打开、改用服务器转码：也从 30 分钟开始（转码的打开后再跳）", r4.session.state.method === "Transcode" && r4.player.seeks.includes(1800), [r4.session.state.method, r4.player.seeks]);
      await r4.session.dispose();

      // 放着放着读断了、悄悄重连也没打开：播放器的位置归零了，转码要按断的地方（不是 0）
      const r5 = await rig(fake, "m-dv81");
      await r5.session.start();
      await settle();
      r5.player.position = 900;
      r5.player.plan = Array.from({ length: 8 }, fail);
      r5.player.emit("error", { message: "Input/output error" });
      await settle();
      r5.player.position = 0;
      r5.player.plan = [];
      await r5.session.transcodeNow();
      await settle();
      check("中途重连没打开、改用服务器转码：按断的位置开（播放器的位置已经归零）", r5.session.state.method === "Transcode" && r5.player.seeks.includes(900), [r5.session.state.method, r5.player.seeks]);
      await r5.session.dispose();
    }

    console.log("转封装撑不住（分片超限）：从当前位置改原生");
    {
      const r = await rig(fake, "m-pgs"); // 1080p H.264 MKV + AC-3：先转封装，后面有原生
      await r.session.start();
      await settle();
      const p = r.player;
      check("先走转封装（计划里后面有原生）", p.opens[p.opens.length - 1]?.options?.backend === "remux", p.opens.map((o) => o.options?.backend));
      const opened = p.opens.length;
      p.emit("progress", { position: 1300, bufferedUntil: 1310, duration: 7200 });
      p.position = 0;
      const plays = p.plays;
      p.emit("error", { message: "Remux fragment input exceeds its memory/work budget.", backend: "remux" });
      await settle();
      check("报分片超限：从刚才的位置改用原生打开、接着放，说明里写一句", p.opens.length === opened + 1 && p.opens[opened].options?.backend === "native" && p.opens[opened].options?.startTime === 1300 && p.plays === plays + 1 && r.session.state.notes.some((n) => n.includes("改用原生解码")), [p.opens.map((o) => o.options), r.session.state.notes]);
      p.emit("error", { message: "Remux fragment input exceeds its memory/work budget." });
      await settle();
      check("…原生也报这个：不再换，出错", p.opens.length === opened + 1 && r.session.state.phase === "error", [p.opens.length, r.session.state.phase]);
      await r.session.dispose();

      const dv = await rig(fake, "m-dv81");
      await dv.session.start();
      await settle();
      dv.player.emit("error", { message: "Remux fragment input exceeds its memory/work budget.", backend: "remux" });
      await settle();
      check("杜比视界片源：不改原生（会丢杜比视界），照常出错", dv.player.opens.length === 1 && dv.session.state.phase === "error", [dv.player.opens.length, dv.session.state.phase]);
      await dv.session.dispose();
    }
  } finally {
    await fake.close();
  }

  console.log(`\n${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
