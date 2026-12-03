// 离线自测：直接播放链接 / 本机文件（core/direct.ts）——认链接、取名字、编码名归一、杜比兼容号、
// 读出来的轨道拼成 Emby 样子的片源（dolby.ts / 选路照常认）、DirectApi、播放记录、接着看的位置。
//   npx -y -p tsx tsx _selftest/emby-direct.test.ts
// 不验证：MediaProbe.inspect 真机上给的编码名 / 传输函数是不是这些写法——要真机（读不出来时按「不知道」照样能放）。

import { NO_CAPS, type DeviceCaps } from "../Emby/core/capabilities";
import { deliveryOf, isStreamingManifest } from "../Emby/core/delivery";
import { codecFamily, subtitleAction, type PlayerTrack } from "../Emby/core/tracks";
import { DirectApi, DirectHistory, dolbyCompat, extensionOf, linkFrom, mediaSourceFromProbe, normalizeCodec, resumePosition, titleOf, type DirectTarget, type ProbeInfo, type ProbeTrack } from "../Emby/core/direct";
import { sourceFacts } from "../Emby/core/dolby";
import { DEFAULT_ROUTE_PREFS, planRoute } from "../Emby/core/route";
import { memoryStore } from "../Emby/core/store";
import type { MediaSource } from "../Emby/core/types";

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

const FULL: DeviceCaps = { ...NO_CAPS, native: true, system: true, dualLayerDolby: true, trueHDAtmosSpatial: true, dtsXSpatial: true };
const LINK = "https://cdn.example.test/movies/Some%20Movie%20(2024).mkv?sign=abc";
const url = (location = LINK): DirectTarget => ({ kind: "url", location, title: titleOf(location) });

const video = (extra: Partial<ProbeTrack> = {}): ProbeTrack => ({ kind: "video", codec: "hvc1", width: 3840, height: 2160, bitDepth: 10, bitRate: 40_000_000, frameRate: 23.976, transferFunction: 16, colorPrimaries: 9, ...extra });
const audio = (extra: Partial<ProbeTrack> = {}): ProbeTrack => ({ kind: "audio", codec: "ec-3", channels: 6, sampleRate: 48000, bitRate: 768_000, language: "eng", ...extra });
const sub = (extra: Partial<ProbeTrack> = {}): ProbeTrack => ({ kind: "subtitle", codec: "subrip", language: "chi", ...extra });

function helpers(): void {
  console.log("认链接、取名字");
  check("文字里夹着的第一个 http / https 链接；到中文标点为止、去掉结尾的英文标点；中文文件名照留", linkFrom(`看这个：${LINK}，好看`) === LINK && linkFrom("https://a.example.test/电影.mkv 好看") === "https://a.example.test/电影.mkv" && linkFrom("http://a.example.test/x.mp4).") === "http://a.example.test/x.mp4" && linkFrom("  https://a.example.test/v.m3u8  ") === "https://a.example.test/v.m3u8");
  check("不是 http / https 的、空的：不认", linkFrom("ftp://a/x.mkv") === null && linkFrom("没有链接") === null && linkFrom(null) === null && linkFrom("") === null);
  check("扩展名：去掉查询串，小写", extensionOf(LINK) === "mkv" && extensionOf("/var/mobile/Movie.MP4") === "mp4" && extensionOf("https://a.example.test/play?id=1") === "" && extensionOf("https://a.example.test/v.m3u8#t=1") === "m3u8");
  check("名字：文件名去扩展名、URL 解码；没有文件名用域名", titleOf(LINK) === "Some Movie (2024)" && titleOf("/var/mobile/电影.mkv") === "电影" && titleOf("https://u:p@a.example.test/") === "a.example.test" && titleOf("https://a.example.test/%E4%B8%AD.mp4") === "中");

  console.log("编码名归一（Emby 的写法，dolby.ts 认这个）");
  check("视频：hvc1 / hev1 / dvh1 → hevc；avc1 → h264；av01 → av1；vp09 → vp9", ["hvc1", "hev1", "dvh1", "dvhe", "hevc", "h265"].every((c) => normalizeCodec(c, "video") === "hevc") && normalizeCodec("avc1", "video") === "h264" && normalizeCodec("av01", "video") === "av1" && normalizeCodec("vp09", "video") === "vp9");
  check("音频：ec-3 → eac3；ac-3 → ac3；mlpa → truehd；dtsx → dts；mp4a → aac", normalizeCodec("ec-3", "audio") === "eac3" && normalizeCodec("ac-3", "audio") === "ac3" && normalizeCodec("mlpa", "audio") === "truehd" && normalizeCodec("dtsx", "audio") === "dts" && normalizeCodec("mp4a", "audio") === "aac" && normalizeCodec("fLaC", "audio") === "flac");
  check("字幕：srt → subrip；wvtt → webvtt；tx3g → mov_text；pgs → pgssub", normalizeCodec("srt", "subtitle") === "subrip" && normalizeCodec("wvtt", "subtitle") === "webvtt" && normalizeCodec("tx3g", "subtitle") === "mov_text" && normalizeCodec("hdmv_pgs_subtitle", "subtitle") === "pgssub" && normalizeCodec("ass", "subtitle") === "ass");
  check("杜比兼容号：P5 = 0，P7 = 6，P8 看传输函数（PQ 1 / HLG 4 / SDR 2 / 不知道 1），P9 = 2", dolbyCompat(5, 16) === 0 && dolbyCompat(7, 16) === 6 && dolbyCompat(8, 16) === 1 && dolbyCompat(8, 18) === 4 && dolbyCompat(8, 1) === 2 && dolbyCompat(8, undefined) === 1 && dolbyCompat(9, 1) === 2);
}

