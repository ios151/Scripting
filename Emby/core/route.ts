// 播放器这一侧怎么开：每个片源用哪条路（原生 / 系统 / 转封装）、声音怎么出（立体声 / 多声道 / 7.1.4 空间），
// 以及这条路保住了什么、丢了什么。按顺序给出几次尝试，前一次打不开就试下一次（session.ts 负责执行）。
//
// 规则全部取自新文档 docs/Scripting Documentation/video_playback/zh.md（2026-11-18 同步，11-19 新包又核过一遍）：
//   - backend "auto"：普通媒体走原生；不带请求头的 HLS 走系统；支持的 HDR 源走系统或转封装；已声明的 Profile7 双层走原生重建
//   - 转封装：只保留 H.264 / HEVC 视频；AAC / AC3 / EAC3 / ALAC / ≤24bit FLAC 保持压缩码流，其它（含 TrueHD / DTS）转成 48 kHz 立体声 AAC；
//     接受系统能放的单层杜比视界 Profile5 / 8；显式 system / remux 会拒绝双层文件
//   - Profile7 MEL / FEL：原生重建（要 getCapabilities().native.dualLayerDolbyAvailable），输出浮点 HDR，不保留原始杜比码流；
//     不支持的配置会拒绝，不会只显示基础层；设备硬解不了的 HEVC 变体可以 decoder "software"
//   - 显式原生：10-bit PQ / HLG、HDR10+ 元数据；不提供单层杜比视界 P5 / 8 重建（文档：这类源用 auto / system / remux）
//   - 11-19 新包：auto / system 会把单层杜比 P5（含 MP4）改走转封装（mediaInfo.backend = "remux"），修了 P5 的播放
//   - 空间音频：显式 backend "native" + audioOutput "spatial"；TrueHD 全景声要 MKV、48 kHz；DTS:X 只支持标准高度，不支持 IMAX；
//     渲染成 7.1.4 PCM，不是直通。立体声 / 多声道模式不保留对象
//   - 自定义请求头只走原生 / 转封装，显式 system 会拒绝
// 另外照 One 的经验（iOS 27.3 测试版上原生那条路的画中画在系统 AVKit 里崩过，记忆 scripting-pip-crash-native-decode）：
// 普通片源能走系统 / 转封装就不走原生，原生只在它能多保住东西时用。
// 例外：设置「普通片源先用原生解码」（prefs.preferNative，App 里默认打开）时，不是杜比视界的片源先走原生——起播更快；
// 其中 4K HDR10 HEVC 的 MKV 配 E-AC-3 立体声还是先转封装（系统解 E-AC-3 听着更干净）。
// 出声设备只有两个声道（本机扬声器、有线耳机……，prefs.stereoOutput）时不出多声道 / 7.1.4（多声道 PCM 交给系统缩混会爆音，见 audioroute.ts）。
// 纯逻辑，离线自测见 _selftest/emby-route.test.ts。

import type { DeviceCaps } from "./capabilities";
import { hdrLabel, spatialLabel, type AudioFacts, type HdrKind, type SourceFacts } from "./dolby";

export type Backend = "auto" | "native" | "system" | "remux";
export type AudioOutput = "stereo" | "multichannel" | "spatial";

/** 这一次尝试预计的画面结果 */
export type VideoOutcome = "dolbyVision" | "dolbyVisionReconstructed" | "hdr10" | "hdr10plus" | "hlg" | "sdr" | "server";
/** 这一次尝试预计的声音结果 */
export type AudioOutcome = "spatial" | "compressed" | "stereoAAC" | "pcmStereo" | "pcmMultichannel" | "system" | "server" | "none";

export interface OpenAttempt {
  backend: Backend;
  /** 只有原生才设 */
  audioOutput?: AudioOutput;
  /** 只有原生才设；"software" 是双层杜比视界最后的退路 */
  decoder?: "auto" | "software";
  video: VideoOutcome;
  audio: AudioOutcome;
}

