// 从 Emby 的 MediaStream 里认出：杜比视界档位（单层 / 双层）、HDR 类型、全景声 / DTS:X，以及给人看的轨道名。
//
// 服务器字段（Emby 4.10.2 OpenAPI）：
//   ExtendedVideoType     None / Hdr10 / Hdr10Plus / HyperLogGamma / DolbyVision
//   ExtendedVideoSubType  DoviProfile76 / DoviProfile81 / DoviProfile50 …：两位数字 = 杜比视界档位 + 基础层兼容号
//   VideoRange / ColorTransfer（smpte2084 = PQ，arib-std-b67 = HLG）、CodecTag（dvhe / dvh1 … 是杜比视界的封装标记）
// 全景声 Emby 没有专门的字段，只能看音轨的 Profile / DisplayTitle / Title 里的字（ffprobe 给 TrueHD 写「Dolby TrueHD + Dolby Atmos」、
// 给 E-AC3 写「Dolby Digital Plus + Dolby Atmos」、给 DTS 写「DTS-HD MA + DTS:X」）。
// 这些都是「服务器说的」；真正打开后以播放器报的为准（见 output.ts）。纯逻辑，离线自测见 _selftest/emby-core.test.ts。

import { languageName } from "./lang";
import type { MediaSource, MediaStream } from "./types";

export type HdrKind = "dolbyVision" | "hdr10plus" | "hdr10" | "hlg" | "sdr";
export type SpatialFormat = "trueHDAtmos" | "eac3JOC" | "dtsX";

export interface DolbyVisionInfo {
  /** 档位（5 / 7 / 8 …）；认不出是 null */
  profile: number | null;
  /** 基础层兼容号：1 = HDR10、2 = SDR、4 = HLG、6 = HDR10（P7）、0 = 不兼容（P5）；认不出是 null */
  compat: number | null;
  /** 双层（基础层 + 增强层）：P7 等是；P5 / P8 / P9 不是；认不出是 null */
  dualLayer: boolean | null;
}

export interface VideoFacts {
  index: number;
  codec: string;
  width: number;
  height: number;
  bitDepth: number;
  hdr: HdrKind;
  dv: DolbyVisionInfo | null;
  /** 不按杜比视界解读时，画面本身（基础层）是哪种：P8.1 → hdr10，P8.4 → hlg，P5 → null（没有可直接显示的基础层） */
  baseLayer: HdrKind | null;
}

export interface AudioFacts {
  index: number;
  codec: string;
  channels: number;
  sampleRate: number;
  spatial: SpatialFormat | null;
  /** DTS:X IMAX（播放器的空间输出不支持） */
  imax: boolean;
  language: string;
  label: string;
}

export interface SourceFacts {
  container: string;
  video: VideoFacts | null;
  audio: AudioFacts | null;
}

const DUAL_LAYER_PROFILES = new Set([0, 1, 2, 3, 4, 6, 7]);
const DV_CODEC_TAGS = new Set(["dvhe", "dvh1", "dav1", "dvav", "dva1"]);

