// 全屏播放页（2026-11-18 按用户反馈重做）：VideoPlaybackController + 自己的控制层，流程交给 core/session.ts。
//   - 单击画面只显示 / 收起控制条，不暂停（VideoPlaybackView 自带手势里单击是播放 / 暂停，所以关掉自带手势，自己认）
//   - 双击：左三分之一快退 10 秒、右三分之一快进 10 秒、中间播放 / 暂停；横滑跳进度（正中大字提示，松手才跳）；
//     右半边竖滑调音量、左半边竖滑调亮度（离开播放页还原）；长按 2 倍速（松手还原）
//     手势从 onTouchGesture 的原始触摸认（core/touch.ts，iOS 18+）；iOS 17 只有单击 / 双击（onTapGesture 喂给同一个识别器）
//   - 控制层 / 菜单 / 面板见 PlayerControls.tsx、PlayerPanels.tsx：系统 Menu（iOS 26 是液态玻璃）+ 玻璃按钮和面板
//   - 起播：点播放时就预取播放信息（openPlayer / 换集时），和弹出页面同时进行；字幕不挡起播；各段用时在「播放信息」里
//   - 要转码时停在「先问」卡片上；出错给重试 / 用服务器转码 / 接着看原来的；一集放完给下一集（设置里可以自动放）
// 页面是全屏弹出的，盖住了 Tab 上的轻提示，所以自己登记一个提示宿主、在页面里画（照 JavBus 的 kit/toast.ts 的思路）。
// 画中画只在用户点了才开（原生那条路的画中画在 iOS 27.3 测试版上闪退过，见记忆 scripting-pip-crash-native-decode）；
// 页面关了画面还在浮窗里时，控制器和进度上报都留着，等浮窗关了再收（照 One 的 PlaybackPlayerCard）。
// 设置里选了「官方播放界面」、宿主也有 VideoPlaybackPlayer 时用它，我们只叠先问 / 出错 / 信息 / 提示这几层。

import {
  Button,
  FlowLayout,
  GeometryReader,
  HStack,
  Navigation,
  ProgressView,
  Rectangle,
  Spacer,
  Text,
  VStack,
  VideoPlaybackPlayer,
  VideoPlaybackView,
  ZStack,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "scripting";

import { NO_CAPS } from "../core/capabilities";
import { IntroSkipper, NO_MARKERS, chapterAt, chapterTicks, embyChapters, inCredits, inIntro, playerChapters, type Chapter, type Markers } from "../core/chapters";
import { ControlsVisibility, Transient, clamp, skipIcon, type ControlsState } from "../core/controls";
import { isDirectContainer, isStreamingManifest } from "../core/delivery";
import { ORIGINAL_BITRATE } from "../core/deviceProfile";
import { formatBytes } from "../core/mediainfo";
import { cacheRequestFor, jobStatesKey, type CacheRequest } from "../core/precache";
import { preloadAllowed, preloadDue } from "../core/preload";
import { probeStream, scriptingProbeFetch, type PlayerReadResult, type ProbeReport } from "../core/probe";
import { audioRouteInfo, type AudioRouteInfo } from "../core/audioroute";
import type { PlaybackAudioClaim } from "../core/playbackAudio";
import { aheadOf } from "../core/rebuffer";
import { resumeIdentity } from "../core/resumecache";
import { directLinkKey } from "../core/redirect";
import type { ExternalPlayerId } from "../core/external";
import { posterUrl } from "../core/library";
import { nowPlayingTexts, remoteCommands, remoteSkipSeconds } from "../core/nowplaying";
import { displayTitle, nextEpisodeOf, resumeSeconds, runtimeSeconds } from "../core/resume";
import { SLEEP_OPTIONS, SleepTimer, type SleepChoice } from "../core/sleep";
import { INITIAL_SESSION_STATE, PlaybackSession, firstPlaybackInfoBody, isAccessDenied, type SessionState } from "../core/session";
import { SENPLAYER_UA, cacheFit, sessionPrefsOf, userAgentOf, type TransportPosition } from "../core/settings";
import { DirectApi, extensionOf, resumePosition, type DirectTarget, type ProbeInfo } from "../core/direct";
import { Signal } from "../core/signal";
import { SpeedMeter, speedText, streamBitrate } from "../core/speed";
import { TouchRecognizer, doubleTapZone, inControlZone, swipeLevel, swipeSeekTarget, type TouchIntent, type TouchPoint } from "../core/touch";
import type { BaseItem, ChapterInfo, MediaSource, PlaybackInfoResponse } from "../core/types";
import { openInExternal } from "./externalPlayer";
import { BIF_WIDTH, ThumbStrip } from "./thumbnails";
import { enterLandscape, exitLandscape } from "./orientation";
import { BufferLabel, PlayerControls, SpeedLabel, controlZonesFor, type Badge } from "./PlayerControls";
import { PlayerHud, type HudState } from "./PlayerHud";
import { CacheJobText, CardButton, CenterCard, ChaptersPanel, EndedCard, EpisodesPanel, InfoPanel, Lines, METHOD_NAMES, ProbePanel, SidePanel } from "./PlayerPanels";
import {
  cacheOn,
  directHistory,
  directProven,
  networkKind,
  notifyWatched,
  officialPlayerAvailable,
  playbackAudio,
  playbackAvailable,
  precache,
  readCaps,
  redirects,
  resumeCache,
  runtime,
  setDirectProven,
  showToast,
  touchAvailable,
  useToastListener,
} from "./runtime";
import { DANGER, DOLBY, GlassIcon, INK, glass } from "./theme";

const CLOCK = {
  setTimer: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimer: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const WHITE = "rgba(255,255,255,0.92)";
const DIM = "rgba(255,255,255,0.6)";
const FULL = { maxWidth: "infinity", maxHeight: "infinity" } as const;
const NEXT_COUNTDOWN = 8;
/** 双击快进快退、竖滑松手后，提示框停留多久 */
const HUD_FLASH_MS = 700;

type PanelName = "info" | "probe" | "episodes" | "chapters";
type PlayerMood = "playing" | "paused" | "waiting";
/** 这会儿在片头里 / 片尾里（给「跳过片头」/「下一集」） */
type MarkZone = "intro" | "credits" | null;

const NO_MARKS: { chapters: Chapter[]; markers: Markers } = { chapters: [], markers: NO_MARKERS };

/** 关掉锁屏 / 控制中心的「正在播放」和按键（页面关了；画中画开着的话等浮窗关了） */
function clearNowPlaying(): void {
  if (typeof MediaPlayer === "undefined") return;
  try {
    MediaPlayer.nowPlayingInfo = null;
    MediaPlayer.commandHandler = null;
    MediaPlayer.setAvailableCommands([]);
  } catch {
    /* 不支持就算了 */
  }
}

/** 一次播放的开头：预取的播放信息、点播放的时刻、已经知道的片源（能不等服务器回答时才有） */
interface Start {
  prefetched?: Promise<PlaybackInfoResponse>;
  startedAt: number;
  known?: MediaSource[];
}

/** 正在进行的滑动：跳进度 / 调音量 / 调亮度 */
type Swipe = { kind: "seek"; from: number; duration: number } | { kind: "volume"; from: number } | { kind: "brightness"; from: number };

/** 用播放器自己的读法读一次（不播放）：确认「检查一下」看到的和播放器遇到的是同一回事 */
async function playerRead(url: string): Promise<PlayerReadResult> {
  if (typeof MediaProbe === "undefined") return { ok: false, detail: "这版 Scripting 没有这个功能" };
  const timeout = new Promise<PlayerReadResult>((resolve) => setTimeout(() => resolve({ ok: false, detail: "读了 15 秒没读完" }), 15_000));
  const read = MediaProbe.inspect(url).then(
    (info): PlayerReadResult => {
      const video = info.tracks.find((t) => t.kind === "video");
      const dv = video?.dolbyVision ? ` · 杜比视界 P${video.dolbyVision.profile}` : "";
      return { ok: true, detail: video ? `能读：${video.width ?? "?"}×${video.height ?? "?"} ${video.codec ?? ""}${dv}` : `能读：${info.tracks.length} 条轨道` };
    },
    (error: unknown): PlayerReadResult => ({ ok: false, detail: error instanceof Error ? error.message : String(error) }),
  );
  return Promise.race([read, timeout]);
}

/**
 * 点播放时就把第一次的播放信息请求发出去：和弹出页面 / 建播放器同时进行（请求体和 session 自己发的一样）。
 * 读不到播放能力时不预取：按「什么都不支持」问出来的回答会让后面多问一次转码，不如等播放页拿真控制器读了再问
 */
function prefetch(item: BaseItem): Start {
  const startedAt = Date.now();
  const rt = runtime();
  // 直链也在这时候先解析（和问服务器、弹页面同时进行，不占起播时间，所以记着「不跳」的服务器也去跳一次）。
  // 详情页的条目带着版本：按第一个版本解析；首页、列表里的不带：按「默认版本」（不带版本 Id）解析，开播时只有一个版本才用它
  const ua = userAgentOf(rt.settings.value.playerUA);
  if (ua) {
    try {
      const source = item.MediaSources?.[0];
      const sourceId = source?.Id ?? "";
      void redirects().resolve(directLinkKey(item.Id, sourceId, ua), rt.client.staticStreamUrl(item.Id, sourceId, source?.Container, undefined), { "User-Agent": ua }, { evenIfPlain: true });
    } catch {
      /* 还没登录之类：开播时再说 */
    }
  }
  try {
    const caps = readCaps();
    if (caps === NO_CAPS) return { startedAt };
    const prefetched = rt.client.playbackInfo(item.Id, firstPlaybackInfoBody(rt.client.current?.userId ?? "", caps, sessionPrefsOf(rt.settings.value).maxBitrate));
    prefetched.catch(() => undefined); // 页面没用上（比如开不了播放器）时别报「没处理的失败」；用上时 session 自己处理
    // 这个服务器证明过能直连、片源已经知道（详情页取过的完整条目）、没限码率：不等服务器回答直接开
    const known = item.MediaSources?.length && directProven() && rt.settings.value.maxBitrate === ORIGINAL_BITRATE ? item.MediaSources : undefined;
    return { prefetched, startedAt, ...(known ? { known } : {}) };
  } catch {
    return { startedAt };
  }
}

function volumeIcon(v: number): string {
  if (v <= 0) return "speaker.slash.fill";
  if (v < 0.34) return "speaker.wave.1.fill";
  if (v < 0.67) return "speaker.wave.2.fill";
  return "speaker.wave.3.fill";
}

// ---------- 同一时间只有一个播放页 ----------

/** 正在弹出 / 显示播放页：连点「播放」只开一次 */
let opening = false;
/** 页面关了、画面还在画中画浮窗里放的那一个：再开别的片子前先把它停掉，免得两路声音一起出 */
let floating: { stop: () => void } | null = null;
/** 最近一次「结束」上报：关掉播放页后等它发完（最多 2 秒）再刷新首页 / 详情页的进度；下一次的「开始」也排在它后面 */
let lastStop: Promise<void> = Promise.resolve();
/**
 * 画面的手势面收到过触摸（这次脚本运行里）。收到之前控制条不自动收起：叫回控制条只能靠点画面，
 * onTouchGesture 在整块面上收不收得到触摸没在真机上验证过——万一收不到，控制条收起来就再也叫不出来、关闭键也点不到
 */
let surfaceProven = false;

/** 弹出全屏播放页；关掉之后转回竖屏、等「结束」报完、通知首页 / 详情页刷新进度 */
export async function openPlayer(item: BaseItem, startSeconds: number): Promise<void> {
  await present(item, startSeconds, () => prefetch(item), null);
}

/** 直接播放链接 / 本机文件（不经过媒体库）：从上次看到的地方接着放 */
export async function openDirect(target: DirectTarget): Promise<void> {
  const item: BaseItem = { Id: target.location, Name: target.title, Type: "Video" };
  await present(item, resumePosition(directHistory().find(target.location, target.bookmark)), () => ({ startedAt: Date.now() }), target);
}

async function present(item: BaseItem, startSeconds: number, begin: () => Start, direct: DirectTarget | null): Promise<void> {
  if (opening) return;
  if (!playbackAvailable()) {
    showToast("这版 Scripting 没有新播放器，请更新到最新版");
    return;
  }
  opening = true;
  const start = begin(); // 先发出去，再弹页面
  try {
    if (floating) {
      floating.stop();
      await sleep(300);
    }
    await Navigation.present({ element: <PlayerPage item={item} startSeconds={startSeconds} start={start} direct={direct} />, modalPresentationStyle: "fullScreen" });
  } finally {
    opening = false;
    exitLandscape();
    await sleep(300); // 让页面的清理先跑完（它会报「结束」）
    await Promise.race([lastStop, sleep(2000)]);
    notifyWatched();
  }
}

/**
 * 直接播放的片子先读一下轨道（不播放，一共最多 15 秒）；读不出来（格式认不出等）是 null，照样能放。
 * MediaProbe 带不了请求头：链接按设置的 UA 被 302 到直链的（网盘 / CDN 常见），先带 UA 跳一次、读最终的直链
 * （和播放时解析直链用同一个键，播放流程里不再多跳一次）
 */
async function probeDirect(target: DirectTarget, userAgent: string): Promise<ProbeInfo | null> {
  if (typeof MediaProbe === "undefined") return null;
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000));
  const read = async (): Promise<ProbeInfo | null> => {
    let location = target.location;
    if (target.kind === "url" && userAgent) {
      const link = await redirects()
        .resolve(directLinkKey(target.location, "direct", userAgent), target.location, { "User-Agent": userAgent }, { evenIfPlain: true })
        .catch(() => null);
      if (link) location = link;
    }
    const info = await MediaProbe.inspect(location);
    return { duration: info.duration ?? null, tracks: info.tracks };
  };
  try {
    return await Promise.race([read(), timeout]);
  } catch {
    return null;
  }
}

