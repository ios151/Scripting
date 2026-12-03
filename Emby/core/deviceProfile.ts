// 生成 PlaybackInfo 里的 DeviceProfile：如实告诉服务器这台设备能直接放什么。
// 杜比相关的容器 / 编码（MKV、HEVC、TrueHD、E-AC3、DTS）要声明在 DirectPlayProfiles 里，否则服务器会判「不支持」去转码。
// 结构和字段名照 Emby 4.10.2 OpenAPI 的 DeviceProfile / DirectPlayProfile / TranscodingProfile / SubtitleProfile。
//
// 能直放什么取自新文档（docs/Scripting Documentation/video_playback/zh.md「格式与输出」）：
//   原生：MP4 / MKV / MOV / WebM 解封装；H.264 / HEVC / AV1 / VP9；AAC / AC3 / EAC3 / TrueHD / DTS / FLAC / ALAC / Opus / Vorbis / MP3
//   系统（原生不可用时）：只报 AVPlayer 稳妥能放的 MP4 / MOV + H.264 / HEVC + AAC / AC3 / EAC3 / ALAC / FLAC / MP3
// 双层杜比视界能不能放，DeviceProfile 表达不了（条件里没有档位这一项），由 route.ts 在客户端判断。
// 纯逻辑，离线自测见 _selftest/emby-core.test.ts。

import type { DeviceCaps } from "./capabilities";

export interface DirectPlayProfile {
  Container: string;
  Type: "Video" | "Audio";
  VideoCodec?: string;
  AudioCodec?: string;
}

export interface TranscodingProfile {
  Container: string;
  Type: "Video" | "Audio";
  VideoCodec: string;
  AudioCodec: string;
  Protocol: string;
  Context: "Streaming" | "Static";
  MaxAudioChannels: string;
  MinSegments: number;
  BreakOnNonKeyFrames: boolean;
}

export interface SubtitleProfile {
  Format: string;
  Method: "Embed" | "External" | "Encode" | "Hls";
}

export interface DeviceProfile {
  Name: string;
  MaxStreamingBitrate: number;
  MusicStreamingTranscodingBitrate: number;
  DirectPlayProfiles: DirectPlayProfile[];
  TranscodingProfiles: TranscodingProfile[];
  ContainerProfiles: never[];
  CodecProfiles: never[];
  SubtitleProfiles: SubtitleProfile[];
}

export const NATIVE_CONTAINERS = ["mp4", "m4v", "mov", "mkv", "webm"];
export const NATIVE_VIDEO = ["h264", "hevc", "av1", "vp9"];
export const NATIVE_AUDIO = ["aac", "ac3", "eac3", "truehd", "dts", "flac", "alac", "opus", "vorbis", "mp3"];

export const SYSTEM_CONTAINERS = ["mp4", "m4v", "mov"];
export const SYSTEM_VIDEO = ["h264", "hevc"];
export const SYSTEM_AUDIO = ["aac", "ac3", "eac3", "alac", "flac", "mp3"];

/** 内封字幕：原生 / 转封装的字幕读取器能读的（文本 + 位图） */
const EMBED_SUBTITLES_NATIVE = ["srt", "subrip", "ass", "ssa", "vtt", "webvtt", "mov_text", "pgssub", "dvdsub"];
/** 系统播放只认 MP4 里的文本字幕 */
const EMBED_SUBTITLES_SYSTEM = ["mov_text", "vtt", "webvtt"];
/** 外挂字幕：脚本取回文本后 loadSubtitles（srt / vtt / ass / ssa）；位图字幕不报外挂，服务器会改成烧录（要转码） */
const EXTERNAL_SUBTITLES = ["srt", "subrip", "ass", "ssa", "vtt", "webvtt"];

/** 「原画」：给足 200 Mbps，4K 原盘也不会因为码率被判转码 */
export const ORIGINAL_BITRATE = 200_000_000;

export function buildDeviceProfile(caps: DeviceCaps, maxBitrate: number = ORIGINAL_BITRATE): DeviceProfile {
  const native = caps.native;
  const containers = native ? NATIVE_CONTAINERS : SYSTEM_CONTAINERS;
  const video = native ? NATIVE_VIDEO : SYSTEM_VIDEO;
  const audio = native ? NATIVE_AUDIO : SYSTEM_AUDIO;
  const embed = native ? EMBED_SUBTITLES_NATIVE : EMBED_SUBTITLES_SYSTEM;
  const bitrate = maxBitrate > 0 ? Math.round(maxBitrate) : ORIGINAL_BITRATE;
  return {
    Name: "Scripting Emby",
    MaxStreamingBitrate: bitrate,
    MusicStreamingTranscodingBitrate: 192_000,
    DirectPlayProfiles: [
      { Container: containers.join(","), Type: "Video", VideoCodec: video.join(","), AudioCodec: audio.join(",") },
      { Container: audio.join(","), Type: "Audio" },
    ],
    // 要转码时：HLS（MPEG-TS 分片）+ H.264 + AAC / AC3 / EAC3，交给系统播放（不带请求头的 HLS 走系统）
    TranscodingProfiles: [
      {
        Container: "ts",
        Type: "Video",
        VideoCodec: "h264",
        AudioCodec: "aac,ac3,eac3",
        Protocol: "hls",
        Context: "Streaming",
        MaxAudioChannels: "6",
        MinSegments: 1,
        BreakOnNonKeyFrames: true,
      },
    ],
    ContainerProfiles: [],
    CodecProfiles: [],
    SubtitleProfiles: [
      ...embed.map((Format) => ({ Format, Method: "Embed" as const })),
      ...EXTERNAL_SUBTITLES.map((Format) => ({ Format, Method: "External" as const })),
    ],
  };
}