export interface RoutePrefs {
  /** 杜比视界和全景声只能保一个时：video = 画面优先（默认），audio = 声音优先 */
  conflict: "video" | "audio";
  /** 允许把全景声 / DTS:X 渲染成 7.1.4 */
  spatialAudio: boolean;
  /** 原生解码时多声道输出（外接功放 / 空间音频耳机） */
  multichannel: boolean;
  /**
   * 普通片源（不是杜比视界）先走原生：起播更快（转封装要先攒出一段本机 HLS 才开播，2026-11-18 真机一部 4K SDR「打开片源 6.7 秒」）。
   * 关掉 = 照原来的：能交给系统 / 转封装就不走原生（省电、画中画更稳）。杜比视界单层不受影响（原生不按杜比显示）
   */
  preferNative?: boolean;
  /**
   * 出声设备只有两个声道时它的名字（「本机扬声器」，见 audioroute.ts）；不填 = 照上面的设置。
   * 填了的话原生解码一律出立体声，不出多声道 / 7.1.4（2026-11-20 真机：iPhone 扬声器上「多声道」放 TrueHD 全景声卡顿、爆音）
   */
  stereoOutput?: string;
}

export const DEFAULT_ROUTE_PREFS: RoutePrefs = { conflict: "video", spatialAudio: true, multichannel: false };

export interface RoutePlan {
  /** 依次尝试；空数组 = 本机放不了，要服务器转码（blocker 说明原因） */
  attempts: OpenAttempt[];
  blocker: string;
  /** 第一次尝试的取舍说明（一句一行） */
  notes: string[];
}

const SYSTEM_CONTAINERS = new Set(["mp4", "m4v", "mov"]);
const REMUX_VIDEO = new Set(["h264", "hevc"]);

/** 转封装（和系统播放）认这种画面编码吗：只认 H.264 / HEVC；别的（VC-1、MPEG-2、AV1……）只有原生解码能放 */
export function remuxableVideo(codec: string): boolean {
  return REMUX_VIDEO.has(codec);
}
const REMUX_KEEPS_AUDIO = new Set(["aac", "ac3", "eac3", "alac", "flac"]);
/** 走系统 / 转封装会被降成立体声 AAC、原生能保住的音频 */
const NATIVE_BETTER_AUDIO = new Set(["truehd", "dts", "dca"]);

/** 这条音轨能不能渲染成 7.1.4 空间声音 */
export function spatialEligible(audio: AudioFacts | null, container: string, caps: DeviceCaps, prefs: RoutePrefs): boolean {
  if (!audio || !prefs.spatialAudio || !caps.native) return false;
  const rateOk = audio.sampleRate === 0 || audio.sampleRate === 48000; // 服务器没给采样率就让播放器去判
  if (audio.spatial === "trueHDAtmos") return caps.trueHDAtmosSpatial && container === "mkv" && rateOk;
  if (audio.spatial === "dtsX") return caps.dtsXSpatial && !audio.imax && rateOk;
  return false;
}

/** 原生解码时声音怎么出：能空间就空间，否则看设置要不要多声道 */
function nativeOutput(facts: SourceFacts, caps: DeviceCaps, prefs: RoutePrefs): AudioOutput {
  if (spatialEligible(facts.audio, facts.container, caps, prefs)) return "spatial";
  return prefs.multichannel && (facts.audio?.channels ?? 0) > 2 ? "multichannel" : "stereo";
}

function nativeAudioOutcome(output: AudioOutput, facts: SourceFacts): AudioOutcome {
  if (!facts.audio) return "none";
  if (output === "spatial") return "spatial";
  return output === "multichannel" ? "pcmMultichannel" : "pcmStereo";
}

/** 原生尝试：空间 → 多声道 → 立体声，一档一档往下退 */
function nativeAttempts(facts: SourceFacts, caps: DeviceCaps, prefs: RoutePrefs, video: VideoOutcome, decoder?: "software"): OpenAttempt[] {
  const first = nativeOutput(facts, caps, prefs);
  const chain: AudioOutput[] = [first];
  if (first === "spatial" && prefs.multichannel && (facts.audio?.channels ?? 0) > 2) chain.push("multichannel");
  if (first !== "stereo") chain.push("stereo");
  return chain.map((output) => ({
    backend: "native" as const,
    audioOutput: output,
    ...(decoder ? { decoder } : {}),
    video,
    audio: nativeAudioOutcome(output, facts),
  }));
}