/** 按哪个码率算（bit/s）：服务器转码的按转码地址里的码率，直连的按片源的总码率；不知道是 0（见 core/speed.ts） */
function bitrateOf(st: SessionState, streamUrl: string | null): number {
  return streamBitrate(st.mediaSource?.Bitrate, st.method === "Transcode" ? streamUrl : null);
}

/** 片子平均每秒要多少（「4.3 MB/s」，播放信息里和网速比）；不知道是空串 */
function needSpeedText(st: SessionState, streamUrl: string | null): string {
  const bits = bitrateOf(st, streamUrl);
  return bits > 0 ? speedText(bits) : "";
}

/** 直接放的链接是 HLS / DASH 清单（.m3u8 / .mpd） */
/** 读出声设备最多等这么久（毫秒），读不到就照设置选 */
const ROUTE_READ_MS = 300;

/** 等音频会话配好最多等这么久（毫秒）：配好之前读到的路由不一定是播放用的 */
const AUDIO_READY_MS = 500;

/** 现在从哪个设备出声（见 core/audioroute.ts）；先等音频会话配好；读不到 / 等太久是 null */
async function readAudioRoute(ready?: Promise<void>): Promise<AudioRouteInfo | null> {
  try {
    if (ready) await Promise.race([ready, new Promise<void>((resolve) => setTimeout(resolve, AUDIO_READY_MS))]);
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), ROUTE_READ_MS));
    const route = await Promise.race([SharedAudioSession.currentRoute, timeout]);
    return route ? audioRouteInfo(route.outputs) : null;
  } catch {
    return null;
  }
}

function isManifestLink(target: DirectTarget): boolean {
  return target.kind === "url" && isStreamingManifest(extensionOf(target.location));
}

