// 服务器这一侧怎么给：直接播放 / 直接串流 / 转码，选哪个版本，播放地址是什么，转码的原因说人话。
// 顺序照官方 wiki「Playback Guidelines」：能直接播放的先，其次直接串流，最后才转码。
// 字段照 Emby 4.10.2 OpenAPI 的 MediaSourceInfo；TranscodeReasons 的取值照 TranscodeReason 枚举。
// 纯逻辑，离线自测见 _selftest/emby-core.test.ts。

import { queryParam } from "./server";
import type { MediaSource, PlayMethod, PlaybackInfoResponse } from "./types";

export interface Delivery {
  method: PlayMethod;
  /** 完整的播放地址（已带令牌） */
  url: string;
  /** 服务器转码出来的 HLS */
  isHls: boolean;
  /** 服务器要求带的请求头（远程 .strm 之类才有） */
  headers: Record<string, string>;
  /** 转码的原因（中文）；不转码是空数组 */
  reasons: string[];
}

export interface UrlBuilders {
  /** 服务器给的相对地址 → 完整地址（带令牌） */
  mediaUrl(serverUrl: string): string;
  /** 自己拼的直放地址（服务器没给 DirectStreamUrl 时） */
  staticUrl(source: MediaSource): string;
}

const REASONS: Record<string, string> = {
  ContainerNotSupported: "容器格式不支持",
  VideoCodecNotSupported: "视频编码不支持",
  AudioCodecNotSupported: "音频编码不支持",
  ContainerBitrateExceedsLimit: "码率超过限制",
  AudioBitrateNotSupported: "音频码率不支持",
  AudioChannelsNotSupported: "声道数不支持",
  VideoResolutionNotSupported: "分辨率不支持",
  UnknownVideoStreamInfo: "服务器读不出视频信息",
  UnknownAudioStreamInfo: "服务器读不出音频信息",
  AudioProfileNotSupported: "音频规格不支持",
  AudioSampleRateNotSupported: "音频采样率不支持",
  AnamorphicVideoNotSupported: "非方形像素不支持",
  InterlacedVideoNotSupported: "隔行扫描不支持",
  SecondaryAudioNotSupported: "附加音轨不支持",
  RefFramesNotSupported: "参考帧数不支持",
  VideoBitDepthNotSupported: "色深不支持",
  VideoBitrateNotSupported: "视频码率不支持",
  VideoFramerateNotSupported: "帧率不支持",
  VideoLevelNotSupported: "视频级别不支持",
  VideoProfileNotSupported: "视频规格不支持",
  AudioBitDepthNotSupported: "音频位深不支持",
  SubtitleCodecNotSupported: "字幕要烧进画面",
  DirectPlayError: "直接播放出错",
  VideoRangeNotSupported: "HDR 类型不支持",
  SubtitleContentOptionsEnabled: "字幕设置要求转码",
  ExternalAudioNotSupported: "外挂音轨不支持",
  AudioDelayNotSupported: "音频延迟不支持",
};

/** 转码地址里的原始原因码（TranscodeReason 枚举值） */
function reasonCodes(transcodingUrl: string | undefined): string[] {
  return queryParam(transcodingUrl ?? "", "TranscodeReasons")
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
}

/** 转码地址里的 TranscodeReasons=A,B → 中文；没认出来的原样保留 */
export function transcodeReasons(transcodingUrl: string): string[] {
  return reasonCodes(transcodingUrl).map((r) => REASONS[r] ?? r);
}

/**
 * 服务器是因为码率上限才要转码（ContainerBitrateExceedsLimit / VideoBitrateNotSupported）。
 * 我们自己没限码率时，只会是服务器或这个账号设了上限（Emby 后台的远程码率上限这类）
 */
export function bitrateLimited(source: MediaSource): boolean {
  if (source.SupportsDirectPlay || source.SupportsDirectStream) return false;
  return reasonCodes(source.TranscodingUrl).some((r) => r === "ContainerBitrateExceedsLimit" || r === "VideoBitrateNotSupported");
}

/** 转码的原因只有「字幕要烧进画面」（默认字幕是图形字幕）：关掉字幕再要一次就能直连 */
export function onlySubtitleForcesTranscode(source: MediaSource): boolean {
  if (!source.TranscodingUrl || source.SupportsDirectPlay || source.SupportsDirectStream) return false;
  const raw = reasonCodes(source.TranscodingUrl);
  return raw.length > 0 && raw.every((r) => r === "SubtitleCodecNotSupported");
}

