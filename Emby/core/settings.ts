// 播放偏好（存 Storage，没有敏感信息）。读回来的旧值 / 乱值都收成合法的。离线自测见 _selftest/emby-core.test.ts。

import { ORIGINAL_BITRATE } from "./deviceProfile";
import type { SessionPrefs } from "./session";
import { formatBytes } from "./mediainfo";
import type { KeyValueStore } from "./store";

export interface Settings {
  /** 杜比视界和全景声只能保一个时：画面优先 / 声音优先 */
  conflict: "video" | "audio";
  /** 全景声 / DTS:X 渲染成 7.1.4 */
  spatialAudio: boolean;
  /** 原生解码时多声道输出 */
  multichannel: boolean;
  /** 码率上限（bit/s）；ORIGINAL_BITRATE = 原画 */
  maxBitrate: number;
  /** 要转码时先问我 */
  askBeforeTranscode: boolean;
  /** 一集放完自动放下一集 */
  autoNext: boolean;
  /** 播放界面：自己画的（默认）/ 官方的 VideoPlaybackPlayer */
  playerUI: "custom" | "official";
  /** 默认倍速 */
  speed: number;
  /** 切后台继续出声 */
  backgroundAudio: boolean;
  /** 所有请求（接口、播放器、缓存、直链）的 User-Agent：senplayer = SenPlayer/6.3.0（默认，有的服务器只放行特定播放器）；default = 不改 */
  playerUA: "default" | "senplayer";
  /** 普通片源（不是杜比视界）先用原生解码：起播更快；关掉 = 先交给系统 / 转封装（省电、画中画更稳） */
  fastStart: boolean;
  /**
   * 卡顿时预缓冲：开播、断供后攒够 10 秒再放（2026-11-28 起交给播放器的 buffering.preferredForwardBufferDuration，见 rebuffer.ts）；
   * 一下一下的卡顿变成少数几次稍长的等待。默认关（播放器默认攒 3 秒）
   */
  rebuffer: boolean;
  /** 预读时长：往前最多读几秒（2026-11-28 起是 buffering.maxBufferDuration，原来的 forwardBufferDuration 新包没了），见 FORWARD_BUFFER_OPTIONS；0 = 播放器默认 30 秒 */
  forwardBuffer: number;
  /** 起播更快：开播和跳转后少攒一点就放（buffering.fastStart；断供后照常攒够再放）。默认开 */
  quickStart: boolean;
  /** 播放 / 快进快退那三个按钮放哪 */
  transport: TransportPosition;
  /** 磁盘缓存总开关：关了不预加载、不缓存，也不用已经缓存的文件 */
  cacheEnabled: boolean;
  /** 本机缓存上限（MB），见 CACHE_LIMITS_MB */
  cacheLimitMB: number;
  /** Wi-Fi 下预加载下一集（看剧时后台把下一集整集下到本机） */
  preloadWifi: boolean;
  /** 流量下（蜂窝、个人热点、低数据模式）预加载下一集 */
  preloadCellular: boolean;
  /** 这一集放到百分之几才开始预加载下一集；0 = 开播一分钟后。见 PRELOAD_AT_OPTIONS */
  preloadAt: number;
  /** 快进快退一次多少秒（按钮、双击、锁屏没带秒数时），见 SKIP_OPTIONS */
  skipSeconds: number;
  /** 放进片头自动跳过（服务器开了片头检测才有片头标记，见 chapters.ts） */
  autoSkipIntro: boolean;
  /** 自定义外部播放器的地址模板（`{url}` / `{raw}` 换成片子的地址，见 external.ts）；空串 = 没填 */
  externalTemplate: string;
}

/** 预读时长（秒）：0 = 交给播放器（默认 30 秒） */
export const FORWARD_BUFFER_OPTIONS: { value: number; label: string }[] = [
  { value: 0, label: "自动" },
  { value: 10, label: "10 秒" },
  { value: 30, label: "30 秒" },
  { value: 60, label: "60 秒" },
];

/** 快进快退的秒数：这几个系统都有对应的图标（gobackward.5 / .10 / .15 / .30） */
export const SKIP_OPTIONS = [5, 10, 15, 30];

/** 自定义外部播放器的地址最长多少字（防粘进来一大段别的东西） */
const MAX_TEMPLATE_LENGTH = 2000;

export type TransportPosition = "bottom" | "center" | "left" | "right" | "hidden";

/** 播放 / 快进快退按钮的位置（2026-11-18 用户：别固定在屏幕中间，能放下面、左右、能隐藏） */
export const TRANSPORT_OPTIONS: { value: TransportPosition; label: string }[] = [
  { value: "bottom", label: "底部" },
  { value: "center", label: "居中" },
  { value: "left", label: "左侧" },
  { value: "right", label: "右侧" },
  { value: "hidden", label: "隐藏" },
];

/**
 * 本机缓存上限的几档（MB）：最低 300 MB（2026-11-18 用户要的），Scripting 的缓存最多 32 GB。
 * 缓存是整集下载（VideoPlaybackCache.prepare 只能下完整文件），上限要比一集的大小大
 */
