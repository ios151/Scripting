// 音轨 / 字幕：列表怎么显示、默认选哪条、Emby 的流序号怎么对上播放器的轨道 id、选中一条字幕要怎么显示。
//
// 对轨道的办法：直连时播放器读的是同一个文件，内封的同类轨道顺序一致——Emby 里第 n 条内封音轨 = 播放器报的第 n 条音轨。
// 两边数量对不上时再按「语言 + 编码」找唯一的一条，找不到就说找不到，不乱选。
// 字幕：内封的交给播放器选轨；外挂文本字幕取回文本 loadSubtitles；内封文本字幕播放器里找不到时也能让服务器抽出来当外挂
// （官方 wiki「Subtitles」：文本字幕可以按 srt / vtt 下载）；位图外挂字幕只能让服务器烧进画面（要转码，先问用户）。
// 纯逻辑，离线自测见 _selftest/emby-core.test.ts。

import { audioLabel, streamsOf } from "./dolby";
import { languageName } from "./lang";
import type { MediaSource, MediaStream } from "./types";

export { languageName };

export interface TrackChoice {
  /** Emby 的流序号 */
  index: number;
  label: string;
  language: string;
  isDefault: boolean;
  isForced: boolean;
  external: boolean;
  /** 字幕是文本（能下载成 srt / ass） */
  text: boolean;
  codec: string;
}

/** 播放器报的轨道（VideoPlaybackTrack 的子集） */
export interface PlayerTrack {
  id: string;
  kind: string;
  language?: string | null;
  codec?: string;
  selected?: boolean;
}

export type SubtitleFormat = "srt" | "vtt" | "ass" | "ssa";

export type SubtitleAction =
  | { kind: "off" }
  | { kind: "embedded"; trackId: string }
  | { kind: "external"; url: string; format: SubtitleFormat }
  | { kind: "burnIn" }
  | { kind: "unavailable"; reason: string };

const BITMAP_SUBTITLES = new Set(["pgssub", "pgs", "sup", "dvdsub", "vobsub", "dvbsub", "dvb_subtitle", "hdmv_pgs_subtitle"]);

