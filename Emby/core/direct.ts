// 直接播放链接 / 本机文件（2026-11-18 用户：「既然是播放器就也要支持播放直链，直接粘贴杜比视频链接或者打开杜比视频文件」）。
// 不经过任何媒体库：先用 MediaProbe.inspect 读出轨道（不播放），拼成一个 Emby 样子的片源，交给同一套播放流程
// （PlaybackSession：选路保杜比视界、全景声 7.1.4、音轨 / 内封字幕切换、网络抖动重试都照常）；
// 接口那一层换成 DirectApi：不问服务器、不转码，「进度上报」改成记进本机的播放记录（下次接着看）。
// 读不出轨道（链接要特定请求头 MediaProbe 带不了、格式认不出）时只知道地址：照样能放，按「不知道是什么」选路。
// 纯逻辑，离线自测见 _selftest/emby-direct.test.ts。

import type { PlaybackInfoBody, PlaybackReport } from "./client";
import type { SessionApi } from "./session";
import { TICKS_PER_SECOND } from "./ticks";
import type { MediaSource, MediaStream, PlaybackInfoResponse } from "./types";

export interface DirectTarget {
  kind: "url" | "file";
  /** 链接（http / https）或者本机文件路径 */
  location: string;
  /** 显示的名字 */
  title: string;
  /** 本机文件的持久访问书签名（DocumentPicker.pickFileBookmark 存的）：下次运行也能读；没有就只在选的那次能读 */
  bookmark?: string;
}

/** MediaProbe.inspect 给的一条轨道里用得到的（字段照 Scripting 的 VideoPlaybackTrack） */
export interface ProbeTrack {
  id?: string;
  kind: "video" | "audio" | "subtitle" | "other";
  codec?: string;
  name?: string;
  language?: string | null;
  selected?: boolean;
  width?: number;
  height?: number;
  channels?: number;
  sampleRate?: number;
  bitRate?: number;
  frameRate?: number | null;
  bitDepth?: number | null;
  /** ITU-T H.273 的编号：16 = PQ（HDR10），18 = HLG */
  transferFunction?: number;
  /** ITU-T H.273 的编号：9 = BT.2020 */
  colorPrimaries?: number;
  dolbyVision?: { profile: number; level: number; rpuPresent: boolean; enhancementLayerPresent: boolean; baseLayerPresent: boolean };
  spatialFormat?: "eac3JOC" | "trueHDAtmos" | "dtsX";
}

export interface ProbeInfo {
  duration?: number | null;
  tracks: readonly ProbeTrack[];
}

/**
 * 粘贴进来的文字 → 链接：只认 http / https；取文字里第一个链接，到空白、引号、尖括号、全角标点为止
 * （链接里可以有中文文件名，但「链接，好看」这种后面接的中文标点不算），结尾的英文标点去掉；没有是 null
 */
export function linkFrom(text: string | null | undefined): string | null {
  const m = /https?:\/\/[^\s"'<>，。；：！？、）】」（【「]+/i.exec(text ?? "");
  return m ? m[0].replace(/[),.;:!?]+$/, "") : null;
}