export const CACHE_LIMITS_MB = [300, 500, 1024, 2048, 4096, 8192, 16384, 32768];

/** 缓存上限给人看的写法：300 MB、1 GB */
export function cacheLimitLabel(mb: number): string {
  return mb >= 1024 ? `${Math.round(mb / 1024)} GB` : `${mb} MB`;
}

/**
 * 单个文件最多多大：4 GB 及以上的档位是上限的一半（正在放的那集被播放器占着、清不掉，下一集也要放得下）；
 * 更小的档位放不下两集，单个文件可以占满
 */
export function cacheEntryBytes(mb: number): number {
  const bytes = mb * 1024 * 1024;
  return mb >= 4096 ? Math.floor(bytes / 2) : bytes;
}

/**
 * 这么大的文件放不放得进缓存（单个文件的上限按现在的档位）；放不下时给一句话：调大档位能放下的说调到哪一档，
 * 最大档也放不下的直说（2026-11-19 真机：30.9 GB 的原盘也给了「先缓存再播放」，点了才说超过上限）。不知道大小的当放得下（下的时候再判）
 */
export function cacheFit(sizeBytes: number, limitMB: number): { fits: boolean; note: string } {
  if (!(sizeBytes > 0) || sizeBytes <= cacheEntryBytes(limitMB)) return { fits: true, note: "" };
  const size = formatBytes(sizeBytes);
  const tier = CACHE_LIMITS_MB.find((mb) => cacheEntryBytes(mb) >= sizeBytes);
  if (tier) return { fits: false, note: `先缓存再播放：文件 ${size}，要先在设置里把缓存上限调到 ${cacheLimitLabel(tier)}` };
  const largest = cacheEntryBytes(CACHE_LIMITS_MB[CACHE_LIMITS_MB.length - 1]);
  return { fits: false, note: `先缓存再播放用不了：文件 ${size}，缓存里单个文件最多 ${formatBytes(largest)}` };
}

/** 缓存的名字：按上限分开（文档：同一个名字要用同样的上限，所以改上限 = 换一个缓存） */
export function cacheIdentifier(mb: number): string {
  return `emby-v3-${mb}m`;
}

/** 以前版本的缓存（名字、总上限、单个文件上限）：第一次打开新缓存时清掉，免得占着地方 */
export const LEGACY_CACHES: { identifier: string; maximumBytes: number; maximumEntryBytes: number }[] = [8, 16, 32].flatMap((gb) => {
  const bytes = gb * 1024 ** 3;
  return [
    { identifier: `emby-${gb}g`, maximumBytes: bytes, maximumEntryBytes: bytes },
    { identifier: `emby-v2-${gb}g`, maximumBytes: bytes, maximumEntryBytes: Math.floor(bytes / 2) },
  ];
});

/** 预加载下一集的时机：开播一分钟后，或者这一集放到百分之几 */
export const PRELOAD_AT_OPTIONS: { value: number; label: string }[] = [
  { value: 0, label: "播放 1 分钟后" },
  { value: 25, label: "进度 25%" },
  { value: 50, label: "进度 50%" },
  { value: 75, label: "进度 75%" },
  { value: 90, label: "进度 90%" },
];

export const DEFAULT_SETTINGS: Settings = {
  conflict: "video",
  spatialAudio: true,
  multichannel: false,
  maxBitrate: ORIGINAL_BITRATE,
  askBeforeTranscode: true,
  autoNext: true,
  playerUI: "custom",
  speed: 1,
  backgroundAudio: false,
  playerUA: "senplayer",
  fastStart: true,
  rebuffer: false,
  forwardBuffer: 30,
  quickStart: true,
  transport: "bottom",
  cacheEnabled: true,
  cacheLimitMB: 16384,
  preloadWifi: true,
  preloadCellular: false,
  preloadAt: 50,
  skipSeconds: 10,
  autoSkipIntro: false,
  externalTemplate: "",
};

/**
 * SenPlayer 的 User-Agent：「SenPlayer/版本号」（格式两处独立来源对得上：bpking1/embyExternalUrl 收集的播放器 UA 清单
 * docs/UA.txt 写 SenPlayer/4.0.8，eater-altria/MyJellyfinClient 的 senPlayerCompatibility.ts 写 SenPlayer 6.2.2 实际发的）。
 * 版本号 6.3.0 是用户 2026-11-18 定的：设成 SenPlayer 时所有请求（登录、浏览、播放、字幕、缓存……）都用它
 */
export const SENPLAYER_UA = "SenPlayer/6.3.0";

/** 设置 → 所有请求（接口、播放器、缓存、直链）的 User-Agent；空串 = 不改 */
export function userAgentOf(mode: Settings["playerUA"]): string {
  return mode === "senplayer" ? SENPLAYER_UA : "";
}

