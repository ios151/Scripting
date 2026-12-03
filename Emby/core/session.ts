// 一次播放的流程：取播放信息 → 选版本 → 服务器怎么给（直连 / 转码）→ 播放器怎么开（route.ts 给的几次尝试）→
// 续播定位、对上音轨、挂字幕 → 进度上报；换音轨 / 字幕 / 版本、出错重试、转码前先问用户，也都在这里。
// 界面（pages/PlayerPage.tsx）只管画和点按。播放器、接口、时钟都是注入的，自测里换成假的（_selftest/emby-session.test.ts）。
//
// 「不静默转码」：服务器判要转码、本机打不开、字幕要烧进画面，都先停在 consent 状态，说清原因和会丢什么，用户点了才转码
// （设置里关掉「转码前先问我」才直接转）。唯一自动处理的是：转码原因只有「默认字幕要烧录」时，关掉字幕再要一次直连，并提示一句。
// 和 One 一样用 epoch：慢的那一轮（还在取播放信息 / 还在打开）回来发现自己过期了就作废，不覆盖后来的选择。
//
// 起播快一点（2026-11-18 用户反馈「首先优化起播速度」）：
//   - 第一次的播放信息可以在点播放时就预取（opts.prefetched，请求体用 firstPlaybackInfoBody 拼，和自己发的一样）
//   - 字幕不挡起播：外挂字幕要整个下载，和 play() 同时进行
//   - 进度上报不挡起播：旧的「结束」和新的「开始」排队发，不等旧的发完
//   - 各段用时记在 state.timing（「播放信息」里显示），真机上能看出慢在哪一段
//
// 2026-11-28 新包接的几样：
//   - 续播位置交给 open 的 startTime（打开时就准备到那儿）；直连的 https MKV / MP4 带上续播缓存（resumeCache，读过的区间下次先读本机）
//   - 缓冲交给 open 的 buffering（见 rebuffer.ts）；原来的 forwardBufferDuration、maxReadConnections 新包没了
//   - 要不要在放看播放器的 playbackRequested（缓冲、跳转时也算在放）；跳转把播放器跳坏了从要跳去的地方重开；
//     没打开的续播记下请求（重试按原位置，卡片上能「从头播放」）；转封装撑不住（分片超限）从当前位置改原生
//   - 开播前等音频会话配好（waitForAudio）；地址、打开、实际输出打日志（log.ts，只写域名和请求头的名字）

import type { AudioRouteInfo } from "./audioroute";
import type { DeviceCaps } from "./capabilities";
import type { PlaybackInfoBody } from "./client";
import { buildDeviceProfile } from "./deviceProfile";
import { bitrateLimited, chooseSource, deliveryOf, isStreamingManifest, localPlaybackInfo, onlySubtitleForcesTranscode, playbackErrorText, type Delivery } from "./delivery";
import { dolbyVisionLabel, sourceFacts, spatialLabel, videoCodecName, videoLabel, type SourceFacts } from "./dolby";
import {
  errorSignature,
  failureLine,
  failureLines,
  isAccessDenied,
  isRemuxBudgetError,
  isTransientOpenError,
  likelyCause,
  mayReconnect,
  midPlayErrorText,
  readErrorDetail,
  retryable,
  type OpenFailure,
  type OpenVia,
  type ReadErrorInfo,
} from "./failure";
import { describe } from "./http";
import { logLine, logRequest } from "./log";
import { hostOf, scrubUrls } from "./server";
import { summarizeOutput, type OutputInfo, type OutputSummary } from "./output";
import { cacheRequestFor, type CacheRequest, type CachedSource } from "./precache";
import { StallCounter, bufferingOf, type BufferSnapshot, type BufferingPrefs, type StallStats } from "./rebuffer";
import { directLinkKey } from "./redirect";
import { ProgressReporter, type ReportApi, type ReportClock } from "./reporter";
import { backendLabel, planRoute, remuxableVideo, type OpenAttempt, type RoutePrefs } from "./route";
import {
  audioChoices,
  defaultAudioIndex,
  defaultSubtitleIndex,
  playerTrackId,
  subtitleAction,
  subtitleChoices,
  type PlayerTrack,
  type SubtitleFormat,
  type TrackChoice,
} from "./tracks";
import type { MediaSource, PlayMethod, PlaybackInfoResponse } from "./types";

// ---------- 注入的东西 ----------

export interface PlayerEvents {
  /** 真的播放器带整个快照（位置、缓冲到第几秒……），卡了几次（rebuffer.ts）要用 */
  state: { state: string } & BufferSnapshot;
  /** 定期的进度快照 */
  progress: BufferSnapshot;
  ended: unknown;
  /** readError：2026-11-20 新包才有的读取细节（快照里的字段，可能是 null；见 failure.ts 的 ReadErrorInfo）；backend：出错时实际走的路 */
  error: { message: string; readError?: ReadErrorInfo | null; backend?: string };
}

/**
 * 交给播放器 open 的选项：直接取 dts 里 VideoPlaybackOpenOptions 用得到的几项——参数改名、删掉时类型检查就能发现
 * （11-28 新包删了 forwardBufferDuration、maxReadConnections，原来自己写的类型没报出来）
 */
export type OpenOptions = Pick<VideoPlaybackOpenOptions, "backend" | "decoder" | "audioOutput" | "headers" | "buffering" | "startTime" | "resumeCache">;

/**
 * 续播缓存（2026-11-28 新包 open 的 resumeCache：读过的源文件区间跨会话留着，下次续播先读本机的，缺的再上网取）给不给：
 * 服务器原文件（DirectPlay）的 https 地址、MKV / MP4、原生 / 转封装 / 自动（文档：native 和 remux 共用；系统播放不用）
 */
export function resumeCacheEligible(attempt: Pick<OpenAttempt, "backend">, target: string | CachedSource, method: string, container: string | undefined): boolean {
  return typeof target === "string" && /^https:\/\//i.test(target) && method === "DirectPlay" && (container === "mkv" || container === "mp4") && attempt.backend !== "system";
}

export type OpenResult = OutputInfo & { tracks?: readonly PlayerTrack[] };

/** 流程要用到的播放器能力（VideoPlaybackController 的子集；自测里换成假的） */
export interface PlayerLike {
  readonly position: number;
  readonly duration: number | null;
  readonly state: string;
  /** 要不要在放（2026-11-28 新包：缓冲、跳转时也算在放）；旧包没有 */
  readonly playbackRequested?: boolean;
  readonly mediaInfo: OutputInfo;
  playbackRate: number;
  volume: number;
  muted: boolean;
  subtitlesEnabled: boolean;
  /** source：地址，或者本机缓存里的文件（预缓存好的，见 precache.ts） */
  open(source: string | CachedSource, options?: OpenOptions): Promise<OpenResult>;
  play(): Promise<void>;
  pause(): void;
  seek(seconds: number): Promise<number>;
  /** 续播缓存这次读了多少本机的、多少网络的；没用续播缓存是 null（2026-11-28 新包） */
  getResumeCacheStatus?(): Promise<VideoPlaybackResumeCacheStatus | null>;
  selectAudioTrack(id: string): Promise<void>;
  selectSubtitleTrack(id: string | null): Promise<void>;
  loadSubtitles(text: string, format: SubtitleFormat): Promise<void>;
  clearSubtitles(): void;
  on<E extends keyof PlayerEvents>(event: E, callback: (value: PlayerEvents[E]) => void): () => void;
}

export interface SessionApi extends ReportApi {
  playbackInfo(itemId: string, body: PlaybackInfoBody): Promise<PlaybackInfoResponse>;
  mediaUrl(serverUrl: string): string;
  staticStreamUrl(itemId: string, mediaSourceId: string, container: string | undefined, playSessionId: string | undefined): string;
  subtitleUrl(itemId: string, mediaSourceId: string, index: number, format: SubtitleFormat): string;
  fetchText(url: string): Promise<string>;
  /** 让播放器自己带的 Emby 登录请求头（X-Emby-Token / X-Emby-Authorization） */
  streamHeaders(): Record<string, string>;
}

/** 缓冲的三项（maxBuffer / rebuffer / quickStart）见 rebuffer.ts 的 BufferingPrefs */
export interface SessionPrefs extends RoutePrefs, BufferingPrefs {
  maxBitrate: number;
  askBeforeTranscode: boolean;
  /** 播放器取片子时用的 User-Agent；空串 / 不填 = 不改（有的服务器按 UA 拦播放器，见 settings.ts 的 SENPLAYER_UA） */
  userAgent?: string;
}