function sources(): void {
  console.log("读出来的轨道 → 片源（选路、媒体信息照常认）");
  const probe: ProbeInfo = {
    duration: 7200,
    tracks: [video({ dolbyVision: { profile: 8, level: 6, rpuPresent: true, enhancementLayerPresent: false, baseLayerPresent: true } }), audio({ codec: "ac-3", language: "chi" }), audio({ spatialFormat: "eac3JOC", selected: true }), sub(), sub({ codec: "hdmv_pgs_subtitle", language: "eng" })],
  };
  const s = mediaSourceFromProbe(url(), probe);
  const types = (s.MediaStreams ?? []).map((m) => `${m.Index}:${m.Type}`).join(",");
  check("序号按视频、音频、字幕连着排", types === "0:Video,1:Audio,2:Audio,3:Subtitle,4:Subtitle", types);
  check("链接：Protocol Http、Path 是链接、容器按扩展名、片长、总码率（视频 + 音频）", s.Protocol === "Http" && s.Path === LINK && s.Container === "mkv" && s.RunTimeTicks === 72_000_000_000 && s.Bitrate === 40_000_000 + 768_000 * 2 && s.SupportsDirectPlay === true && s.SupportsTranscoding === false, s);
  const facts = sourceFacts(s);
  check("杜比视界 P8.1：单层、基础层 HDR10", facts.video?.dv?.profile === 8 && facts.video.dv.compat === 1 && facts.video.dv.dualLayer === false && facts.video.baseLayer === "hdr10" && facts.video.hdr === "dolbyVision", facts.video);
  check("默认音轨是标了选中的那条（不一定是第一条）：E-AC3 全景声", s.DefaultAudioStreamIndex === 2 && facts.audio?.spatial === "eac3JOC" && facts.audio.codec === "eac3", facts.audio);
  check("字幕：文本的算文本字幕、PGS 不算；默认不开字幕", s.MediaStreams?.[3].IsTextSubtitleStream === true && s.MediaStreams?.[4].IsTextSubtitleStream === false && s.DefaultSubtitleStreamIndex === -1);

  const p5 = sourceFacts(mediaSourceFromProbe(url(), { tracks: [video({ dolbyVision: { profile: 5, level: 6, rpuPresent: true, enhancementLayerPresent: false, baseLayerPresent: true } })] }));
  check("P5：没有可直接显示的基础层", p5.video?.dv?.profile === 5 && p5.video.baseLayer === null);
  const p7 = sourceFacts(mediaSourceFromProbe(url(), { tracks: [video({ dolbyVision: { profile: 7, level: 6, rpuPresent: true, enhancementLayerPresent: true, baseLayerPresent: true } }), audio({ codec: "mlpa", channels: 8, spatialFormat: "trueHDAtmos" })] }));
  check("P7 双层 + TrueHD 全景声", p7.video?.dv?.dualLayer === true && p7.video.dv.compat === 6 && p7.audio?.spatial === "trueHDAtmos" && p7.audio.codec === "truehd");
  const dtsx = sourceFacts(mediaSourceFromProbe(url(), { tracks: [video({ transferFunction: 16 }), audio({ codec: "dtsx", channels: 8, spatialFormat: "dtsX" })] }));
  check("HDR10 + DTS:X", dtsx.video?.hdr === "hdr10" && dtsx.audio?.spatial === "dtsX");
  check("HLG、SDR", sourceFacts(mediaSourceFromProbe(url(), { tracks: [video({ transferFunction: 18 })] })).video?.hdr === "hlg" && sourceFacts(mediaSourceFromProbe(url(), { tracks: [video({ transferFunction: 1, bitDepth: 8 })] })).video?.hdr === "sdr");
  const file = mediaSourceFromProbe({ kind: "file", location: "/var/mobile/a.mp4", title: "a" }, null);
  check("读不出来（null）：只有地址；本机文件是 File", file.Protocol === "File" && file.Container === "mp4" && (file.MediaStreams ?? []).length === 0 && file.RunTimeTicks === undefined && file.Bitrate === undefined);

  console.log("和选路衔接（同一套 planRoute）");
  const route = (src: typeof s, hasHeaders: boolean) => planRoute(sourceFacts(src), FULL, DEFAULT_ROUTE_PREFS, { isHls: false, hasHeaders }).attempts.map((a) => a.backend);
  check("杜比视界 P8 链接，没带请求头：交给播放器选系统 / 转封装（保杜比视界）", route(s, false)[0] === "auto", route(s, false));
  check("…带了 SenPlayer 的 UA（请求头）：显式转封装（保单层杜比，系统拒收请求头）", route(s, true)[0] === "remux", route(s, true));
  check("P7：原生重建", route(mediaSourceFromProbe(url(), { tracks: [video({ dolbyVision: { profile: 7, level: 6, rpuPresent: true, enhancementLayerPresent: true, baseLayerPresent: true } })] }), true)[0] === "native");
  const blind = mediaSourceFromProbe(url("https://a.example.test/play?id=1"), null);
  const unknownWithUa = route(blind, true);
  const unknownPlain = route(blind, false);
  check("读不出画面信息、带着 UA：先显式转封装（保得住单层杜比视界），原生放最后（P5 在原生下颜色是错的）", unknownWithUa[0] === "remux" && unknownWithUa[unknownWithUa.length - 1] === "native", unknownWithUa);
  check("…不带请求头：先交给播放器自己认（auto）", unknownPlain[0] === "auto" && unknownPlain.includes("native"), unknownPlain);
  const manifest = (ua: boolean) => planRoute(sourceFacts(mediaSourceFromProbe(url("https://a.example.test/live/master.m3u8"), null)), FULL, DEFAULT_ROUTE_PREFS, { isHls: false, manifest: true, hasHeaders: ua }).attempts.map((a) => a.backend);
  check("HLS / DASH 清单：只交给播放器自己选（不带头走系统、带头走原生；转封装不收清单）", manifest(false).join() === "auto" && manifest(true).join() === "auto", [manifest(false), manifest(true)]);
  check("清单的扩展名认得出来", isStreamingManifest(extensionOf("https://a.example.test/v/master.m3u8?t=1")) && isStreamingManifest("mpd") && !isStreamingManifest("mkv"));
}