/** PlaybackInfo 的 ErrorCode → 中文；没有错误返回空串 */
export function playbackErrorText(info: PlaybackInfoResponse | null | undefined): string {
  switch (info?.ErrorCode) {
    case undefined:
    case null:
    case "":
      return "";
    case "NotAllowed":
      return "服务器不允许这个账号播放它";
    case "NoCompatibleStream":
      return "服务器找不到这台设备能播的格式";
    case "RateLimitExceeded":
      return "同时播放的设备太多了";
    default:
      return `服务器拒绝播放（${info?.ErrorCode}）`;
  }
}

/** 本机能直接放的容器（原生 / 转封装都认的；和 deviceProfile.ts 声明的直放容器一致） */
const DIRECT_CONTAINERS = new Set(["mp4", "m4v", "mov", "mkv", "webm"]);

/** 片源的容器本机能不能直接放（「mkv,webm」这种取第一个） */
/** HLS / DASH 清单（直接放的 .m3u8 / .mpd 链接）：交给播放器自己选路，不能缓存成单个文件 */
export function isStreamingManifest(container: string | undefined): boolean {
  const c = (container ?? "").split(",")[0].trim().toLowerCase();
  return c === "m3u8" || c === "mpd";
}

export function isDirectContainer(container: string | undefined): boolean {
  return DIRECT_CONTAINERS.has((container ?? "").split(",")[0].trim().toLowerCase());
}

/**
 * 不问服务器、按已经知道的片源（详情页取过的条目里带着）直接放：每个版本都标成能直接播放、用自己拼的直放地址。
 * 只在每个版本的容器本机都能直接放时给（有一个不行就返回 null，交给服务器判）。
 * 用在「这个服务器已经证明能直连」之后（2026-11-18 用户：知道了准确方法就别每次都问服务器）；
 * 服务器的回答照样要（PlaySessionId 用来上报），只是不等它
 */
export function localPlaybackInfo(sources: MediaSource[] | undefined): PlaybackInfoResponse | null {
  const list = sources ?? [];
  if (list.length === 0 || !list.every((s) => s.Id && isDirectContainer(s.Container))) return null;
  return { MediaSources: list.map((s) => ({ ...s, SupportsDirectPlay: true, SupportsDirectStream: true, DirectStreamUrl: undefined, TranscodingUrl: undefined })) };
}

/** 选哪个版本：点名了就用点名的；否则先能直接播放的，再能直接串流的，都没有就第一个 */
export function chooseSource(sources: MediaSource[] | undefined, preferredId?: string | null): MediaSource | null {
  const list = sources ?? [];
  if (list.length === 0) return null;
  if (preferredId) {
    const hit = list.find((s) => s.Id === preferredId);
    if (hit) return hit;
  }
  return list.find((s) => s.SupportsDirectPlay) ?? list.find((s) => s.SupportsDirectStream) ?? list[0];
}

/** 这个版本由服务器怎么给；三种都不行返回 null */
export function deliveryOf(source: MediaSource, urls: UrlBuilders): Delivery | null {
  const headers = { ...(source.RequiredHttpHeaders ?? {}) };
  if (source.SupportsDirectPlay || source.SupportsDirectStream) {
    const method: PlayMethod = source.SupportsDirectPlay ? "DirectPlay" : "DirectStream";
    let url: string;
    if (source.DirectStreamUrl) url = urls.mediaUrl(source.DirectStreamUrl);
    else if (source.Protocol === "Http" && /^https?:\/\//i.test(source.Path ?? "")) url = source.Path as string; // 远程片源（.strm）：服务器说能直接放，就直接连它
    else url = urls.staticUrl(source);
    return { method, url, isHls: false, headers, reasons: [] };
  }
  if (source.SupportsTranscoding && source.TranscodingUrl) {
    const isHls = (source.TranscodingSubProtocol ?? "").toLowerCase() === "hls" || /\.m3u8(\?|$)/i.test(source.TranscodingUrl);
    return { method: "Transcode", url: urls.mediaUrl(source.TranscodingUrl), isHls, headers: {}, reasons: transcodeReasons(source.TranscodingUrl) };
  }
  return null;
}
