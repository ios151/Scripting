// 离线自测：杜比片源怎么开（core/route.ts）和打开后怎么描述（core/output.ts）。
//   npx -y -p tsx tsx _selftest/emby-route.test.ts
// 规则对照新文档 docs/Scripting Documentation/video_playback/zh.md（2026-11-18 同步）；这里只验证「按规则选」，
// 播放器真的会不会这么做、屏幕 / 耳机认不认，都要真机。

import { audioRouteInfo, outputLabel, stereoOnlyRoute } from "../Emby/core/audioroute";
import { NO_CAPS, type DeviceCaps } from "../Emby/core/capabilities";
import { sourceFacts, type SourceFacts } from "../Emby/core/dolby";
import { summarizeOutput } from "../Emby/core/output";
import { DEFAULT_ROUTE_PREFS, audioOutcomeLabel, backendLabel, planRoute, spatialEligible, videoOutcomeLabel, type OpenAttempt, type RoutePrefs } from "../Emby/core/route";
import type { MediaStream } from "../Emby/core/types";

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail !== undefined ? `  ← ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  }
}

const FULL: DeviceCaps = {
  native: true,
  nativeReason: "",
  system: true,
  dualLayerDolby: true,
  trueHDAtmosSpatial: true,
  dtsXSpatial: true,
  nativePictureInPicture: true,
  nativeBackgroundAudio: true,
};

const V = {
  dv81: { Type: "Video", Index: 0, Codec: "hevc", Width: 3840, Height: 2160, BitDepth: 10, ExtendedVideoType: "DolbyVision", ExtendedVideoSubType: "DoviProfile81" },
  dv84: { Type: "Video", Index: 0, Codec: "hevc", ExtendedVideoType: "DolbyVision", ExtendedVideoSubType: "DoviProfile84" },
  dv5: { Type: "Video", Index: 0, Codec: "hevc", ExtendedVideoType: "DolbyVision", ExtendedVideoSubType: "DoviProfile50" },
  dv7: { Type: "Video", Index: 0, Codec: "hevc", ExtendedVideoType: "DolbyVision", ExtendedVideoSubType: "DoviProfile76" },
  dv4: { Type: "Video", Index: 0, Codec: "hevc", ExtendedVideoSubType: "DoviProfile42" },
  dvUnknown: { Type: "Video", Index: 0, Codec: "hevc", ExtendedVideoType: "DolbyVision" },
  hdr10: { Type: "Video", Index: 0, Codec: "hevc", ExtendedVideoType: "Hdr10", VideoRange: "HDR" },
  sdr264: { Type: "Video", Index: 0, Codec: "h264" },
  av1: { Type: "Video", Index: 0, Codec: "av1" },
} satisfies Record<string, MediaStream>;

const A = {
  truehdAtmos: { Type: "Audio", Index: 1, Codec: "truehd", Channels: 8, SampleRate: 48000, Profile: "Dolby TrueHD + Dolby Atmos" },
  truehdAtmos96: { Type: "Audio", Index: 1, Codec: "truehd", Channels: 8, SampleRate: 96000, Profile: "Dolby TrueHD + Dolby Atmos" },
  truehdAtmosNoRate: { Type: "Audio", Index: 1, Codec: "truehd", Channels: 8, Profile: "Dolby TrueHD + Dolby Atmos" },
  eac3joc: { Type: "Audio", Index: 1, Codec: "eac3", Channels: 6, SampleRate: 48000, Profile: "Dolby Digital Plus + Dolby Atmos" },
  dtsx: { Type: "Audio", Index: 1, Codec: "dts", Channels: 8, SampleRate: 48000, Profile: "DTS-HD MA + DTS:X" },
  dtsxImax: { Type: "Audio", Index: 1, Codec: "dts", Channels: 8, SampleRate: 48000, Profile: "DTS-HD MA + DTS:X IMAX" },
  dtsCore: { Type: "Audio", Index: 1, Codec: "dts", Channels: 6, SampleRate: 48000 },
  aac: { Type: "Audio", Index: 1, Codec: "aac", Channels: 2, SampleRate: 48000 },
  ac3: { Type: "Audio", Index: 1, Codec: "ac3", Channels: 6, SampleRate: 48000 },
} satisfies Record<string, MediaStream>;

function facts(container: string, video: MediaStream, audio?: MediaStream): SourceFacts {
  return sourceFacts({ Container: container, MediaStreams: audio ? [video, audio] : [video] });
}

function plan(f: SourceFacts, caps: DeviceCaps = FULL, prefs: Partial<RoutePrefs> = {}, headers = false) {
  return planRoute(f, caps, { ...DEFAULT_ROUTE_PREFS, ...prefs }, { isHls: false, hasHeaders: headers });
}

/** 尝试顺序写成「backend/audioOutput/decoder:video:audio」好比对 */
function shape(attempts: OpenAttempt[]): string[] {
  return attempts.map((a) => `${a.backend}${a.audioOutput ? `/${a.audioOutput}` : ""}${a.decoder ? `/${a.decoder}` : ""}:${a.video}:${a.audio}`);
}

const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);

function main(): void {
  console.log("默认偏好");
  check("默认：画面优先、允许空间声音、不开多声道", DEFAULT_ROUTE_PREFS.conflict === "video" && DEFAULT_ROUTE_PREFS.spatialAudio && !DEFAULT_ROUTE_PREFS.multichannel);

  console.log("单层杜比视界（P5 / P8）");
  {
    const p = plan(facts("mkv", V.dv81, A.eac3joc));
    check("P8.1 + E-AC3 全景声：先交给系统 / 转封装（保杜比视界），E-AC3 保持码流", same(shape(p.attempts).slice(0, 1), ["auto:dolbyVision:compressed"]), shape(p.attempts));
    check("…退路是原生（按 HDR10 显示）", shape(p.attempts)[1] === "native/stereo:hdr10:pcmStereo", shape(p.attempts));
    check("…说明 E-AC3 码流交给系统", p.notes.some((n) => n.includes("E-AC3 全景声")), p.notes);

    const v = plan(facts("mkv", V.dv81, A.truehdAtmos));
    check("P8.1 + TrueHD 全景声（画面优先）：先保杜比视界，全景声变立体声", shape(v.attempts)[0] === "auto:dolbyVision:stereoAAC" && v.notes.some((n) => n.startsWith("画面优先")), [shape(v.attempts), v.notes]);
    check("…退路是原生 7.1.4", shape(v.attempts)[1] === "native/spatial:hdr10:spatial", shape(v.attempts));

    const a = plan(facts("mkv", V.dv81, A.truehdAtmos), FULL, { conflict: "audio" });
    check("声音优先：先原生 7.1.4（画面按 HDR10），再保杜比视界", same(shape(a.attempts), ["native/spatial:hdr10:spatial", "native/stereo:hdr10:pcmStereo", "auto:dolbyVision:stereoAAC"]), shape(a.attempts));
    check("…说明画面不是杜比视界", a.notes.some((n) => n.startsWith("声音优先") && n.includes("HDR10")), a.notes);

    const hlg = plan(facts("mkv", V.dv84, A.truehdAtmos), FULL, { conflict: "audio" });
    check("P8.4 声音优先时画面按 HLG", shape(hlg.attempts)[0] === "native/spatial:hlg:spatial", shape(hlg.attempts));

    const p5 = plan(facts("mkv", V.dv5, A.truehdAtmos), FULL, { conflict: "audio" });
    check("P5 没有可显示的基础层：声音优先也只能保杜比视界，而且没有原生退路", same(shape(p5.attempts), ["auto:dolbyVision:stereoAAC"]) && p5.notes.some((n) => n.includes("只能按杜比视界")), [shape(p5.attempts), p5.notes]);

    const unk = plan(facts("mp4", V.dvUnknown, A.eac3joc));
    check("认不出档位的按单层，MP4 交给系统", shape(unk.attempts)[0] === "auto:dolbyVision:system", shape(unk.attempts));

    const noSpatialCaps = plan(facts("mkv", V.dv81, A.truehdAtmos), { ...FULL, trueHDAtmosSpatial: false }, { conflict: "audio" });
    check("设备不能 7.1.4：没有冲突可言，保杜比视界", shape(noSpatialCaps.attempts)[0] === "auto:dolbyVision:stereoAAC" && !noSpatialCaps.notes.some((n) => n.startsWith("声音优先")), [shape(noSpatialCaps.attempts), noSpatialCaps.notes]);
  }

  console.log("双层杜比视界（P7）");
  {
    const p = plan(facts("mkv", V.dv7, A.truehdAtmos));
    check("P7 + TrueHD 全景声：原生重建 + 7.1.4，两样都保住", shape(p.attempts)[0] === "native/spatial:dolbyVisionReconstructed:spatial", shape(p.attempts));
    check("…退路：立体声，再退：软解（不带空间）", same(shape(p.attempts).slice(1), ["native/stereo:dolbyVisionReconstructed:pcmStereo", "native/stereo/software:dolbyVisionReconstructed:pcmStereo"]), shape(p.attempts));
    check("…没有系统 / 转封装（文档：显式 system / remux 会拒绝双层）", !p.attempts.some((a) => a.backend === "system" || a.backend === "remux" || a.backend === "auto"));
    check("…说明是原生重建", p.notes.some((n) => n.includes("原生重建")), p.notes);

    const no = plan(facts("mkv", V.dv7, A.truehdAtmos), { ...FULL, dualLayerDolby: false });
    check("设备不能重建：不开，给出原因（交给流程去问要不要转码）", no.attempts.length === 0 && no.blocker === "这台设备不能重建双层杜比视界（P7）", no);
    const p4 = plan(facts("mkv", V.dv4, A.aac));
    check("P4 这类别的双层：不支持", p4.attempts.length === 0 && p4.blocker.includes("P4"), p4);
  }

  console.log("HDR10 / SDR + 空间声音");
  {
    const dtsx = plan(facts("mkv", V.hdr10, A.dtsx));
    check("HDR10 + DTS:X：原生 7.1.4（HDR10 也保住），退路立体声、再退交给播放器", same(shape(dtsx.attempts), ["native/spatial:hdr10:spatial", "native/stereo:hdr10:pcmStereo", "auto:hdr10:stereoAAC"]), shape(dtsx.attempts));
    const imax = plan(facts("mkv", V.hdr10, A.dtsxImax));
    check("DTS:X IMAX 不支持空间：原生立体声（DTS 走转封装会变 AAC）", shape(imax.attempts)[0] === "native/stereo:hdr10:pcmStereo", shape(imax.attempts));
    const mp4 = plan(facts("mp4", V.hdr10, A.truehdAtmos));
    check("TrueHD 全景声在 MP4 里：文档只支持 MKV，不开空间", shape(mp4.attempts)[0] === "native/stereo:hdr10:pcmStereo", shape(mp4.attempts));
    check("96 kHz 的不开空间（文档：48 kHz）", !spatialEligible(facts("mkv", V.hdr10, A.truehdAtmos96).audio, "mkv", FULL, DEFAULT_ROUTE_PREFS));
    check("服务器没给采样率：让播放器去判", spatialEligible(facts("mkv", V.hdr10, A.truehdAtmosNoRate).audio, "mkv", FULL, DEFAULT_ROUTE_PREFS));
    const off = plan(facts("mkv", V.sdr264, A.truehdAtmos), FULL, { spatialAudio: false });
    check("关了空间声音：原生立体声", shape(off.attempts)[0] === "native/stereo:sdr:pcmStereo", shape(off.attempts));
    const multi = plan(facts("mkv", V.sdr264, A.truehdAtmos), FULL, { multichannel: true });
    check("开了多声道：空间 → 多声道 → 立体声 一档档退", same(shape(multi.attempts).slice(0, 3), ["native/spatial:sdr:spatial", "native/multichannel:sdr:pcmMultichannel", "native/stereo:sdr:pcmStereo"]), shape(multi.attempts));
    const core = plan(facts("mkv", V.sdr264, A.dtsCore), FULL, { multichannel: true });
    check("普通 DTS 5.1 + 多声道：原生多声道", shape(core.attempts)[0] === "native/multichannel:sdr:pcmMultichannel", shape(core.attempts));
    check("没有原生组件：不算能空间", !spatialEligible(facts("mkv", V.hdr10, A.truehdAtmos).audio, "mkv", { ...FULL, native: false }, DEFAULT_ROUTE_PREFS));
  }

  console.log("出声设备只有两个声道（11-20 真机：iPhone 扬声器上原生「多声道」放 TrueHD 全景声卡顿、爆音）");
  {
    const speaker = [{ portType: "builtInSpeaker", portName: "Speaker", channels: 2 }];
    check("只有两个声道的：本机扬声器、听筒、有线耳机、蓝牙通话、车载", stereoOnlyRoute(speaker) && ["builtInReceiver", "headphones", "bluetoothHFP", "carAudio"].every((t) => stereoOnlyRoute([{ portType: t }])));
    check("…AirPlay / HDMI / USB / 线路输出、蓝牙耳机（AirPods 的空间音频）、认不出的、报了超过 2 个声道的、读不到的：照设置", !["airPlay", "hdmi", "usbAudio", "lineOut", "bluetoothA2DP", "bluetoothLE", "somethingNew"].some((t) => stereoOnlyRoute([{ portType: t }])) && !stereoOnlyRoute([{ portType: "headphones", channels: 6 }]) && !stereoOnlyRoute([]) && !stereoOnlyRoute(null) && !stereoOnlyRoute([{ portType: "builtInSpeaker" }, { portType: "airPlay" }]) && !stereoOnlyRoute([{ portType: "toString" }]));
    check("出声设备的名字：认得的用中文，认不出的用系统给的名字", outputLabel(speaker) === "本机扬声器" && outputLabel([{ portType: "airPlay", portName: "客厅电视" }]) === "客厅电视" && outputLabel([{ portType: "x" }]) === "x" && outputLabel(null) === "" && JSON.stringify(audioRouteInfo(speaker)) === JSON.stringify({ stereoOnly: true, label: "本机扬声器" }));

    const multi = plan(facts("mkv", V.sdr264, A.truehdAtmos), FULL, { multichannel: true, stereoOutput: "本机扬声器" });
    check("开了多声道 + 空间、从本机扬声器出声：原生只出立体声，说明为什么", same(shape(multi.attempts), ["native/stereo:sdr:pcmStereo", "auto:sdr:stereoAAC"]) && multi.notes.includes("本机扬声器只有两个声道：不渲染 7.1.4，按立体声输出"), [shape(multi.attempts), multi.notes]);
    const p7 = plan(facts("mkv", V.dv7, A.truehdAtmos), FULL, { multichannel: true, stereoOutput: "本机扬声器" });
    check("P7 + TrueHD 全景声（用户那种）：照样原生重建杜比视界，声音立体声", shape(p7.attempts)[0] === "native/stereo:dolbyVisionReconstructed:pcmStereo" && shape(p7.attempts).every((a) => !a.includes("/spatial") && !a.includes("/multichannel")), shape(p7.attempts));
    const onlyMulti = plan(facts("mkv", V.sdr264, A.dtsCore), FULL, { multichannel: true, stereoOutput: "有线耳机" });
    check("…只开了多声道（DTS 5.1）：写「不出多声道」", shape(onlyMulti.attempts)[0] === "native/stereo:sdr:pcmStereo" && onlyMulti.notes.includes("有线耳机只有两个声道：不出多声道，按立体声输出"), [shape(onlyMulti.attempts), onlyMulti.notes]);
    const audioFirst = plan(facts("mkv", V.dv81, A.truehdAtmos), FULL, { conflict: "audio", stereoOutput: "本机扬声器" });
    check("P8.1 + TrueHD 全景声、声音优先，但从扬声器出声（全景声本来就出不来）：保杜比视界，不写扬声器那句", shape(audioFirst.attempts)[0] === "auto:dolbyVision:stereoAAC" && !audioFirst.notes.some((n) => n.includes("只有两个声道")), [shape(audioFirst.attempts), audioFirst.notes]);
    const stereoAnyway = plan(facts("mkv", V.sdr264, A.truehdAtmos), FULL, { spatialAudio: false, multichannel: false, stereoOutput: "本机扬声器" });
    check("本来就是立体声（设置都关了）：不多写一句", !stereoAnyway.notes.some((n) => n.includes("只有两个声道")), stereoAnyway.notes);
    const same2 = plan(facts("mkv", V.dv81, A.eac3joc), FULL, { multichannel: true, stereoOutput: "本机扬声器" });
    check("走系统 / 转封装的（E-AC3 码流交给系统）：不受影响", shape(same2.attempts)[0] === "auto:dolbyVision:compressed" && !same2.notes.some((n) => n.includes("只有两个声道")), [shape(same2.attempts), same2.notes]);
  }

  console.log("普通片源（照 One：能不走原生就不走）");
  {
    check("SDR MP4 + AAC：系统播放，退路原生", same(shape(plan(facts("mp4", V.sdr264, A.aac)).attempts), ["system:sdr:system", "native/stereo:sdr:pcmStereo"]));
    check("SDR MKV + AC3：转封装（保持码流），退路原生", same(shape(plan(facts("mkv", V.sdr264, A.ac3)).attempts), ["remux:sdr:compressed", "native/stereo:sdr:pcmStereo"]));
    check("AV1：转封装只收 H.264 / HEVC，直接原生", shape(plan(facts("mkv", V.av1, A.aac)).attempts)[0] === "native/stereo:sdr:pcmStereo");
    check("HDR10 MKV + E-AC3：交给播放器选（系统 / 转封装），退路原生", same(shape(plan(facts("mkv", V.hdr10, A.eac3joc)).attempts), ["auto:hdr10:compressed", "native/stereo:hdr10:pcmStereo"]));
    check("只有画面没声音", shape(plan(facts("mp4", V.sdr264)).attempts)[0] === "system:sdr:none");
  }

  console.log("起播更快（普通片源先原生，App 里默认打开）");
  {
    const fast = { preferNative: true };
    check("SDR MP4：先原生，退路系统播放", same(shape(plan(facts("mp4", V.sdr264, A.aac), FULL, fast).attempts), ["native/stereo:sdr:pcmStereo", "system:sdr:system"]), shape(plan(facts("mp4", V.sdr264, A.aac), FULL, fast).attempts));
    check("SDR MKV：先原生，退路转封装", same(shape(plan(facts("mkv", V.sdr264, A.ac3), FULL, fast).attempts), ["native/stereo:sdr:pcmStereo", "remux:sdr:compressed"]));
    check("HDR10：先原生（原生支持 PQ），退路交给播放器", same(shape(plan(facts("mkv", V.hdr10, A.eac3joc), FULL, fast).attempts), ["native/stereo:hdr10:pcmStereo", "auto:hdr10:compressed"]));
    check("…说明写着为了起播快", plan(facts("mkv", V.sdr264, A.ac3), FULL, fast).notes.some((n) => n.includes("起播更快")));
    check("杜比视界单层不受影响：照样先保杜比视界", shape(plan(facts("mkv", V.dv81, A.eac3joc), FULL, fast).attempts)[0] === "auto:dolbyVision:compressed" && same(shape(plan(facts("mkv", V.dv5, A.eac3joc), FULL, fast).attempts), ["auto:dolbyVision:compressed"]));
    check("带请求头（UA）：先原生，退路换成显式转封装", same(shape(plan(facts("mp4", V.sdr264, A.aac), FULL, fast, true).attempts), ["native/stereo:sdr:pcmStereo", "remux:sdr:compressed"]), shape(plan(facts("mp4", V.sdr264, A.aac), FULL, fast, true).attempts));
    check("没开：照原来的（能不走原生就不走）", shape(plan(facts("mp4", V.sdr264, A.aac), FULL, { preferNative: false }).attempts)[0] === "system:sdr:system");
    // 4K HDR10 HEVC 的 MKV 配 E-AC-3 立体声，系统解码听着更干净 → 先转封装（原音轨交给系统）
    const hdr4k = { ...V.hdr10, Width: 3840, Height: 2160 };
    const eac3Stereo = { Type: "Audio", Index: 1, Codec: "eac3", Channels: 2, SampleRate: 48000 } satisfies MediaStream;
    const eac3Plan = plan(facts("mkv", hdr4k, eac3Stereo), FULL, fast);
    check("4K HDR10 MKV + E-AC-3 立体声：先转封装（原音轨交给系统），退路原生", same(shape(eac3Plan.attempts), ["remux:hdr10:compressed", "native/stereo:hdr10:pcmStereo"]) && eac3Plan.notes.some((n) => n.includes("E-AC-3 立体声")), [shape(eac3Plan.attempts), eac3Plan.notes]);
    check("…不是 4K、不是立体声、不是 MKV、不是 E-AC-3：照常先原生", ["mkv", "mp4"].every((c) => c === "mkv" || shape(plan(facts(c, hdr4k, eac3Stereo), FULL, fast).attempts)[0].startsWith("native")) && shape(plan(facts("mkv", { ...hdr4k, Width: 1920, Height: 1080 }, eac3Stereo), FULL, fast).attempts)[0].startsWith("native") && shape(plan(facts("mkv", hdr4k, { ...eac3Stereo, Channels: 6 }), FULL, fast).attempts)[0].startsWith("native") && shape(plan(facts("mkv", hdr4k, A.aac), FULL, fast).attempts)[0].startsWith("native"));
    check("…没开「先原生」：照原来的交给播放器", shape(plan(facts("mkv", hdr4k, eac3Stereo), FULL, { preferNative: false }).attempts)[0] === "auto:hdr10:compressed", shape(plan(facts("mkv", hdr4k, eac3Stereo), FULL, { preferNative: false }).attempts));
  }

  console.log("特殊情况");
  {
    const hls = planRoute(facts("ts", V.sdr264, A.aac), FULL, DEFAULT_ROUTE_PREFS, { isHls: true, hasHeaders: false });
    check("服务器转码出来的 HLS：只交给播放器自己选", same(shape(hls.attempts), ["auto:server:server"]));
    const sysOnly = plan(facts("mp4", V.dv81, A.eac3joc), { ...NO_CAPS, system: true });
    check("没有原生组件：MP4 交给系统", same(shape(sysOnly.attempts), ["auto:dolbyVision:system"]));
    const sysMkv = plan(facts("mkv", V.sdr264, A.aac), { ...NO_CAPS, system: true });
    check("没有原生组件：MKV 放不了，给出原因", sysMkv.attempts.length === 0 && sysMkv.blocker !== "");
    const headers = plan(facts("mp4", V.sdr264, A.aac), FULL, {}, true);
    check("带请求头：显式 system 会被拒，换成转封装", shape(headers.attempts)[0] === "remux:sdr:compressed" && !headers.attempts.some((a) => a.backend === "system"), shape(headers.attempts));
    const dvHeaders = plan(facts("mkv", V.dv5, A.eac3joc), FULL, {}, true);
    check("带请求头的单层杜比（P5）：auto 带头会走原生（颜色错），换成显式转封装、照样保杜比视界", same(shape(dvHeaders.attempts), ["remux:dolbyVision:compressed"]), shape(dvHeaders.attempts));
    const p8Headers = plan(facts("mkv", V.dv81, A.eac3joc), FULL, {}, true);
    check("带请求头的 P8：转封装在前，退路原生", same(shape(p8Headers.attempts), ["remux:dolbyVision:compressed", "native/stereo:hdr10:pcmStereo"]), shape(p8Headers.attempts));
    const av1Headers = plan(facts("mkv", V.av1, A.aac), FULL, {}, true);
    check("带请求头、视频转封装不收（AV1）：auto 换成原生，不重复", !av1Headers.attempts.some((a) => a.backend === "auto" || a.backend === "system") && new Set(shape(av1Headers.attempts)).size === av1Headers.attempts.length, shape(av1Headers.attempts));
    const all = [plan(facts("mkv", V.dv7, A.truehdAtmos), FULL, { multichannel: true }), plan(facts("mkv", V.dv81, A.truehdAtmos), FULL, { multichannel: true, conflict: "audio" })];
    check("尝试不重复", all.every((p) => new Set(shape(p.attempts).map((s) => s.split(":")[0])).size === p.attempts.length), all.map((p) => shape(p.attempts)));
  }

  console.log("打开后怎么描述（output.ts）");
  {
    const p7 = facts("mkv", V.dv7, A.truehdAtmos);
    const r = summarizeOutput({ backend: "native", dolbyVisionReconstructed: true, dolbyVisionProfile: 7, dolbyVisionEnhancement: "fel", hdrOutput: "linearBT2020", objectAudioDecoded: true, outputSpatialLayout: "7.1.4", outputAudioChannels: 12 }, p7);
    check("P7 重建 + 全景声已解出", r.path === "原生解码" && r.video === "杜比视界 P7 FEL（双层重建）" && r.dolbyVisionKept === true && r.audio === "全景声 → 7.1.4（12 声道）" && r.spatialKept === true, r);
    const p8 = facts("mkv", V.dv81, A.truehdAtmos);
    const remux = summarizeOutput({ backend: "remux", preservesDolbyVisionBitstream: true, audioTranscoded: true, outputAudioCodec: "aac", outputAudioChannels: 2 }, p8);
    check("转封装：杜比码流交给系统，TrueHD 变 AAC 立体声（全景声没保住）", remux.video === "杜比视界（码流交给系统）" && remux.dolbyVisionKept === true && remux.audio === "转成 AAC 立体声" && remux.spatialKept === false, remux);
    // 11-28 真机：P5 走转封装，播放器没报 preservesDolbyVisionBitstream，原来写成「没保住」，可画面颜色正常
    const p5 = facts("mkv", V.dv5, A.eac3joc);
    const p5Remux = summarizeOutput({ backend: "remux", preservesCompressedAudio: true }, p5);
    check("单层杜比（P5）走转封装、播放器没报码流的事：按路算保住了（码流原样交给系统）", p5Remux.video === "杜比视界（转封装，系统解码）" && p5Remux.dolbyVisionKept === true, p5Remux);
    const p8Remux = summarizeOutput({ backend: "remux" }, facts("mkv", V.dv81, A.eac3joc));
    check("…P8 也是", p8Remux.dolbyVisionKept === true && p8Remux.video === "杜比视界（转封装，系统解码）", p8Remux);
    const saidNo = summarizeOutput({ backend: "remux", preservesDolbyVisionBitstream: false }, p5);
    check("…播放器明说没保留（false）：才算没保住", saidNo.dolbyVisionKept === false && saidNo.video.includes("杜比视界没保住"), saidNo);
    const p7Remux = summarizeOutput({ backend: "remux" }, facts("mkv", V.dv7, A.truehdAtmos));
    check("…双层杜比（P7）走不了转封装（文档：转封装拒绝双层），不按这条算", p7Remux.dolbyVisionKept === false, p7Remux);
    const sys = summarizeOutput({ backend: "system" }, facts("mp4", V.dv81, A.eac3joc));
    check("系统播放杜比片源：说不准（系统不报这个字段）", sys.video === "杜比视界（系统播放）" && sys.dolbyVisionKept === null && sys.path === "系统播放", sys);
    const nat = summarizeOutput({ backend: "native", hdrOutput: "pq", outputAudioChannels: 2 }, p8);
    check("原生放单层杜比：按 HDR10 显示，杜比没保住；全景声变立体声 PCM", nat.video === "按 HDR10（PQ） 显示（杜比视界没保住）" && nat.dolbyVisionKept === false && nat.audio === "立体声 PCM" && nat.spatialKept === false, nat);
    const joc = summarizeOutput({ backend: "remux", preservesDolbyVisionBitstream: true, preservesCompressedAudio: true }, facts("mkv", V.dv81, A.eac3joc));
    check("E-AC3 全景声码流交给系统：说不准", joc.audio === "E-AC3 全景声原始码流（系统解码）" && joc.spatialKept === null, joc);
    const dtsx = summarizeOutput({ backend: "native", heightAudioDecoded: true, objectAudioDecoded: false, outputSpatialLayout: "7.1.4", outputAudioChannels: 12, hdrOutput: "pq" }, facts("mkv", V.hdr10, A.dtsx));
    check("DTS:X 高度声道已输出", dtsx.audio === "DTS:X → 7.1.4（12 声道）" && dtsx.spatialKept === true && dtsx.video === "HDR10（PQ）", dtsx);
    const waiting = summarizeOutput({ backend: "native", outputSpatialLayout: "7.1.4" }, p7);
    check("7.1.4 模式但对象还没解出来：等声音出来确认", waiting.audio.includes("等声音出来确认") && waiting.spatialKept === null, waiting);
    const sw = summarizeOutput({ backend: "native", hardwareAccelerated: false, hdrOutput: "sdr", spatialAudio: true, outputAudioChannels: 2 }, facts("mkv", V.av1, A.aac));
    check("软解 / 空间音频标出来", sw.video.endsWith(" · 软解") && sw.audio.endsWith(" · 空间音频"), sw);
    const plain = summarizeOutput({}, facts("mp4", V.sdr264, A.aac));
    check("什么都没报：按服务器说的写", plain.path === "—" && plain.video === "SDR" && plain.audio === "AAC 立体声" && plain.dolbyVisionKept === null, plain);
  }

  console.log("文字");
  check("路径名", backendLabel("native") === "原生解码" && backendLabel("remux") === "转封装" && backendLabel("system") === "系统播放" && backendLabel("x") === "x");
  check("预计结果", videoOutcomeLabel("dolbyVisionReconstructed") === "杜比视界（双层重建）" && videoOutcomeLabel("hdr10") === "HDR10" && audioOutcomeLabel("spatial") === "7.1.4 空间声道" && audioOutcomeLabel("stereoAAC") === "立体声 AAC");

  console.log(`\n${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
}

main();