function subtitles(): void {
  console.log("字幕（直接放的没有服务器；编码名按「一家」比）");
  check("编码名归一：subrip / srt、webvtt / wvtt、eac3 / ec-3、truehd / mlpa、pgssub / hdmv_pgs_subtitle 各是一家", codecFamily("subrip") === codecFamily("srt") && codecFamily("webvtt") === codecFamily("wvtt") && codecFamily("eac3") === codecFamily("ec-3") && codecFamily("truehd") === codecFamily("mlpa") && codecFamily("pgssub") === codecFamily("hdmv_pgs_subtitle") && codecFamily("ass") !== codecFamily("srt"));
  const source = mediaSourceFromProbe(url(), { tracks: [video(), audio(), sub({ codec: "srt", language: "chi" }), sub({ codec: "hdmv_pgs_subtitle", language: "chi" })] });
  const ctx = (tracks: PlayerTrack[], server: boolean) => ({ itemId: "x", tracks, transcoding: false, mediaUrl: (u: string) => u, subtitleUrl: () => "", server });
  // 播放器少报了一条（数量对不上）：按语言 + 编码找，Emby 写法的 subrip 要认得出播放器的 srt
  const fewer: PlayerTrack[] = [{ id: "v", kind: "video" }, { id: "a", kind: "audio" }, { id: "s-srt", kind: "subtitle", language: "chi", codec: "srt" }];
  const srtIndex = source.MediaStreams?.find((m) => m.Codec === "subrip")?.Index ?? -1;
  check("播放器少报一条字幕：按语言 + 编码（subrip 对 srt）还是找得到内封的那条", JSON.stringify(subtitleAction(source, srtIndex, ctx(fewer, false))) === JSON.stringify({ kind: "embedded", trackId: "s-srt" }), subtitleAction(source, srtIndex, ctx(fewer, false)));
  const pgsIndex = source.MediaStreams?.find((m) => m.Codec === "pgssub")?.Index ?? -1;
  const noPgs = subtitleAction(source, pgsIndex, ctx(fewer, false));
  check("没有服务器、播放器里找不到这条（图形字幕）：说找不到，不提「服务器烧进画面」", noPgs.kind === "unavailable" && !JSON.stringify(noPgs).includes("服务器"), noPgs);
  check("…有服务器时照旧（图形字幕要烧进画面）", subtitleAction(source, pgsIndex, ctx(fewer, true)).kind === "burnIn");
  const external = { Id: "x", MediaStreams: [{ Type: "Subtitle", Index: 5, Codec: "srt", Language: "chi", IsExternal: true, IsTextSubtitleStream: true }] } as MediaSource;
  check("没有服务器：外挂字幕、转码中的字幕都说放不了（没有地址可下载）", subtitleAction(external, 5, ctx(fewer, false)).kind === "unavailable" && subtitleAction(source, srtIndex, { ...ctx(fewer, false), transcoding: true }).kind === "unavailable");
}