/** 走系统 / 转封装时声音的结果 */
function passAudioOutcome(facts: SourceFacts, backend: Backend): AudioOutcome {
  const a = facts.audio;
  if (!a) return "none";
  if (backend === "system") return "system";
  return REMUX_KEEPS_AUDIO.has(a.codec) ? "compressed" : "stereoAAC";
}

/** backend "auto" 交给播放器选：MP4 一类多半走系统，MKV 走转封装 */
function autoAudioOutcome(facts: SourceFacts): AudioOutcome {
  return passAudioOutcome(facts, SYSTEM_CONTAINERS.has(facts.container) ? "system" : "remux");
}

/** 不按杜比解读时画面是什么 */
function plainVideoOutcome(kind: HdrKind | null): VideoOutcome {
  if (kind === "hdr10" || kind === "hdr10plus" || kind === "hlg") return kind;
  return "sdr";
}

function dedupe(attempts: OpenAttempt[]): OpenAttempt[] {
  const seen = new Set<string>();
  return attempts.filter((a) => {
    const key = `${a.backend}|${a.audioOutput ?? ""}|${a.decoder ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 带了自定义请求头：显式 system 会被拒，换成转封装 */
/**
 * 带了自定义请求头（远程片源要求的、或者让播放器带 Emby 登录头）：文档写「自定义请求头使用原生路径」「显式系统播放会拒绝请求头」，
 * 所以 system 和 auto 都要换掉——auto 带头会走原生，单层杜比视界就不按杜比显示了（P5 颜色还会错）。
 * 视频是 H.264 / HEVC 的换成显式转封装（文档：转封装支持自定义请求头、接受单层杜比 P5 / 8），别的换成原生；去掉换完重复的
 */
function respectHeaders(attempts: OpenAttempt[], hasHeaders: boolean, facts: SourceFacts): OpenAttempt[] {
  if (!hasHeaders) return attempts;
  const remuxable = facts.video !== null && remuxableVideo(facts.video.codec);
  const mapped = attempts.map((a): OpenAttempt => {
    if (a.backend !== "system" && a.backend !== "auto") return a;
    if (remuxable) return { ...a, backend: "remux", audio: passAudioOutcome(facts, "remux") };
    return { ...a, backend: "native", audioOutput: "stereo", audio: facts.audio ? "pcmStereo" : "none" };
  });
  return dedupe(mapped);
}

/**
 * 直连的片源（服务器没转码）怎么开。isHls = 服务器转码出来的 HLS：只能交给播放器自己选（不带请求头的 HLS 走系统）。
 * 出声设备只有两个声道（prefs.stereoOutput）：当成没开空间音频 / 多声道来选；原生出声、本来会出多声道 / 7.1.4 的，说明一句为什么是立体声
 */
export function planRoute(facts: SourceFacts, caps: DeviceCaps, prefs: RoutePrefs, options: { isHls: boolean; hasHeaders: boolean; manifest?: boolean }): RoutePlan {
  if (!prefs.stereoOutput) return planWith(facts, caps, prefs, options);
  const plan = planWith(facts, caps, { ...prefs, spatialAudio: false, multichannel: false }, options);
  const first = plan.attempts[0];
  const wanted = first?.backend === "native" ? nativeOutput(facts, caps, prefs) : "stereo";
  if (wanted !== "stereo") plan.notes.push(`${prefs.stereoOutput}只有两个声道：${wanted === "spatial" ? "不渲染 7.1.4" : "不出多声道"}，按立体声输出`);
  return plan;
}

function planWith(facts: SourceFacts, caps: DeviceCaps, prefs: RoutePrefs, options: { isHls: boolean; hasHeaders: boolean; manifest?: boolean }): RoutePlan {
  if (options.isHls) {
    return { attempts: [{ backend: "auto", video: "server", audio: "server" }], blocker: "", notes: [] };
  }
  const v = facts.video;
  const a = facts.audio;
  const notes: string[] = [];

  // 直接放的 HLS / DASH 清单（.m3u8 / .mpd）：交给播放器自己选——不带请求头的 HLS 走系统（杜比视界 HLS 只有系统保得住），
  // 带请求头 / DASH 走原生（文档：自定义请求头和 DASH 用原生路径）。转封装的输入是单个文件，不收清单
  if (options.manifest) {
    return { attempts: [{ backend: "auto", video: v?.dv ? "dolbyVision" : plainVideoOutcome(v?.hdr ?? null), audio: "system" }], blocker: "", notes: [] };
  }

  // 宿主没有原生组件：只能交给系统
  if (!caps.native) {
    if (!SYSTEM_CONTAINERS.has(facts.container)) {
      return { attempts: [], blocker: "这版 Scripting 不能直接播放这种文件", notes };
    }
    return { attempts: [{ backend: "auto", video: v?.dv ? "dolbyVision" : plainVideoOutcome(v?.hdr ?? null), audio: passAudioOutcome(facts, "system") }], blocker: "", notes };
  }

  const finish = (attempts: OpenAttempt[]): RoutePlan => ({ attempts: respectHeaders(dedupe(attempts), options.hasHeaders, facts), blocker: "", notes });

  // 双层杜比视界：只有原生重建一条路
  if (v?.dv && v.dv.dualLayer === true) {
    if (v.dv.profile !== 7) return { attempts: [], blocker: `不支持这种双层杜比视界（P${v.dv.profile ?? "?"}）`, notes };
    if (!caps.dualLayerDolby) return { attempts: [], blocker: "这台设备不能重建双层杜比视界（P7）", notes };
    const hw = nativeAttempts(facts, caps, prefs, "dolbyVisionReconstructed");
    const sw = nativeAttempts(facts, caps, { ...prefs, multichannel: false, spatialAudio: false }, "dolbyVisionReconstructed", "software");
    notes.push("杜比视界：原生重建双层（输出 HDR 画面）");
    addAudioNote(notes, hw[0], facts);
    return finish([...hw, ...sw]);
  }

  // 单层杜比视界（P5 / P8，认不出档位的也按单层）：系统 / 转封装能保住杜比视界码流
  if (v?.dv) {
    const pass: OpenAttempt = { backend: "auto", video: "dolbyVision", audio: autoAudioOutcome(facts) };
    const canNative = v.baseLayer !== null; // P5 没有可直接显示的基础层，原生放出来颜色是错的
    const fallback = canNative ? nativeAttempts(facts, caps, prefs, plainVideoOutcome(v.baseLayer)) : [];
    const spatial = a?.spatial && spatialEligible(a, facts.container, caps, prefs) ? spatialLabel(a.spatial) : "";
    if (spatial && prefs.conflict === "audio" && canNative) {
      notes.push(`声音优先：${spatial}保留，画面按 ${hdrLabel(v.baseLayer)} 显示（不是杜比视界）`);
      return finish([...fallback, pass]);
    }
    if (spatial && prefs.conflict === "audio") notes.push(`这个片源只能按杜比视界播放，${spatial}会变成立体声`);
    else if (spatial) notes.push(`画面优先：保留杜比视界，${spatial}会变成立体声`);
    else addAudioNote(notes, pass, facts);
    return finish([pass, ...fallback]);
  }

  // 不知道画面是什么（直接放的链接读不出轨道：要特定请求头、格式认不出）：先交给播放器自己认——
  // 不带请求头时 auto（它会给单层杜比视界、HDR 选系统 / 转封装），带请求头时显式转封装（保得住单层杜比视界；
  // 不是 H.264 / HEVC 会明确失败，再换原生）。原生放最后：P5 在原生下颜色是错的、P8 会丢掉杜比视界
  if (!v) {
    const first: OpenAttempt = options.hasHeaders ? { backend: "remux", video: "sdr", audio: passAudioOutcome(facts, "remux") } : { backend: "auto", video: "sdr", audio: autoAudioOutcome(facts) };
    notes.push("没读出片源的画面信息：先交给播放器自己认");
    return { attempts: dedupe([first, ...nativeAttempts(facts, caps, prefs, "sdr")]), blocker: "", notes };
  }

  // HDR10 / HDR10+ / HLG / SDR
  const videoOutcome = plainVideoOutcome(v?.hdr ?? null);
  const wantsNative =
    spatialEligible(a, facts.container, caps, prefs) ||
    (a !== null && NATIVE_BETTER_AUDIO.has(a.codec)) ||
    (v !== null && !remuxableVideo(v.codec));
  if (wantsNative) {
    const native = nativeAttempts(facts, caps, prefs, videoOutcome);
    addAudioNote(notes, native[0], facts);
    return finish([...native, { backend: "auto", video: videoOutcome, audio: autoAudioOutcome(facts) }]);
  }
  const hdr = videoOutcome !== "sdr";
  const pass: OpenAttempt = hdr
    ? { backend: "auto", video: videoOutcome, audio: autoAudioOutcome(facts) } // HDR 交给播放器选系统 / 转封装
    : SYSTEM_CONTAINERS.has(facts.container)
      ? { backend: "system", video: "sdr", audio: passAudioOutcome(facts, "system") }
      : { backend: "remux", video: "sdr", audio: passAudioOutcome(facts, "remux") };
  if (prefs.preferNative) {
    // 起播优先：先原生，打不开再交给系统 / 转封装
    const native = nativeAttempts(facts, caps, prefs, videoOutcome);
    // 例外（这类片源系统解码听着更干净）：4K HDR10 HEVC 的 MKV 配 E-AC-3 立体声，
    // 先转封装，E-AC-3 原码交给系统解
    if (facts.container === "mkv" && v.codec === "hevc" && v.hdr === "hdr10" && v.width >= 3840 && v.height >= 2160 && a?.codec === "eac3" && a.channels === 2) {
      const remux: OpenAttempt = { backend: "remux", video: videoOutcome, audio: passAudioOutcome(facts, "remux") };
      notes.push("E-AC-3 立体声：先转封装，原音轨交给系统");
      addAudioNote(notes, remux, facts);
      return finish([remux, ...native]);
    }
    notes.push("原生解码：起播更快");
    addAudioNote(notes, native[0], facts);
    return finish([...native, pass]);
  }
  addAudioNote(notes, pass, facts);
  return finish([pass, ...nativeAttempts(facts, caps, prefs, videoOutcome)]);
}

/** 声音这一路的说明（只在有取舍时写） */
function addAudioNote(notes: string[], attempt: OpenAttempt | undefined, facts: SourceFacts): void {
  const a = facts.audio;
  if (!attempt || !a) return;
  if (attempt.audio === "spatial" && a.spatial) notes.push(`${spatialLabel(a.spatial)}：渲染成 7.1.4 声道`);
  else if (attempt.audio === "stereoAAC" && NATIVE_BETTER_AUDIO.has(a.codec)) notes.push(`${a.label}会转成立体声 AAC`);
  else if (attempt.audio === "compressed" && a.spatial === "eac3JOC") notes.push("E-AC3 全景声：原始码流交给系统");
}

// ---------- 给人看的文字 ----------

export function backendLabel(backend: string): string {
  switch (backend) {
    case "native":
      return "原生解码";
    case "system":
      return "系统播放";
    case "remux":
      return "转封装";
    case "auto":
      return "自动";
    default:
      return backend;
  }
}

export function videoOutcomeLabel(outcome: VideoOutcome): string {
  switch (outcome) {
    case "dolbyVision":
      return "杜比视界";
    case "dolbyVisionReconstructed":
      return "杜比视界（双层重建）";
    case "server":
      return "服务器转码";
    default:
      return hdrLabel(outcome);
  }
}

export function audioOutcomeLabel(outcome: AudioOutcome): string {
  switch (outcome) {
    case "spatial":
      return "7.1.4 空间声道";
    case "compressed":
      return "原始码流";
    case "stereoAAC":
      return "立体声 AAC";
    case "pcmStereo":
      return "立体声";
    case "pcmMultichannel":
      return "多声道";
    case "system":
      return "系统解码";
    case "server":
      return "服务器转码";
    default:
      return "无";
  }
}