function lower(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function isTextSubtitle(stream: MediaStream): boolean {
  if (typeof stream.IsTextSubtitleStream === "boolean") return stream.IsTextSubtitleStream;
  return !BITMAP_SUBTITLES.has(lower(stream.Codec));
}

const SUB_CODEC_NAMES: Record<string, string> = { subrip: "SRT", srt: "SRT", ass: "ASS", ssa: "SSA", vtt: "VTT", webvtt: "VTT", mov_text: "文本", pgssub: "PGS", dvdsub: "VobSub", dvbsub: "DVB" };

function joinLabel(parts: string[]): string {
  return parts.filter(Boolean).join(" · ");
}

function choiceOf(stream: MediaStream, label: string): TrackChoice {
  return {
    index: typeof stream.Index === "number" ? stream.Index : -1,
    label,
    language: languageName(stream),
    isDefault: stream.IsDefault === true,
    isForced: stream.IsForced === true,
    external: stream.IsExternal === true,
    text: isTextSubtitle(stream),
    codec: lower(stream.Codec),
  };
}

export function audioChoices(source: MediaSource | null): TrackChoice[] {
  return streamsOf(source, "Audio").map((s) => choiceOf(s, joinLabel([languageName(s), (s.Title ?? "").trim(), audioLabel(s)])));
}

export function subtitleChoices(source: MediaSource | null): TrackChoice[] {
  return streamsOf(source, "Subtitle").map((s) =>
    choiceOf(
      s,
      joinLabel([
        languageName(s) || "未知语言",
        (s.Title ?? "").trim(),
        s.IsForced ? "强制" : "",
        SUB_CODEC_NAMES[lower(s.Codec)] ?? (s.Codec ?? "").toUpperCase(),
        s.IsExternal ? "外挂" : "",
      ]),
    ),
  );
}

/** 默认音轨：服务器算好的（按用户的语言偏好）→ 标了默认的 → 第一条；没有音轨返回 null */
export function defaultAudioIndex(source: MediaSource | null): number | null {
  const audios = streamsOf(source, "Audio");
  if (audios.length === 0) return null;
  const wanted = source?.DefaultAudioStreamIndex;
  const hit = audios.find((a) => a.Index === wanted) ?? audios.find((a) => a.IsDefault) ?? audios[0];
  return typeof hit.Index === "number" ? hit.Index : null;
}

/** 默认字幕：服务器按用户的字幕设置算好的；没有 / 对不上返回 -1（不显示） */
export function defaultSubtitleIndex(source: MediaSource | null): number {
  const wanted = source?.DefaultSubtitleStreamIndex;
  if (typeof wanted !== "number" || wanted < 0) return -1;
  return streamsOf(source, "Subtitle").some((s) => s.Index === wanted) ? wanted : -1;
}

/** Emby 的流序号 → 播放器的轨道 id；对不上返回 null */
export function playerTrackId(source: MediaSource | null, kind: "audio" | "subtitle", embyIndex: number, tracks: readonly PlayerTrack[]): string | null {
  const embedded = streamsOf(source, kind === "audio" ? "Audio" : "Subtitle")
    .filter((s) => s.IsExternal !== true)
    .sort((a, b) => (a.Index ?? 0) - (b.Index ?? 0));
  const pos = embedded.findIndex((s) => s.Index === embyIndex);
  if (pos < 0) return null;
  const mine = tracks.filter((t) => t.kind === kind);
  if (mine.length === embedded.length) return mine[pos]?.id ?? null;
  // 数量对不上（播放器没报某些轨道）：按语言 + 编码找唯一的一条（编码按「一家」比：Emby 写 subrip、播放器写 srt）
  const target = embedded[pos];
  const lang = lower(target.Language);
  const codec = lower(target.Codec);
  const family = codecFamily(codec);
  const sameCodec = (c: string) => family === codecFamily(c) || c.includes(codec) || codec.includes(c);
  const same = mine.filter((t) => lower(t.language) === lang && (!codec || !t.codec || sameCodec(lower(t.codec))));
  return same.length === 1 ? same[0].id : null;
}

/** 编码名归一到「一家」：Emby 和播放器的写法不一样（subrip / srt、webvtt / wvtt、eac3 / ec-3、truehd / mlpa …） */
export function codecFamily(codec: string | null | undefined): string {
  const c = lower(codec);
  if (/^(subrip|srt)$/.test(c)) return "srt";
  if (/^(webvtt|wvtt|vtt)$/.test(c)) return "vtt";
  if (/^(ass|ssa)$/.test(c)) return "ass";
  if (/^(mov_text|tx3g)$/.test(c)) return "tx3g";
  if (/pgs|^sup$/.test(c)) return "pgs";
  if (/dvd_?sub|vobsub/.test(c)) return "vobsub";
  if (/^(eac3|ec-3|ec3|e-ac-3)$/.test(c)) return "eac3";
  if (/^(ac3|ac-3)$/.test(c)) return "ac3";
  if (/^(truehd|mlp|mlpa)$/.test(c)) return "truehd";
  if (/^(dts|dca)/.test(c)) return "dts";
  if (/^(aac|mp4a)/.test(c)) return "aac";
  return c;
}

/** 字幕文本要什么格式：ASS / SSA 保留样式，VTT 原样，其余让服务器转成 SRT */
export function subtitleFormatFor(codec: string): SubtitleFormat {
  const c = lower(codec);
  if (c === "ass") return "ass";
  if (c === "ssa") return "ssa";
  if (c === "vtt" || c === "webvtt") return "vtt";
  return "srt";
}

export interface SubtitleContext {
  itemId: string;
  tracks: readonly PlayerTrack[];
  /** 服务器在转码（HLS）：内封字幕播放器读不到，只能外挂或烧录 */
  transcoding: boolean;
  /** 服务器给的相对地址 → 完整地址（带令牌） */
  mediaUrl(serverUrl: string): string;
  /** 自己拼的字幕下载地址 */
  subtitleUrl(itemId: string, mediaSourceId: string, index: number, format: SubtitleFormat): string;
  /** 有服务器能帮忙（抽出内封字幕给下载、烧进画面）；直接放的链接 / 文件没有（false）。不填 = 有 */
  server?: boolean;
}

/** 选中第 index 条字幕要怎么显示（-1 = 关） */
export function subtitleAction(source: MediaSource | null, index: number, ctx: SubtitleContext): SubtitleAction {
  if (index < 0) return { kind: "off" };
  const stream = streamsOf(source, "Subtitle").find((s) => s.Index === index);
  if (!stream || !source) return { kind: "unavailable", reason: "找不到这条字幕" };
  const text = isTextSubtitle(stream);
  const format = subtitleFormatFor(stream.Codec ?? "");
  const download = (): SubtitleAction => {
    if (stream.DeliveryMethod === "External" && stream.DeliveryUrl) return { kind: "external", url: ctx.mediaUrl(stream.DeliveryUrl), format };
    return { kind: "external", url: ctx.subtitleUrl(ctx.itemId, source.Id ?? "", index, format), format };
  };
  // 没有服务器（直接放的链接 / 文件）：只能用播放器里的内封字幕，下载、烧进画面都做不了
  const server = ctx.server !== false;
  if (stream.IsExternal || ctx.transcoding) {
    if (!server) return { kind: "unavailable", reason: "这条字幕放不了" };
    return text ? download() : { kind: "burnIn" };
  }
  const trackId = playerTrackId(source, "subtitle", index, ctx.tracks);
  if (trackId) return { kind: "embedded", trackId };
  if (!server) return { kind: "unavailable", reason: "播放器里没找到这条字幕" };
  return text ? download() : { kind: "burnIn" };
}