async function api(): Promise<void> {
  console.log("DirectApi（播放流程要的接口）");
  let probes = 0;
  const seen: Array<[number, number | null]> = [];
  const d = new DirectApi(url(), async () => (probes++, { duration: 100, tracks: [video(), audio()] }), (pos, dur) => void seen.push([pos, dur]));
  const body = { UserId: "", DeviceProfile: {}, MaxStreamingBitrate: 1, IsPlayback: true, AutoOpenLiveStream: true, EnableDirectPlay: true, EnableDirectStream: true, EnableTranscoding: true, AllowVideoStreamCopy: true, AllowAudioStreamCopy: true };
  const a = await d.playbackInfo("x", body);
  const b = await d.playbackInfo("x", body);
  check("只探测一次，之后都用同一个结果", probes === 1 && a.MediaSources?.[0].Path === LINK && b.MediaSources?.[0].Path === LINK);
  const urls = { mediaUrl: (u: string) => d.mediaUrl(u), staticUrl: () => d.staticStreamUrl() };
  check("链接：播放地址就是链接本身", deliveryOf(a.MediaSources![0], urls)?.url === LINK && deliveryOf(a.MediaSources![0], urls)?.method === "DirectPlay");
  const fileApi = new DirectApi({ kind: "file", location: "/var/mobile/a.mkv", title: "a" }, async () => null);
  const fs = (await fileApi.playbackInfo("x", body)).MediaSources![0];
  check("本机文件：播放地址是路径", deliveryOf(fs, { mediaUrl: (u) => u, staticUrl: () => fileApi.staticStreamUrl() })?.url === "/var/mobile/a.mkv");
  const tc = await d.playbackInfo("x", { ...body, EnableDirectPlay: false, EnableDirectStream: false });
  check("要转码（关掉直连）：给不出地址（没有服务器能转码）", deliveryOf(tc.MediaSources![0], urls) === null);
  const broken = new DirectApi(url(), () => Promise.reject(new Error("boom")));
  check("探测出错：当成读不出来，照样给片源", (await broken.playbackInfo("x", body)).MediaSources?.[0].Path === LINK);
  let tries = 0;
  const flaky = new DirectApi(url(), async () => (++tries === 1 ? null : { duration: 60, tracks: [video()] }));
  const firstTry = await flaky.playbackInfo("x", body);
  const secondTry = await flaky.playbackInfo("x", body);
  check("上次没读出来：重试时再读一次（读出来的才记住）", tries === 2 && (firstTry.MediaSources?.[0].MediaStreams ?? []).length === 0 && (secondTry.MediaSources?.[0].MediaStreams ?? []).length === 1, tries);
  await d.reportStart({ ItemId: "x", MediaSourceId: "direct", PositionTicks: 50_000_000, RunTimeTicks: 1_000_000_000 });
  await d.reportStopped({ ItemId: "x", MediaSourceId: "direct", PositionTicks: 600_000_000 });
  check("「进度上报」改成记播放记录（秒）", JSON.stringify(seen) === JSON.stringify([[5, 100], [60, null]]), seen);
  check("没有外挂字幕、没有登录请求头", d.streamHeaders() && Object.keys(d.streamHeaders()).length === 0 && d.subtitleUrl() === "" && (await d.fetchText().then(() => false, () => true)));
}