/** 码率选项：原画 + 几档限速（远程看、流量不够时用；限了速服务器就会转码） */
export const BITRATE_OPTIONS: { value: number; label: string }[] = [
  { value: ORIGINAL_BITRATE, label: "原画" },
  { value: 40_000_000, label: "40 Mbps" },
  { value: 20_000_000, label: "20 Mbps" },
  { value: 10_000_000, label: "10 Mbps" },
  { value: 4_000_000, label: "4 Mbps" },
];

export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

const KEY = "emby.settings";

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** 读回来的值收成合法的：不认识的字段丢掉，类型不对的用默认值 */
export function sanitizeSettings(raw: unknown): Settings {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_SETTINGS;
  return {
    conflict: r.conflict === "audio" ? "audio" : "video",
    spatialAudio: bool(r.spatialAudio, d.spatialAudio),
    multichannel: bool(r.multichannel, d.multichannel),
    maxBitrate: BITRATE_OPTIONS.some((o) => o.value === r.maxBitrate) ? (r.maxBitrate as number) : d.maxBitrate,
    askBeforeTranscode: bool(r.askBeforeTranscode, d.askBeforeTranscode),
    autoNext: bool(r.autoNext, d.autoNext),
    playerUI: r.playerUI === "official" ? "official" : "custom",
    speed: SPEEDS.includes(r.speed as number) ? (r.speed as number) : d.speed,
    backgroundAudio: bool(r.backgroundAudio, d.backgroundAudio),
    playerUA: r.playerUA === "default" ? "default" : "senplayer",
    fastStart: bool(r.fastStart, d.fastStart),
    // 2026-11-19 新包：播放器有了往前缓冲、转封装持续卡住会自己重建——替它暂停反而让它看不出卡住，「卡顿时预缓冲」改成默认关。
    // 上一版存的设置还没有 forwardBuffer 这一项，里面的 rebuffer 是旧默认（开）：按新默认算；之后存过的照用户选的
    rebuffer: "forwardBuffer" in r ? bool(r.rebuffer, d.rebuffer) : d.rebuffer,
    forwardBuffer: FORWARD_BUFFER_OPTIONS.some((o) => o.value === r.forwardBuffer) ? (r.forwardBuffer as number) : d.forwardBuffer,
    quickStart: bool(r.quickStart, d.quickStart),
    transport: TRANSPORT_OPTIONS.some((o) => o.value === r.transport) ? (r.transport as TransportPosition) : d.transport,
    cacheEnabled: bool(r.cacheEnabled, d.cacheEnabled),
    cacheLimitMB: cacheLimitOf(r),
    // 上一版只有一个「预缓存下一集」开关（只在 Wi-Fi 下下）：关掉过的，Wi-Fi 下也关
    preloadWifi: bool(r.preloadWifi, r.precacheNext === false ? false : d.preloadWifi),
    preloadCellular: bool(r.preloadCellular, d.preloadCellular),
    preloadAt: PRELOAD_AT_OPTIONS.some((o) => o.value === r.preloadAt) ? (r.preloadAt as number) : d.preloadAt,
    skipSeconds: SKIP_OPTIONS.includes(r.skipSeconds as number) ? (r.skipSeconds as number) : d.skipSeconds,
    autoSkipIntro: bool(r.autoSkipIntro, d.autoSkipIntro),
    externalTemplate: typeof r.externalTemplate === "string" ? r.externalTemplate.trim().slice(0, MAX_TEMPLATE_LENGTH) : d.externalTemplate,
  };
}

/** 缓存上限：新的按 MB 存；上一版按 GB 存（8 / 16 / 32）的换算过来 */
function cacheLimitOf(r: Record<string, unknown>): number {
  if (CACHE_LIMITS_MB.includes(r.cacheLimitMB as number)) return r.cacheLimitMB as number;
  const gb = r.cacheLimitGB;
  if (typeof gb === "number" && CACHE_LIMITS_MB.includes(gb * 1024)) return gb * 1024;
  return DEFAULT_SETTINGS.cacheLimitMB;
}

export class SettingsStore {
  private current: Settings;
  private readonly listeners = new Set<(settings: Settings) => void>();

  constructor(private readonly store: KeyValueStore) {
    this.current = sanitizeSettings(store.get(KEY));
  }

  get value(): Settings {
    return this.current;
  }

  update(patch: Partial<Settings>): Settings {
    this.current = sanitizeSettings({ ...this.current, ...patch });
    this.store.set(KEY, this.current);
    for (const listener of [...this.listeners]) listener(this.current);
    return this.current;
  }

  subscribe(listener: (settings: Settings) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/** 播放流程要的那几项 */
export function sessionPrefsOf(settings: Settings): SessionPrefs {
  return {
    conflict: settings.conflict,
    spatialAudio: settings.spatialAudio,
    multichannel: settings.multichannel,
    maxBitrate: settings.maxBitrate,
    askBeforeTranscode: settings.askBeforeTranscode,
    userAgent: userAgentOf(settings.playerUA),
    preferNative: settings.fastStart,
    maxBuffer: settings.forwardBuffer,
    rebuffer: settings.rebuffer,
    quickStart: settings.quickStart,
  };
}