export interface SessionEnv {
  api: SessionApi;
  /** 开播前等音频会话配好（播放页的 claimPlaybackAudio，见 pages/playbackAudio.ts）；不给 = 不等 */
  waitForAudio?: () => Promise<void>;
  /** 续播缓存（见 resumeCacheEligible）：给这个版本一个目录和额度；用不了（缓存关了、建不了目录）是 null；不给 = 不用 */
  resumeCache?: { prepare(sourceId: string): Promise<VideoPlaybackResumeCacheOptions | null> };
  userId: string;
  caps: DeviceCaps;
  prefs: SessionPrefs;
  clock: ReportClock;
  /** 计起播用时的钟（毫秒）；不给就用 Date.now */
  now?: () => number;
  /** 本机缓存（预缓存 / 缓存后播放）：直连的片源开播前先看本机有没有；不给 = 不用缓存 */
  cache?: { lookup(request: CacheRequest): Promise<CachedSource | null> };
  /** 直链解析（见 redirect.ts）：服务器把播放请求 302 到直链时，先跳一次把直链交给播放器；不给 = 不解析 */
  /** 没有服务器（直接放的链接 / 文件，见 direct.ts）：字幕只能用播放器里的内封的，不下载、不烧进画面 */
  serverless?: boolean;
  redirects?: {
    resolve(key: string, url: string, headers: Record<string, string>, options?: { reuse?: string }): Promise<string | null>;
    forget(key: string): void;
  };
  /**
   * 现在从哪个设备出声（见 audioroute.ts）：只能出两个声道时原生解码按立体声出，不出多声道 / 7.1.4；
   * 不给 / 读不到（null）= 照设置。每次选路前读一次
   */
  audioRoute?: () => Promise<AudioRouteInfo | null>;
}

export interface SessionOptions {
  itemId: string;
  mediaSourceId?: string;
  /** 续播位置（秒），0 = 从头 */
  startSeconds: number;
  autoplay: boolean;
  /**
   * 点播放时就发出去的播放信息请求（和弹出播放页同时进行，省掉一段等待）。
   * 只给第一次用；必须是按 firstPlaybackInfoBody 拼的请求，和自己发的一模一样
   */
  prefetched?: Promise<PlaybackInfoResponse>;
  /** 点播放的时刻（和 env.now 同一个钟）：起播用时从这里算；不给就从 start() 算 */
  startedAt?: number;
  /** 上一个播放流程的「结束」上报（下一集时）：这次的「开始」排在它后面发 */
  reportAfter?: Promise<unknown>;
  /**
   * 已经知道的片源（详情页取过的条目里带着）：给了就不等服务器回答、直接按它们开（容器都能直接放时才用，见 localPlaybackInfo）。
   * 只在这个服务器证明过能直连时给（页面判断）；服务器的回答照样要，回来了补上 PlaySessionId
   */
  known?: MediaSource[];
}

// ---------- 状态 ----------

export type Phase = "loading" | "consent" | "opening" | "ready" | "ended" | "error";

export interface Consent {
  /** 为什么问：server = 服务器判要转码；device = 这台设备放不了；failed = 本机试过都没打开；denied = 服务器拒绝了播放器取文件（403 / 401）；subtitle = 字幕要烧录 */
  kind: "server" | "device" | "failed" | "denied" | "subtitle";
  title: string;
  reasons: string[];
  losses: string[];
  /** 本机没打开时的说明（「多半是网络读不动……」「画面是 VC-1，只能用原生解码打开」）；别的卡片没有 */
  hints?: string[];
  /** 本机没打开时值不值得「再试一次」（读不动、断了、超时、被取消这类） */
  retryable?: boolean;
}

// 认错误的几个函数挪到了 failure.ts（卡片上的大白话也在那），这里接着导出，原来的引用不用改
export { isAccessDenied, isTransientOpenError };

/** 一次起播各段用了多久（毫秒） */
export interface StartupTiming {
  /** 问服务器怎么播（预取时和弹出页面重叠，这里只算点播放之后还要等的） */
  info: number;
  /** 播放器打开（含没打开、换下一条的几次） */
  open: number;
  /** 跳到续播位置 */
  seek: number;
  /** 叫播放到真正播起来 */
  play: number;
  total: number;
}

export interface SessionState {
  phase: Phase;
  error: string;
  consent: Consent | null;
  method: PlayMethod | "";
  /** 服务器转码的原因 */
  reasons: string[];
  sources: { id: string; name: string }[];
  sourceId: string;
  /** 正在放的那个版本（「播放信息」里的媒体信息用） */
  mediaSource: MediaSource | null;
  facts: SourceFacts | null;
  /** 服务器说的画面 / 声音：「4K HEVC 10bit · 杜比视界 P8.1」「英语 · TrueHD 全景声 7.1」 */
  videoText: string;
  audioText: string;
  attempt: OpenAttempt | null;
  /** 取舍说明 + 没走通的尝试（一句一行） */
  notes: string[];
  output: OutputSummary | null;
  audioChoices: TrackChoice[];
  subtitleChoices: TrackChoice[];
  audioIndex: number | null;
  subtitleIndex: number;
  /** 字幕的状态：空串 = 正常 */
  subtitleStatus: string;
  /** 上一次起播各段的用时（「播放信息」里显示）；还没播起来是 null */
  timing: StartupTiming | null;
  /** 放的是本机缓存的文件（不走网络） */
  fromCache: boolean;
  /** 播放器读的是解析好的直链（不经服务器那一跳） */
  viaDirectLink: boolean;
  /** 这次没等服务器回答，按已经知道的片源直接开的 */
  skippedAsk: boolean;
  /**
   * 没等服务器回答就开的那次，服务器后来回答说超了码率上限要转码（账号或服务器设了上限）：
   * 没等它等于绕过了它，页面据此让这台服务器以后都先问。这次照常放着
   */
  serverBitrateLimit: boolean;
  /** 最近一次打开用的是本机缓存的文件（打开失败时，「先缓存再播放」就不用再给了） */
  triedCache: boolean;
  /** 这次打开以来卡了几次（缓冲见底的那种）、一共多久 */
  stalls: StallStats;
  /** 播放中途读断了、悄悄从断的地方重连了几次（播放信息里给人看） */
  reconnects: number;
  /** 播放中途最近一次读取出错的细节（readErrorDetail；悄悄重连接上了的也记），播放信息里给人看；没有是空串 */
  lastReadError: string;
  /** 续播缓存这次读了多少本机的、多少网络的（开播后、刷新播放信息时读）；没用续播缓存是 null */
  resumeCache: VideoPlaybackResumeCacheStatus | null;
}

const NO_STALLS: StallStats = { count: 0, ms: 0 };

export const INITIAL_SESSION_STATE: SessionState = {
  phase: "loading",
  error: "",
  consent: null,
  method: "",
  reasons: [],
  sources: [],
  sourceId: "",
  mediaSource: null,
  facts: null,
  videoText: "",
  audioText: "",
  attempt: null,
  notes: [],
  output: null,
  audioChoices: [],
  subtitleChoices: [],
  audioIndex: null,
  subtitleIndex: -1,
  subtitleStatus: "",
  timing: null,
  fromCache: false,
  viaDirectLink: false,
  skippedAsk: false,
  serverBitrateLimit: false,
  triedCache: false,
  stalls: NO_STALLS,
  reconnects: 0,
  lastReadError: "",
  resumeCache: null,
};