function history(): void {
  console.log("播放记录、接着看");
  let now = 1000;
  const store = memoryStore();
  const h = new DirectHistory(store, () => now);
  h.touch(url(), 30, 7200);
  now = 2000;
  h.touch({ kind: "file", location: "/var/mobile/a.mkv", title: "a" }, 10, null);
  now = 3000;
  h.touch(url(), 60, null);
  const list = h.list();
  check("最近的在前、同一个地址只留一条；片长没给时留着上次的", list.length === 2 && list[0].location === LINK && list[0].position === 60 && list[0].duration === 7200 && list[0].at === 3000 && list[1].kind === "file", list);
  for (let i = 0; i < 40; i++) h.touch(url(`https://a.example.test/${i}.mp4`), i, 100);
  check("最多 30 条", h.list().length === 30 && h.list()[0].location === "https://a.example.test/39.mp4");
  h.remove("https://a.example.test/39.mp4");
  check("删掉一条", h.find("https://a.example.test/39.mp4") === null && h.list().length === 29);
  store.set("emby.directHistory", [{ kind: "url", location: "https://x.example.test/a.mp4" }, { kind: "bad" }, null, { kind: "file", location: "" }]);
  check("读回来的乱值收成合法的（名字没有就从地址取）", h.list().length === 1 && h.list()[0].title === "a" && h.list()[0].position === 0);
  h.clear();
  check("清空", h.list().length === 0);

  // 本机文件的书签（下次运行也能读）：记录删掉 / 挤出去 / 换了新书签时，旧书签交给 onDrop 删掉
  const dropped: string[] = [];
  const hb = new DirectHistory(memoryStore(), () => 1, (e) => void (e.bookmark && dropped.push(e.bookmark)));
  const file = { kind: "file" as const, location: "/a/1.mkv", title: "1", bookmark: "bm-1" };
  hb.touch(file, 30, 100);
  hb.touch({ ...file, bookmark: undefined }, 40, null);
  check("进度更新没带书签：沿用原来的", hb.find("/a/1.mkv")?.bookmark === "bm-1" && hb.find("/a/1.mkv")?.position === 40 && dropped.length === 0, hb.list());
  hb.touch({ ...file, location: "/moved/1.mkv" }, 50, null);
  check("同一个书签换了路径（文件挪了）：还是那一条（按书签认）", hb.list().length === 1 && hb.list()[0].location === "/moved/1.mkv" && hb.find("/a/1.mkv", "bm-1")?.position === 50 && dropped.length === 0, hb.list());
  hb.touch({ ...file, location: "/moved/1.mkv", bookmark: "bm-2" }, 60, null);
  check("同一个文件重新选了一次（新书签）：旧书签删掉", hb.list().length === 1 && hb.list()[0].bookmark === "bm-2" && dropped.join() === "bm-1", dropped);
  for (let i = 0; i < 30; i++) hb.touch({ kind: "file", location: `/f/${i}.mkv`, title: String(i), bookmark: `b${i}` }, 0, null);
  check("挤出 30 条以外的：它的书签也删掉", hb.list().length === 30 && dropped.includes("bm-2"), dropped);
  hb.remove("/f/29.mkv");
  check("删掉一条：书签删掉", dropped.includes("b29"));
  hb.clear();
  check("清空：书签都删掉", dropped.length >= 31 && hb.list().length === 0, dropped.length);
  check("接着看：不到 10 秒、看到最后 3% 的从头放；其余从上次的位置", resumePosition(null) === 0 && resumePosition({ position: 5, duration: 100 }) === 0 && resumePosition({ position: 98, duration: 100 }) === 0 && resumePosition({ position: 50, duration: 100 }) === 50 && resumePosition({ position: 50, duration: 0 }) === 50);
}

async function main(): Promise<void> {
  helpers();
  sources();
  subtitles();
  await api();
  history();
  console.log(`\n${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