/** 扩展名（小写、不带点）；链接的查询串、片段去掉 */
export function extensionOf(location: string): string {
  const path = location.replace(/[?#].*$/, "");
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** 显示的名字：文件名去掉扩展名（链接里的按 URL 解码）；没有文件名用域名 */
export function titleOf(location: string): string {
  const path = location.replace(/[?#].*$/, "");
  let name = path.slice(path.lastIndexOf("/") + 1);
  try {
    name = decodeURIComponent(name);
  } catch {
    /* 解码不了就用原样 */
  }
  const dot = name.lastIndexOf(".");
  const base = (dot > 0 ? name.slice(0, dot) : name).trim();
  if (base) return base;
  const host = /^[a-z]+:\/\/([^/?#]+)/i.exec(location)?.[1] ?? "";
  return host.replace(/^[^@]*@/, "") || "视频";
}

/** 播放器报的编码名 → Emby 的写法（dolby.ts / mediainfo.ts 按这个认） */
export function normalizeCodec(codec: string | undefined, kind: ProbeTrack["kind"]): string {
  const c = (codec ?? "").trim().toLowerCase();
  if (kind === "video") {
    if (/^(hvc1|hev1|dvh1|dvhe|h\.?265|hevc)/.test(c)) return "hevc";
    if (/^(avc1|avc3|dvav|dva1|h\.?264|avc)/.test(c)) return "h264";
    if (/^(av01|dav1|av1)/.test(c)) return "av1";
    if (/^(vp09|vp9)/.test(c)) return "vp9";
    return c;
  }
  if (kind === "audio") {
    if (/^(ec-3|ec3|eac3|e-ac-3)/.test(c)) return "eac3";
    if (/^(ac-3|ac3)/.test(c)) return "ac3";
    if (/^(mlpa|mlp|truehd)/.test(c)) return "truehd";
    if (/^(dts|dca|dtsc|dtsh|dtsl|dtsx|dtse)/.test(c)) return "dts";
    if (/^(mp4a|aac)/.test(c)) return "aac";
    if (/^(fla|flac)/.test(c)) return "flac";
    if (/^(alac)/.test(c)) return "alac";
    if (/^(opus)/.test(c)) return "opus";
    if (/^(mp3|\.mp3|mpga)/.test(c)) return "mp3";
    return c;
  }
  if (/^(subrip|srt)/.test(c)) return "subrip";
  if (/^(wvtt|webvtt|vtt)/.test(c)) return "webvtt";
  if (/^(ssa|ass)/.test(c)) return c.startsWith("ssa") ? "ssa" : "ass";
  if (/^(tx3g|mov_text)/.test(c)) return "mov_text";
  if (/^(hdmv_pgs|pgs|sup)/.test(c)) return "pgssub";
  if (/^(dvd_sub|dvdsub|vobsub)/.test(c)) return "dvdsub";
  return c;
}

const TEXT_SUBTITLES = new Set(["subrip", "webvtt", "ass", "ssa", "mov_text", "text"]);

/** 杜比视界的基础层兼容号（播放器只给档位）：P5 = 0（不兼容），P7 = 6，P8 / P10 看传输函数（PQ = 1、HLG = 4、SDR = 2），P9 = 2 */
export function dolbyCompat(profile: number, transferFunction: number | undefined): number {
  if (profile === 5) return 0;
  if (profile === 7) return 6;
  if (profile === 9) return 2;
  if (transferFunction === 18) return 4;
  if (transferFunction === 16) return 1;
  if (transferFunction === 1 || transferFunction === 6 || transferFunction === 14 || transferFunction === 15) return 2;
  return 1; // 不知道：P8 大多是 HDR10 基础层
}

function videoStream(t: ProbeTrack, index: number): MediaStream {
  const s: MediaStream = {
    Type: "Video",
    Index: index,
    Codec: normalizeCodec(t.codec, "video"),
    Width: t.width,
    Height: t.height,
    BitDepth: t.bitDepth ?? undefined,
    BitRate: t.bitRate,
    RealFrameRate: t.frameRate ?? undefined,
    AverageFrameRate: t.frameRate ?? undefined,
  };
  if (t.colorPrimaries === 9) s.ColorPrimaries = "bt2020";
  if (t.transferFunction === 16) s.ColorTransfer = "smpte2084";
  else if (t.transferFunction === 18) s.ColorTransfer = "arib-std-b67";
  s.VideoRange = t.transferFunction === 16 || t.transferFunction === 18 ? "HDR" : "SDR";
  const dv = t.dolbyVision;
  if (dv) {
    s.ExtendedVideoType = "DolbyVision";
    s.ExtendedVideoSubType = `DoviProfile${dv.profile}${dolbyCompat(dv.profile, t.transferFunction)}`;
  }
  return s;
}

function audioStream(t: ProbeTrack, index: number): MediaStream {
  const codec = normalizeCodec(t.codec, "audio");
  // 全景声 / DTS:X：Emby 那边靠描述文字认（dolby.ts 的 spatialFormatOf），这里照样写进描述
  const spatial = t.spatialFormat === "dtsX" ? "DTS:X" : t.spatialFormat ? "Dolby Atmos" : "";
  const title = [t.name ?? "", spatial].filter(Boolean).join(" ");
  return {
    Type: "Audio",
    Index: index,
    Codec: spatial === "DTS:X" ? "dts" : spatial ? (t.spatialFormat === "trueHDAtmos" ? "truehd" : "eac3") : codec,
    Channels: t.channels,
    SampleRate: t.sampleRate,
    BitRate: t.bitRate,
    Language: t.language ?? undefined,
    Title: title || undefined,
    DisplayTitle: title || undefined,
    IsDefault: t.selected === true,
  };
}

function subtitleStream(t: ProbeTrack, index: number): MediaStream {
  const codec = normalizeCodec(t.codec, "subtitle");
  return {
    Type: "Subtitle",
    Index: index,
    Codec: codec,
    Language: t.language ?? undefined,
    Title: t.name || undefined,
    IsExternal: false,
    IsTextSubtitleStream: TEXT_SUBTITLES.has(codec),
    DeliveryMethod: "Embed",
    IsDefault: t.selected === true,
  };
}

/**
 * 读出来的轨道 → Emby 样子的片源：MediaStreams 按 Emby 的字段写，序号按「视频、音频、字幕」各自的出现顺序连着排
 * （tracks.ts 按「第 n 条内封音轨 = 播放器第 n 条」对轨道，这里的顺序和播放器的一致）。读不出来（null）时只有地址
 */
export function mediaSourceFromProbe(target: DirectTarget, probe: ProbeInfo | null): MediaSource {
  const streams: MediaStream[] = [];
  const tracks = probe?.tracks ?? [];
  for (const kind of ["video", "audio", "subtitle"] as const) {
    for (const t of tracks.filter((x) => x.kind === kind)) {
      const index = streams.length;
      streams.push(kind === "video" ? videoStream(t, index) : kind === "audio" ? audioStream(t, index) : subtitleStream(t, index));
    }
  }
  const audios = streams.filter((s) => s.Type === "Audio");
  const defaultAudio = audios.find((a) => a.IsDefault) ?? audios[0];
  const defaultSubtitle = streams.find((s) => s.Type === "Subtitle" && s.IsDefault);
  const bitrate = tracks.reduce((sum, t) => sum + (t.kind === "video" || t.kind === "audio" ? (t.bitRate ?? 0) : 0), 0);
  const duration = probe?.duration ?? null;
  return {
    Id: "direct",
    Name: target.title,
    Path: target.location,
    Protocol: target.kind === "url" ? "Http" : "File",
    Container: extensionOf(target.location),
    Bitrate: bitrate > 0 ? bitrate : undefined,
    RunTimeTicks: duration && duration > 0 ? Math.round(duration * TICKS_PER_SECOND) : undefined,
    SupportsDirectPlay: true,
    SupportsDirectStream: true,
    SupportsTranscoding: false,
    MediaStreams: streams,
    DefaultAudioStreamIndex: defaultAudio?.Index,
    DefaultSubtitleStreamIndex: defaultSubtitle?.Index ?? -1,
  };
}

/** 播放记录：看到哪（下次接着看）、片长；DirectApi 收到「进度上报」时调 */
export type DirectProgress = (positionSeconds: number, runtimeSeconds: number | null) => void;

/**
 * 播放流程要的接口（SessionApi）的直接播放版：
 *   - 播放信息：第一次要时探测一次（之后都用同一个结果）；要转码（关掉直连）时给不出地址——没有服务器能转码
 *   - 地址：链接直接用（deliveryOf 对 Http 片源用 Path）；本机文件的「直放地址」就是路径
 *   - 没有外挂字幕、没有登录请求头；「进度上报」改成记播放记录
 */
export class DirectApi implements SessionApi {
  private source: Promise<MediaSource> | null = null;

  constructor(
    private readonly target: DirectTarget,
    private readonly probe: () => Promise<ProbeInfo | null>,
    private readonly onProgress: DirectProgress = () => undefined,
  ) {}

  /** 探测的结果（片源）；探测出错算「读不出来」。读出来的记住，没读出来的不记（点重试时再读一次） */
  sourceInfo(): Promise<MediaSource> {
    if (this.source) return this.source;
    const pending: Promise<MediaSource> = this.probe()
      .catch(() => null)
      .then((p) => {
        if (p === null && this.source === pending) this.source = null;
        return mediaSourceFromProbe(this.target, p);
      });
    this.source = pending;
    return pending;
  }

  async playbackInfo(_itemId: string, body: PlaybackInfoBody): Promise<PlaybackInfoResponse> {
    const source = await this.sourceInfo();
    if (!body.EnableDirectPlay && !body.EnableDirectStream) return { MediaSources: [{ ...source, SupportsDirectPlay: false, SupportsDirectStream: false }] };
    return { MediaSources: [source] };
  }

  mediaUrl(url: string): string {
    return url;
  }

  staticStreamUrl(): string {
    return this.target.location;
  }

  subtitleUrl(): string {
    return "";
  }

  fetchText(): Promise<string> {
    return Promise.reject(new Error("直接播放的片子没有外挂字幕"));
  }

  streamHeaders(): Record<string, string> {
    return {};
  }

  private record(report: PlaybackReport): Promise<void> {
    const runtime = report.RunTimeTicks && report.RunTimeTicks > 0 ? report.RunTimeTicks / TICKS_PER_SECOND : null;
    this.onProgress(report.PositionTicks / TICKS_PER_SECOND, runtime);
    return Promise.resolve();
  }

  reportStart(report: PlaybackReport): Promise<void> {
    return this.record(report);
  }

  reportProgress(report: PlaybackReport): Promise<void> {
    return this.record(report);
  }

  reportStopped(report: PlaybackReport): Promise<void> {
    return this.record(report);
  }
}

// ---------- 播放记录（最近放过的链接 / 文件，下次接着看） ----------

export interface DirectHistoryEntry extends DirectTarget {
  /** 看到第几秒 */
  position: number;
  /** 片长（秒）；不知道是 0 */
  duration: number;
  /** 最后放的时间（毫秒） */
  at: number;
}

const HISTORY_KEY = "emby.directHistory";
const HISTORY_MAX = 30;

export interface HistoryStore {
  get<T>(key: string): T | null;
  set<T>(key: string, value: T): void;
}

function isEntry(v: unknown): v is DirectHistoryEntry {
  const e = v as Partial<DirectHistoryEntry> | null;
  return !!e && typeof e === "object" && (e.kind === "url" || e.kind === "file") && typeof e.location === "string" && !!e.location;
}

/**
 * 最近放过的（最近的在前，最多 30 条）；同一个地址（或同一个书签）只留一条。
 * onDrop：一条记录被删掉 / 挤出去 / 换了新书签时调（App 里用它删掉不再用的文件书签）
 */
export class DirectHistory {
  constructor(
    private readonly store: HistoryStore,
    private readonly now: () => number,
    private readonly onDrop: (entry: DirectHistoryEntry) => void = () => undefined,
  ) {}

  list(): DirectHistoryEntry[] {
    const raw = this.store.get<unknown>(HISTORY_KEY);
    return Array.isArray(raw)
      ? raw.filter(isEntry).map((e) => ({
          kind: e.kind,
          location: e.location,
          title: typeof e.title === "string" && e.title ? e.title : titleOf(e.location),
          position: Number(e.position) || 0,
          duration: Number(e.duration) || 0,
          at: Number(e.at) || 0,
          ...(typeof e.bookmark === "string" && e.bookmark ? { bookmark: e.bookmark } : {}),
        }))
      : [];
  }

  /** 这个地址（或这个书签）的记录 */
  find(location: string, bookmark?: string): DirectHistoryEntry | null {
    return this.list().find((e) => e.location === location || (!!bookmark && e.bookmark === bookmark)) ?? null;
  }

  /** 放了 / 进度变了：挪到最前面（没给新书签的沿用原来的） */
  touch(target: DirectTarget, position: number, duration: number | null): void {
    const prev = this.find(target.location, target.bookmark);
    const bookmark = target.bookmark ?? prev?.bookmark;
    const entry: DirectHistoryEntry = {
      kind: target.kind,
      location: target.location,
      title: target.title,
      position: Math.max(0, position),
      duration: duration && duration > 0 ? duration : (prev?.duration ?? 0),
      at: this.now(),
      ...(bookmark ? { bookmark } : {}),
    };
    const same = (e: DirectHistoryEntry) => e.location === target.location || (!!bookmark && e.bookmark === bookmark);
    const all = [entry, ...this.list().filter((e) => !same(e))];
    this.store.set(HISTORY_KEY, all.slice(0, HISTORY_MAX));
    const dropped = all.slice(HISTORY_MAX);
    if (prev?.bookmark && prev.bookmark !== bookmark) dropped.push(prev);
    for (const e of dropped) this.onDrop(e);
  }

  remove(location: string): void {
    const list = this.list();
    this.store.set(
      HISTORY_KEY,
      list.filter((e) => e.location !== location),
    );
    for (const e of list) if (e.location === location) this.onDrop(e);
  }

  clear(): void {
    const list = this.list();
    this.store.set(HISTORY_KEY, []);
    for (const e of list) this.onDrop(e);
  }
}

/** 接着看的位置：看到最后 3% 以内（或不到 10 秒）的从头放 */
export function resumePosition(entry: Pick<DirectHistoryEntry, "position" | "duration"> | null): number {
  if (!entry || entry.position < 10) return 0;
  if (entry.duration > 0 && entry.position >= entry.duration * 0.97) return 0;
  return entry.position;
}