function PlayerPage({ item: firstItem, startSeconds, start, direct }: { item: BaseItem; startSeconds: number; start: Start; direct: DirectTarget | null }) {
  const dismiss = Navigation.useDismiss(); // 这页是 Navigation.present 弹出来的，关的就是这一页
  const rt = runtime();
  // 绑定开播时的会话：之后换了媒体库，这一页（包括关掉后还在画中画里放的）的进度、「结束」照样报给原来的服务器
  const client = useMemo(() => rt.client.pin(), []);
  const official = rt.settings.value.playerUI === "official" && officialPlayerAvailable();
  const [player, setPlayer] = useState<VideoPlaybackController | null>(null);
  const [fatal, setFatal] = useState("");
  const [current, setCurrent] = useState<{ item: BaseItem; start: number; first: Start }>({ item: firstItem, start: startSeconds, first: start });
  const [st, setSt] = useState<SessionState>(INITIAL_SESSION_STATE);
  const [mood, setMood] = useState<PlayerMood>("waiting");
  const [ctrl, setCtrl] = useState<ControlsState>({ visible: true, locked: false });
  const [panel, setPanel] = useState<PanelName | null>(null);
  const [fill, setFill] = useState(false);
  const [speed, setSpeed] = useState(rt.settings.value.speed);
  /** 整部剧的剧集（下一集、选集用） */
  const [episodes, setEpisodes] = useState<BaseItem[]>([]);
  const [countdown, setCountdown] = useState(0);
  const [autoCancelled, setAutoCancelled] = useState(false);
  const [pipActive, setPipActive] = useState(false);
  const [hint, setHint] = useState("");
  /** 「检查一下」：running = 正在查；report = 查完的结果 */
  const [probe, setProbe] = useState<{ running: boolean; report: ProbeReport | null }>({ running: false, report: null });
  /** 播放 / 快进快退按钮的位置（设置里和「更多」菜单里都能改） */
  const [transport, setTransport] = useState<TransportPosition>(rt.settings.value.transport);
  /** 本机缓存的下载队列（缓存后播放的进度、下一集预缓存的状态） */
  // 下载各项「是什么状态」变了才重画整页；进度每秒在变，交给显示进度的小组件自己订阅（useCacheJob）
  const [, setJobStates] = useState(jobStatesKey(precache().list));
  const jobStatesRef = useRef(jobStatesKey(precache().list));
  /** 正在「缓存后播放」的那个文件（卡片上显示进度） */
  const [caching, setCaching] = useState<CacheRequest | null>(null);
  /** 下一集预缓存的那个文件（播放信息里显示进度） */
  const [nextCache, setNextCache] = useState<CacheRequest | null>(null);
  const hud = useMemo(() => new Signal<HudState | null>(null), []);
  /** 实时网速（估算，见 core/speed.ts）：只有显示它的小组件跟着重画 */
  const netSpeed = useMemo(() => new Signal<string>(""), []);
  /** 缓冲比播放位置领先几秒（progress 事件的 bufferedUntil - position）；不知道是 null。只有显示它的小组件跟着重画 */
  const bufferAhead = useMemo(() => new Signal<number | null>(null), []);
  /** 章节和片头片尾（片源 / 条目上的，或者播放器从文件里读出来的，见 core/chapters.ts） */
  const [marks, setMarks] = useState(NO_MARKS);
  const marksRef = useRef(marks);
  marksRef.current = marks;
  /** 这会儿在片头里 / 片尾里：只在变了的时候重画（进度事件里比） */
  const [markZone, setMarkZone] = useState<MarkZone>(null);
  const markZoneRef = useRef<MarkZone>(null);
  /** 这一集点了「看片尾」：片尾不再给「下一集」 */
  const [creditsDismissed, setCreditsDismissed] = useState(false);
  const [creditsCountdown, setCreditsCountdown] = useState(0);
  const introSkipper = useRef(new IntroSkipper());
  /** 列表里来的条目不带章节：取过一次完整条目就记住 */
  const fetchedChapters = useRef(new Map<string, ChapterInfo[]>());
  /** 定时关闭（换集时接着算，页面关了就没了） */
  const [sleepChoice, setSleepChoice] = useState<SleepChoice>(0);
  const sleepFire = useRef<(reason: "time" | "episode") => void>(() => undefined);
  const sleepTimer = useMemo(() => new SleepTimer(CLOCK, Date.now, (reason) => sleepFire.current(reason)), []);
  /** 选了「放完这一集」、这一集放完时已经停下了：别再倒数接下一集（离开放完的状态时清掉） */
  const sleptAtEnd = useRef(false);
  /** 定时到点时下一集正在打开：开好了（会自动播）再停一次 */
  const sleepPausePending = useRef(false);
  /** 拖进度时的画面缩略图（每集一个；第一次拖时才下载） */
  const thumbs = useRef<ThumbStrip | null>(null);
  const stRef = useRef(st);
  stRef.current = st;
  const sessionRef = useRef<PlaybackSession | null>(null);
  /** 画中画开着时没法马上收的播放流程（浮窗关了再收） */
  const lingering = useRef<PlaybackSession[]>([]);
  const pipRef = useRef(false);
  const vis = useRef<ControlsVisibility | null>(null);
  const hintRef = useRef<Transient | null>(null);
  const turned = useRef(false);
  const moodRef = useRef<PlayerMood>("waiting");
  /** 这个页面用的音频会话（core/playbackAudio.ts）：控制器建好时拿，控制器释放完再还 */
  const audioClaim = useRef<PlaybackAudioClaim | null>(null);
  /** 每个播放流程占着的续播缓存目录：流程收掉时还（core/resumecache.ts） */
  const resumeReleases = useRef(new Map<PlaybackSession, () => void>());
  const recognizer = useRef<TouchRecognizer | null>(null);
  const intentRef = useRef<(intent: TouchIntent) => void>(() => undefined);
  const surface = useRef({ width: 0, height: 0 });
  const swipe = useRef<Swipe | null>(null);
  const hudTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 长按前的倍速（长按中才有） */
  const rateBefore = useRef<number | null>(null);
  /** 第一次调亮度前的亮度：离开播放页时还原 */
  const brightnessBefore = useRef<number | null>(null);
  const tapSeq = useRef(0);
  /** 正在关（转回竖屏要等一下）：连点关闭只关一次 */
  const closing = useRef(false);
  /** 页面还在（「检查一下」最多查半分钟，查完时页面可能已经关了） */
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  // ---------- 页面里的提示 ----------
  useEffect(() => {
    const transient = new Transient(CLOCK, setHint);
    hintRef.current = transient;
    return () => {
      transient.dispose();
      hintRef.current = null;
    };
  }, []);
  useToastListener((message) => hintRef.current?.show(message));
  useEffect(() => {
    const s = st.subtitleStatus;
    if (s && s !== "字幕加载中") hintRef.current?.show(s, 3000);
  }, [st.subtitleStatus]);
  useEffect(
    () =>
      precache().subscribe((list) => {
        const key = jobStatesKey(list);
        if (key === jobStatesRef.current) return;
        jobStatesRef.current = key;
        setJobStates(key);
      }),
    [],
  );

  // ---------- 手势识别器（整页一个） ----------
  useEffect(() => {
    const r = new TouchRecognizer(CLOCK, (intent) => intentRef.current(intent));
    recognizer.current = r;
    return () => {
      r.dispose();
      recognizer.current = null;
      if (hudTimer.current) clearTimeout(hudTimer.current);
    };
  }, []);

  /** 收掉一个播放流程：报「结束」，还掉它占着的续播缓存目录 */
  const endSession = (s: PlaybackSession): Promise<void> => {
    const release = resumeReleases.current.get(s);
    resumeReleases.current.delete(s);
    return s.dispose().finally(() => release?.());
  };

  /** 收掉等着浮窗关的那些播放流程（报「结束」） */
  const flushLingering = () => {
    const list = lingering.current;
    lingering.current = [];
    if (list.length > 0) lastStop = Promise.all(list.map(endSession)).then(() => undefined);
  };

  /**
   * 播放键的样子、控制条要不要自动收起，跟着播放器的状态走。requested：播放器的 playbackRequested
   * （新包才有：缓冲、跳转时也算在放）；没有就按状态（在放、卡住缓冲算在放）
   */
  const syncMood = (state: string, requested?: boolean) => {
    const next: PlayerMood = state === "playing" ? "playing" : state === "buffering" || state === "loading" ? "waiting" : "paused";
    vis.current?.setPlaying(typeof requested === "boolean" ? requested : state === "playing" || state === "buffering");
    if (moodRef.current !== next) {
      moodRef.current = next;
      setMood(next);
    }
  };
  // 出声设备变了（拔耳机、断开 AirPlay）：正在出多声道 / 7.1.4 的换成按立体声重开（见 session.audioRouteChanged）
  useEffect(() => {
    const onRoute = () => void sessionRef.current?.audioRouteChanged();
    try {
      SharedAudioSession.addRouteChangeListener(onRoute);
    } catch {
      /* 不支持就算了 */
    }
    return () => {
      try {
        SharedAudioSession.removeRouteChangeListener(onRoute);
      } catch {
        /* 同上 */
      }
    };
  }, []);

  // ---------- 控制器：整页一个，页面关了再释放（画中画开着就等它关了再释放） ----------
  useEffect(() => {
    let controller: VideoPlaybackController;
    try {
      controller = new VideoPlaybackController();
    } catch {
      setFatal("这台设备开不了播放器");
      return;
    }
    controller.backgroundAudioEnabled = rt.settings.value.backgroundAudio;
    const visibility = new ControlsVisibility(CLOCK, setCtrl);
    visibility.setAutoHide(surfaceProven || official); // 手势面还没收到过触摸：先别自动收起（见 surfaceProven）
    vis.current = visibility;
    setPlayer(controller);
    try {
      Device.setWakeLockEnabled(true); // 看片别自动锁屏
    } catch {
      /* 不支持就算了 */
    }
    // 音频会话：配好了才开播（播放流程的 waitForAudio 等它），控制器释放完、画中画也关了才停用（core/playbackAudio.ts）
    const audio = playbackAudio().claim();
    audioClaim.current = audio;

    const offs = [
      controller.on("pictureInPicture", (s) => {
        pipRef.current = s.active;
        setPipActive(s.active);
        if (!s.active) flushLingering();
      }),
      controller.on("state", (s) => {
        if (s.state === "seeking") return; // 跳转一下就好，别让播放键闪成转圈
        syncMood(s.state, controller.playbackRequested);
      }),
    ];

    return () => {
      for (const off of offs) off();
      // 锁屏 / 控制中心的「正在播放」和按键跟着页面走：页面关了就清（画中画里接着放的，用浮窗自己的按钮）。
      // 不等浮窗关了再清：按键回调绑着页面里的东西，页面没了就不对了；也免得晚到的清理清掉下一个播放页刚设的（第六次审查）
      clearNowPlaying();
      visibility.dispose();
      vis.current = null;
      try {
        Device.setWakeLockEnabled(false);
        if (brightnessBefore.current !== null) Device.setBrightness(brightnessBefore.current); // 手势调过亮度：还原
      } catch {
        /* 同上 */
      }
      // 收尾：先报「结束」（要读控制器当时的位置），再释放控制器、交还音频（被打断的音乐能接着放）
      const finish = () => {
        floating = null;
        const all = [...lingering.current];
        lingering.current = [];
        const cur = sessionRef.current;
        sessionRef.current = null;
        if (cur && !all.includes(cur)) all.push(cur);
        if (all.length > 0) lastStop = Promise.all(all.map(endSession)).then(() => undefined);
        // 先释放控制器，再看还有没有别的播放页在用音频会话，没有才停用（被打断的音乐能接着放）
        if (audioClaim.current === audio) audioClaim.current = null;
        void audio.close(() => controller.dispose());
      };
      if (pipRef.current) {
        // 页面关了、画面还在浮窗里放：播放流程（进度上报）和控制器都留着，浮窗关了再收
        const cur = sessionRef.current;
        if (cur && !lingering.current.includes(cur)) lingering.current.push(cur);
        sessionRef.current = null;
        floating = {
          stop: () => {
            try {
              controller.stopPictureInPicture();
            } catch {
              finish();
            }
          },
        };
        const stop = controller.on("pictureInPicture", (s) => {
          if (!s.active) {
            stop();
            finish();
            void lastStop.then(() => notifyWatched()); // 在浮窗里接着看完的：首页 / 详情页的进度也刷新（关页时已经刷过一次，那时还没看完）
          }
        });
      } else {
        finish();
      }
    };
  }, []);

  // ---------- 播放流程：每换一集一个新的 PlaybackSession（同一个控制器） ----------
  useEffect(() => {
    if (!player) return;
    // 直接播放的链接 / 文件：接口换成 DirectApi（读轨道拼片源、进度记进本机的播放记录；片长读不出来时用播放器的）。
    // 不带 UA 的：本机文件（不是网络请求）、HLS / DASH 清单（带请求头就只能走原生，杜比视界 HLS 要系统播放器；被拒了卡片上能带上 UA 再试）。
    // 本机文件也不走缓存和直链解析
    const d = direct;
    const settingsPrefs = sessionPrefsOf(rt.settings.value);
    const prefs = d && (d.kind === "file" || isManifestLink(d)) ? { ...settingsPrefs, userAgent: "" } : settingsPrefs;
    // 续播缓存按谁的片源分目录：媒体库 = 服务器 + 用户；直接放的链接 = 链接本身（目录名是哈希，不带地址）；本机文件不用
    const account = client.current;
    const owner = d ? (d.kind === "url" ? ["url", d.location] : null) : account ? ["emby", account.server, account.serverId, account.userId] : null;
    const itemId = current.item.Id;
    const releases: Array<() => void> = [];
    /** 这个播放流程收掉了（之后才建好的续播缓存目录马上还） */
    let ended = false;
    const session = new PlaybackSession(
      player,
      {
        api: d
          ? new DirectApi(
              d,
              () => probeDirect(d, prefs.userAgent ?? ""),
              (position, duration) => directHistory().touch(d, position, duration ?? (player.duration && player.duration > 0 ? player.duration : null)),
            )
          : client,
        userId: d ? "" : (client.current?.userId ?? ""),
        caps: readCaps(player),
        prefs,
        clock: CLOCK,
        now: Date.now,
        ...(d ? { serverless: true } : {}),
        // 本机缓存里有（预缓存 / 缓存后播放下好的）就放本机的
        ...(cacheOn() && d?.kind !== "file" ? { cache: { lookup: (r: CacheRequest) => precache().lookup(r) } } : {}),
        // 服务器（或粘贴的链接）把播放请求 302 到直链的：先跳一次，把直链交给播放器
        ...(d?.kind === "file" ? {} : { redirects: redirects() }),
        // 出声设备只有两个声道（本机扬声器、有线耳机……）：原生解码按立体声出（先等音频会话配好再读）
        audioRoute: () => readAudioRoute(audioClaim.current?.ready),
        // 音频会话配好了再开播
        waitForAudio: () => audioClaim.current?.ready ?? Promise.resolve(),
        // 续播缓存：磁盘缓存开着、这版 Scripting 有（getResumeCacheStatus）才用
        ...(owner && rt.settings.value.cacheEnabled && typeof player.getResumeCacheStatus === "function"
          ? {
              resumeCache: {
                prepare: async (sourceId: string) => {
                  const got = await resumeCache().prepare(resumeIdentity(owner, itemId, sourceId));
                  if (!got) return null;
                  if (ended) {
                    got.release();
                    return null;
                  }
                  releases.push(got.release);
                  return got.options;
                },
              },
            }
          : {}),
      },
      {
        itemId: current.item.Id,
        startSeconds: current.start,
        autoplay: true,
        prefetched: current.first.prefetched,
        startedAt: current.first.startedAt,
        reportAfter: lastStop,
        ...(current.first.known ? { known: current.first.known } : {}),
      },
    );
    sessionRef.current = session;
    resumeReleases.current.set(session, () => {
      ended = true;
      for (const release of releases.splice(0)) release();
    });
    setSt(session.state);
    const off = session.subscribe(setSt);
    setAutoCancelled(false);
    let alive = true;
    // 剧集列表（下一集、选集）等起播之后再取，别和起播抢网络；起播卡住了 3 秒后也取
    let fetched = false;
    const it = current.item;
    const fetchEpisodes = () => {
      if (fetched || !alive || it.Type !== "Episode" || !it.SeriesId) return;
      fetched = true;
      void client
        .episodes(it.SeriesId)
        .then((list) => {
          if (alive) setEpisodes(list);
        })
        .catch(() => undefined);
    };
    void session.start().finally(fetchEpisodes);
    const fallback = setTimeout(fetchEpisodes, 3000);
    return () => {
      alive = false;
      clearTimeout(fallback);
      off();
      if (sessionRef.current === session) sessionRef.current = null;
      // 画中画开着（页面关了还在浮窗里放）：先不收，浮窗关了再报「结束」
      if (pipRef.current) {
        if (!lingering.current.includes(session)) lingering.current.push(session);
      } else {
        lastStop = endSession(session);
      }
    };
  }, [player, current]);

  // 实时网速：从 progress 事件的「缓冲到第几秒」推算（播放器不给下载字节数）；跳转、换片源时重新算；本机文件、本机缓存不显示
  useEffect(() => {
    if (!player || direct?.kind === "file") return;
    const meter = new SpeedMeter();
    const bitrate = () => bitrateOf(stRef.current, sessionRef.current?.lastStreamUrl ?? null);
    const restart = () => {
      meter.reset();
      netSpeed.set("");
      bufferAhead.set(null);
    };
    const offs = [
      player.on("progress", (snap) => {
        const local = snap.cached === true || stRef.current.fromCache;
        netSpeed.set(speedText(meter.push(Date.now(), snap.bufferedUntil, bitrate(), { duration: snap.duration, seeking: snap.state === "seeking", local })));
        const ahead = local || snap.state === "seeking" ? null : aheadOf(snap);
        bufferAhead.set(ahead === null ? null : Math.round(ahead * 10) / 10); // 到 0.1 秒：显示只到这么细，少重画几次
      }),
      player.on("state", (snap) => void (snap.state === "seeking" && restart())),
      player.on("seeked", restart),
      player.on("ready", restart),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [player]);

  // ---------- 章节、片头片尾、缩略图（每集一套） ----------

  // 换了一集：章节、片头片尾、自动跳片头、「看片尾」、定时的「放完这一集」记号、缩略图都从头来
  useEffect(() => {
    setMarks(NO_MARKS);
    markZoneRef.current = null;
    setMarkZone(null);
    setCreditsDismissed(false);
    introSkipper.current.reset();
    sleptAtEnd.current = false;
    let strip: ThumbStrip | null = null;
    if (!direct) {
      try {
        strip = new ThumbStrip(client.bifUrl(current.item.Id, BIF_WIDTH), userAgentOf(rt.settings.value.playerUA));
      } catch {
        strip = null; // 会话没了（退出登录之类）：不要缩略图
      }
    }
    thumbs.current = strip;
    return () => {
      strip?.dispose();
      if (thumbs.current === strip) thumbs.current = null;
    };
  }, [current]);

  // 章节和片头片尾：片源上有用片源的（各版本可能不同），没有用条目的；条目是列表里来的（没带章节）就取一次完整的。
  // Emby 没有章节（片头片尾标记照用）、或者直接放的链接 / 文件：章节用播放器从文件里读出来的
  const readyNow = st.phase === "ready";
  useEffect(() => {
    // 看播放流程自己的状态：换集的那一次重画里 st 还是上一集的（新的播放流程的状态下一次才到），
    // 按 st 会把上一集的片头片尾套到这一集上、开着自动跳过就跳错地方（第六次审查）
    const live = sessionRef.current?.state;
    if (!live || live.phase !== "ready" || !player) return;
    const fromFile = (): Chapter[] => {
      try {
        return playerChapters(player.mediaInfo.chapters);
      } catch {
        return [];
      }
    };
    if (direct) {
      setMarks({ chapters: fromFile(), markers: NO_MARKERS });
      return;
    }
    const apply = (list: ChapterInfo[] | undefined) => {
      const fromEmby = embyChapters(list);
      setMarks(fromEmby.chapters.length > 0 ? fromEmby : { chapters: fromFile(), markers: fromEmby.markers });
    };
    const fromSource = live.mediaSource?.Chapters;
    const known = fromSource && fromSource.length > 0 ? fromSource : (current.item.Chapters ?? fetchedChapters.current.get(current.item.Id));
    if (known) {
      apply(known);
      return;
    }
    let alive = true;
    const id = current.item.Id;
    void client
      .item(id)
      .then((full) => {
        fetchedChapters.current.set(id, full.Chapters ?? []);
        if (alive) apply(full.Chapters);
      })
      .catch(() => {
        if (alive) apply(undefined);
      });
    return () => {
      alive = false;
    };
  }, [readyNow, st.mediaSource?.Id, current, player]);

  // 放到片头 / 片尾时给按钮（只在进出的时候重画）；设置里开了自动跳过片头的，放进片头就跳（一次打开跳一次）
  useEffect(() => {
    if (!player) return;
    const check = (snap: { position: number; duration: number | null; state: string }, auto: boolean) => {
      const m = marksRef.current.markers;
      const zone: MarkZone = inIntro(m, snap.position) ? "intro" : inCredits(m, snap.position, snap.duration ?? 0) ? "credits" : null;
      if (zone !== markZoneRef.current) {
        markZoneRef.current = zone;
        setMarkZone(zone);
      }
      if (!auto) return;
      const target = introSkipper.current.check(m, snap.position, snap.state === "playing", rt.settings.value.autoSkipIntro);
      if (target !== null) {
        seekTo(player, target);
        hintRef.current?.show("已跳过片头");
      }
    };
    const offs = [player.on("progress", (s) => check(s, true)), player.on("seeked", (s) => check(s, false))];
    return () => {
      for (const off of offs) off();
    };
  }, [player]);

  // 第一次拖进度（拖进度条、横滑）时才下缩略图：不跟正在放的片子抢网速
  useEffect(() => hud.subscribe((s) => void (s?.kind === "seek" && thumbs.current?.load())), [hud]);

  // 定时关闭：到点了暂停；页面关了撤掉。
  // 到点时正赶上换集（第六次审查）：放完卡片在倒数就停掉倒数；下一集正在打开（开了会自动播）就等它开好再停
  sleepFire.current = (reason) => {
    setSleepChoice(0);
    setCountdown(0);
    setAutoCancelled(true);
    if (reason === "episode") {
      hintRef.current?.show("定时关闭：这一集放完了", 4000);
      return;
    }
    const phase = sessionRef.current?.state.phase;
    if (phase === "loading" || phase === "opening") sleepPausePending.current = true;
    try {
      player?.pause();
    } catch {
      /* 控制器已经销毁 */
    }
    hintRef.current?.show("定时关闭：已经暂停", 4000);
  };
  useEffect(() => () => sleepTimer.dispose(), []);
  useEffect(() => {
    if (st.phase !== "ready" || !sleepPausePending.current) return;
    sleepPausePending.current = false;
    try {
      player?.pause(); // 打开后自动播起来了：按定时停下
    } catch {
      /* 控制器已经销毁 */
    }
  }, [st.phase]);
  // 定时中：菜单上「还剩几分钟」半分钟对一次（不然整页没重画时一直是很久以前的数）
  const [, setSleepTick] = useState(0);
  useEffect(() => {
    if (typeof sleepChoice !== "number" || sleepChoice <= 0) return;
    const timer = setInterval(() => setSleepTick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, [sleepChoice]);

  // 横向画面转横屏（只转一次）；就绪后用上默认倍速
  useEffect(() => {
    const v = st.facts?.video;
    if (!turned.current && v && v.width > v.height) {
      turned.current = true;
      enterLandscape();
    }
  }, [st.facts]);
  useEffect(() => {
    if (st.phase === "ready" && player) {
      try {
        player.playbackRate = speed;
      } catch {
        /* 控制器已经销毁 */
      }
    }
  }, [st.phase]);

  const it = current.item;
  const next = useMemo(() => nextEpisodeOf(episodes, it.Id), [episodes, it.Id]);
  const seasonEpisodes = useMemo(() => (it.SeasonId ? episodes.filter((e) => e.SeasonId === it.SeasonId) : episodes), [episodes, it.SeasonId]);

  // 预加载下一集：这一集至少播了一分钟、并且放到设置的进度（默认 50%）时，后台把下一集整集下到本机。
  //   - 只在会直连的时候：这一集是转码放的、或者设了码率上限（下一集多半也转码），下了原文件也用不上
  //   - Wi-Fi / 流量分开设（个人热点、低数据模式算流量）；磁盘缓存关了不下
  //   - 同一个下一集只发起一次；放完（ended）、换路重开都不清掉记着的那一个——换到它时还没下完要能停掉它
  //   - 进度从控制器的 progress 事件看（不让整页跟着进度重画），到点了就退订
  const precacheStarted = useRef("");
  useEffect(() => {
    if (precacheStarted.current !== (next?.Id ?? "")) setNextCache(null);
  }, [next?.Id]);
  const directNow = st.phase === "ready" && st.method !== "" && st.method !== "Transcode";
  useEffect(() => {
    const prefs = rt.settings.value;
    if (!player || !next || !directNow || precacheStarted.current === next.Id || !cacheOn() || (!prefs.preloadWifi && !prefs.preloadCellular) || prefs.maxBitrate !== ORIGINAL_BITRATE) return;
    let alive = true;
    let checking = false;
    const readyAt = Date.now();
    const start = async () => {
      if (!preloadAllowed(await networkKind(), rt.settings.value) || !alive) return false;
      const full = await client.item(next.Id);
      // 和播放时选版本一样：第一个本机能直接放的
      const source = (full.MediaSources ?? []).find((s) => isDirectContainer(s.Container));
      if (!alive || !source) return true;
      const auth = session()?.sendsAuthHeaders ? client.streamHeaders() : undefined;
      const request = cacheRequestFor(source, (id, container) => client.staticStreamUrl(next.Id, id, container, undefined), userAgentOf(rt.settings.value.playerUA), auth);
      if (!request) return true;
      precacheStarted.current = next.Id;
      setNextCache(request);
      if (precache().jobOf(request)?.state !== "ready") precache().request(request, { title: displayTitle(next), total: source.Size ?? 0 });
      return true;
    };
    const off = player.on("progress", (snap) => {
      if (checking || !alive || !preloadDue(Date.now() - readyAt, snap.position, snap.duration, rt.settings.value.preloadAt)) return;
      checking = true;
      // 到点了：这种网络下不让预加载（比如在用流量）就过一会儿再看（可能换回 Wi-Fi 了）；取不到下一集的信息也一样
      void start()
        .then((done) => {
          if (done) off();
          else setTimeout(() => (checking = false), 60_000);
        })
        .catch(() => setTimeout(() => (checking = false), 60_000));
    });
    return () => {
      alive = false;
      off();
    };
  }, [player, next?.Id, directNow]);

  // 记住这个服务器能不能直连：直接播放成功过 → 之后从详情页点播放不等服务器回答；不等回答却没打开 → 忘掉，下次照常问；
  // 服务器后来说要卡码率（没等它等于绕过了它）→ 这台服务器以后都先问
  useEffect(() => {
    if (direct) return; // 直接放的链接 / 文件不是哪台服务器的
    if (st.serverBitrateLimit) setDirectProven("never");
    else if (st.phase === "ready" && (st.method === "DirectPlay" || st.method === "DirectStream") && !st.fromCache) setDirectProven("ok");
    else if (st.phase === "consent" && st.skippedAsk) setDirectProven("unknown");
  }, [st.phase, st.method, st.serverBitrateLimit]);

  // ---------- 动作 ----------

  const session = () => sessionRef.current;
  const touch = () => vis.current?.show();

  /** 关掉播放页：横着的话先转回竖屏再关，免得底下的页面先横着露一下（连点只关一次，别关到下一层） */
  const close = () => {
    if (closing.current) return;
    closing.current = true;
    if (turned.current) {
      exitLandscape();
      setTimeout(() => dismiss(), 350);
    } else {
      dismiss();
    }
  };

  const openPanel = (name: PanelName) => {
    setPanel(name);
    vis.current?.setMenuOpen(true);
    if (name === "info") session()?.refreshOutput();
  };

  const closePanel = () => {
    setPanel(null);
    vis.current?.setMenuOpen(false);
  };

  /** 换到另一集（下一集、选集）：旧的先停声、报「结束」，新的一集马上预取播放信息 */
  const playEpisode = (episode: BaseItem) => {
    setCountdown(0);
    closePanel();
    try {
      if (pipRef.current) player?.stopPictureInPicture();
      player?.pause(); // 新的一集打开前，旧的别接着出声
    } catch {
      /* 控制器已经销毁 */
    }
    const cur = sessionRef.current;
    if (cur) lastStop = endSession(cur); // 这一集先报「结束」
    // 下一集的预缓存还没下完就要放它了：停掉，别和在线播放抢网速（下好了的话播放时会直接用本机的）
    if (nextCache && precache().jobOf(nextCache)?.state !== "ready") precache().cancel(nextCache);
    setCurrent({ item: episode, start: resumeSeconds(episode), first: prefetch(episode) });
  };
  /** 放下一集。forId：倒数开始时放的那一集——倒数到点时已经换了集（手点过下一集），就不再换（第六次审查） */
  const playNext = (forId?: string) => {
    if (forId !== undefined && forId !== it.Id) return;
    if (next) playEpisode(next);
  };
  const playNextRef = useRef(playNext);
  playNextRef.current = playNext; // 倒数用的定时器里要拿到最新的（闭包里的 next 是旧的）

  // 放完：有下一集就倒数 8 秒自动放（设置里关了、点了「不自动播」、或者开着画中画，就只给按钮）。
  // 定时关闭选了「放完这一集」：到点了，停在这里不接下一集（从头再看、离开放完的状态后照常）
  useEffect(() => {
    if (st.phase !== "ended") sleptAtEnd.current = false;
    if (st.phase === "ended" && (sleptAtEnd.current || sleepTimer.episodeEnded())) {
      sleptAtEnd.current = true;
      setCountdown(0);
      return;
    }
    if (st.phase !== "ended" || !next || !rt.settings.value.autoNext || autoCancelled || pipActive) {
      setCountdown(0);
      return;
    }
    const forId = it.Id;
    let n = NEXT_COUNTDOWN;
    setCountdown(n);
    const timer = setInterval(() => {
      n -= 1;
      if (n > 0) {
        setCountdown(n);
        return;
      }
      clearInterval(timer);
      playNextRef.current(forId);
    }, 1000);
    return () => clearInterval(timer);
  }, [st.phase, next, autoCancelled, pipActive, it.Id]);

  /**
   * 片尾点「下一集」（或者倒数到了）：接着放下一集，这一集算看完。片尾长的，服务器按进度（默认放到 90% 才算看完）会当成没看完，
   * 所以离开时还不到 90% 的，等这一集的「结束」报完再标一次看过（标看过会清掉续播位置；过了 90% 的服务器自己会标，不重复标）。
   * forId：同 playNext
   */
  const nextFromCredits = (forId?: string) => {
    if (!next || (forId !== undefined && forId !== it.Id)) return;
    const doneId = it.Id;
    let ratio = 0;
    try {
      const d = player?.duration ?? 0;
      ratio = d > 0 ? (player?.position ?? 0) / d : 0;
    } catch {
      ratio = 0;
    }
    playEpisode(next);
    if (!direct && ratio < 0.9) void lastStop.then(() => client.setPlayed(doneId, true)).catch(() => undefined);
  };
  const nextFromCreditsRef = useRef(nextFromCredits);
  nextFromCreditsRef.current = nextFromCredits;

  // 剧集放到片尾：给「下一集」；开着自动下一集就倒数 8 秒。看得见按钮才数（锁住、开着右侧面板时不画按钮，也不数），
  // 放着的时候才数；点了「看片尾」、画中画里、定时选了「放完这一集」不数
  const creditsShown = markZone === "credits" && next !== null && !creditsDismissed && st.phase === "ready" && !ctrl.locked && panel === null;
  useEffect(() => {
    if (!creditsShown || !rt.settings.value.autoNext || pipActive || sleepChoice === "episode" || mood !== "playing") {
      setCreditsCountdown(0);
      return;
    }
    const forId = it.Id;
    let n = NEXT_COUNTDOWN;
    setCreditsCountdown(n);
    const timer = setInterval(() => {
      n -= 1;
      if (n > 0) {
        setCreditsCountdown(n);
        return;
      }
      clearInterval(timer);
      nextFromCreditsRef.current(forId);
    }, 1000);
    return () => clearInterval(timer);
  }, [creditsShown, pipActive, sleepChoice, mood, it.Id]);

  /** 播放 / 暂停：要在放（新包的 playbackRequested：缓冲、跳转时也算）就暂停——卡住转圈时也按得停 */
  const togglePlay = () => {
    if (!player) return;
    try {
      const requested = player.playbackRequested;
      if (typeof requested === "boolean" ? requested : moodRef.current === "playing") player.pause();
      // 音频会话还没配好（刚打开就点了）：等配好再放
      else void Promise.resolve(audioClaim.current?.ready).then(() => player.play()).catch(() => undefined);
    } catch {
      /* 控制器已经销毁 */
    }
  };

  /**
   * 用户跳转：交给播放流程（跳坏了它会从要跳去的地方重开，见 session.seek），跳不过去提示一句。
   * 自己拖回片头里看的：这次打开不再自动跳过片头
   */
  const seekTo = (p: VideoPlaybackController, seconds: number) => {
    if (inIntro(marksRef.current.markers, seconds)) introSkipper.current.skipped();
    const s = sessionRef.current;
    if (!s) {
      void p.seek(seconds).catch(() => undefined);
      return;
    }
    void s.seek(seconds).then((notice) => {
      if (notice && sessionRef.current === s) hintRef.current?.show(notice);
    });
  };

  /** 提示框亮一下就收（双击快进快退、竖滑松手后） */
  const flashHud = (state: HudState | null, ms = HUD_FLASH_MS) => {
    if (hudTimer.current) clearTimeout(hudTimer.current);
    hudTimer.current = null;
    if (state) hud.set(state);
    hudTimer.current = setTimeout(() => {
      hudTimer.current = null;
      hud.set(null);
    }, ms);
  };

  /** 提示框一直亮着（滑动 / 长按中），直到松手 */
  const holdHud = (state: HudState) => {
    if (hudTimer.current) clearTimeout(hudTimer.current);
    hudTimer.current = null;
    hud.set(state);
  };

  const skip = (seconds: number) => {
    if (!player) return;
    try {
      const duration = player.duration ?? 0;
      const to = duration > 0 ? clamp(player.position + seconds, 0, duration) : Math.max(0, player.position + seconds);
      seekTo(player, to);
      flashHud({ kind: "text", icon: skipIcon(Math.abs(seconds), seconds > 0), text: `${seconds < 0 ? "-" : "+"}${Math.abs(seconds)} 秒` });
    } catch {
      /* 控制器已经销毁 */
    }
  };

  const startPip = async () => {
    touch();
    if (!player) return;
    try {
      const s = player.getPictureInPictureState();
      if (!s.supported) {
        showToast("这台设备不支持画中画");
        return;
      }
      if (!s.possible) {
        showToast("先播放起来再开画中画");
        return;
      }
      await player.startPictureInPicture();
    } catch {
      showToast("画中画没开成");
    }
  };

  /**
   * 缓存后播放：整个片源下到本机，下好了重新开（开的时候本机有就放本机的）。
   * 在线打不开（转封装「Input/output error」这类读不下去的）、或者网速跟不上时用；下载中卡片上显示进度，可以取消
   */
  const cacheThenPlay = async () => {
    const s = session();
    const request = s?.cacheRequest;
    if (!s || !request || !cacheOn()) {
      showToast("这个片源不能缓存到本机");
      return;
    }
    // 在用流量：整集下载可能好几 GB，先问一句
    if ((await networkKind()) === "cellular") {
      const size = s.sourceSize > 0 ? formatBytes(s.sourceSize) : "整个文件";
      const ok = await Dialog.confirm({ title: "正在用流量", message: `要下载 ${size}\n确定用流量缓存吗`, confirmLabel: "下载", cancelLabel: "不了" });
      if (!ok || !mounted.current) return;
    }
    closePanel();
    // 先停下正在放的（从「检查一下」点进来时片子可能还在放）和下一集的预缓存：网速都让给这次下载
    try {
      player?.pause();
    } catch {
      /* 控制器已经销毁 */
    }
    if (nextCache && precache().jobOf(nextCache)?.state !== "ready") precache().cancel(nextCache);
    precache().request(request, { title: displayTitle(current.item), total: s.sourceSize });
    setCaching(request);
    const ok = await precache().wait(request);
    if (!mounted.current) return;
    setCaching(null);
    if (ok) void sessionRef.current?.retry();
    else {
      const job = precache().jobOf(request);
      if (job?.state === "failed") showToast(`没缓存成：${job.error}`);
    }
  };

  /**
   * 「先缓存再播放」给不给：直连的片源、这版 Scripting 有缓存、本机还没有（放的不是缓存）时才给。
   * 本机缓存的文件刚打开失败（这次或上次运行下好的）：再缓存一遍也一样，不给；本机文件本来就在手机上（缓存也只收 http 地址）：不给；
   * 文件比缓存能放的单个文件还大：不给按钮（点了只会说超过上限），卡片上说一句为什么、调到哪一档能放下（2026-11-19 真机：30.9 GB 的原盘）。
   * 卡片上的按钮、「检查一下」的按钮和结论都按它
   */
  const cacheOffer = () => {
    const cacheReq = session()?.cacheRequest ?? null;
    const cacheable = direct?.kind !== "file" && cacheOn() && cacheReq !== null && st.method !== "Transcode" && !st.fromCache && !st.triedCache && precache().jobOf(cacheReq)?.state !== "ready";
    const sourceSize = session()?.sourceSize ?? 0;
    const fit = cacheFit(sourceSize, rt.settings.value.cacheLimitMB);
    return { canCache: cacheable && fit.fits, cacheNote: cacheable && !fit.fits ? fit.note : "", sourceSize };
  };

  /** 「检查一下」：查交给播放器的那个地址是谁拒的、读不读得下去（结果在右侧面板里） */
  const runProbe = async () => {
    const url = session()?.lastStreamUrl ?? "";
    if (!url) {
      showToast("还没有可以检查的播放地址");
      return;
    }
    openPanel("probe");
    if (probe.running) return;
    // 先暂停：播放器边放边读会和测网速抢带宽，测出来偏低（2026-11-20 真机：边放边卡时从播放信息点的「检查播放地址」）
    try {
      player?.pause();
    } catch {
      /* 控制器已经销毁 */
    }
    setProbe({ running: true, report: null });
    const ua = session()?.currentUserAgent ?? "";
    try {
      const report = await probeStream(url, client.streamHeaders(), scriptingProbeFetch(), {
        playerRead: () => playerRead(url),
        uaCheck: { alternative: SENPLAYER_UA, alternativeName: "SenPlayer", inUse: ua === SENPLAYER_UA },
        readCheck: { headers: ua ? { "User-Agent": ua } : {}, bitrate: st.mediaSource?.Bitrate ?? 0, cacheable: cacheOffer().canCache },
        baseHeaders: ua ? { "User-Agent": ua } : {}, // 所有请求都带设置的 UA
      });
      if (mounted.current) setProbe({ running: false, report });
    } catch (error) {
      if (mounted.current) setProbe({ running: false, report: { lines: [], cause: "unknown", verdict: [`没查成：${error instanceof Error ? error.message : String(error)}`] } });
    }
  };

  const pickSpeed = (rate: number) => {
    setSpeed(rate);
    rt.settings.update({ speed: rate });
    try {
      if (player) player.playbackRate = rate;
    } catch {
      /* 控制器已经销毁 */
    }
  };

  const toggleLock = () => {
    closePanel();
    vis.current?.setLocked(!ctrl.locked);
  };

  /** 换播放按钮的位置：马上生效，记进设置 */
  const pickTransport = (position: TransportPosition) => {
    setTransport(position);
    rt.settings.update({ transport: position });
  };

  /** 定时关闭：选一个（0 = 不定时），提示一句 */
  const pickSleep = (choice: SleepChoice) => {
    sleepTimer.set(choice);
    setSleepChoice(choice);
    const label = SLEEP_OPTIONS.find((o) => o.value === choice)?.label ?? "";
    hintRef.current?.show(choice === 0 ? "不定时关闭了" : choice === "episode" ? "放完这一集就停" : `${label}后暂停`);
  };

  /** 交给别的播放器（本机文件给不了）：打开了就把这边停下 */
  const openExternal = async (id: ExternalPlayerId) => {
    const s = session();
    if (!s || direct?.kind === "file") return;
    const ok = await openInExternal(id, s.externalUrl, { title: displayTitle(it), subtitle: id === "senplayer" ? s.externalSubtitleUrl : "" });
    if (!ok) return;
    try {
      player?.pause();
    } catch {
      /* 控制器已经销毁 */
    }
  };

  /** 点了「跳过片头」：跳到片头结束，这次打开不再自动跳 */
  const skipIntro = () => {
    const intro = marksRef.current.markers.intro;
    if (!player || !intro) return;
    introSkipper.current.skipped();
    seekTo(player, intro.end);
  };

  // ---------- 锁屏 / 控制中心「正在播放」（MediaPlayer；写法照网易云音乐脚本，见 core/nowplaying.ts） ----------

  /** 远程按键要调的（每次渲染换成最新的；按键回调里通过 ref 拿） */
  const remote = useRef({ play: () => {}, pause: () => {}, toggle: () => {}, skip: (_seconds: number) => {}, seek: (_seconds: number) => {}, next: () => {} });
  remote.current = {
    play: () => {
      void player?.play().catch(() => undefined);
    },
    pause: () => {
      player?.pause();
    },
    toggle: togglePlay,
    skip,
    seek: (seconds) => {
      if (player) seekTo(player, seconds);
    },
    next: () => playNext(),
  };
  useEffect(() => {
    if (!player || typeof MediaPlayer === "undefined") return;
    // dts 的 commandHandler 联合类型漏了 changePlaybackPosition（网易云脚本里同样转了一下）
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 事件的类型随按键变（同网易云脚本的写法）
    MediaPlayer.commandHandler = ((command: string, event: any) => {
      const r = remote.current;
      const step = rt.settings.value.skipSeconds;
      try {
        switch (command) {
          case "play":
            r.play();
            break;
          case "pause":
            r.pause();
            break;
          case "togglePausePlay":
            r.toggle();
            break;
          case "skipForward":
            r.skip(remoteSkipSeconds(event?.interval, step));
            break;
          case "skipBackward":
            r.skip(-remoteSkipSeconds(event?.interval, step));
            break;
          case "changePlaybackPosition":
            if (typeof event?.positionTime === "number") r.seek(event.positionTime);
            break;
          case "nextTrack":
            r.next();
            break;
        }
      } catch {
        /* 控制器已经销毁 */
      }
    }) as typeof MediaPlayer.commandHandler;
    // 清掉在控制器那个 effect 的收尾里（页面关了就清，画中画开着也一样）
  }, [player]);
  useEffect(() => {
    if (!player || typeof MediaPlayer === "undefined") return;
    try {
      MediaPlayer.setAvailableCommands(remoteCommands(next !== null));
    } catch {
      /* 不支持就算了 */
    }
  }, [player, next !== null]);
  // 片名、海报、进度：换集、状态变了、跳转后更新，放着的时候每 15 秒对一次（中间系统按倍速自己往前走）
  useEffect(() => {
    if (!player || typeof MediaPlayer === "undefined") return;
    const item = current.item;
    let artwork: UIImage | null = null;
    let alive = true;
    let lastAt = 0;
    const update = () => {
      lastAt = Date.now();
      try {
        const t = nowPlayingTexts(item);
        const playing = player.state === "playing";
        MediaPlayer.nowPlayingInfo = {
          title: t.title,
          ...(t.artist ? { artist: t.artist } : {}),
          ...(artwork ? { artwork } : {}),
          mediaType: MediaType.video,
          playbackRate: playing ? player.playbackRate : 0,
          elapsedPlaybackTime: player.position,
          playbackDuration: player.duration ?? 0,
        };
        // 卡住缓冲时也算在放（新包的 playbackRequested），锁屏上别变成暂停
        MediaPlayer.playbackState = playing || player.playbackRequested === true ? MediaPlayerPlaybackState.playing : MediaPlayerPlaybackState.paused;
      } catch {
        /* 控制器已经销毁 */
      }
    };
    update();
    const url = direct ? "" : posterUrl(item, (id, type, o) => client.imageUrl(id, type, o), 600);
    if (url) {
      void UIImage.fromURL(url)
        .then((image) => {
          if (!alive || !image) return;
          artwork = image;
          update();
        })
        .catch(() => undefined);
    }
    const offs = [
      player.on("state", (s) => void (s.state !== "seeking" && update())),
      player.on("seeked", update),
      player.on("progress", () => void (Date.now() - lastAt >= 15_000 && update())),
    ];
    return () => {
      alive = false;
      for (const off of offs) off();
    };
  }, [player, current]);

  // ---------- 画面上的手势（每次渲染换成最新的，识别器通过 intentRef 调） ----------
  const card = st.phase === "consent" || st.phase === "error" || st.phase === "ended";
  const shown = ctrl.visible && !ctrl.locked && !card;

  /** 滑动收尾：跳进度（被打断 / 卡片出来了就不跳）或收起音量 / 亮度提示 */
  const endSwipe = (p: VideoPlaybackController, dx: number, cancelled: boolean) => {
    const g = swipe.current;
    swipe.current = null;
    if (!g) return;
    if (g.kind !== "seek") {
      flashHud(null, 500);
      return;
    }
    hud.set(null);
    if (!cancelled && !card) seekTo(p, swipeSeekTarget(g.from, dx, surface.current.width, g.duration));
  };

  /** 长按收尾：倍速还原、收起提示 */
  const endLongPress = (p: VideoPlaybackController) => {
    if (rateBefore.current === null) return;
    p.playbackRate = rateBefore.current;
    rateBefore.current = null;
    hud.set(null);
  };

  intentRef.current = (intent: TouchIntent) => {
    const p = player;
    if (!p) return;
    const { width, height } = surface.current;
    try {
      // 收尾的照常做：卡片出来 / 手势面停用时系统会补发取消，别让「2× 快进中」挂着、倍速不还原
      if (intent.type === "panEnd") {
        endSwipe(p, intent.dx, intent.cancelled);
        return;
      }
      if (intent.type === "longPressEnd") {
        endLongPress(p);
        return;
      }
      if (intent.type === "panMove") {
        const g = swipe.current;
        if (!g || card) return;
        if (g.kind === "seek") {
          holdHud({ kind: "seek", target: swipeSeekTarget(g.from, intent.dx, width, g.duration), from: g.from, duration: g.duration });
          return;
        }
        const level = swipeLevel(g.from, intent.dy, height);
        if (g.kind === "volume") p.volume = level;
        else Device.setBrightness(level);
        holdHud({ kind: "level", icon: g.kind === "volume" ? volumeIcon(level) : "sun.max.fill", value: level });
        return;
      }
      // 开头的（单击 / 双击 / 开始滑 / 开始长按）：卡片出来、锁住时不响应；控制条亮着时，按钮那几块的触摸交给按钮
      if (card || ctrl.locked) return;
      if (shown && inControlZone(intent.at, width, height, controlZonesFor(transport))) return;
      switch (intent.type) {
        case "tap":
          vis.current?.toggle();
          return;
        case "doubleTap": {
          const zone = doubleTapZone(intent.at.x, width);
          const step = rt.settings.value.skipSeconds;
          if (zone === "toggle") togglePlay();
          else skip(zone === "back" ? -step : step);
          return;
        }
        case "panStart": {
          if (intent.axis === "horizontal") {
            const duration = p.duration ?? 0;
            swipe.current = duration > 0 ? { kind: "seek", from: p.position, duration } : null;
          } else if (intent.at.x >= width / 2) {
            swipe.current = { kind: "volume", from: p.volume };
          } else {
            const level = Device.brightness;
            if (typeof level !== "number") {
              swipe.current = null;
              return;
            }
            if (brightnessBefore.current === null) brightnessBefore.current = level;
            swipe.current = { kind: "brightness", from: level };
          }
          return;
        }
        case "longPressStart": {
          if (moodRef.current !== "playing") return;
          const before = p.playbackRate;
          const fast = Math.max(2, Math.min(4, before * 2));
          rateBefore.current = before;
          p.playbackRate = fast;
          holdHud({ kind: "text", icon: "forward.fill", text: `${fast}× 快进中` });
          return;
        }
      }
    } catch {
      /* 控制器已经销毁 */
    }
  };

  /** 手势面收到触摸了：证明点画面叫得回控制条，从这以后（这次脚本运行里）才允许自动收起 */
  const proveSurface = () => {
    if (surfaceProven) return;
    surfaceProven = true;
    vis.current?.setAutoHide(true);
  };

  /** iOS 17：没有逐指触摸，用单击喂给同一个识别器（能认出单击 / 双击，没有滑动和长按） */
  const tapFallback = (at: TouchPoint) => {
    proveSurface();
    const r = recognizer.current;
    if (!r) return;
    const touchId = `tap-${++tapSeq.current}`;
    r.handle({ touchId, phase: "began", location: at, startLocation: at });
    r.handle({ touchId, phase: "ended", location: at, startLocation: at });
  };

  // ---------- 画 ----------

  const title = it.Type === "Episode" ? it.SeriesName || displayTitle(it) : displayTitle(it);
  const subtitle = it.Type === "Episode" ? displayTitle(it) : it.ProductionYear ? String(it.ProductionYear) : "";
  const busy = st.phase === "loading" || st.phase === "opening";
  /** 现在放到第几秒（控制器销毁了当 0） */
  const positionNow = (): number => {
    try {
      return player?.position ?? 0;
    } catch {
      return 0;
    }
  };
  // 进度条上的章节点：片长按片源的，没有用播放器的（最多 60 个，便宜，每次画都算）
  let durationNow = runtimeSeconds(st.mediaSource?.RunTimeTicks, it.RunTimeTicks);
  if (!(durationNow > 0)) {
    try {
      durationNow = player?.duration ?? 0;
    } catch {
      durationNow = 0;
    }
  }
  const ticks = chapterTicks(marks.chapters, durationNow);
  const canGoBack = session()?.canGoBack ?? false;
  // 没打开的是续播（从中间开始的）：多给「从头播放」
  const canStartOver = session()?.canStartOver ?? false;
  // 直接放的链接 / 文件：没有服务器能转码；「检查一下」查的是 Emby 那几层，也不给
  const canTranscode = !direct;
  const canProbe = !direct && (session()?.lastStreamUrl ?? "") !== "";
  // 直接放的链接被拒、这次没带 UA（HLS 清单默认不带）：可以带上 SenPlayer 的 UA 再试
  const canRetryWithUa = direct?.kind === "url" && !session()?.currentUserAgent;
  const badges: Badge[] = [];
  if (st.method) badges.push({ text: st.method === "Transcode" ? "转码" : METHOD_NAMES[st.method] ?? st.method, tone: st.method === "Transcode" ? "red" : "dim" });
  if (st.output?.dolbyVisionKept === true) badges.push({ text: "杜比视界", tone: "gold" });
  if (st.output?.spatialKept === true) badges.push({ text: st.facts?.audio?.spatial === "dtsX" ? "DTS:X" : "全景声", tone: "gold" });

  if (fatal) {
    return (
      <ZStack frame={FULL} background="black">
        <CenterCard>
          <Text font="headline" foregroundStyle={WHITE}>
            {fatal}
          </Text>
          <CardButton title="关闭" onTap={close} />
        </CenterCard>
      </ZStack>
    );
  }

  const probeActions: { title: string; icon: string; onTap: () => void }[] = [];
  const cause = probe.report?.cause;
  if (cause === "userAgentBlocked" && session()?.currentUserAgent !== SENPLAYER_UA) {
    probeActions.push({
      title: "改用 SenPlayer 的 User-Agent 播放",
      icon: "person.text.rectangle",
      onTap: () => {
        rt.settings.update({ playerUA: "senplayer" }); // 记下来：以后放片子都用它（设置里能改回去）
        closePanel();
        void session()?.playWithUserAgent(SENPLAYER_UA);
      },
    });
  }
  if (cause === "needsAuthHeader" && !session()?.sendsAuthHeaders) {
    probeActions.push({
      title: "带上登录信息播放",
      icon: "key",
      onTap: () => {
        closePanel();
        void session()?.playWithAuthHeaders();
      },
    });
  }
  const { canCache, cacheNote, sourceSize } = cacheOffer();
  const cacheTitle = `先缓存再播放${sourceSize > 0 ? `（${formatBytes(sourceSize)}）` : ""}`;
  // 播放信息里的几行：放的是不是本机文件、读的是不是直链、这次有没有等服务器回答（下一集缓存的进度在面板里自己订阅）
  const cacheRows: { label: string; value: string }[] = [
    ...(st.fromCache ? [{ label: "播放文件", value: "本机缓存（不走网络）" }] : []),
    ...(st.viaDirectLink ? [{ label: "取片子", value: "直链（不经服务器那一跳）" }] : []),
    ...(st.skippedAsk ? [{ label: "问服务器", value: st.serverBitrateLimit ? "没等；它后来说超了码率上限要转码，这台服务器以后先问它" : "没等，按记住的直连方式直接开" }] : []),
  ];
  if (canCache && (cause === "noRange" || cause === "tailRefused" || cause === "tooSlow" || cause === "perConnectionLimit" || cause === "notResumable" || cause === "readOk" || cause === "readUnclear")) {
    probeActions.push({ title: "先缓存再播放", icon: "arrow.down.circle", onTap: () => void cacheThenPlay() });
  }
  if (probe.report && cause !== "needsAuthHeader" && cause !== "unreachable" && st.method !== "Transcode") {
    probeActions.push({
      title: "用服务器转码",
      icon: "arrow.triangle.2.circlepath",
      onTap: () => {
        closePanel();
        void session()?.transcodeNow();
      },
    });
  }

  const infoButton = (
    <Button key="info" buttonStyle="plain" action={() => openPanel("info")}>
      <GlassIcon icon="info.circle" size={40} font={16} />
    </Button>
  );
  const closeButton = (
    <Button key="close" buttonStyle="plain" action={close}>
      <GlassIcon icon="xmark" size={40} font={16} />
    </Button>
  );

  return (
    <ZStack frame={FULL} background="black" environments={{ colorScheme: "dark" }} statusBarHidden persistentSystemOverlays="hidden">
      {player ? (
        official ? (
          <VideoPlaybackPlayer controller={player} title={title} language="zh" autoHideDelay={3} showFullscreenButton={false} topTrailing={<HStack spacing={8}>{[infoButton, closeButton]}</HStack>} frame={FULL} />
        ) : (
          <VideoPlaybackView controller={player} gestures={false} videoGravity={fill ? "resizeAspectFill" : "resizeAspect"} frame={FULL} ignoresSafeArea />
        )
      ) : null}

      {/* 手势面：整块画面（单击只亮 / 收控制条，不暂停） */}
      {player && !official ? (
        <GeometryReader frame={FULL}>
          {(proxy) => {
            surface.current = { width: proxy.size.width, height: proxy.size.height };
            const size = { width: proxy.size.width, height: proxy.size.height };
            return touchAvailable() ? (
              <Rectangle
                fill="rgba(0,0,0,0.001)"
                frame={size}
                onTouchGesture={{
                  // 卡片、右侧面板出来时停用（停用会给正在进行的触摸补发取消，识别器照常收尾）
                  enabled: !card && panel === null,
                  onEvent: (e) => {
                    proveSurface();
                    recognizer.current?.handle(e);
                  },
                }}
              />
            ) : (
              <Rectangle fill="rgba(0,0,0,0.001)" frame={size} contentShape="rect" onTapGesture={{ count: 1, perform: tapFallback }} />
            );
          }}
        </GeometryReader>
      ) : null}

      {player && !official ? (
        <PlayerControls
          controller={player}
          shown={shown}
          locked={ctrl.locked}
          title={title}
          subtitle={subtitle}
          badges={badges}
          playing={mood === "playing"}
          waiting={mood === "waiting" && st.phase === "ready"}
          transportHidden={busy || card}
          transport={transport}
          onTransport={pickTransport}
          speed={speed}
          fill={fill}
          audioChoices={st.audioChoices}
          audioIndex={st.audioIndex}
          subtitleChoices={st.subtitleChoices}
          subtitleIndex={st.subtitleIndex}
          sources={st.sources}
          sourceId={st.sourceId}
          hasEpisodes={seasonEpisodes.length > 1}
          hasNext={next !== null}
          canProbe={canProbe}
          skipSeconds={rt.settings.value.skipSeconds}
          chapterTicks={ticks}
          local={st.fromCache ? "cache" : direct?.kind === "file" ? "file" : null}
          nextCache={nextCache}
          hasChapters={marks.chapters.length > 1}
          sleepChoice={sleepChoice}
          sleepText={sleepTimer.remainingText()}
          canExternal={direct?.kind !== "file" && st.mediaSource !== null}
          hud={hud}
          netSpeed={netSpeed}
          onInteract={touch}
          onClose={close}
          onTogglePlay={togglePlay}
          onSkip={skip}
          onSeek={(seconds) => seekTo(player, seconds)}
          onScrub={(active) => vis.current?.setDragging(active)}
          onAudio={(index) => void session()?.selectAudio(index)}
          onSubtitle={(index) => void session()?.selectSubtitle(index)}
          onSpeed={pickSpeed}
          onSource={(id) => void session()?.selectSource(id)}
          onFill={() => setFill(!fill)}
          onPip={() => void startPip()}
          onInfo={() => openPanel("info")}
          onProbe={() => void runProbe()}
          onEpisodes={() => openPanel("episodes")}
          onNext={() => playNext()}
          onLock={toggleLock}
          onChapters={() => openPanel("chapters")}
          onSleep={pickSleep}
          onExternal={(id) => void openExternal(id)}
        />
      ) : null}

      <PlayerHud hud={hud} thumbAt={(seconds) => thumbs.current?.imageAt(seconds) ?? null} />

      {/* 片头：「跳过片头」；剧集的片尾：「看片尾」+「下一集」（开着自动下一集就倒数）。锁住时不给，免得误碰 */}
      {player && st.phase === "ready" && !ctrl.locked && ((markZone === "intro" && panel === null) || creditsShown) ? (
        <VStack frame={FULL}>
          <Spacer />
          <HStack spacing={10} padding={{ trailing: 20, bottom: official || shown ? 118 : 28 }}>
            <Spacer />
            {markZone === "intro" ? (
              <CardButton title="跳过片头" primary onTap={skipIntro} />
            ) : (
              [
                <CardButton key="watch" title="看片尾" onTap={() => setCreditsDismissed(true)} />,
                <CardButton key="next" title={creditsCountdown > 0 ? `下一集 · ${creditsCountdown}` : "下一集"} primary onTap={() => nextFromCredits()} />,
              ]
            )}
          </HStack>
        </VStack>
      ) : null}

      {/* 播放中卡住缓冲：底部一个小提示，带缓冲了几秒（替它多攒时带目标）和实时网速（看得出是网慢还是别的） */}
      {player && !official && st.phase === "ready" && mood === "waiting" && !busy ? (
        <VStack frame={FULL} allowsHitTesting={false}>
          <Spacer />
          <HStack spacing={8} padding={{ horizontal: 14, vertical: 8 }} {...glass("capsule", { tint: "rgba(0,0,0,0.35)" })}>
            <ProgressView progressViewStyle="circular" tint="white" controlSize="small" />
            <Text font="footnote" foregroundStyle={WHITE}>
              正在缓冲
            </Text>
            <BufferLabel ahead={bufferAhead} />
            <SpeedLabel speed={netSpeed} />
          </HStack>
          <Spacer frame={{ height: 120 }} />
        </VStack>
      ) : null}

      {/* 正在问服务器 / 正在打开 */}
      {busy ? (
        <VStack frame={FULL} allowsHitTesting={false}>
          <Spacer />
          <HStack spacing={10} padding={{ horizontal: 18, vertical: 12 }} {...glass("capsule", { tint: "rgba(0,0,0,0.35)" })}>
            <ProgressView progressViewStyle="circular" tint="white" />
            <Text font="subheadline" foregroundStyle={WHITE}>
              {st.phase === "loading" ? (direct ? "正在读取片源信息" : "正在问服务器怎么播") : "正在打开"}
            </Text>
          </HStack>
          <Spacer />
        </VStack>
      ) : null}

      {/* 先问：要转码 / 被拒 / 本机没打开 */}
      {st.phase === "consent" && st.consent && !caching ? (
        <CenterCard>
          <Text font="headline" foregroundStyle={WHITE}>
            {st.consent.title}
          </Text>
          <Lines lines={st.consent.reasons.slice(0, 4)} color={INK.body} />
          {st.consent.kind === "denied" ? (
            <Lines
              lines={[
                ...(canProbe ? ["点「检查一下」看是哪一层拒的"] : []),
                ...(canTranscode ? ["转码播放（服务器自己去取文件）："] : canRetryWithUa ? ["链接那边拒绝了播放器，可以带上 SenPlayer 的 UA 再试"] : ["链接那边拒绝了播放器，可以换个链接试"]),
              ]}
              color={DIM}
              font="caption"
            />
          ) : null}
          {st.consent.kind === "failed" ? (
            <VStack alignment="leading" spacing={10}>
              {/* 多半是什么原因、为什么只试了原生解码 */}
              {(st.consent.hints ?? []).length > 0 ? <Lines lines={st.consent.hints ?? []} color={INK.soft} font="caption" /> : null}
              {/* 能怎么办：一样一行 */}
              <Lines
                lines={[
                  ...(canProbe ? ["检查一下：看是网络、服务器还是这个文件的问题"] : []),
                  ...(st.consent.retryable ? ["再试一次：网络好一点时可能就打开了"] : []),
                  ...(canCache ? ["先缓存再播放：整个下到本机再放，不走网络，杜比视界照样保留"] : cacheNote ? [cacheNote] : []),
                  ...(canTranscode ? ["用服务器转码的话："] : []),
                ]}
                color={DIM}
                font="caption"
              />
            </VStack>
          ) : null}
          {/* 转码会丢什么（金色）：直接放的链接 / 文件没有转码，不写 */}
          {canTranscode ? <Lines lines={st.consent.losses} color={DOLBY} /> : null}
          {st.consent.kind === "denied" ? (
            <HStack spacing={10}>
              {canProbe ? <CardButton title="检查一下" primary onTap={() => void runProbe()} /> : null}
              {canTranscode ? <CardButton title="转码播放" onTap={() => void session()?.accept()} /> : null}
              {canRetryWithUa ? <CardButton title="带上 UA 再试" primary onTap={() => void session()?.playWithUserAgent(SENPLAYER_UA)} /> : null}
              <CardButton title={canTranscode ? "不了" : "关闭"} primary={!canProbe && !canRetryWithUa} onTap={() => (canTranscode ? session()?.decline() : close())} />
            </HStack>
          ) : st.consent.kind === "failed" ? (
            // 按钮排成一行、放不下自动换行；白底的只有一个：能查先查，不能查就再试
            <FlowLayout spacing={10}>
              {[
                ...(canProbe ? [<CardButton key="probe" title="检查一下" primary onTap={() => void runProbe()} />] : []),
                ...(st.consent.retryable ? [<CardButton key="retry" title="再试一次" primary={!canProbe} onTap={() => void session()?.retry()} />] : []),
                ...(canStartOver ? [<CardButton key="start-over" title="从头播放" onTap={() => void session()?.retry(true)} />] : []),
                ...(canCache ? [<CardButton key="cache" title={cacheTitle} primary={!canProbe && !st.consent.retryable} onTap={() => void cacheThenPlay()} />] : []),
                ...(canTranscode ? [<CardButton key="transcode" title="用服务器转码" onTap={() => void session()?.accept()} />] : []),
                <CardButton key="no" title={canGoBack ? "不了，接着看" : canTranscode ? "不了" : "关闭"} onTap={() => (canGoBack || canTranscode ? session()?.decline() : close())} />,
              ]}
            </FlowLayout>
          ) : canTranscode ? (
            <HStack spacing={10}>
              <CardButton title="用服务器转码" primary onTap={() => void session()?.accept()} />
              <CardButton title={canGoBack ? "不了，接着看" : "不了"} onTap={() => session()?.decline()} />
            </HStack>
          ) : (
            <HStack spacing={10}>
              {canGoBack ? <CardButton title="接着看" primary onTap={() => session()?.decline()} /> : null}
              <CardButton title="关闭" primary={!canGoBack} onTap={close} />
            </HStack>
          )}
        </CenterCard>
      ) : null}

      {/* 缓存后播放：下载进度 */}
      {caching ? (
        <CenterCard>
          <Text font="headline" foregroundStyle={WHITE}>
            正在缓存到本机
          </Text>
          <CacheJobText request={caching} />
          <Lines lines={["下好了自动开始放", "放的时候不走网络", "关掉播放页也会接着在后台下（脚本开着、手机没锁屏时）"]} color={DIM} font="caption" />
          <HStack spacing={10}>
            <CardButton title="关掉播放页" onTap={close} />
            <CardButton title="不下了" onTap={() => precache().cancel(caching)} />
          </HStack>
        </CenterCard>
      ) : null}

      {/* 出错：能查的先给「检查一下」、能缓存的给「先缓存再播放」；被拒（服务器不让这个账号放）时转码也没用，不给 */}
      {st.phase === "error" && !caching ? (
        <CenterCard>
          <Text font="headline" foregroundStyle={WHITE}>
            没播放成
          </Text>
          <Text font="footnote" foregroundStyle={DANGER} lineLimit={4}>
            {st.error}
          </Text>
          {canProbe || canCache ? (
            <HStack spacing={10}>
              {canProbe ? <CardButton title="检查一下" primary onTap={() => void runProbe()} /> : null}
              {canCache ? <CardButton title={cacheTitle} onTap={() => void cacheThenPlay()} /> : null}
            </HStack>
          ) : null}
          {/* 按钮放不下自动换行（多了「从头播放」后可能有四个） */}
          <FlowLayout spacing={10}>
            {[
              canGoBack ? <CardButton key="back" title="接着看" primary={!canProbe} onTap={() => session()?.goBack()} /> : <CardButton key="retry" title="重试" primary={!canProbe} onTap={() => void session()?.retry()} />,
              ...(canStartOver && !canGoBack ? [<CardButton key="start-over" title="从头播放" onTap={() => void session()?.retry(true)} />] : []),
              ...(canTranscode && st.method !== "Transcode" && !isAccessDenied(st.error) ? [<CardButton key="transcode" title="用服务器转码" onTap={() => void session()?.transcodeNow()} />] : []),
              <CardButton key="close" title="关闭" onTap={close} />,
            ]}
          </FlowLayout>
        </CenterCard>
      ) : null}

      {/* 放完 */}
      {st.phase === "ended" ? (
        <EndedCard
          next={next}
          countdown={countdown}
          onPlayNext={() => playNext()}
          onCancelAuto={() => setAutoCancelled(true)}
          onClose={close}
          onReplay={() => {
            void player
              ?.seek(0)
              .then(() => player.play())
              .catch(() => undefined);
          }}
        />
      ) : null}

      {/* 页面里的提示（画中画开不了、字幕没加载成……） */}
      {hint ? (
        <VStack frame={FULL} allowsHitTesting={false}>
          <Spacer />
          <Text font="subheadline" foregroundStyle="white" multilineTextAlignment="center" lineLimit={3} padding={{ horizontal: 18, vertical: 10 }} {...glass("capsule", { tint: "rgba(0,0,0,0.45)" })}>
            {hint}
          </Text>
          <Spacer frame={{ height: 110 }} />
        </VStack>
      ) : null}

      {/* 右侧面板：播放信息 / 检查播放地址 / 选集 */}
      {panel === "info" ? (
        <SidePanel title="播放信息" onClose={closePanel}>
          <InfoPanel
            st={st}
            reportError={session()?.reportError ?? ""}
            sendsAuthHeaders={session()?.sendsAuthHeaders ?? false}
            userAgent={session()?.currentUserAgent ?? ""}
            cacheRows={cacheRows}
            nextCache={nextCache}
            netSpeed={netSpeed}
            needSpeed={needSpeedText(st, session()?.lastStreamUrl ?? null)}
            bufferAhead={bufferAhead}
            sourceName={direct ? (direct.kind === "file" ? "本机文件" : "链接") : (client.current?.serverName ?? "")}
            direct={direct !== null}
            canProbe={canProbe}
            onRefresh={() => session()?.refreshOutput()}
            onProbe={() => void runProbe()}
          />
        </SidePanel>
      ) : null}
      {panel === "probe" ? (
        <SidePanel title="检查播放地址" onClose={closePanel}>
          <ProbePanel running={probe.running} report={probe.report} actions={probeActions} onRerun={() => void runProbe()} />
        </SidePanel>
      ) : null}
      {panel === "episodes" ? (
        <SidePanel title="选集" onClose={closePanel}>
          <EpisodesPanel episodes={seasonEpisodes} currentId={it.Id} onPick={playEpisode} />
        </SidePanel>
      ) : null}
      {panel === "chapters" ? (
        <SidePanel title="章节" onClose={closePanel}>
          <ChaptersPanel
            chapters={marks.chapters}
            current={chapterAt(marks.chapters, positionNow())}
            imageOf={(c) => (!direct && c.imageTag ? client.imageUrl(it.Id, "Chapter", { index: c.index, tag: c.imageTag, maxWidth: 320 }) : "")}
            onPick={(c) => {
              closePanel();
              if (player) seekTo(player, c.start);
            }}
          />
        </SidePanel>
      ) : null}
    </ZStack>
  );
}
