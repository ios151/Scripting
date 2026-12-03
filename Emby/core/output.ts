// 打开之后实际怎么在放：读播放器的 mediaInfo（VideoPlaybackInfo），说清楚走的哪条路、杜比视界 / 全景声保没保住。
// 字段照 dts（2026-11-18 同步）的 VideoPlaybackInfo 和新文档的说明：
//   dolbyVisionReconstructed / dolbyVisionEnhancement：P7 原生重建；preservesDolbyVisionBitstream：杜比码流原样交给系统
//   （11-28 的新文档不再提它，转封装放单层杜比时也可能不报：这时按路判断，见下面 remux 那支）
//   objectAudioDecoded：TrueHD 对象已渲染进 PCM；heightAudioDecoded：DTS:X 高度声道已输出；outputSpatialLayout "7.1.4"
//   audioTranscoded / outputAudioCodec / outputAudioChannels：转封装时被转换的音频；preservesCompressedAudio：压缩码流原样保留
// 这些只描述实现做了什么，不代表屏幕 / 耳机 / 功放真的认了（文档原话）。纯逻辑，离线自测见 _selftest/emby-route.test.ts。

import { channelsLabel, hdrLabel, spatialLabel, type SourceFacts } from "./dolby";
import { backendLabel } from "./route";

/** VideoPlaybackInfo 里用得到的那几项（自测里直接传对象） */
export interface OutputInfo {
  backend?: string;
  hdrOutput?: string;
  dolbyVisionReconstructed?: boolean;
  dolbyVisionProfile?: number;
  dolbyVisionEnhancement?: string;
  preservesDolbyVisionBitstream?: boolean;
  objectAudioDecoded?: boolean;
  heightAudioDecoded?: boolean;
  outputSpatialLayout?: string;
  audioTranscoded?: boolean;
  preservesCompressedAudio?: boolean;
  outputAudioCodec?: string | null;
  outputAudioChannels?: number;
  spatialAudio?: boolean | null;
  hardwareAccelerated?: boolean;
  videoSuspended?: boolean;
}

export interface OutputSummary {
  path: string;
  video: string;
  audio: string;
  /** 杜比视界保住了：true / 没保住：false / 不是杜比片源或说不准：null */
  dolbyVisionKept: boolean | null;
  /** 全景声 / DTS:X 保住了：true / 没保住：false / 不是这类音轨或说不准：null */
  spatialKept: boolean | null;
}

function hdrOutputLabel(value: string | undefined): string {
  switch (value) {
    case "pq":
      return "HDR10（PQ）";
    case "hlg":
      return "HLG";
    case "linearBT2020":
      return "HDR";
    case "sdr":
      return "SDR";
    default:
      return "";
  }
}

export function summarizeOutput(info: OutputInfo, facts: SourceFacts): OutputSummary {
  const backend = info.backend ?? "";
  const dvSource = facts.video?.dv ?? null;
  const spatialSource = facts.audio?.spatial ?? null;

  // ---- 画面 ----
  let video: string;
  let dolbyVisionKept: boolean | null = null;
  if (info.dolbyVisionReconstructed) {
    const enh = info.dolbyVisionEnhancement ? ` ${info.dolbyVisionEnhancement.toUpperCase()}` : "";
    video = `杜比视界 P${info.dolbyVisionProfile ?? dvSource?.profile ?? 7}${enh}（双层重建）`;
    dolbyVisionKept = true;
  } else if (info.preservesDolbyVisionBitstream) {
    video = "杜比视界（码流交给系统）";
    dolbyVisionKept = true;
  } else if (dvSource && backend === "system") {
    video = "杜比视界（系统播放）";
    dolbyVisionKept = null; // 系统那条路不报这个字段，显示效果看系统和屏幕
  } else if (dvSource && backend === "remux" && dvSource.dualLayer !== true && info.preservesDolbyVisionBitstream !== false) {
    // 单层杜比视界（P5 / P8）走转封装：视频码流原样搬进本机 HLS 交给系统解（文档：转封装接受系统可播放的单层 P5 / 8），
    // RPU 跟着走。2026-11-28 真机：一部 P5 走转封装，播放器没报 preservesDolbyVisionBitstream（新文档也不再提这个字段），
    // 原来这里就写成「没保住」，可画面颜色正常（P5 没经过杜比视界处理会发绿发紫）。只有播放器明说没保留（false）才算没保住
    video = "杜比视界（转封装，系统解码）";
    dolbyVisionKept = true;
  } else if (dvSource) {
    const shown = hdrOutputLabel(info.hdrOutput) || hdrLabel(facts.video?.baseLayer ?? null) || "普通画面";
    video = `按 ${shown} 显示（杜比视界没保住）`;
    dolbyVisionKept = false;
  } else {
    video = hdrOutputLabel(info.hdrOutput) || hdrLabel(facts.video?.hdr ?? null) || "—";
  }
  if (info.hardwareAccelerated === false && backend === "native") video += " · 软解";

  // ---- 声音 ----
  let audio: string;
  let spatialKept: boolean | null = null;
  const channels = info.outputAudioChannels ?? 0;
  if (info.objectAudioDecoded || info.heightAudioDecoded) {
    audio = `${spatialSource ? spatialLabel(spatialSource) : "空间音频"} → 7.1.4（${channels || 12} 声道）`;
    spatialKept = true;
  } else if (info.outputSpatialLayout === "7.1.4" && spatialSource) {
    audio = `${spatialLabel(spatialSource)} → 7.1.4（等声音出来确认）`;
    spatialKept = null;
  } else if (info.audioTranscoded) {
    const codec = (info.outputAudioCodec ?? "").toUpperCase() || "AAC";
    audio = `转成 ${codec} ${channelsLabel(channels) || ""}`.trim();
    if (spatialSource) spatialKept = false;
  } else if (info.preservesCompressedAudio) {
    audio = spatialSource === "eac3JOC" ? "E-AC3 全景声原始码流（系统解码）" : `${facts.audio?.label ?? "音频"} 原始码流`;
    spatialKept = spatialSource === "eac3JOC" ? null : spatialSource ? false : null;
  } else if (channels > 0) {
    audio = `${channelsLabel(channels)} PCM`;
    if (spatialSource) spatialKept = false;
  } else {
    audio = facts.audio?.label ?? "—";
  }
  if (info.spatialAudio === true) audio += " · 空间音频";

  return { path: backendLabel(backend) || "—", video, audio, dolbyVisionKept, spatialKept };
}