/** 起播用时给人看：「共 2.4 秒」和各段（一段一行） */
/** infoLabel：第一段叫什么（媒体库是「问服务器」；直接放的链接 / 文件是「读取片源信息」） */
export function timingLines(t: StartupTiming, infoLabel = "问服务器"): { total: string; parts: string[] } {
  const sec = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(1)} 秒`;
  return {
    total: `共 ${sec(t.total)}`,
    parts: [`${infoLabel}：${sec(t.info)}`, `打开片源：${sec(t.open)}`, ...(t.seek >= 50 ? [`跳到上次位置：${sec(t.seek)}`] : []), `开始出画面：${sec(t.play)}`],
  };
}

/** 转码会丢的东西 */
export function lossesOf(facts: SourceFacts | null): string[] {
  const losses: string[] = [];
  if (facts?.video?.dv) losses.push(`会失去${dolbyVisionLabel(facts.video.dv)}`);
  if (facts?.audio?.spatial) losses.push(`会失去${spatialLabel(facts.audio.spatial)}`);
  losses.push("画质会比原片差");
  return losses;
}

/**
 * 只试了原生解码时说一句为什么（2026-11-19 用户看到卡片上只有「原生解码」一行）：
 * 双层杜比视界只有原生能重建；画面不是 H.264 / HEVC 的（VC-1、MPEG-2、AV1……）系统播放和转封装都不认
 */
export function onlyNativeHint(attempts: readonly OpenAttempt[], facts: SourceFacts | null): string {
  const v = facts?.video;
  if (!v || attempts.length === 0 || attempts.some((a) => a.backend !== "native")) return "";
  if (v.dv?.dualLayer) return "双层杜比视界只能用原生解码打开";
  if (!remuxableVideo(v.codec)) return `画面是 ${videoCodecName(v.codec)}，系统播放和转封装都放不了，只能用原生解码`;
  return "";
}

/** 播放器拒绝时带的错误码（2026-11-28 新包：cancelled、remuxTimeout、remuxFragmentInputLimit…，文档没列全）；没有是空串 */
export function errorCode(error: unknown): string {
  if (!error || typeof error !== "object" || !("code" in error)) return "";
  const code = (error as { code: unknown }).code;
  return typeof code === "string" ? code : "";
}

/** 一次尝试给人看的名字：「原生解码 · 7.1.4」 */
export function attemptLabel(attempt: OpenAttempt): string {
  const parts = [backendLabel(attempt.backend)];
  if (attempt.audioOutput === "spatial") parts.push("7.1.4");
  else if (attempt.audioOutput === "multichannel") parts.push("多声道");
  if (attempt.decoder === "software") parts.push("软解");
  return parts.join(" · ");
}

function audioTextOf(facts: SourceFacts): string {
  if (!facts.audio) return "";
  return facts.audio.language ? `${facts.audio.language} · ${facts.audio.label}` : facts.audio.label;
}

/**
 * 转码时固定的那一次尝试：交给播放器自己选。不带请求头的 HLS 走系统；带了 User-Agent（默认 SenPlayer）按文档走原生——
 * 按 UA 拦播放器的服务器，转码出来的 HLS 一样拦，所以照样带
 */
const SERVER_ATTEMPT: OpenAttempt = { backend: "auto", video: "server", audio: "server" };

/** 问服务器「怎么播」时要说的那几样 */
export interface InfoRequest {
  forceTranscode: boolean;
  audioIndex: number | null;
  /** 告诉服务器的字幕：null = 不说（服务器按用户设置选默认）；-1 = 关；≥0 = 这条（转码时图形字幕会被烧进画面） */
  subtitle: number | null;
  sourceId: string;
}

interface LoadRequest extends InfoRequest {
  position: number;
  autoplay: boolean;
  /** 打开之后要给用户看的字幕提示 */
  subtitleNote?: string;
}

/** PlaybackInfo 的请求体（纯函数：预取和自己发用的是同一个） */
export function playbackInfoBody(userId: string, caps: DeviceCaps, maxBitrate: number, request: InfoRequest, playSessionId = ""): PlaybackInfoBody {
  const force = request.forceTranscode;
  return {
    UserId: userId,
    DeviceProfile: buildDeviceProfile(caps, maxBitrate),
    MaxStreamingBitrate: maxBitrate,
    MediaSourceId: request.sourceId || undefined,
    AudioStreamIndex: request.audioIndex ?? undefined,
    SubtitleStreamIndex: request.subtitle ?? undefined,
    IsPlayback: true,
    AutoOpenLiveStream: true,
    EnableDirectPlay: !force,
    EnableDirectStream: !force,
    EnableTranscoding: true,
    AllowVideoStreamCopy: true,
    AllowAudioStreamCopy: true,
    CurrentPlaySessionId: playSessionId || undefined,
  };
}

/** 第一次问服务器的请求体（点播放时预取用；session.start() 自己发的也是它） */
export function firstPlaybackInfoBody(userId: string, caps: DeviceCaps, maxBitrate: number, mediaSourceId?: string): PlaybackInfoBody {
  return playbackInfoBody(userId, caps, maxBitrate, { forceTranscode: false, audioIndex: null, subtitle: null, sourceId: mediaSourceId ?? "" });
}

/** 一轮起播的各个时刻（毫秒；0 = 还没到） */
interface Marks {
  epoch: number;
  start: number;
  info: number;
  opened: number;
  seeked: number;
  play: number;
  done: boolean;
}

export class PlaybackSession {
  state: SessionState = { ...INITIAL_SESSION_STATE };

  private epoch = 0;
  private disposed = false;
  /** dispose() 的结果（报完「结束」）：重复调用返回同一个 */
  private disposing: Promise<void> | null = null;
  /** 第几次挂字幕：后来的一次（用户又选了别的）把还在下载 / 还在切换的那一次作废 */
  private subtitleSeq = 0;
  private opened = false;
  private source: MediaSource | null = null;
  /** 这个条目只有一个版本：点播放时按「默认版本」预先解析的直链可以直接用（见 directLinkKeyFor） */
  private onlySource = false;
  private delivery: Delivery | null = null;
  private playSessionId = "";
  private tracks: readonly PlayerTrack[] = [];
  private reporter: ProgressReporter | null = null;
  private lastPlayerState = "";
  /** 出错前是在放还是暂停（播放中途重连时照这个决定要不要自动放；缓冲、失败、替它暂停都不改它） */
  private intentPlaying = false;
  /** 上次悄悄重连时的播放位置（秒）；同一处反复断就不再重连 */
  private reconnectAt: number | null = null;
  private burned = -1; // 当前转码里烧进画面的字幕；-1 = 没有
  /** 播放器里还是上一次成功打开的那条流（之后没再 open 过、也没报错）：先问被拒 / 取信息出错时可以回去接着看 */
  private intact = false;
  /** 服务器判了转码、等用户点头的那一路；commit = 点头之后才把新片源的信息写进状态（不点头就不动正在播的） */
  private pending: { delivery: Delivery; request: LoadRequest; commit: () => void } | null = null;
  private consentRequest: LoadRequest | null = null; // 用户点头后要按它强制转码
  /** 上一次交给播放器的地址（「检查一下」要查它） */
  private lastUrl = "";
  /** 让播放器自己带上 Emby 的登录请求头（「检查一下」查出服务器只认请求头时用户点开的；之后重开都带着） */
  private useAuthHeaders = false;
  /** 播放器取片子时带的 User-Agent（空串 = 不改）：设置里选的，或者「检查一下」后点的 */
  private userAgent = "";
  /** 这一轮起播的各个时刻 */
  private marks: Marks | null = null;
  /** 只给第一次 load 用的：预取的请求、点播放的时刻、已经知道的片源（用过就清掉） */
  private first: Pick<SessionOptions, "prefetched" | "startedAt" | "known"> | null;
  /** 卡了几次（见 rebuffer.ts） */
  private readonly stallCounter: StallCounter;
  /** 最近一次快照里的播放位置（秒）：播放器出错后 position 可能归零，中途重连、改原生时用它 */
  private lastPosition = 0;
  /** 正在跳转（seek() 里）：这时播放器报的错交给 seek 按要跳去的位置处理 */
  private pendingSeek: { epoch: number; target: number; autoplay: boolean } | null = null;
  /** 最近一次没打开的请求（含它要的位置）：重试、转码、从头播放都照它（这时播放器的 position 不可信）；打开了就清掉 */
  private failedRequest: LoadRequest | null = null;
  /** 开着的是转封装、计划里后面还有原生：转封装撑不住（分片超限）时从当前位置改原生 */
  private remuxFallback: { epoch: number; attempt: OpenAttempt } | null = null;
  /** 这次打开带了续播缓存（开播后读它的情况） */
  private usedResumeCache = false;
  /** 这次打开后头一回放起来时，重读一次实际输出（有的字段要出画面、出声音之后才报，比如全景声对象解没解出来） */
  private outputRefreshed = false;
  private readonly offs: Array<() => void> = [];
  private readonly listeners = new Set<(state: SessionState) => void>();

  constructor(
    private readonly player: PlayerLike,
    private readonly env: SessionEnv,
    private readonly opts: SessionOptions,
  ) {
    this.userAgent = (env.prefs.userAgent ?? "").trim();
    this.first = { prefetched: opts.prefetched, startedAt: opts.startedAt, known: opts.known };
    this.stallCounter = new StallCounter(() => this.now());
  }

  private now(): number {
    return (this.env.now ?? Date.now)();
  }

  subscribe(listener: (state: SessionState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---------- 对外 ----------

  async start(): Promise<void> {
    this.listen();
    await this.load({
      forceTranscode: false,
      position: this.opts.startSeconds,
      audioIndex: null,
      subtitle: null,
      sourceId: this.opts.mediaSourceId ?? "",
      autoplay: this.opts.autoplay,
    });
  }

  /** 用户同意转码 */
  async accept(): Promise<void> {
    if (this.disposed || this.state.phase !== "consent") return;
    const pending = this.pending;
    const request = this.consentRequest;
    this.pending = null;
    this.consentRequest = null;
    const mine = ++this.epoch;
    if (pending) {
      pending.commit();
      await this.openWith(pending.delivery, [SERVER_ATTEMPT], [], pending.request, mine);
      return;
    }
    await this.load({ ...(request ?? this.currentRequest(this.opts.autoplay)), forceTranscode: true }, mine);
  }

  /** 用户不同意：原来那条流还在就回去接着看（换音轨 / 字幕 / 版本时问的）；一开始就问的，停在出错状态 */
  decline(): void {
    if (this.disposed || this.state.phase !== "consent") return;
    this.pending = null;
    this.consentRequest = null;
    this.epoch += 1; // 在途的（如果有）作废
    if (this.intact) {
      this.backToPlayback();
      return;
    }
    this.update({ phase: "error", consent: null, error: "没有播放：这样播要转码，你选了不转" });
  }

  /** 先问 / 出错的卡片上能不能「接着看原来的」 */
  get canGoBack(): boolean {
    return this.intact && (this.state.phase === "consent" || this.state.phase === "error");
  }

  /** 回到原来那条流（不重新打开） */
  goBack(): void {
    if (this.disposed || !this.canGoBack) return;
    this.pending = null;
    this.consentRequest = null;
    this.epoch += 1;
    this.backToPlayback();
  }

  private backToPlayback(): void {
    this.update({ phase: this.lastPlayerState === "ended" ? "ended" : "ready", consent: null, error: "" });
  }

  /** 出错后重试（按原来的方式再来一遍；fromStart = 从头放，续播没打开时卡片上的「从头播放」） */
  async retry(fromStart = false): Promise<void> {
    if (this.disposed) return;
    await this.load({ ...this.resumeRequest(), autoplay: true, ...(fromStart ? { position: 0 } : {}) });
  }

  /** 上次没打开的是续播（从中间开始的）：卡片上多给「从头播放」 */
  get canStartOver(): boolean {
    return (this.failedRequest?.position ?? 0) > 0;
  }

  /** 出错后直接让服务器转码（用户自己点的，不再问） */
  async transcodeNow(): Promise<void> {
    if (this.disposed) return;
    await this.load({ ...this.resumeRequest(), autoplay: true, forceTranscode: true });
  }

  /** 出错后重开按哪个请求：上次没打开的那个（位置是它要的；播放器没打开时 position 不可信），没有就按现在的 */
  private resumeRequest(): LoadRequest {
    return this.failedRequest ?? this.currentRequest(true);
  }

  /**
   * 跳转：跳不过去、播放器还好着，只把原话还给页面提示一句；
   * 播放器因此坏了（state 变成 failed），或者转封装等分片超时（remuxTimeout）：从要跳去的位置重开（直链可能过期了，先忘掉），在放 / 暂停照旧。
   * 被后来的跳转 / 打开取代的（cancelled、换过一轮）不管。返回要提示的话；没有是 null
   */
  async seek(seconds: number): Promise<string | null> {
    if (this.disposed || !this.intact || (this.state.phase !== "ready" && this.state.phase !== "ended")) return null;
    const epoch = this.epoch;
    const op = { epoch, target: seconds, autoplay: this.isPlaying() };
    this.pendingSeek = op;
    try {
      await this.player.seek(seconds);
      return null;
    } catch (error) {
      if (!this.isCurrent(epoch) || this.pendingSeek !== op) return null;
      const code = errorCode(error);
      if (code === "cancelled") return null;
      const message = scrubUrls(describe(error)) || "原因不明";
      if (this.player.state !== "failed" && code !== "remuxTimeout") return `没跳过去：${message}`;
      this.intact = false;
      this.forgetDirectLink();
      await this.load({ ...this.currentRequest(op.autoplay), position: seconds });
      return null;
    } finally {
      if (this.pendingSeek === op) this.pendingSeek = null;
    }
  }

  /** 忘掉这个片源解析过的直链（跳转把播放器跳坏了：签名可能过期了；下次打开重新问服务器） */
  private forgetDirectLink(): void {
    const delivery = this.delivery;
    const redirects = this.env.redirects;
    if (!delivery || !redirects) return;
    const key = this.directLinkKeyFor(delivery, null);
    if (key) redirects.forget(key);
    if (key && this.onlySource) redirects.forget(directLinkKey(this.opts.itemId, "", this.userAgent));
  }

  /** 换版本（多版本的片子） */
  async selectSource(id: string): Promise<void> {
    if (this.disposed || id === this.state.sourceId) return;
    await this.load({ ...this.currentRequest(this.isPlaying()), sourceId: id, audioIndex: null, subtitle: null });
  }

  /** 换音轨：路子不变就在播放器里切；要换路（比如换成全景声那条要原生 7.1.4）或在转码，就接着当前位置重新开 */
  async selectAudio(index: number): Promise<void> {
    if (this.disposed || !this.source || index === this.state.audioIndex) return;
    const source = this.source;
    const delivery = this.delivery;
    if (!delivery || delivery.method === "Transcode") {
      await this.load({ ...this.currentRequest(this.isPlaying()), audioIndex: index });
      return;
    }
    const facts = sourceFacts(source, index);
    const routePrefs = await this.routePrefs();
    const cached = this.state.fromCache ? await this.cachedFor(source) : null;
    if (this.disposed) {
      void cached?.dispose().catch(() => undefined);
      return;
    }
    const plan = planRoute(facts, this.env.caps, routePrefs, { isHls: false, manifest: isStreamingManifest(facts.container), hasHeaders: cached ? false : this.hasHeaders(delivery) });
    const now = this.state.attempt;
    const sameRoute = now !== null && plan.attempts.length > 0 && plan.attempts[0].backend === now.backend && plan.attempts[0].audioOutput === now.audioOutput;
    const trackId = sameRoute ? playerTrackId(source, "audio", index, this.tracks) : null;
    if (trackId) {
      try {
        await this.player.selectAudioTrack(trackId);
        void cached?.dispose().catch(() => undefined);
        this.update({ audioIndex: index, facts, audioText: audioTextOf(facts) });
        this.reporter?.update({ AudioStreamIndex: index });
        this.reporter?.event("AudioTrackChange");
        this.refreshOutput();
        return;
      } catch {
        /* 切不过去（比如空间模式不收这条）：下面重新开 */
      }
    }
    const request = { ...this.currentRequest(this.isPlaying()), audioIndex: index };
    if (plan.attempts.length === 0) {
      void cached?.dispose().catch(() => undefined);
      this.consentRequest = request;
      this.update({ phase: "consent", consent: { kind: "device", title: "这条音轨本机放不了", reasons: [plan.blocker], losses: lossesOf(facts) } });
      return;
    }
    const mine = ++this.epoch;
    this.update({ audioIndex: index, facts, audioText: audioTextOf(facts) });
    await this.openWith(delivery, plan.attempts, plan.notes, request, mine, cached);
  }

  /** 换字幕（-1 = 关） */
  async selectSubtitle(index: number): Promise<void> {
    if (this.disposed || !this.source) return;
    if (this.delivery?.method === "Transcode" && this.burned >= 0 && index !== this.burned) {
      // 现在的转码里烧着一条字幕：换 / 关都要让服务器重新出流
      await this.load({ ...this.currentRequest(this.isPlaying()), subtitle: index });
      return;
    }
    await this.applySubtitle(index, this.epoch, true);
  }

  /** 播放器后来才报出来的输出（全景声对象是解出来之后才算数）、续播缓存读了多少：页面刷新「播放信息」时调 */
  refreshOutput(): void {
    if (this.disposed || !this.opened || !this.state.facts) return;
    try {
      this.update({ output: summarizeOutput(this.player.mediaInfo, this.state.facts) });
    } catch {
      /* 控制器已经销毁了 */
    }
    void this.readResumeCache();
  }

  /** 页面走了：报「结束」（带当时的位置），撤掉监听。返回等上报发完的 Promise */
  dispose(): Promise<void> {
    // 再调一次（换集时先 dispose、页面清理时又 dispose）返回同一个：拿它排队的人（下一集的「开始」）不会拿到个空的
    if (this.disposing) return this.disposing;
    this.disposed = true;
    this.epoch += 1;
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.disposing = this.reporter?.stop() ?? Promise.resolve();
    this.listeners.clear();
    return this.disposing;
  }

  /** 进度上报最后一次的错误（「播放信息」里显示） */
  get reportError(): string {
    return this.reporter?.lastError ?? "";
  }

  /** 「检查一下」要查的地址（上一次交给播放器的）；还没交过是空串 */
  get lastStreamUrl(): string {
    return this.lastUrl;
  }

  /** 正在让播放器带登录请求头 */
  get sendsAuthHeaders(): boolean {
    return this.useAuthHeaders;
  }

  /** 让播放器带上 Emby 的登录请求头，接着当前的位置重新放（地址里的令牌被拦掉的服务器用） */
  async playWithAuthHeaders(): Promise<void> {
    if (this.disposed) return;
    this.useAuthHeaders = true;
    await this.load({ ...(this.consentRequest ?? this.resumeRequest()), forceTranscode: false, autoplay: true });
  }

  /** 播放器取片子时带的 User-Agent（空串 = 不改） */
  get currentUserAgent(): string {
    return this.userAgent;
  }

  /** 改用这个 User-Agent，接着当前的位置重新放（服务器按 UA 拦播放器时用） */
  async playWithUserAgent(userAgent: string): Promise<void> {
    if (this.disposed) return;
    this.userAgent = userAgent.trim();
    await this.load({ ...(this.consentRequest ?? this.resumeRequest()), forceTranscode: false, autoplay: true });
  }

  /**
   * 交给播放器的请求头：服务器要求的（远程片源）+ 用户点开了的话再加 Emby 登录请求头（转码的 HLS 不加）+ 设置的 User-Agent（都加：
   * 按 UA 拦播放器的服务器，转码出来的 HLS 也一样拦）。FFmpeg 见到请求头里有 User-Agent 就不再加自己的 Lavf/…
   */
  private headersFor(delivery: Delivery): Record<string, string> | undefined {
    const merged: Record<string, string> = {
      ...delivery.headers,
      ...(this.useAuthHeaders && delivery.method !== "Transcode" ? this.env.api.streamHeaders() : {}),
      ...(this.userAgent ? { "User-Agent": this.userAgent } : {}),
    };
    return Object.keys(merged).length > 0 ? merged : undefined;
  }

  private hasHeaders(delivery: Delivery): boolean {
    return this.headersFor(delivery) !== undefined;
  }

  /** 这个片源的缓存地址（不带 PlaySessionId 的直放地址 + User-Agent）；容器本机不认的返回 null */
  private cacheRequestOf(source: MediaSource): CacheRequest | null {
    // 开了「带上登录信息播放」的服务器，下载也要带（不然 401 / 403）；请求头是缓存键的一部分，查和下用同一套
    const auth = this.useAuthHeaders ? this.env.api.streamHeaders() : undefined;
    return cacheRequestFor(source, (id, container) => this.env.api.staticStreamUrl(this.opts.itemId, id, container, undefined), this.userAgent, auth);
  }

  /**
   * 没等服务器回答就开的那次：回答回来了再对一下（选好版本之后才对得上，所以由 load 在 commit 之后接上）。
   *   - 同一个版本：记下它的 PlaySessionId（进度上报带上，Emby 后台按它认这次播放；上报器还没建的话建的时候带上）
   *   - 服务器其实因为码率上限要转码：记在状态里（serverBitrateLimit）。别的转码原因不算——本机按自己的能力开的，
   *     比服务器按 DeviceProfile 判的更准（比如服务器判某个音频编码不支持、原生其实能放）
   * 已经关了、或者之后问过服务器了（重试、换版本，skippedAsk 清掉）就不管了
   */
  private adoptServerAnswer(server: PlaybackInfoResponse): void {
    if (this.disposed || !this.state.skippedAsk) return;
    const id = this.source?.Id;
    const answer = id ? (server.MediaSources ?? []).find((s) => s.Id === id) : undefined;
    if (!answer) return;
    // 还是没等服务器的那一轮（skippedAsk），PlaySessionId 一定是空的
    if (server.PlaySessionId) {
      this.playSessionId = server.PlaySessionId;
      this.reporter?.update({ PlaySessionId: server.PlaySessionId });
    }
    if (bitrateLimited(answer)) this.update({ serverBitrateLimit: true });
  }

  /**
   * 直链的缓存键：直连的片源（不是转码、不是本机缓存、服务器没要求别的请求头）、设了 User-Agent 时才解析直链——
   * 解析用的 UA 和播放器的必须一样（直链常绑着 UA），没设 UA 时播放器用自己的，就不替它解析
   */
  private directLinkKeyFor(delivery: Delivery, cached: CachedSource | null): string {
    if (cached || delivery.method === "Transcode" || !this.userAgent || !this.source?.Id || Object.keys(delivery.headers).length > 0) return "";
    return directLinkKey(this.opts.itemId, this.source.Id, this.userAgent);
  }

  /** 本机缓存里有这个片源的原文件就用本机的。只给直连的片源调（转码的 HLS 在调用前就分出去了） */
  private async cachedFor(source: MediaSource): Promise<CachedSource | null> {
    if (!this.env.cache) return null;
    const request = this.cacheRequestOf(source);
    return request ? this.env.cache.lookup(request) : null;
  }

  /** 正在放的片源的缓存地址（「缓存后播放」、预缓存用）；还没选好片源 / 不能缓存是 null */
  get cacheRequest(): CacheRequest | null {
    return this.source ? this.cacheRequestOf(this.source) : null;
  }

  /** 正在放的片源有多大（服务器说的，字节）；不知道是 0 */
  get sourceSize(): number {
    return this.source?.Size ?? 0;
  }

  /**
   * 用别的播放器打开时交出去的地址（见 external.ts）：媒体库是服务器的直放地址（带令牌、不带这次的 PlaySessionId，
   * 服务器要跳到网盘 / CDN 的让对方自己跟），直接放的是原链接 / 文件路径；还没选好片源是空串
   */
  get externalUrl(): string {
    const s = this.source;
    if (!s) return "";
    return this.env.api.staticStreamUrl(this.opts.itemId, s.Id ?? this.opts.itemId, s.Container, undefined);
  }

  /** 正在显示的外挂字幕的下载地址（交给 SenPlayer）；没开字幕、内封的、图形的都是空串 */
  get externalSubtitleUrl(): string {
    const s = this.source;
    const index = this.state.subtitleIndex;
    if (!s || index < 0 || this.env.serverless) return "";
    const action = this.subtitleActionOf(s, index);
    return action.kind === "external" ? action.url : "";
  }

  // ---------- 取播放信息 ----------

  private isCurrent(mine: number): boolean {
    return !this.disposed && mine === this.epoch;
  }

  /** 要不要在放：新包看播放器的 playbackRequested（缓冲、跳转时也算在放）；旧包按状态（在放、卡住缓冲） */
  private isPlaying(): boolean {
    const requested = this.player.playbackRequested;
    return typeof requested === "boolean" ? requested : this.lastPlayerState === "playing" || this.lastPlayerState === "buffering";
  }

  /** 按现在的样子重新来一遍要用的请求（位置取当前的） */
  /** 选路用的设置：出声设备只有两个声道时带上它的名字（route.ts 据此不出多声道 / 7.1.4）；读不到照设置 */
  private async routePrefs(): Promise<SessionPrefs> {
    let route: AudioRouteInfo | null = null;
    try {
      route = (await this.env.audioRoute?.()) ?? null;
    } catch {
      route = null;
    }
    return route?.stereoOnly ? { ...this.env.prefs, stereoOutput: route.label || "出声设备" } : this.env.prefs;
  }

  /**
   * 出声设备变了（拔耳机、断开 AirPlay……）：原生解码正在出多声道 / 7.1.4、换成只有两个声道的设备了，
   * 从当前位置重新打开（按立体声出），不然多声道交给系统缩混会卡顿、爆音（2026-11-20 真机 iPhone 扬声器）。
   * 反过来（双声道换成能出多声道的）不重开，下一次打开时再按新设备选
   */
  async audioRouteChanged(): Promise<void> {
    const now = this.state.attempt;
    if (this.disposed || this.state.phase !== "ready" || now?.backend !== "native" || (now.audioOutput !== "multichannel" && now.audioOutput !== "spatial")) return;
    let route: AudioRouteInfo | null = null;
    try {
      route = (await this.env.audioRoute?.()) ?? null;
    } catch {
      route = null;
    }
    if (this.disposed || !route?.stereoOnly || this.state.attempt !== now) return;
    await this.load(this.currentRequest(this.isPlaying()));
  }

  private currentRequest(autoplay: boolean): LoadRequest {
    return {
      forceTranscode: false,
      position: this.opened ? this.player.position : this.opts.startSeconds,
      audioIndex: this.state.audioIndex,
      subtitle: this.source ? this.state.subtitleIndex : null,
      sourceId: this.state.sourceId || this.opts.mediaSourceId || "",
      autoplay,
    };
  }

  /** 这一轮（mine）的计时：同一轮里再进来（比如关字幕重要一次）不重新开始 */
  private beginMarks(mine: number, start: number, info: number): Marks {
    if (this.marks?.epoch === mine) return this.marks;
    this.marks = { epoch: mine, start, info, opened: 0, seeked: 0, play: 0, done: false };
    return this.marks;
  }

  private async load(request: LoadRequest, epoch?: number): Promise<void> {
    const mine = epoch ?? ++this.epoch;
    this.pending = null;
    this.consentRequest = request;
    // 预取只给第一次（start() 那一次的请求体和预取的一样）；之后都自己问
    const first = this.first;
    this.first = null;
    const marks = this.beginMarks(mine, first?.startedAt ?? this.now(), 0);
    // 已经知道片源、这个服务器证明过能直连（opts.known）：不等服务器回答，按已知的片源直接开；服务器的回答在后台补上 PlaySessionId。
    // 只有第一次这样；之后（重试、换路）都问服务器，skippedAsk 跟着清掉（播放页按它判断「直连的记号」要不要撤）
    const local = first?.known ? localPlaybackInfo(first.known) : null;
    this.update({ phase: "loading", error: "", consent: null, skippedAsk: local !== null, serverBitrateLimit: false });
    let info: PlaybackInfoResponse;
    if (local) {
      info = local;
    } else {
      try {
        info = await (first?.prefetched ?? this.env.api.playbackInfo(this.opts.itemId, playbackInfoBody(this.env.userId, this.env.caps, this.env.prefs.maxBitrate, request, this.playSessionId)));
      } catch (error) {
        if (this.isCurrent(mine)) this.update({ phase: "error", error: describe(error) || "取播放信息失败" });
        return;
      }
    }
    if (!this.isCurrent(mine)) return;
    marks.info = this.now();
    const refused = playbackErrorText(info);
    if (refused) {
      this.update({ phase: "error", error: refused });
      return;
    }
    const source = chooseSource(info.MediaSources, request.sourceId);
    if (!source) {
      this.update({ phase: "error", error: "这个条目没有可播放的版本" });
      return;
    }
    // 默认字幕是图形字幕、服务器只为烧它才转码：关掉字幕再要一次直连，提示一句（用户想看可以再选，那时再问要不要转码）
    if (!request.forceTranscode && request.subtitle === null && onlySubtitleForcesTranscode(source)) {
      await this.load({ ...request, subtitle: -1, subtitleNote: "默认字幕要转码才能显示，先关掉了" }, mine);
      return;
    }
    // 先在本地算好，真要打开时才写进状态：要先问的那几种情况，用户不点头就不动正在播的那条流的信息
    const playSessionId = info.PlaySessionId ?? "";
    const audioIndex = request.audioIndex ?? defaultAudioIndex(source);
    const subtitleIndex = request.subtitle ?? defaultSubtitleIndex(source);
    const facts = sourceFacts(source, audioIndex);
    const delivery = deliveryOf(source, {
      mediaUrl: (url) => this.env.api.mediaUrl(url),
      staticUrl: (s) => this.env.api.staticStreamUrl(this.opts.itemId, s.Id ?? "", s.Container, playSessionId),
    });
    if (!delivery) {
      this.update({ phase: "error", error: "服务器给不出这个版本的播放地址" });
      return;
    }
    const commit = () => {
      this.source = source;
      this.onlySource = (info.MediaSources ?? []).length === 1;
      this.playSessionId = playSessionId;
      this.update({
        sources: (info.MediaSources ?? []).map((s, i) => ({ id: s.Id ?? "", name: s.Name || `版本 ${i + 1}` })),
        sourceId: source.Id ?? "",
        mediaSource: source,
        facts,
        videoText: facts.video ? videoLabel(facts.video) : "",
        audioText: audioTextOf(facts),
        audioChoices: audioChoices(source),
        subtitleChoices: subtitleChoices(source),
        audioIndex,
        subtitleIndex,
        subtitleStatus: "",
      });
    };
    const next: LoadRequest = { ...request, audioIndex, subtitle: subtitleIndex };
    if (delivery.method === "Transcode") {
      if (request.forceTranscode || !this.env.prefs.askBeforeTranscode) {
        commit();
        await this.openWith(delivery, [SERVER_ATTEMPT], [], next, mine);
        return;
      }
      this.pending = { delivery, request: next, commit };
      this.update({
        phase: "consent",
        consent: { kind: "server", title: "服务器要转码才能播放", reasons: delivery.reasons.length ? delivery.reasons : ["服务器没说原因"], losses: lossesOf(facts) },
      });
      return;
    }
    const routePrefs = await this.routePrefs();
    // 本机缓存里有（预缓存 / 缓存后播放下好的）就放本机的：不走网络，也不带请求头（文档：缓存的源不接受请求头）
    const cached = await this.cachedFor(source);
    if (!this.isCurrent(mine)) {
      void cached?.dispose().catch(() => undefined);
      return;
    }
    const plan = planRoute(facts, this.env.caps, routePrefs, { isHls: false, manifest: isStreamingManifest(facts.container), hasHeaders: cached ? false : this.hasHeaders(delivery) });
    if (plan.attempts.length === 0) {
      void cached?.dispose().catch(() => undefined);
      this.update({ phase: "consent", consent: { kind: "device", title: "这个片源本机放不了", reasons: [plan.blocker], losses: lossesOf(facts) } });
      return;
    }
    commit();
    // 没等服务器回答的：版本选好了，回答（可能早就到了）这时再对（见 adoptServerAnswer）
    if (local && first?.prefetched) void first.prefetched.then((server) => this.adoptServerAnswer(server), () => undefined);
    await this.openWith(delivery, plan.attempts, plan.notes, next, mine, cached);
  }

  // ---------- 打开 ----------

  private async openWith(delivery: Delivery, attempts: OpenAttempt[], notes: string[], request: LoadRequest, mine: number, cached: CachedSource | null = null): Promise<void> {
    const startedAt = this.now();
    const marks = this.beginMarks(mine, startedAt, startedAt); // 不经过 load 的（换音轨、同意转码后）：从这里算起
    // 要重新打开了：卡了几次、续播缓存读了多少都从这次打开算起
    this.stallCounter.reset();
    this.remuxFallback = null;
    this.usedResumeCache = false;
    this.outputRefreshed = false;
    this.update({ phase: "opening", error: "", consent: null, method: delivery.method, reasons: delivery.reasons, notes, triedCache: cached !== null, stalls: NO_STALLS, resumeCache: null });
    const failures: string[] = [];
    const raw: string[] = [];
    const retried: string[] = [];
    /** 每一次没打开（含直链那一次、网络抖了又试的那一次）：哪条路、读的哪个地址、等了多久、原话——全没打开时卡片上一次一行 */
    const tried: OpenFailure[] = [];
    let chosen: OpenAttempt | null = null;
    let result: OpenResult | null = null;
    const serverHeaders = cached ? undefined : this.headersFor(delivery);
    let headers = serverHeaders;
    let target: string | CachedSource = cached ?? delivery.url;
    this.lastUrl = delivery.url;
    logRequest(`播放地址（${delivery.method}）`, "PLAY", delivery.url, serverHeaders);
    // 服务器把播放请求 302 到直链的：先自己跳一次，把直链交给播放器（之后读文件不再每次都先问服务器）。
    // 交给直链时只带 User-Agent，Emby 的登录请求头不给别人
    let linkKey = this.directLinkKeyFor(delivery, cached);
    if (linkKey && this.env.redirects) {
      // 只有一个版本时，点播放那会儿按「默认版本」（不带版本 Id）预先解析的也能用：版本 Id 列表里的条目不带
      const reuse = this.onlySource ? { reuse: directLinkKey(this.opts.itemId, "", this.userAgent) } : {};
      const link = await this.env.redirects.resolve(linkKey, delivery.url, { "User-Agent": this.userAgent }, reuse);
      if (!this.isCurrent(mine)) {
        void cached?.dispose().catch(() => undefined);
        return;
      }
      if (link) {
        target = link;
        headers = { "User-Agent": this.userAgent };
      } else linkKey = "";
    } else linkKey = "";
    const buffering = bufferingOf(this.env.prefs);
    const startTime = this.startTimeFor(request, delivery);
    /** 续播缓存的目录：头一次要用时才问（建目录），这次打开里共用；null = 用不了 */
    let resumeDir: VideoPlaybackResumeCacheOptions | null | undefined;
    try {
      for (const attempt of attempts) {
        let message = "";
        // 网络抖一下的错（读到一半断了、超时）：同一条路再试一次再算失败
        for (let tries = 0; tries < 2; tries++) {
          this.intact = false; // 一调 open，播放器里原来那条流就没了
          const via: OpenVia = cached ? "cache" : linkKey ? "direct" : "server";
          // 直链没打开改回服务器地址时 target 会变：每次现算
          let resumeCache: VideoPlaybackResumeCacheOptions | null = null;
          if (this.env.resumeCache && this.source?.Id && resumeCacheEligible(attempt, target, delivery.method, this.state.facts?.container)) {
            if (resumeDir === undefined) resumeDir = await this.env.resumeCache.prepare(this.source.Id).catch(() => null);
            if (!this.isCurrent(mine)) return;
            resumeCache = resumeDir;
          }
          // 直链、本机缓存只写是哪一种（直链的域名、签名都不写）
          const where = via === "server" && typeof target === "string" ? hostOf(target) : via === "direct" ? "直链" : "本机缓存";
          logLine(`播放器（${attemptLabel(attempt)}）OPEN ${where} · 请求头 ${Object.keys(headers ?? {}).join(", ") || "（无）"}`);
          const openedAt = this.now();
          try {
            result = await this.player.open(target, {
              backend: attempt.backend,
              ...(attempt.audioOutput ? { audioOutput: attempt.audioOutput } : {}),
              ...(attempt.decoder ? { decoder: attempt.decoder } : {}),
              ...(headers ? { headers } : {}),
              ...(buffering ? { buffering } : {}),
              ...(startTime !== undefined ? { startTime } : {}),
              ...(resumeCache ? { resumeCache } : {}),
            });
            message = "";
            this.usedResumeCache = resumeCache !== null;
            break;
          } catch (error) {
            if (!this.isCurrent(mine)) return;
            message = scrubUrls(describe(error) || "原因不明"); // 错误原话里夹着地址的话只留域名（会显示在卡片上）
            tried.push({ label: attemptLabel(attempt), via, waitedMs: Math.max(0, this.now() - openedAt), message });
            if (linkKey) {
              // 直链打不开（过期 / 被拒）：忘掉它，改回服务器地址（服务器会重新跳一次），同一条路再试
              this.env.redirects?.forget(linkKey);
              retried.push(`直链没打开（${message}），改走服务器地址`);
              linkKey = "";
              target = delivery.url;
              headers = serverHeaders;
              tries--;
              continue;
            }
            if (tries === 0 && isTransientOpenError(message)) {
              retried.push(`${attemptLabel(attempt)}第一次没打开（${message}），又试了一次`);
              continue;
            }
            break;
          }
        }
        if (!this.isCurrent(mine)) return;
        if (message) {
          raw.push(message);
          failures.push(`${attemptLabel(attempt)}没打开：${message}`);
          continue;
        }
        chosen = attempt;
        break;
      }
    } finally {
      // 播放器打开后自己留着文件，手里这个可以放了（文档：releasing source does not interrupt playback）
      void cached?.dispose().catch(() => undefined);
    }
    if (!chosen || !result) {
      // 记下这次要的（位置是它要的）：重试、转码按它；续播的卡片上多给「从头播放」
      this.failedRequest = request;
      const denied = raw.length > 0 && raw.every(isAccessDenied);
      if (denied) {
        // 不是这台设备放不了：是服务器（或它前面那一层）拒绝了播放器取文件。转码也可能行（服务器自己去取），所以照样能选
        this.consentRequest = request;
        this.update({
          phase: "consent",
          consent: { kind: "denied", title: "服务器拒绝了播放请求", reasons: ["登录和浏览都正常，取片子文件时被拒了", "不是这台手机放不了", ...failureLines(tried, 2)], losses: lossesOf(this.state.facts) },
        });
      } else if (delivery.method !== "Transcode") {
        this.consentRequest = request;
        // 本机缓存的也没打开：第一句说清楚不是网络的问题（用来分清「在线读取」还是「文件本身」），也不说「多半是网络」、不给再试
        const reasons = cached ? ["本机缓存的文件也没打开：不是网络的问题，是这个文件和播放器", ...failureLines(tried, 3)] : failureLines(tried, 4);
        const hints = [cached ? "" : likelyCause(tried), onlyNativeHint(attempts, this.state.facts)].filter(Boolean);
        this.update({ phase: "consent", consent: { kind: "failed", title: "本机没打开这个片源", reasons, losses: lossesOf(this.state.facts), hints, retryable: !cached && retryable(tried) } });
      } else {
        this.update({ phase: "error", error: tried.length > 0 ? failureLine(tried[tried.length - 1]) : "播放失败" });
      }
      return;
    }

    this.opened = true;
    this.intact = true;
    this.failedRequest = null;
    this.delivery = delivery;
    this.burned = delivery.method === "Transcode" && request.subtitle !== null && request.subtitle >= 0 ? request.subtitle : -1;
    this.tracks = result.tracks ?? [];
    this.lastPosition = startTime ?? 0;
    marks.opened = this.now();
    const facts = this.state.facts;
    const fellBack = failures.length > 0 ? [...failures, `改用${attemptLabel(chosen)}`] : [];
    this.update({
      attempt: chosen,
      notes: [...notes, ...retried, ...fellBack],
      output: facts ? summarizeOutput(result, facts) : null,
      fromCache: cached !== null,
      viaDirectLink: linkKey !== "",
    });
    // 实际走的是转封装、计划里后面还有原生（不是杜比视界的 H.264 / HEVC 远程文件）：转封装撑不住时改原生（见 listen 里的 error）
    const v = facts?.video;
    if (result.backend === "remux" && !cached && typeof target === "string" && /^https?:\/\//i.test(target) && v && !v.dv && (v.codec === "h264" || v.codec === "hevc")) {
      const native = attempts.slice(attempts.indexOf(chosen) + 1).find((a) => a.backend === "native");
      if (native) this.remuxFallback = { epoch: mine, attempt: native };
    }

    // 续播位置没交给 open（服务器转码、HLS / DASH 清单、快到片尾）：打开后再跳
    if (startTime === undefined && request.position > 0) {
      try {
        await this.player.seek(request.position);
      } catch {
        /* 跳不过去就从头放，不算失败 */
      }
      if (!this.isCurrent(mine)) return;
    }
    marks.seeked = this.now();
    if (delivery.method !== "Transcode") await this.applyAudio(mine);
    if (!this.isCurrent(mine)) return;
    this.logOutput(attempts, chosen, failures.length, buffering, startTime);

    this.resetReporter();
    this.update({ phase: "ready" });
    // 字幕不挡起播：外挂字幕要整个下载下来，和开播同时进行（字幕晚一点出来，画面先出来）
    const subtitles = this.settleSubtitle(request, mine);
    if (request.autoplay) {
      try {
        // 音频会话配好了再放（页面和画中画共用，见 pages/playbackAudio.ts）
        await this.env.waitForAudio?.();
        if (!this.isCurrent(mine)) return;
        marks.play = this.now();
        await this.player.play();
        void this.readResumeCache();
      } catch (error) {
        if (this.isCurrent(mine)) this.update({ phase: "error", error: describe(error) || "播放失败" });
      }
    }
    await subtitles;
  }

  /**
   * 续播位置交给 open 的 startTime（2026-11-28 新包：打开时就准备到那儿，不用打开后再跳）。服务器转码的、
   * HLS / DASH 清单照旧打开后再跳；离片尾不到 2 秒的不给（文档：已知片长时要短于片长，不然打不开）
   */
  private startTimeFor(request: LoadRequest, delivery: Delivery): number | undefined {
    const p = request.position;
    if (!(p > 0) || !isFinite(p) || delivery.method === "Transcode" || isStreamingManifest(this.state.facts?.container)) return undefined;
    const ticks = this.source?.RunTimeTicks;
    const duration = ticks && ticks > 0 ? ticks / 10_000_000 : 0;
    return duration > 0 && p >= duration - 2 ? undefined : p;
  }

  /** 打开后实际怎么在放，打一行日志（计划的几条路、实际走的、声音输出） */
  private logOutput(attempts: readonly OpenAttempt[], chosen: OpenAttempt, failed: number, buffering: VideoPlaybackBufferingOptions | undefined, startTime: number | undefined): void {
    try {
      const info = this.player.mediaInfo;
      logLine(
        `播放输出 ${JSON.stringify({
          plan: attempts.map((a) => a.backend),
          opened: chosen.backend,
          actual: info.backend ?? null,
          failed,
          audio: this.state.facts?.audio?.codec ?? null,
          outputAudio: info.outputAudioCodec ?? null,
          outputChannels: info.outputAudioChannels ?? null,
          compressedAudio: info.preservesCompressedAudio ?? null,
          dvBitstream: info.preservesDolbyVisionBitstream ?? null,
          dvProfile: info.dolbyVisionProfile ?? null,
          hdrOutput: info.hdrOutput ?? null,
          buffering: buffering ?? null,
          startTime: startTime ?? null,
          resumeCache: this.usedResumeCache,
        })}`,
      );
    } catch {
      /* 控制器已经销毁 */
    }
  }

  /** 续播缓存这次读了多少本机的、多少网络的（开播后、刷新播放信息时读）；读不到就不显示 */
  private async readResumeCache(): Promise<void> {
    if (!this.usedResumeCache || !this.player.getResumeCacheStatus) return;
    const epoch = this.epoch;
    try {
      const status = await this.player.getResumeCacheStatus();
      if (!this.isCurrent(epoch) || !status) return;
      this.update({ resumeCache: { state: status.state, hitBytes: status.hitBytes, networkBytes: status.networkBytes, writeFailed: status.writeFailed } });
      logLine(`续播缓存 ${status.state} · 本机读 ${status.hitBytes} 字节 · 网络读 ${status.networkBytes} 字节${status.writeFailed ? " · 写入失败" : ""}`);
    } catch {
      /* 读不到就不显示 */
    }
  }

  /** 打开后挂上字幕，再给出要提示的话（比如「默认字幕要转码才能显示，先关掉了」） */
  private async settleSubtitle(request: LoadRequest, mine: number): Promise<void> {
    await this.applySubtitle(this.state.subtitleIndex, mine, false);
    if (this.isCurrent(mine) && request.subtitleNote) this.update({ subtitleStatus: request.subtitleNote });
  }

  /** 真正播起来了：这一轮起播的各段用时写进状态（只写一次） */
  private finishMarks(): void {
    const m = this.marks;
    if (!m || m.done || m.play === 0) return;
    m.done = true;
    const now = this.now();
    const info = m.info > 0 ? m.info : m.start;
    this.update({ timing: { info: info - m.start, open: m.opened - info, seek: m.seeked - m.opened, play: now - m.play, total: now - m.start } });
  }

  /** 打开后把音轨对到用户要的那条（播放器默认可能是另一条） */
  private async applyAudio(mine: number): Promise<void> {
    const index = this.state.audioIndex;
    if (index === null || !this.source) return;
    const id = playerTrackId(this.source, "audio", index, this.tracks);
    if (!id) return;
    if (this.tracks.find((t) => t.id === id)?.selected) return;
    try {
      await this.player.selectAudioTrack(id);
    } catch {
      if (this.isCurrent(mine)) this.update({ notes: [...this.state.notes, "没切到选中的音轨，用的是片子默认音轨"] });
    }
  }

  /** 第 index 条字幕怎么显示（内封选轨 / 外挂下载 / 要烧录 / 关） */
  private subtitleActionOf(source: MediaSource, index: number): ReturnType<typeof subtitleAction> {
    return subtitleAction(source, index, {
      itemId: this.opts.itemId,
      tracks: this.tracks,
      transcoding: this.delivery?.method === "Transcode",
      mediaUrl: (url) => this.env.api.mediaUrl(url),
      subtitleUrl: (itemId, msId, i, format) => this.env.api.subtitleUrl(itemId, msId, i, format),
      server: !this.env.serverless,
    });
  }

  /** 显示第 index 条字幕。byUser = 用户点的：要烧录时问要不要转码；自动的（打开时挂默认字幕）就先关掉并提示 */
  private async applySubtitle(index: number, mine: number, byUser: boolean): Promise<void> {
    const source = this.source;
    if (!source) return;
    const action = this.subtitleActionOf(source, index);
    const before = this.state.subtitleIndex;
    // 开播时挂默认字幕和开播同时进行：外挂字幕还在下载时用户又选了别的（或关掉），下载完的这次作废，别把字幕又挂回去
    const seq = ++this.subtitleSeq;
    const live = () => this.isCurrent(mine) && seq === this.subtitleSeq;
    try {
      if (action.kind === "off") {
        this.player.clearSubtitles();
        if (this.delivery?.method !== "Transcode") await this.player.selectSubtitleTrack(null);
        if (!live()) return;
        this.player.subtitlesEnabled = false;
        this.update({ subtitleIndex: -1, subtitleStatus: "" });
      } else if (action.kind === "embedded") {
        this.player.clearSubtitles();
        await this.player.selectSubtitleTrack(action.trackId);
        if (!live()) return;
        this.player.subtitlesEnabled = true;
        this.update({ subtitleIndex: index, subtitleStatus: "" });
      } else if (action.kind === "external") {
        this.update({ subtitleIndex: index, subtitleStatus: "字幕加载中" });
        const text = await this.env.api.fetchText(action.url);
        if (!live()) return;
        await this.player.loadSubtitles(text, action.format);
        if (!live()) return;
        this.player.subtitlesEnabled = true;
        this.update({ subtitleStatus: "" });
      } else if (action.kind === "burnIn") {
        if (this.burned === index) {
          this.update({ subtitleIndex: index, subtitleStatus: "" }); // 已经烧在画面里了
        } else if (byUser) {
          this.consentRequest = { ...this.currentRequest(this.isPlaying()), subtitle: index };
          this.update({ phase: "consent", consent: { kind: "subtitle", title: "这条字幕要服务器烧进画面", reasons: ["图形字幕只能烧进画面才能显示"], losses: lossesOf(this.state.facts) } });
          return;
        } else {
          this.update({ subtitleIndex: -1, subtitleStatus: "这条字幕要转码才能显示，先关掉了" });
        }
      } else {
        this.update({ subtitleStatus: action.reason });
        return;
      }
    } catch (error) {
      if (live()) this.update({ subtitleStatus: `字幕没加载成：${describe(error) || "原因不明"}` });
      return;
    }
    if (this.state.subtitleIndex !== before) {
      // 打开时挂默认字幕和开播是同时的：上报器可能还没报「开始」，也要把新的字幕序号记进去（event 在开始前不发）
      this.reporter?.update({ SubtitleStreamIndex: this.state.subtitleIndex });
      this.reporter?.event("SubtitleTrackChange");
    }
  }

  // ---------- 进度上报 ----------

  /**
   * 打开了新的流：旧的上报报「结束」，新的排在它后面（不等它发完，免得拖慢开播；真正播起来时报「开始」）。
   * 第一个上报器排在上一个播放流程的「结束」后面（下一集时）
   */
  private resetReporter(): void {
    const old = this.reporter;
    this.reporter = null;
    const after = old ? old.stop() : this.opts.reportAfter;
    if (this.disposed) return;
    const source = this.source;
    this.reporter = new ProgressReporter(
      this.env.api,
      this.env.clock,
      {
        ItemId: this.opts.itemId,
        MediaSourceId: source?.Id ?? "",
        PlaySessionId: this.playSessionId || undefined,
        PlayMethod: this.delivery?.method,
        RunTimeTicks: source?.RunTimeTicks,
        AudioStreamIndex: this.state.audioIndex ?? undefined,
        SubtitleStreamIndex: this.state.subtitleIndex,
        LiveStreamId: source?.LiveStreamId,
      },
      () => ({
        position: this.player.position,
        paused: !this.isPlaying(),
        muted: this.player.muted,
        rate: this.player.playbackRate,
        volume: this.player.volume,
      }),
      after,
    );
    if (this.isPlaying()) this.reporter.start(); // 换路时一直在播：马上算开始
  }

  private listen(): void {
    this.offs.push(
      this.player.on("state", (s) => {
        if (this.disposed) return;
        const before = this.lastPlayerState;
        this.lastPlayerState = s.state;
        this.notePosition(s);
        // 出错后接着放还是停着：放起来算要放、暂停算不放；缓冲、跳转时新包能直接问播放器（playbackRequested）
        const requested = this.player.playbackRequested;
        if (s.state === "playing") this.intentPlaying = true;
        else if (s.state === "paused") this.intentPlaying = false;
        else if (typeof requested === "boolean" && (s.state === "buffering" || s.state === "seeking")) this.intentPlaying = requested;
        if (this.stallCounter.onState(s.state, s)) this.update({ stalls: this.stallCounter.stats });
        if (s.state === "playing") {
          this.finishMarks();
          if (!this.outputRefreshed) {
            this.outputRefreshed = true;
            this.refreshOutput();
          }
        }
        const r = this.reporter;
        if (r) {
          if (s.state === "playing") {
            // 放完之后又播起来（从头再看 / 拖回去）：上一个上报器已经报过「结束」，换个新的接着报
            if (r.isStopped) this.resetReporter();
            else if (!r.isStarted) r.start();
            else if (before === "paused") r.event("Unpause");
            if (this.state.phase === "ended") this.update({ phase: "ready" });
          } else if (s.state === "paused" && before === "playing") {
            r.event("Pause");
          }
        }
      }),
      this.player.on("progress", (s) => {
        if (this.disposed) return;
        this.notePosition(s);
        this.stallCounter.onProgress(s);
      }),
      this.player.on("ended", () => {
        if (this.disposed) return;
        this.lastPlayerState = "ended";
        this.update({ phase: "ended" });
        void this.reporter?.stop();
      }),
      this.player.on("error", (e) => {
        if (this.disposed || !this.opened) return;
        const message = e.message || "";
        const budget = isRemuxBudgetError(message);
        // 正在跳转：报的错交给 seek() 按要跳去的位置处理（转封装撑不住的除外，下面改原生）
        const seeking = this.pendingSeek !== null && this.pendingSeek.epoch === this.epoch ? this.pendingSeek : null;
        if (seeking && !budget) return;
        this.intact = false; // 流断了，回不去
        // 出错后播放器的 position 可能归零：用最近一次快照里的
        const position = seeking?.target ?? (this.player.position > 0 ? this.player.position : this.lastPosition);
        const intent = seeking?.autoplay ?? this.intentPlaying;
        const detail = readErrorDetail(e.readError);
        // 转封装撑不住（分片超出它的内存 / 工作额度）：从当前位置改原生，在放 / 暂停照旧
        const fallback = this.remuxFallback;
        if (budget && fallback && this.isCurrent(fallback.epoch) && this.delivery && (e.backend ?? "remux") === "remux") {
          this.remuxFallback = null;
          const mine = ++this.epoch;
          void this.openWith(this.delivery, [fallback.attempt], [...this.state.notes, "转封装撑不住（分片超限），改用原生解码"], { ...this.currentRequest(intent), position }, mine);
          return;
        }
        // 播放中途读断了 / 没回应（播放器自己续不上的）：先从断的地方悄悄重连，同一处反复断才出错（11-19 用户「基本都这样」）。
        // 认错误时带上读取细节里的 HTTP 状态和 FFmpeg 那行：被拒（403）、找不到（404）不重连
        if (mayReconnect(errorSignature(message, e.readError), position, this.reconnectAt)) {
          this.reconnectAt = position;
          this.update({ reconnects: this.state.reconnects + 1, ...(detail ? { lastReadError: detail } : {}) });
          void this.load({ ...this.currentRequest(intent), position });
          return;
        }
        this.update({ phase: "error", error: midPlayErrorText(message, e.readError), ...(detail ? { lastReadError: detail } : {}) });
      }),
    );
  }

  /** 记下快照里的播放位置（出错后用） */
  private notePosition(s: BufferSnapshot): void {
    const p = s.position;
    if (typeof p === "number" && isFinite(p) && p >= 0) this.lastPosition = p;
  }

  private update(patch: Partial<SessionState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener(this.state);
  }
}