function lower(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function num(value: unknown): number {
  return typeof value === "number" && isFinite(value) ? value : 0;
}

function textOf(stream: MediaStream): string {
  return [stream.Profile, stream.DisplayTitle, stream.Title, stream.ExtendedVideoSubTypeDescription].filter((t) => typeof t === "string").join(" ");
}

/** 杜比视界：先看 ExtendedVideoSubType，再看描述文字，最后看封装标记；都不是返回 null */
export function dolbyVisionOf(stream: MediaStream | undefined | null): DolbyVisionInfo | null {
  if (!stream) return null;
  const sub = /^DoviProfile(\d)(\d)$/i.exec((stream.ExtendedVideoSubType ?? "").trim());
  if (sub) {
    const profile = Number(sub[1]);
    return { profile, compat: Number(sub[2]), dualLayer: DUAL_LAYER_PROFILES.has(profile) };
  }
  const text = textOf(stream);
  const isDv = lower(stream.ExtendedVideoType) === "dolbyvision" || /dolby\s*vision|\bdovi\b/i.test(text) || DV_CODEC_TAGS.has(lower(stream.CodecTag));
  if (!isDv) return null;
  const m = /profile\s*(\d{1,2})(?:\.(\d))?/i.exec(text);
  if (!m) return { profile: null, compat: null, dualLayer: null };
  const profile = Number(m[1]);
  return { profile, compat: m[2] !== undefined ? Number(m[2]) : null, dualLayer: profile <= 9 ? DUAL_LAYER_PROFILES.has(profile) : false };
}

/** 基础层兼容号 → 基础层是哪种画面 */
function baseLayerOf(dv: DolbyVisionInfo): HdrKind | null {
  switch (dv.compat) {
    case 1:
    case 6:
      return "hdr10";
    case 2:
      return "sdr";
    case 4:
      return "hlg";
    case 0:
      return null;
    default:
      return dv.profile === 5 ? null : "hdr10"; // 认不出兼容号：P5 没有可显示的基础层，其余大多是 HDR10
  }
}

/** 不看杜比视界时的 HDR 类型 */
function plainHdrOf(stream: MediaStream): HdrKind {
  const ext = lower(stream.ExtendedVideoType);
  if (ext === "hdr10plus") return "hdr10plus";
  if (ext === "hdr10") return "hdr10";
  if (ext === "hyperloggamma") return "hlg";
  const transfer = lower(stream.ColorTransfer);
  if (transfer === "smpte2084") return "hdr10";
  if (transfer === "arib-std-b67") return "hlg";
  return lower(stream.VideoRange) === "hdr" ? "hdr10" : "sdr";
}

export function videoFactsOf(stream: MediaStream | undefined | null): VideoFacts | null {
  if (!stream) return null;
  const dv = dolbyVisionOf(stream);
  return {
    index: num(stream.Index),
    codec: lower(stream.Codec),
    width: num(stream.Width),
    height: num(stream.Height),
    bitDepth: num(stream.BitDepth),
    hdr: dv ? "dolbyVision" : plainHdrOf(stream),
    dv,
    baseLayer: dv ? baseLayerOf(dv) : plainHdrOf(stream),
  };
}

/** 全景声 / DTS:X：看编码 + 描述文字 */
export function spatialFormatOf(stream: MediaStream | undefined | null): SpatialFormat | null {
  if (!stream) return null;
  const codec = lower(stream.Codec);
  const text = textOf(stream);
  if (codec === "truehd" || codec === "mlp") return /atmos/i.test(text) ? "trueHDAtmos" : null;
  if (codec === "eac3" || codec === "ec3" || codec === "ec-3") return /atmos|\bjoc\b/i.test(text) ? "eac3JOC" : null;
  if (codec === "dts" || codec === "dca") return /dts[:\s-]?x\b/i.test(text) ? "dtsX" : null;
  return null;
}

const VIDEO_CODEC_NAMES: Record<string, string> = { hevc: "HEVC", h265: "HEVC", h264: "H.264", avc: "H.264", av1: "AV1", vp9: "VP9", mpeg2video: "MPEG-2", vc1: "VC-1" };
const AUDIO_CODEC_NAMES: Record<string, string> = {
  truehd: "TrueHD",
  eac3: "E-AC3",
  ac3: "AC3",
  dts: "DTS",
  dca: "DTS",
  aac: "AAC",
  flac: "FLAC",
  alac: "ALAC",
  opus: "Opus",
  vorbis: "Vorbis",
  mp3: "MP3",
  pcm_s16le: "PCM",
  pcm_s24le: "PCM",
};

export function channelsLabel(channels: number): string {
  if (channels >= 8) return "7.1";
  if (channels === 7) return "6.1";
  if (channels === 6) return "5.1";
  if (channels === 2) return "立体声";
  if (channels === 1) return "单声道";
  return channels > 0 ? `${channels} 声道` : "";
}

export function spatialLabel(format: SpatialFormat): string {
  return format === "dtsX" ? "DTS:X" : "全景声";
}

/** 音轨给人看的名字：「TrueHD 全景声 7.1」「E-AC3 全景声 5.1」「AAC 立体声」（语言另外显示） */
export function audioLabel(stream: MediaStream): string {
  const codec = AUDIO_CODEC_NAMES[lower(stream.Codec)] ?? (stream.Codec ?? "").toUpperCase();
  const spatial = spatialFormatOf(stream);
  const parts = [codec];
  if (spatial === "trueHDAtmos" || spatial === "eac3JOC") parts.push("全景声");
  if (spatial === "dtsX") parts[0] = "DTS:X";
  const ch = channelsLabel(num(stream.Channels));
  if (ch) parts.push(ch);
  return parts.filter(Boolean).join(" ");
}

/** 视频编码给人看的名字：hevc → HEVC、h264 → H.264 */
export function videoCodecName(codec: string): string {
  const key = lower(codec);
  return VIDEO_CODEC_NAMES[key] ?? key.toUpperCase();
}

export function resolutionLabel(width: number, height: number): string {
  if (width >= 3800 || height >= 2100) return "4K";
  if (width >= 2500 || height >= 1400) return "2K";
  if (width >= 1900 || height >= 1000) return "1080p";
  if (width >= 1260 || height >= 700) return "720p";
  return height > 0 ? `${height}p` : "";
}

export function dolbyVisionLabel(dv: DolbyVisionInfo): string {
  if (dv.profile === null) return "杜比视界";
  const p = dv.compat !== null ? `P${dv.profile}.${dv.compat}` : `P${dv.profile}`;
  return dv.dualLayer ? `杜比视界 ${p}（双层）` : `杜比视界 ${p}`;
}

export function hdrLabel(kind: HdrKind | null): string {
  switch (kind) {
    case "hdr10plus":
      return "HDR10+";
    case "hdr10":
      return "HDR10";
    case "hlg":
      return "HLG";
    case "sdr":
      return "SDR";
    case "dolbyVision":
      return "杜比视界";
    default:
      return "";
  }
}

/** 画面给人看的名字：「4K HEVC 10bit · 杜比视界 P8.1」 */
export function videoLabel(facts: VideoFacts): string {
  const head = [resolutionLabel(facts.width, facts.height), videoCodecName(facts.codec), facts.bitDepth > 8 ? `${facts.bitDepth}bit` : ""]
    .filter(Boolean)
    .join(" ");
  const range = facts.dv ? dolbyVisionLabel(facts.dv) : facts.hdr === "sdr" ? "" : hdrLabel(facts.hdr);
  return range ? `${head} · ${range}` : head;
}

export function streamsOf(source: MediaSource | null | undefined, type: "Video" | "Audio" | "Subtitle"): MediaStream[] {
  return (source?.MediaStreams ?? []).filter((s) => s.Type === type);
}

/** 片源的事实：容器、画面、选中的音轨（audioIndex 不传就用服务器给的默认音轨） */
export function sourceFacts(source: MediaSource, audioIndex?: number | null): SourceFacts {
  const video = streamsOf(source, "Video")[0];
  const audios = streamsOf(source, "Audio");
  const wanted = audioIndex ?? source.DefaultAudioStreamIndex;
  const audio = audios.find((a) => a.Index === wanted) ?? audios.find((a) => a.IsDefault) ?? audios[0];
  const spatial = spatialFormatOf(audio);
  return {
    container: lower((source.Container ?? "").split(",")[0]),
    video: videoFactsOf(video),
    audio: audio
      ? {
          index: num(audio.Index),
          codec: lower(audio.Codec),
          channels: num(audio.Channels),
          sampleRate: num(audio.SampleRate),
          spatial,
          imax: spatial === "dtsX" && /imax/i.test(textOf(audio)),
          language: languageName(audio),
          label: audioLabel(audio),
        }
      : null,
  };
}
