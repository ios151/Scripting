// 离线自测：Emby 脚本的纯逻辑（ticks、地址、授权头、杜比识别、设备配置、服务器怎么给、音轨字幕、续播、浏览、设置、账号、设备能力）。
//   npx -y -p tsx tsx _selftest/emby-core.test.ts
// 不连网、不碰宿主对象；样例数据全是虚构的。

import { AccountStore, accountKey, accountName, activeLineIndex, cleanLines, lineLabel, linesOf, passwordKey, tokenKey } from "../Emby/core/account";
import { parseAccountText } from "../Emby/core/accountparse";
import { checkLines, connectAccount, failoverLine, fastestLine, probeLines, probeText, retryableConnectError, shownLines, type ConnectApi, type LineProbe } from "../Emby/core/accountflow";
import type { Session } from "../Emby/core/client";
import { authHeaders, authorizationValue, deviceLabel } from "../Emby/core/auth";
import { NO_CAPS, capsFrom, type DeviceCaps } from "../Emby/core/capabilities";
import { AUTO_HIDE_MS, ControlsVisibility, Transient, bufferedFraction, dragFraction, fractionOf, positionAt, seekHud } from "../Emby/core/controls";
import { bitrateLimited, chooseSource, deliveryOf, isDirectContainer, localPlaybackInfo, onlySubtitleForcesTranscode, playbackErrorText, transcodeReasons } from "../Emby/core/delivery";
import { NATIVE_AUDIO, ORIGINAL_BITRATE, buildDeviceProfile } from "../Emby/core/deviceProfile";
import { audioLabel, dolbyVisionLabel, dolbyVisionOf, sourceFacts, spatialFormatOf, videoFactsOf, videoLabel } from "../Emby/core/dolby";
import { EmbyError, errorFromStatus, errorFromThrown, requestJson } from "../Emby/core/http";
import { backdropUrl, cardSubtitle, cardTitle, isFolderLike, isVideoLibrary, libraryQuery, metaLine, posterUrl, seasonName, thumbUrl, type ImageUrl } from "../Emby/core/library";
import { displayTitle, episodeCode, nextEpisodeOf, playedFraction, resumeSeconds } from "../Emby/core/resume";
import { absolutize, apiBaseOf, appendQuery, buildUrl, queryParam, redactUrl, serverCandidates, withApiKey } from "../Emby/core/server";
import { fallbackIcons, iconCacheKey, iconPages, iconsFromHtml, iconsFromManifest, rankIcons } from "../Emby/core/servericon";
import { CACHE_LIMITS_MB, DEFAULT_SETTINGS, FORWARD_BUFFER_OPTIONS, LEGACY_CACHES, PRELOAD_AT_OPTIONS, SENPLAYER_UA, SKIP_OPTIONS, SettingsStore, cacheEntryBytes, cacheFit, cacheIdentifier, cacheLimitLabel, sanitizeSettings, sessionPrefsOf, userAgentOf } from "../Emby/core/settings";
import { memorySecrets, memoryStore, type SecretStore } from "../Emby/core/store";
import { TICKS_PER_SECOND, formatClock, formatRemaining, formatRuntime, secondsToTicks, ticksToSeconds } from "../Emby/core/ticks";
import { audioChoices, defaultAudioIndex, defaultSubtitleIndex, languageName, playerTrackId, subtitleAction, subtitleChoices, subtitleFormatFor, type PlayerTrack } from "../Emby/core/tracks";
import type { BaseItem, MediaSource } from "../Emby/core/types";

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

const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const FULL_CAPS: DeviceCaps = {
  native: true,
  nativeReason: "",
  system: true,
  dualLayerDolby: true,
  trueHDAtmosSpatial: true,
  dtsXSpatial: true,
  nativePictureInPicture: true,
  nativeBackgroundAudio: true,
};

async function main(): Promise<void> {
  console.log("ticks");
  {
    check("1 秒 = 10,000,000 ticks", TICKS_PER_SECOND === 10_000_000);
    check("ticks → 秒", ticksToSeconds(72_000_000_000) === 7200);
    check("秒 → ticks 取整", secondsToTicks(1.23456789) === 12_345_679);
    check("坏值当 0", ticksToSeconds(undefined) === 0 && ticksToSeconds(-5) === 0 && ticksToSeconds(NaN) === 0 && secondsToTicks(-1) === 0 && secondsToTicks("3") === 0);
    check("往返不丢精度（2 小时）", ticksToSeconds(secondsToTicks(7199.5)) === 7199.5);
    check("时钟格式", formatClock(0) === "0:00" && formatClock(187) === "3:07" && formatClock(3723) === "1:02:03" && formatClock(NaN) === "0:00");
    check("片长", formatRuntime(72_000_000_000) === "2小时" && formatRuntime(67_200_000_000) === "1小时52分钟" && formatRuntime(27_000_000_000) === "45分钟" && formatRuntime(0) === "" && formatRuntime(200_000_000) === "不到1分钟");
    check("还剩多久", formatRemaining(0, 27_000_000_000) === "还剩 45 分钟" && formatRemaining(26_990_000_000, 27_000_000_000) === "快看完了" && formatRemaining(30, 0) === "");
  }

  console.log("服务器地址");
  {
    check("局域网 IP 先 http", eq(serverCandidates("192.168.1.5:8096"), ["http://192.168.1.5:8096", "https://192.168.1.5:8096"]));
    check("域名先 https", eq(serverCandidates("emby.example.test"), ["https://emby.example.test", "http://emby.example.test"]));
    check("写了协议就只用它", eq(serverCandidates("HTTPS://emby.example.test:8920/"), ["https://emby.example.test:8920"]));
    check("粘过来的网页地址去掉 /web/index.html", eq(serverCandidates("http://emby.example.test:8096/web/index.html#!/home"), ["http://emby.example.test:8096"]));
    check("结尾的 /emby 去掉（接口根自己加）", eq(serverCandidates("https://example.test/media/emby/"), ["https://example.test/media"]));
    check("不收：空、带空格、ftp、带账号密码", serverCandidates("").length === 0 && serverCandidates("a b").length === 0 && serverCandidates("ftp://x.test").length === 0 && serverCandidates("http://u:p@x.test").length === 0);
    check("接口根加 /emby", apiBaseOf("https://example.test/media/") === "https://example.test/media/emby");
    check("拼查询串：空值跳过、要编码", buildUrl("https://e.test/emby", "/Users/1/Items", { SearchTerm: "星 际", Limit: 5, X: undefined, Y: "" }) === "https://e.test/emby/Users/1/Items?SearchTerm=%E6%98%9F%20%E9%99%85&Limit=5");
    check("追加查询串：原来有 ? 用 &", appendQuery("a?x=1", { y: 2 }) === "a?x=1&y=2" && appendQuery("a", {}) === "a");
    check("相对地址接在 /emby 后面", absolutize("https://e.test", "/videos/1/stream.mkv?a=1") === "https://e.test/emby/videos/1/stream.mkv?a=1");
    check("/emby 开头的不重复加", absolutize("https://e.test", "/emby/videos/1/stream") === "https://e.test/emby/videos/1/stream");
    check("完整地址原样", absolutize("https://e.test", "http://cdn.test/a.mkv") === "http://cdn.test/a.mkv");
    check("补令牌：没有就加", withApiKey("https://e.test/a?x=1", "T") === "https://e.test/a?x=1&api_key=T");
    check("补令牌：已有（不分大小写）不动", withApiKey("https://e.test/a?API_KEY=old", "T") === "https://e.test/a?API_KEY=old");
    check("打码", redactUrl("https://e.test/a?api_key=SECRET&x=1&X-Emby-Token=S2") === "https://e.test/a?api_key=***&x=1&X-Emby-Token=***");
    check("取查询参数（不分大小写、解码）", queryParam("/m.m3u8?a=1&TranscodeReasons=ContainerNotSupported%2CVideoCodecNotSupported", "transcodereasons") === "ContainerNotSupported,VideoCodecNotSupported" && queryParam("/m", "a") === "");
  }

  console.log("授权头");
  {
    const id = { device: "iPhone iOS 27.1", deviceId: "dev-1" };
    check("登录前：Emby 开头、不带 UserId", authorizationValue(id) === 'Emby Client="Scripting Emby", Device="iPhone iOS 27.1", DeviceId="dev-1", Version="1.0.0"');
    check("登录后带 UserId", authorizationValue(id, "u1").startsWith('Emby UserId="u1", Client='));
    check("值里的引号和逗号换掉，不会把头拆坏", authorizationValue({ device: 'a"b,c', deviceId: "" }).includes('Device="a b c"') && authorizationValue({ device: "", deviceId: "" }).includes('DeviceId="-"'));
    const value = authorizationValue({ device: "我的 iPhone · 15", deviceId: "d\r\n1" });
    check("请求头只放可打印 ASCII（中文、换行都换掉）", /^[ -~]+$/.test(value) && value.includes('Device="iPhone 15"') && value.includes('DeviceId="d 1"'), value);
    const h = authHeaders(id, { userId: "u1", token: "T" });
    check("令牌放 X-Emby-Token", h["X-Emby-Token"] === "T" && h["X-Emby-Authorization"].includes('UserId="u1"'));
    check("没登录不带令牌", !("X-Emby-Token" in authHeaders(id, null)));
    check("设备名", deviceLabel("iPhone", "27.1") === "iPhone iOS 27.1" && deviceLabel("", "") === "iPhone");
  }

  console.log("错误");
  {
    check("401 → 重新登录", errorFromStatus(401).kind === "auth" && errorFromStatus(401).message.includes("重新登录"));
    check("404 / 500", errorFromStatus(404).kind === "notFound" && errorFromStatus(503).kind === "server" && errorFromStatus(503).message.includes("503"));
    check("超时 / 证书 / 其它", errorFromThrown(new Error("The request timed out.")).kind === "timeout" && errorFromThrown(new Error("The certificate for this server is invalid")).kind === "certificate" && errorFromThrown(new TypeError("Network down")).kind === "network");
    const ok = await requestJson<{ a: number }>(async () => ({ status: 200, text: '{"a":1}' }), { method: "GET", url: "x", headers: {}, timeout: 1 });
    check("2xx 解 JSON", ok.a === 1);
    const empty = await requestJson<undefined>(async () => ({ status: 204, text: "" }), { method: "POST", url: "x", headers: {}, timeout: 1 });
    check("空响应回 undefined", empty === undefined);
    let kind = "";
    try {
      await requestJson(async () => ({ status: 200, text: "<html>" }), { method: "GET", url: "x", headers: {}, timeout: 1 });
    } catch (e) {
      kind = e instanceof EmbyError ? e.kind : "other";
    }
    check("不是 JSON → badResponse", kind === "badResponse");
  }

  console.log("杜比识别");
  {
    const p81 = dolbyVisionOf({ ExtendedVideoType: "DolbyVision", ExtendedVideoSubType: "DoviProfile81" });
    check("DoviProfile81 → P8.1 单层", eq(p81, { profile: 8, compat: 1, dualLayer: false }));
    check("DoviProfile76 → P7.6 双层", eq(dolbyVisionOf({ ExtendedVideoSubType: "DoviProfile76" }), { profile: 7, compat: 6, dualLayer: true }));
    check("DoviProfile50 → P5 单层", eq(dolbyVisionOf({ ExtendedVideoSubType: "DoviProfile50" }), { profile: 5, compat: 0, dualLayer: false }));
    check("DoviProfile42 → P4 双层", dolbyVisionOf({ ExtendedVideoSubType: "DoviProfile42" })?.dualLayer === true);
    check("只有类型没档位 → 认得是杜比、档位不知道", eq(dolbyVisionOf({ ExtendedVideoType: "DolbyVision" }), { profile: null, compat: null, dualLayer: null }));
    check("描述文字里的档位", eq(dolbyVisionOf({ DisplayTitle: "4K Dolby Vision Profile 8.4" }), { profile: 8, compat: 4, dualLayer: false }));
    check("封装标记 dvhe 也算", dolbyVisionOf({ CodecTag: "dvhe" }) !== null && dolbyVisionOf({ CodecTag: "hvc1" }) === null);
    check("HDR10 不是杜比", dolbyVisionOf({ ExtendedVideoType: "Hdr10", VideoRange: "HDR" }) === null);
    const v81 = videoFactsOf({ Codec: "hevc", Width: 3840, Height: 2160, BitDepth: 10, ExtendedVideoType: "DolbyVision", ExtendedVideoSubType: "DoviProfile81" });
    check("P8.1 的基础层是 HDR10", v81?.hdr === "dolbyVision" && v81?.baseLayer === "hdr10");
    check("P8.4 的基础层是 HLG", videoFactsOf({ ExtendedVideoSubType: "DoviProfile84" })?.baseLayer === "hlg");
    check("P5 没有可显示的基础层", videoFactsOf({ ExtendedVideoSubType: "DoviProfile50" })?.baseLayer === null);
    check("只写了「Profile 5」（兼容号不知道）也认得没有基础层；只写「Profile 8」按 HDR10", videoFactsOf({ DisplayTitle: "Dolby Vision Profile 5" })?.baseLayer === null && videoFactsOf({ DisplayTitle: "Dolby Vision Profile 8" })?.baseLayer === "hdr10");
    check("HDR 类型：HDR10+ / HLG / PQ 传输 / SDR", videoFactsOf({ ExtendedVideoType: "Hdr10Plus" })?.hdr === "hdr10plus" && videoFactsOf({ ExtendedVideoType: "HyperLogGamma" })?.hdr === "hlg" && videoFactsOf({ ColorTransfer: "smpte2084" })?.hdr === "hdr10" && videoFactsOf({ Codec: "h264" })?.hdr === "sdr");
    check("画面名", videoLabel(v81!) === "4K HEVC 10bit · 杜比视界 P8.1" && dolbyVisionLabel({ profile: 7, compat: 6, dualLayer: true }) === "杜比视界 P7.6（双层）");
    check("TrueHD 全景声", spatialFormatOf({ Codec: "truehd", Profile: "Dolby TrueHD + Dolby Atmos" }) === "trueHDAtmos");
    check("TrueHD 不带全景声", spatialFormatOf({ Codec: "truehd", Profile: "Dolby TrueHD" }) === null);
    check("E-AC3 全景声（JOC）", spatialFormatOf({ Codec: "eac3", DisplayTitle: "English DDP 5.1 Atmos" }) === "eac3JOC" && spatialFormatOf({ Codec: "eac3", Title: "E-AC-3 JOC" }) === "eac3JOC");
    check("DTS:X", spatialFormatOf({ Codec: "dts", Profile: "DTS-HD MA + DTS:X" }) === "dtsX" && spatialFormatOf({ Codec: "dts", Profile: "DTS-HD MA" }) === null);
    check("AAC 写了 Atmos 也不算（AAC 没有全景声）", spatialFormatOf({ Codec: "aac", Title: "Atmos downmix" }) === null);
    check("音轨名", audioLabel({ Codec: "truehd", Channels: 8, Profile: "Dolby TrueHD + Dolby Atmos" }) === "TrueHD 全景声 7.1" && audioLabel({ Codec: "dts", Channels: 8, Profile: "DTS-HD MA + DTS:X" }) === "DTS:X 7.1" && audioLabel({ Codec: "aac", Channels: 2 }) === "AAC 立体声");
    const src: MediaSource = {
      Container: "mkv,webm",
      MediaStreams: [
        { Type: "Video", Index: 0, Codec: "hevc" },
        { Type: "Audio", Index: 1, Codec: "aac", Channels: 2 },
        { Type: "Audio", Index: 2, Codec: "dts", Channels: 8, Profile: "DTS-HD MA + DTS:X IMAX", SampleRate: 48000 },
      ],
      DefaultAudioStreamIndex: 2,
    };
    const facts = sourceFacts(src);
    check("片源事实：容器取第一个、音轨取服务器的默认", facts.container === "mkv" && facts.audio?.index === 2 && facts.audio?.spatial === "dtsX" && facts.audio?.imax === true);
    check("点名音轨", sourceFacts(src, 1).audio?.codec === "aac");
  }

  console.log("设备能力");
  {
    const caps = capsFrom({
      native: { available: true, reason: "", release: "1", dualLayerDolbyAvailable: true },
      system: true,
      nativeObjectAudioFormats: ["trueHDAtmos"],
      nativeHeightAudioFormats: ["dtsXStandard"],
      nativeSpatialOutputLayouts: ["7.1.4"],
      nativePictureInPicture: true,
      nativeBackgroundAudio: true,
    });
    check("全都有", eq(caps, FULL_CAPS));
    const old = capsFrom({ native: { available: true, reason: "", release: "0" }, system: true });
    check("旧版本没有新字段 → 一律当没有", old.native && !old.dualLayerDolby && !old.trueHDAtmosSpatial && !old.dtsXSpatial);
    check("没有 7.1.4 布局就不算能空间输出", !capsFrom({ native: { available: true }, nativeObjectAudioFormats: ["trueHDAtmos"] }).trueHDAtmosSpatial);
    check("原生不可用时双层也不算", !capsFrom({ native: { available: false, reason: "x", dualLayerDolbyAvailable: true } }).dualLayerDolby);
    check("读不到 → 什么都没有", eq(capsFrom(null), NO_CAPS) && eq(capsFrom("x"), NO_CAPS));
  }

  console.log("设备配置（DeviceProfile）");
  {
    const p = buildDeviceProfile(FULL_CAPS);
    const video = p.DirectPlayProfiles.find((d) => d.Type === "Video")!;
    check("原生：MKV 能直放", video.Container.split(",").includes("mkv"));
    check("原生：HEVC / AV1 能直放", video.VideoCodec!.split(",").includes("hevc") && video.VideoCodec!.split(",").includes("av1"));
    check("原生：TrueHD / E-AC3 / DTS 能直放（不报的话服务器会为了音频转码）", ["truehd", "eac3", "dts"].every((c) => video.AudioCodec!.split(",").includes(c)));
    check("码率默认原画 200 Mbps", p.MaxStreamingBitrate === ORIGINAL_BITRATE && ORIGINAL_BITRATE === 200_000_000);
    check("码率可调", buildDeviceProfile(FULL_CAPS, 10_000_000).MaxStreamingBitrate === 10_000_000 && buildDeviceProfile(FULL_CAPS, 0).MaxStreamingBitrate === ORIGINAL_BITRATE);
    check("转码：HLS + H.264", p.TranscodingProfiles[0].Protocol === "hls" && p.TranscodingProfiles[0].VideoCodec === "h264" && p.TranscodingProfiles[0].Context === "Streaming");
    check("字幕：内封 PGS 交给播放器、外挂只报文本", p.SubtitleProfiles.some((s) => s.Format === "pgssub" && s.Method === "Embed") && !p.SubtitleProfiles.some((s) => s.Format === "pgssub" && s.Method === "External") && p.SubtitleProfiles.some((s) => s.Format === "ass" && s.Method === "External"));
    const sys = buildDeviceProfile({ ...NO_CAPS, system: true });
    const sysVideo = sys.DirectPlayProfiles.find((d) => d.Type === "Video")!;
    check("原生不可用：不报 MKV / TrueHD", !sysVideo.Container.split(",").includes("mkv") && !sysVideo.AudioCodec!.split(",").includes("truehd"));
    check("音频直放表跟着原生走", NATIVE_AUDIO.includes("truehd"));
  }

  console.log("服务器怎么给");
  {
    const urls = { mediaUrl: (u: string) => `ABS${u}`, staticUrl: () => "STATIC" };
    const direct = deliveryOf({ SupportsDirectPlay: true, DirectStreamUrl: "/videos/1/original.mkv" }, urls);
    check("能直接播放 → DirectPlay + 服务器给的地址", direct?.method === "DirectPlay" && direct.url === "ABS/videos/1/original.mkv" && !direct.isHls);
    check("只能直接串流 → DirectStream", deliveryOf({ SupportsDirectStream: true, DirectStreamUrl: "/v" }, urls)?.method === "DirectStream");
    check("没给 DirectStreamUrl → 自己拼", deliveryOf({ SupportsDirectPlay: true }, urls)?.url === "STATIC");
    check("远程片源（Http）→ 直连原地址", deliveryOf({ SupportsDirectPlay: true, Protocol: "Http", Path: "https://cdn.test/a.mkv" }, urls)?.url === "https://cdn.test/a.mkv");
    const tc = deliveryOf({ SupportsTranscoding: true, TranscodingUrl: "/videos/1/master.m3u8?TranscodeReasons=ContainerNotSupported,AudioCodecNotSupported", TranscodingSubProtocol: "hls" }, urls);
    check("只能转码 → Transcode + HLS + 原因说人话", tc?.method === "Transcode" && tc.isHls && eq(tc.reasons, ["容器格式不支持", "音频编码不支持"]));
    check("都不行 → null", deliveryOf({}, urls) === null);
    check("没认出来的原因原样", eq(transcodeReasons("/m?TranscodeReasons=Foo"), ["Foo"]));
    check("只因字幕要烧录才转码", onlySubtitleForcesTranscode({ TranscodingUrl: "/m?TranscodeReasons=SubtitleCodecNotSupported" }) && !onlySubtitleForcesTranscode({ TranscodingUrl: "/m?TranscodeReasons=SubtitleCodecNotSupported,ContainerNotSupported" }) && !onlySubtitleForcesTranscode({ SupportsDirectPlay: true, TranscodingUrl: "/m?TranscodeReasons=SubtitleCodecNotSupported" }));
    const sources: MediaSource[] = [{ Id: "a", SupportsTranscoding: true }, { Id: "b", SupportsDirectStream: true }, { Id: "c", SupportsDirectPlay: true }];
    check("选版本：点名的优先", chooseSource(sources, "a")?.Id === "a");
    check("选版本：能直放的优先，其次串流", chooseSource(sources)?.Id === "c" && chooseSource(sources.slice(0, 2))?.Id === "b" && chooseSource(sources.slice(0, 1))?.Id === "a");
    check("没有版本 → null", chooseSource([]) === null && chooseSource(undefined) === null);
    check("拒绝播放的原因", playbackErrorText({ ErrorCode: "NotAllowed" }).includes("不允许") && playbackErrorText({ ErrorCode: "NoCompatibleStream" }).includes("找不到") && playbackErrorText({}) === "");

    // 不等服务器回答、按已知的片源直接开（11-18）：容器都能直接放才行，地址自己拼
    const known: MediaSource[] = [
      { Id: "s1", Container: "mkv", SupportsDirectPlay: false, SupportsTranscoding: true, TranscodingUrl: "/videos/1/master.m3u8", DirectStreamUrl: "/videos/1/original.mkv?PlaySessionId=old" },
      { Id: "s2", Container: "MP4" },
    ];
    const local = localPlaybackInfo(known);
    check("已知片源都能直放（mkv / MP4）：当成服务器说能直接播放", local !== null && local.MediaSources?.every((s) => s.SupportsDirectPlay === true && s.SupportsDirectStream === true) === true && local.PlaySessionId === undefined, local);
    check("…不用旧的地址（DirectStreamUrl 带着旧的 PlaySessionId、TranscodingUrl 用不上）：交给 deliveryOf 自己拼", local?.MediaSources?.every((s) => s.DirectStreamUrl === undefined && s.TranscodingUrl === undefined) === true && deliveryOf(local?.MediaSources?.[0] ?? {}, urls)?.url === "STATIC");
    check("…不改传进来的", known[0].SupportsDirectPlay === false && known[0].DirectStreamUrl !== undefined);
    check("有一个容器本机直放不了（AVI）、没有 Id、没有片源：不用（照常问服务器）", localPlaybackInfo([...known, { Id: "s3", Container: "avi" }]) === null && localPlaybackInfo([{ Container: "mkv" }]) === null && localPlaybackInfo([]) === null && localPlaybackInfo(undefined) === null);
    check("能直放的容器（多个名字取第一个）", isDirectContainer("mkv,webm") && isDirectContainer("MOV") && !isDirectContainer("ts") && !isDirectContainer(undefined));
    const tcFor = (reasons: string, extra: Partial<MediaSource> = {}): MediaSource => ({ SupportsTranscoding: true, TranscodingUrl: `/videos/1/master.m3u8?TranscodeReasons=${reasons}`, ...extra });
    check("因为码率上限才转码（服务器 / 账号设了上限）", bitrateLimited(tcFor("ContainerBitrateExceedsLimit")) && bitrateLimited(tcFor("AudioCodecNotSupported,VideoBitrateNotSupported")));
    check("…别的原因、能直放的、没有转码地址：不算", !bitrateLimited(tcFor("SubtitleCodecNotSupported")) && !bitrateLimited(tcFor("AudioCodecNotSupported")) && !bitrateLimited(tcFor("ContainerBitrateExceedsLimit", { SupportsDirectPlay: true })) && !bitrateLimited({ SupportsTranscoding: true }));
  }

  console.log("音轨 / 字幕");
  {
    const src: MediaSource = {
      Id: "ms",
      MediaStreams: [
        { Type: "Video", Index: 0, Codec: "hevc" },
        { Type: "Audio", Index: 1, Codec: "truehd", Language: "eng", Channels: 8, Profile: "Dolby TrueHD + Dolby Atmos", IsDefault: true },
        { Type: "Audio", Index: 2, Codec: "ac3", Language: "chi", Channels: 6 },
        { Type: "Subtitle", Index: 3, Codec: "subrip", Language: "chi", IsTextSubtitleStream: true },
        { Type: "Subtitle", Index: 4, Codec: "pgssub", Language: "eng", IsTextSubtitleStream: false },
        { Type: "Subtitle", Index: 5, Codec: "ass", Language: "chi", IsExternal: true, IsTextSubtitleStream: true, DeliveryMethod: "External", DeliveryUrl: "/Videos/x/ms/Subtitles/5/0/Stream.ass" },
        { Type: "Subtitle", Index: 6, Codec: "pgssub", Language: "chi", IsExternal: true, IsTextSubtitleStream: false },
      ],
      DefaultAudioStreamIndex: 2,
      DefaultSubtitleStreamIndex: 3,
    };
    check("音轨列表带语言和格式", eq(audioChoices(src).map((c) => c.label), ["英语 · TrueHD 全景声 7.1", "中文 · AC3 5.1"]));
    check("字幕列表", subtitleChoices(src)[3].label === "中文 · PGS · 外挂" && subtitleChoices(src)[1].text === false);
    check("默认音轨按服务器的", defaultAudioIndex(src) === 2 && defaultAudioIndex({ MediaStreams: src.MediaStreams }) === 1 && defaultAudioIndex({}) === null);
    check("默认字幕按服务器的；对不上 / -1 不显示", defaultSubtitleIndex(src) === 3 && defaultSubtitleIndex({ ...src, DefaultSubtitleStreamIndex: -1 }) === -1 && defaultSubtitleIndex({ ...src, DefaultSubtitleStreamIndex: 99 }) === -1);
    check("语言名", languageName({ Language: "jpn" }) === "日语" && languageName({ Language: "xyz", DisplayLanguage: "某语" }) === "某语" && languageName({ Language: "und" }) === "");
    const tracks: PlayerTrack[] = [
      { id: "v0", kind: "video" },
      { id: "a-1", kind: "audio", language: "eng" },
      { id: "a-2", kind: "audio", language: "chi" },
      { id: "s-1", kind: "subtitle", language: "chi" },
      { id: "s-2", kind: "subtitle", language: "eng" },
    ];
    check("第 n 条内封音轨对上播放器第 n 条", playerTrackId(src, "audio", 2, tracks) === "a-2" && playerTrackId(src, "audio", 1, tracks) === "a-1");
    check("外挂字幕不参与对轨", playerTrackId(src, "subtitle", 4, tracks) === "s-2" && playerTrackId(src, "subtitle", 5, tracks) === null);
    check("数量对不上时按语言找唯一的一条", playerTrackId(src, "audio", 2, [{ id: "only-chi", kind: "audio", language: "chi" }]) === "only-chi");
    check("数量对不上又找不到唯一 → null", playerTrackId(src, "audio", 2, [{ id: "x", kind: "audio", language: "fre" }]) === null);
    const ctx = {
      itemId: "x",
      tracks,
      transcoding: false,
      mediaUrl: (u: string) => `ABS${u}`,
      subtitleUrl: (id: string, ms: string, i: number, f: string) => `SUB/${id}/${ms}/${i}.${f}`,
    };
    check("关字幕", subtitleAction(src, -1, ctx).kind === "off");
    check("内封文本字幕 → 播放器选轨", eq(subtitleAction(src, 3, ctx), { kind: "embedded", trackId: "s-1" }));
    check("内封 PGS → 播放器选轨", eq(subtitleAction(src, 4, ctx), { kind: "embedded", trackId: "s-2" }));
    check("外挂文本 → 用服务器给的地址下载，保留 ASS", eq(subtitleAction(src, 5, ctx), { kind: "external", url: "ABS/Videos/x/ms/Subtitles/5/0/Stream.ass", format: "ass" }));
    check("外挂 PGS → 只能烧录", subtitleAction(src, 6, ctx).kind === "burnIn");
    check("播放器里找不到的内封文本字幕 → 让服务器抽出来当外挂", eq(subtitleAction(src, 3, { ...ctx, tracks: [] }), { kind: "external", url: "SUB/x/ms/3.srt", format: "srt" }));
    check("转码时：文本字幕外挂，图形字幕烧录", subtitleAction(src, 3, { ...ctx, transcoding: true }).kind === "external" && subtitleAction(src, 4, { ...ctx, transcoding: true }).kind === "burnIn");
    check("找不到这条", subtitleAction(src, 42, ctx).kind === "unavailable");
    check("字幕格式", subtitleFormatFor("ASS") === "ass" && subtitleFormatFor("webvtt") === "vtt" && subtitleFormatFor("subrip") === "srt" && subtitleFormatFor("mov_text") === "srt");
  }

  console.log("续播 / 剧集");
  {
    const item = (pos: number, run = 72_000_000_000) => ({ UserData: { PlaybackPositionTicks: pos }, RunTimeTicks: run });
    check("续播位置", resumeSeconds(item(6_000_000_000)) === 600);
    check("太靠前从头", resumeSeconds(item(50_000_000)) === 0);
    check("太靠后从头", resumeSeconds(item(71_900_000_000)) === 0);
    check("没时长也续", resumeSeconds(item(6_000_000_000, 0)) === 600);
    check("没记录从头", resumeSeconds({}) === 0 && resumeSeconds(null) === 0);
    check("看了多少：用百分比 / 算", Math.abs(playedFraction({ UserData: { PlayedPercentage: 25 } }) - 0.25) < 1e-9 && Math.abs(playedFraction(item(36_000_000_000)) - 0.5) < 1e-9 && playedFraction({ UserData: { PlayedPercentage: 100 } }) === 0);
    check("剧集编号", episodeCode({ ParentIndexNumber: 1, IndexNumber: 3 }) === "S1E3" && episodeCode({ ParentIndexNumber: 2, IndexNumber: 3, IndexNumberEnd: 4 }) === "S2E3-4" && episodeCode({ ParentIndexNumber: 0, IndexNumber: 2 }) === "特别篇 2" && episodeCode({ IndexNumber: 5 }) === "第5集" && episodeCode({}) === "");
    check("剧集标题", displayTitle({ Type: "Episode", Name: "开端", ParentIndexNumber: 1, IndexNumber: 1 }) === "S1E1 · 开端" && displayTitle({ Type: "Movie", Name: "片名" }) === "片名");
    const eps = [{ Id: "a" }, { Id: "b" }, { Id: "c" }] as BaseItem[];
    check("下一集", nextEpisodeOf(eps, "a")?.Id === "b" && nextEpisodeOf(eps, "c") === null && nextEpisodeOf(eps, "zz") === null);
  }

  console.log("浏览");
  {
    check("不显示音乐 / 照片 / 直播", !isVideoLibrary({ Id: "1", CollectionType: "music" }) && !isVideoLibrary({ Id: "1", CollectionType: "livetv" }) && isVideoLibrary({ Id: "1", CollectionType: "movies" }) && isVideoLibrary({ Id: "1" }));
    check("媒体库里列什么", libraryQuery({ Id: "1", CollectionType: "movies" }).includeItemTypes === "Movie" && libraryQuery({ Id: "1", CollectionType: "tvshows" }).includeItemTypes === "Series" && libraryQuery({ Id: "1", CollectionType: "homevideos" }).includeItemTypes.includes("Video"));
    check("文件夹 / 合集当文件夹，剧不当", isFolderLike({ Id: "1", Type: "BoxSet" }) && isFolderLike({ Id: "1", Type: "Folder", IsFolder: true }) && !isFolderLike({ Id: "1", Type: "Series", IsFolder: true }));
    const calls: string[] = [];
    const image: ImageUrl = (id, type, o) => {
      const url = `${id}/${type}${o?.index !== undefined ? `/${o.index}` : ""}?tag=${o?.tag}`;
      calls.push(url);
      return url;
    };
    const ep: BaseItem = { Id: "e1", Type: "Episode", SeriesId: "s1", SeriesPrimaryImageTag: "sp", ImageTags: { Primary: "ep" }, ParentBackdropItemId: "s1", ParentBackdropImageTags: ["sb"] };
    check("单集的海报用剧的", posterUrl(ep, image) === "s1/Primary?tag=sp");
    check("单集的横图用自己的截图", thumbUrl(ep, image) === "e1/Primary?tag=ep");
    check("电影横图：Thumb → Backdrop", thumbUrl({ Id: "m", ImageTags: { Thumb: "t" } }, image) === "m/Thumb?tag=t" && thumbUrl({ Id: "m", BackdropImageTags: ["b"] }, image) === "m/Backdrop/0?tag=b");
    check("背景：自己的 → 父级的 → 海报", backdropUrl({ Id: "m", BackdropImageTags: ["b"] }, image) === "m/Backdrop/0?tag=b" && backdropUrl(ep, image) === "s1/Backdrop/0?tag=sb" && backdropUrl({ Id: "m", ImageTags: { Primary: "p" } }, image) === "m/Primary?tag=p");
    check("没图返回空串", posterUrl({ Id: "x" }, image) === "" && thumbUrl({ Id: "x" }, image) === "");
    check("卡片标题 / 副标题", cardTitle({ Id: "1", Type: "Episode", SeriesName: "剧", Name: "集" }) === "剧" && cardSubtitle({ Id: "1", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 2, Name: "集" }) === "S1E2 · 集" && cardSubtitle({ Id: "1", Type: "Movie", ProductionYear: 2024, RunTimeTicks: 72_000_000_000 }) === "2024 · 2小时" && cardSubtitle({ Id: "1", Type: "Series", ProductionYear: 2019, EndDate: "2023-05-01T00:00:00Z" }) === "2019–2023");
    check("详情那一行", metaLine({ Id: "1", Type: "Movie", ProductionYear: 2023, RunTimeTicks: 78_000_000_000, OfficialRating: "PG-13", CommunityRating: 7.84 }) === "2023 · 2小时10分钟 · PG-13 · ★ 7.8");
    check("季名", seasonName({ Id: "1", IndexNumber: 0, Name: "Specials" }) === "特别篇" && seasonName({ Id: "1", IndexNumber: 2 }) === "第 2 季" && seasonName({ Id: "1", Name: "第 1 季", IndexNumber: 1 }) === "第 1 季");
  }

  console.log("设置");
  {
    check("乱值收成默认", eq(sanitizeSettings({ conflict: "x", maxBitrate: 123, speed: 9, playerUI: "y", spatialAudio: "yes" }), DEFAULT_SETTINGS));
    check("合法值保留", sanitizeSettings({ conflict: "audio", maxBitrate: 10_000_000, speed: 1.5, playerUI: "official" }).conflict === "audio");
    const store = memoryStore();
    const s = new SettingsStore(store);
    let heard = 0;
    s.subscribe(() => heard++);
    s.update({ conflict: "audio", askBeforeTranscode: false });
    check("改了会存、会通知", (store.get<{ conflict: string }>("emby.settings")?.conflict ?? "") === "audio" && heard === 1);
    check("重新读回来一样", new SettingsStore(store).value.askBeforeTranscode === false);
    check("UA：默认 SenPlayer/6.3.0（11-18 用户定的版本号）；乱值收成默认、选了播放器默认的保留", DEFAULT_SETTINGS.playerUA === "senplayer" && userAgentOf("default") === "" && userAgentOf("senplayer") === "SenPlayer/6.3.0" && SENPLAYER_UA === "SenPlayer/6.3.0" && sanitizeSettings({ playerUA: "default" }).playerUA === "default" && sanitizeSettings({ playerUA: "Infuse" }).playerUA === "senplayer" && sanitizeSettings({}).playerUA === "senplayer");
    check("播放流程拿到设置里的 UA：默认 SenPlayer，改成播放器默认就不带", sessionPrefsOf(DEFAULT_SETTINGS).userAgent === SENPLAYER_UA && sessionPrefsOf({ ...DEFAULT_SETTINGS, playerUA: "default" }).userAgent === "");
    check("新设置的默认：起播更快、按钮在底部", DEFAULT_SETTINGS.fastStart === true && DEFAULT_SETTINGS.transport === "bottom");
    check("新设置读回来：合法的保留、乱的收成默认", sanitizeSettings({ transport: "left", fastStart: false }).transport === "left" && sanitizeSettings({ fastStart: false }).fastStart === false && sanitizeSettings({ transport: "top", fastStart: "yes" }).transport === "bottom" && sanitizeSettings({ fastStart: "yes" }).fastStart === true);

    // 磁盘缓存（11-18 用户：能关、最低 300 MB 多几档、Wi-Fi / 流量分开、按进度开始预加载下一集）
    check("磁盘缓存的默认：打开、16 GB、Wi-Fi 下预加载、流量下不预加载、放到 50% 才开始", DEFAULT_SETTINGS.cacheEnabled && DEFAULT_SETTINGS.cacheLimitMB === 16384 && DEFAULT_SETTINGS.preloadWifi && !DEFAULT_SETTINGS.preloadCellular && DEFAULT_SETTINGS.preloadAt === 50);
    check("档位：最低 300 MB、最高 32 GB（Scripting 的上限），一共 8 档", CACHE_LIMITS_MB[0] === 300 && CACHE_LIMITS_MB[CACHE_LIMITS_MB.length - 1] === 32768 && CACHE_LIMITS_MB.length === 8);
    check("档位的写法", cacheLimitLabel(300) === "300 MB" && cacheLimitLabel(1024) === "1 GB" && cacheLimitLabel(32768) === "32 GB");
    check("单个文件上限：4 GB 及以上占一半，更小的能占满", cacheEntryBytes(4096) === 2048 * 1024 * 1024 && cacheEntryBytes(300) === 300 * 1024 * 1024 && cacheEntryBytes(2048) === 2048 * 1024 * 1024);
    const GB = 1024 ** 3;
    const huge = cacheFit(30.9 * GB, 16384);
    check("放不下（11-19 真机：30.9 GB 的原盘）：最大档单个文件也只有 16 GB，直说用不了", !huge.fits && huge.note === "先缓存再播放用不了：文件 30.9 GB，缓存里单个文件最多 16.0 GB", huge.note);
    const bigger = cacheFit(12 * GB, 16384);
    check("调大档位放得下的：说调到哪一档（12 GB 要 32 GB 档）", !bigger.fits && bigger.note === "先缓存再播放：文件 12.0 GB，要先在设置里把缓存上限调到 32 GB", bigger.note);
    check("放得下、不知道大小的：照常给（不知道的下的时候再判）", cacheFit(7 * GB, 16384).fits && cacheFit(0, 300).fits && cacheFit(Number.NaN, 300).fits && cacheFit(300 * 1024 * 1024, 300).fits && !cacheFit(300 * 1024 * 1024 + 1, 300).fits);
    check("缓存名字按上限分开（同名要同样的上限）", cacheIdentifier(300) === "emby-v3-300m" && cacheIdentifier(300) !== cacheIdentifier(500));
    check("以前的缓存名字都在清单里（换代时清掉）", LEGACY_CACHES.some((c) => c.identifier === "emby-16g" && c.maximumEntryBytes === c.maximumBytes) && LEGACY_CACHES.some((c) => c.identifier === "emby-v2-32g" && c.maximumEntryBytes === c.maximumBytes / 2) && LEGACY_CACHES.length === 6);
    check("上一版按 GB 存的上限换算过来；乱值用默认", sanitizeSettings({ cacheLimitGB: 32 }).cacheLimitMB === 32768 && sanitizeSettings({ cacheLimitGB: 7 }).cacheLimitMB === 16384 && sanitizeSettings({ cacheLimitMB: 500 }).cacheLimitMB === 500 && sanitizeSettings({ cacheLimitMB: 123 }).cacheLimitMB === 16384);
    check("上一版关掉过「预缓存下一集」的：Wi-Fi 下也关；没关过的照默认", sanitizeSettings({ precacheNext: false }).preloadWifi === false && sanitizeSettings({ precacheNext: true }).preloadWifi === true && sanitizeSettings({ precacheNext: false, preloadWifi: true }).preloadWifi === true);
    check("预加载时机只认那几档", sanitizeSettings({ preloadAt: 75 }).preloadAt === 75 && sanitizeSettings({ preloadAt: 0 }).preloadAt === 0 && sanitizeSettings({ preloadAt: 60 }).preloadAt === 50 && PRELOAD_AT_OPTIONS[0].value === 0);
    check("「起播更快」交给选路：原生先试", sessionPrefsOf(DEFAULT_SETTINGS).preferNative === true && sessionPrefsOf({ ...DEFAULT_SETTINGS, fastStart: false }).preferNative === false);
    // 11-19 新包有了往前缓冲（forwardBufferDuration）：「卡住时多缓冲一会儿」改成默认关
    check("「卡住时多缓冲一会儿」默认关；新版存过的照用户选的（开、关都保留），乱值用默认", DEFAULT_SETTINGS.rebuffer === false && sanitizeSettings({ forwardBuffer: 30 }).rebuffer === false && sanitizeSettings({ forwardBuffer: 30, rebuffer: true }).rebuffer === true && sanitizeSettings({ forwardBuffer: 30, rebuffer: false }).rebuffer === false && sanitizeSettings({ forwardBuffer: 30, rebuffer: "no" }).rebuffer === false);
    check("…上一版存的（还没有预读这一项）里的「开」是旧默认：按新默认关", sanitizeSettings({ rebuffer: true }).rebuffer === false && sanitizeSettings({ rebuffer: true, cacheEnabled: false }).cacheEnabled === false);
    check("…交给播放流程", sessionPrefsOf(DEFAULT_SETTINGS).rebuffer === false && sessionPrefsOf({ ...DEFAULT_SETTINGS, rebuffer: true }).rebuffer === true);
    check("预读时长默认 30 秒，只认 自动(0) / 10 / 30 / 60", DEFAULT_SETTINGS.forwardBuffer === 30 && FORWARD_BUFFER_OPTIONS.map((o) => o.value).join(",") === "0,10,30,60" && FORWARD_BUFFER_OPTIONS[0].label === "自动" && sanitizeSettings({ forwardBuffer: 60 }).forwardBuffer === 60 && sanitizeSettings({ forwardBuffer: 0 }).forwardBuffer === 0 && sanitizeSettings({ forwardBuffer: 45 }).forwardBuffer === 30 && sanitizeSettings({ forwardBuffer: "10" }).forwardBuffer === 30);
    check("…交给播放流程（11-28 起是往前最多读几秒：maxBufferDuration）", sessionPrefsOf(DEFAULT_SETTINGS).maxBuffer === 30 && sessionPrefsOf({ ...DEFAULT_SETTINGS, forwardBuffer: 0 }).maxBuffer === 0);
    // 11-28 新包：开播和跳转后少攒一点就放（buffering.fastStart）；默认开
    check("起播更快默认开，关了的保留，乱值用默认；交给播放流程", DEFAULT_SETTINGS.quickStart === true && sanitizeSettings({ quickStart: false }).quickStart === false && sanitizeSettings({ quickStart: "no" }).quickStart === true && sessionPrefsOf(DEFAULT_SETTINGS).quickStart === true && sessionPrefsOf({ ...DEFAULT_SETTINGS, quickStart: false }).quickStart === false);
    // 11-28 新包去掉了并行读取（maxReadConnections）：旧设置里的这一项丢掉
    check("旧设置里的「并行读取」：读回来就丢掉，不交给播放流程", !("readConnections" in sanitizeSettings({ readConnections: 4 })) && !("readConnections" in sessionPrefsOf(sanitizeSettings({ readConnections: 4 }))));
    check("快进快退默认 10 秒，只认 5 / 10 / 15 / 30", DEFAULT_SETTINGS.skipSeconds === 10 && SKIP_OPTIONS.join(",") === "5,10,15,30" && sanitizeSettings({ skipSeconds: 30 }).skipSeconds === 30 && sanitizeSettings({ skipSeconds: 7 }).skipSeconds === 10 && sanitizeSettings({ skipSeconds: "15" }).skipSeconds === 10);
    check("自动跳过片头默认关，开了的保留", DEFAULT_SETTINGS.autoSkipIntro === false && sanitizeSettings({ autoSkipIntro: true }).autoSkipIntro === true && sanitizeSettings({ autoSkipIntro: "yes" }).autoSkipIntro === false);
    check("自定义播放器地址：去掉两边空格、太长截断、不是字串用空的", DEFAULT_SETTINGS.externalTemplate === "" && sanitizeSettings({ externalTemplate: "  app://x?u={url} " }).externalTemplate === "app://x?u={url}" && sanitizeSettings({ externalTemplate: "x".repeat(5000) }).externalTemplate.length === 2000 && sanitizeSettings({ externalTemplate: 42 }).externalTemplate === "");
  }

  console.log("账号");
  {
    const store = memoryStore();
    const secrets = memorySecrets();
    let n = 0;
    const acc = new AccountStore(store, secrets, () => `id-${++n}`);
    check("设备标识只生成一次", acc.deviceId() === "id-1" && acc.deviceId() === "id-1");
    check("没添加媒体库：没有会话、列表是空的", acc.load() === null && acc.list().length === 0);
    acc.save({ server: "https://emby.example.test", userId: "u1", token: "SECRET", userName: "demo", serverId: "srv", serverName: "家里" });
    check("令牌进钥匙串、不进普通存储", secrets.get(tokenKey("srv", "u1")) === "SECRET" && !JSON.stringify(store.dump()).includes("SECRET"));
    check("读回会话", acc.load()?.token === "SECRET" && acc.load()?.serverName === "家里");
    check("记住上次的服务器", acc.lastServer() === "https://emby.example.test");
    acc.save({ server: "http://192.168.1.5:8096", userId: "u2", token: "T2", userName: "kid", serverId: "srv2", serverName: "另一台" });
    const two = acc.list();
    check("再添加一个：列表两项（按添加顺序），新添加的是正在用的", two.length === 2 && two[0].userId === "u1" && !two[0].active && two[1].active && acc.load()?.userId === "u2", two);
    acc.save({ server: "https://emby.example.test", userId: "u1", token: "NEW", userName: "demo2", serverId: "srv", serverName: "家里" });
    check("同一个账号重新登录：更新那一项、不重复", acc.list().length === 2 && acc.load()?.token === "NEW" && acc.list()[0].userName === "demo2");
    check("切换：换成另一个的会话", acc.activate(accountKey({ serverId: "srv2", userId: "u2" }))?.token === "T2" && acc.list()[1].active);
    check("…切换到不存在的：不变", acc.activate("nope|x")?.userId === "u2");
    acc.expire(accountKey({ serverId: "srv2", userId: "u2" }));
    check("登录失效：只删令牌、账号留着（列表标「要重新登录」），正在用的没有会话", acc.load() === null && acc.list().length === 2 && acc.list()[1].signedIn === false && secrets.get(tokenKey("srv2", "u2")) === null);
    const after = acc.remove(accountKey({ serverId: "srv2", userId: "u2" }));
    check("删掉正在用的：换成剩下里还登录着的那个", after?.userId === "u1" && acc.list().length === 1 && acc.list()[0].active);
    check("删掉最后一个：没有会话、列表空、服务器地址留着", acc.remove(accountKey({ serverId: "srv", userId: "u1" })) === null && acc.list().length === 0 && secrets.get(tokenKey("srv", "u1")) === null && acc.lastServer() !== "");

    const three = new AccountStore(memoryStore(), memorySecrets(), () => "z");
    three.save({ server: "https://a.example.test", userId: "a", token: "TA", userName: "a", serverId: "sa", serverName: "A" });
    three.save({ server: "https://b.example.test", userId: "b", token: "TB", userName: "b", serverId: "sb", serverName: "B" });
    three.save({ server: "https://c.example.test", userId: "c", token: "TC", userName: "c", serverId: "sc", serverName: "C" });
    three.expire(accountKey({ serverId: "sa", userId: "a" }));
    check("删掉正在用的：跳过登录失效的，换成还登录着的", three.remove(accountKey({ serverId: "sc", userId: "c" }))?.userId === "b");

    // 上一版只存一个账号（emby.account）：挪进列表、当成正在用的，令牌照用
    const oldStore = memoryStore();
    const oldSecrets = memorySecrets();
    oldStore.set("emby.account", { server: "https://emby.example.test", userId: "u9", userName: "old", serverId: "s9", serverName: "旧的" });
    oldSecrets.set(tokenKey("s9", "u9"), "OLDTOKEN");
    const migrated = new AccountStore(oldStore, oldSecrets, () => "x");
    check("上一版的账号挪进列表：会话照常、旧的键删掉", migrated.load()?.token === "OLDTOKEN" && migrated.list().length === 1 && oldStore.get("emby.account") === null);
    check("…它的令牌是按全局设备标识发的：会话里带的就是全局的那个", migrated.load()?.deviceId === migrated.deviceId() && migrated.deviceId() === "x");

    // 每个账号自己的设备标识（同一台服务器上的两个用户别互相顶掉）
    let ids = 0;
    const per = new AccountStore(memoryStore(), memorySecrets(), () => `dev-${++ids}`);
    const first = per.deviceIdFor(["https://a.example.test"], "alice");
    per.save({ server: "https://a.example.test", userId: "ua", token: "T1", userName: "Alice", serverId: "sa", serverName: "A", deviceId: first });
    check("新账号：新生成一个设备标识；存下来、会话里带着", first === "dev-1" && per.load()?.deviceId === "dev-1");
    check("同一台服务器上的另一个用户：再生成一个（不和第一个共用）", per.deviceIdFor(["https://a.example.test"], "bob") === "dev-2");
    check("重新登录同一个账号（地址是候选里的任一个、名字不分大小写）：沿用原来的", per.deviceIdFor(["http://a.example.test", "https://a.example.test"], " alice ") === "dev-1");
    check("按标识取某个账号的会话（退出别的账号时告诉服务器用）", per.sessionFor(accountKey({ serverId: "sa", userId: "ua" }))?.token === "T1" && per.sessionFor("nope|x") === null);
  }

  console.log("账号管理（11-28）：线路、名字、图标、密码，编辑后存回去");
  {
    const store = memoryStore();
    const secrets = memorySecrets();
    const acc = new AccountStore(store, secrets, () => "dev");
    const base = { server: "https://a.example.test", userId: "u1", token: "T1", userName: "demo", serverId: "srv", serverName: "家里" };
    acc.save(base, { password: "p@ss", lines: [{ name: "CDN", url: "https://cdn.example.test" }, { name: "", url: "https://a.example.test" }], displayName: " 小喵 ", icon: "https://img.example.test/i.png" });
    const one = acc.list()[0];
    check("存线路、名字、图标；正在用的那条在列表里", JSON.stringify(linesOf(one)) === JSON.stringify([{ name: "CDN", url: "https://cdn.example.test" }, { name: "", url: "https://a.example.test" }]) && one.displayName === "小喵" && one.icon === "https://img.example.test/i.png", one);
    check("密码进钥匙串、不进普通存储", acc.password(accountKey(one)) === "p@ss" && secrets.get(passwordKey("srv", "u1")) === "p@ss" && !JSON.stringify(store.dump()).includes("p@ss"));
    check("正在用的是第几条、线路的名字（没起名字写「线路 N」）、账号名字（自己起的优先）", activeLineIndex(one) === 1 && lineLabel(linesOf(one), 0) === "CDN" && lineLabel(linesOf(one), 1) === "线路 2" && accountName(one) === "小喵" && accountName({ server: "https://x.example.test:8920/emby", serverName: "" }) === "x.example.test:8920" && accountName({ server: "https://x.example.test", serverName: "服务器" }) === "服务器");
    const key = accountKey(one);
    acc.update(key, { server: "https://cdn.example.test" });
    check("换线路：正在用的地址变了，令牌、线路都不动", acc.list()[0].server === "https://cdn.example.test" && acc.load()?.token === "T1" && activeLineIndex(acc.list()[0]) === 0 && linesOf(acc.list()[0]).length === 2);
    acc.update(key, { displayName: "", icon: "ftp://bad" });
    check("改名字改成空：用回服务器名；图标不是 http(s) 不收", acc.list()[0].displayName === undefined && acc.list()[0].icon === undefined && accountName(acc.list()[0]) === "家里");
    check("改不存在的账号：null", acc.update("nope|x", { displayName: "x" }) === null);
    acc.save({ ...base, token: "T2" });
    check("重新登录（没给线路、名字、密码）：原来的线路留着、密码留着", linesOf(acc.list()[0]).length === 2 && acc.password(key) === "p@ss" && acc.load()?.token === "T2");
    acc.save({ ...base, token: "T3" }, { password: "" });
    check("密码改成空（这个账号没密码）：钥匙串里删掉；记得是「没密码」（空串，不是不知道）", acc.password(key) === "" && secrets.get(passwordKey("srv", "u1")) === null);

    // 11-28 第二轮（用户：「编辑账号密码的时候可以显示之前输入的密码」）：这一版之前添加的没存过密码，要和「没密码」分开
    const legacy = new AccountStore(memoryStore(), memorySecrets(), () => "d");
    legacy.save(base);
    check("这一版之前添加的（存的时候没给密码）：不知道（null），编辑页提示输一次", legacy.password(key) === null);
    legacy.save({ ...base, token: "T9" }, { password: "" });
    legacy.update(key, { displayName: "改个名" });
    legacy.save({ ...base, token: "T10" });
    check("…输过一次（空的也算）：记住了；之后改名字、重新登录没给密码也还记得", legacy.password(key) === "");
    const inner = memorySecrets();
    const flaky: SecretStore = { get: (k) => inner.get(k), set: (k, v) => (k.startsWith("emby.password.") ? false : inner.set(k, v)), remove: (k) => inner.remove(k) };
    const noKeychain = new AccountStore(memoryStore(), flaky, () => "d");
    noKeychain.save(base, { password: "pw" });
    check("密码存不进钥匙串：不算记住（编辑时还提示输一次）", noKeychain.password(key) === null && noKeychain.load()?.token === "T1");
    check("只有一条线路、没起名字：不存线路这一项（和上一版一样）", (() => {
      const s2 = memoryStore();
      const a2 = new AccountStore(s2, memorySecrets(), () => "d");
      a2.save({ ...base, server: "https://only.example.test" }, { lines: [{ name: "", url: "https://only.example.test/" }] });
      return !JSON.stringify(s2.dump()).includes("lines") && linesOf(a2.list()[0]).length === 1;
    })());
    check("正在用的那条不在存的线路里：补到最前", JSON.stringify(linesOf({ server: "https://x.example.test", lines: [{ name: "A", url: "https://y.example.test" }] })) === JSON.stringify([{ name: "", url: "https://x.example.test" }, { name: "A", url: "https://y.example.test" }]));
    check("线路收拾：地址空的、重复的（斜杠、大小写不同也算）去掉，名字截短", JSON.stringify(cleanLines([{ name: " A ", url: "https://x.example.test/" }, { name: "B", url: "HTTPS://X.example.test" }, { name: "C", url: " " }, null, { url: 3 }, { name: "名字很长很长很长很长很长很长很长很长很长很长", url: "https://y.example.test" }])) === JSON.stringify([{ name: "A", url: "https://x.example.test/" }, { name: "名字很长很长很长很长很长很长很长很长很长", url: "https://y.example.test" }]));

    // 编辑：换了用户（键变了）→ 原来那个换掉（位置不变），原来的令牌、密码删掉
    const s3 = memoryStore();
    const sec3 = memorySecrets();
    const a3 = new AccountStore(s3, sec3, () => "d");
    a3.save({ server: "https://a.example.test", userId: "ua", token: "TA", userName: "alice", serverId: "s", serverName: "A" }, { password: "pa", displayName: "我的", lines: [{ name: "主", url: "https://a.example.test" }, { name: "备", url: "https://b.example.test" }] });
    a3.save({ server: "https://z.example.test", userId: "uz", token: "TZ", userName: "zed", serverId: "z", serverName: "Z" });
    const oldKey = accountKey({ serverId: "s", userId: "ua" });
    const newKey = a3.replace(oldKey, { server: "https://a.example.test", userId: "ub", token: "TB", userName: "bob", serverId: "s", serverName: "A" }, { password: "pb" });
    const l3 = a3.list();
    check("换了用户：还在原来的位置，名字、线路留着，令牌和密码换成新的", l3.length === 2 && l3[0].userId === "ub" && l3[0].displayName === "我的" && linesOf(l3[0]).length === 2 && a3.password(newKey) === "pb" && sec3.get(tokenKey("s", "ua")) === null && sec3.get(passwordKey("s", "ua")) === null, l3);
    check("…原来正在用的是别的账号：不动", a3.load()?.userId === "uz");
    a3.activate(newKey);
    const again = a3.replace(newKey, { server: "https://a.example.test", userId: "ub", token: "TB2", userName: "bob", serverId: "s", serverName: "A" }, { password: "pb2" });
    check("没换用户：就是重新存一遍；正在用的还是它", again === newKey && a3.list().length === 2 && a3.load()?.token === "TB2" && a3.password(newKey) === "pb2");
    const toExisting = a3.replace(newKey, { server: "https://z.example.test", userId: "uz", token: "TZ2", userName: "zed", serverId: "z", serverName: "Z" });
    check("改成了另一个已经添加的用户：不重复，原来的删掉", toExisting === accountKey({ serverId: "z", userId: "uz" }) && a3.list().length === 1 && a3.load()?.token === "TZ2", a3.list());
    a3.save({ server: "https://z.example.test", userId: "uz", token: "TZ3", userName: "zed", serverId: "z", serverName: "Z" }, { password: "pz" });
    const hadPassword = sec3.get(passwordKey("z", "uz")) === "pz";
    a3.remove(toExisting);
    check("删掉账号：密码也删", hadPassword && sec3.get(passwordKey("z", "uz")) === null && a3.list().length === 0);
  }

  console.log("一键粘贴账号信息（core/accountparse.ts）");
  {
    const a = parseAccountText("服务器：https://emby.example.test:443\n用户名：demo\n密码：123456");
    check("一行一项：地址、用户名、密码；「服务器」这种通用标签不当线路名", a !== null && a.lines.length === 1 && a.lines[0].url === "https://emby.example.test:443" && a.lines[0].name === "" && a.username === "demo" && a.password === "123456" && a.hasPassword, a);
    const b = parseAccountText("【小喵影视】\n主线路：https://a.example.test\n备用线路（推荐）：https://b.example.test:8443\nCDN：https://cdn.example.test/\n账号：demo（区分大小写）\n密码：无\n图标：https://img.example.test/logo.png");
    check("几条线路（带名字）、【标题】当名字、「密码：无」= 没密码、图标单独认", b !== null && b.name === "小喵影视" && JSON.stringify(b.lines.map((l) => l.name)) === JSON.stringify(["主线路", "备用线路", "CDN"]) && b.lines[2].url === "https://cdn.example.test/" && b.username === "demo" && b.password === "" && b.hasPassword && b.icon === "https://img.example.test/logo.png", b);
    const c = parseAccountText("Server: https://emby.example.test\nUsername: demo\nPassword: s3cret");
    check("英文标签", c?.username === "demo" && c.password === "s3cret" && c.lines[0].url === "https://emby.example.test", c);
    const d = parseAccountText("地址：emby.example.test\n端口：8096\n用户名：demo\n密码：p");
    check("地址、端口分开写：端口补到地址上", d?.lines[0].url === "emby.example.test:8096" && d.username === "demo", d);
    const e = parseAccountText("https://emby.example.test demo 123456");
    check("一行：地址 用户名 密码（空格）", e?.username === "demo" && e.password === "123456" && e.lines.length === 1, e);
    const f = parseAccountText("https://emby.example.test|demo|123456");
    check("…竖线分开", f?.username === "demo" && f.password === "123456", f);
    const g = parseAccountText("emby.example.test:8096,demo,pw");
    check("…不带协议、逗号分开", g?.lines[0].url === "emby.example.test:8096" && g.username === "demo" && g.password === "pw", g);
    const h = parseAccountText("地址 https://emby.example.test 用户名 demo 密码 123");
    check("没有冒号：「地址 … 用户名 … 密码 …」", h?.username === "demo" && h.password === "123" && h.lines[0].url === "https://emby.example.test", h);
    const i = parseAccountText('{"server":"https://emby.example.test","username":"demo","password":"x","name":"家里","lines":[{"name":"备用","url":"https://b.example.test"},"https://c.example.test"]}');
    check("JSON：地址、线路数组、用户名、密码、名字", i?.name === "家里" && i.lines.length === 3 && i.lines[1].name === "备用" && i.username === "demo" && i.password === "x", i);
    const j = parseAccountText("服务器：https://emby.example.test\n用户名：demo");
    check("没写密码：hasPassword 是 false（表单里不动密码框）", j?.hasPassword === false && j.password === "", j);
    const k = parseAccountText("emby 地址：https://emby.example.test/web/index.html#!/home\n帐号：Demo\n口令：pw");
    check("网页地址也认（登录时会去掉 /web）、帐号 / 口令", k?.lines[0].url.startsWith("https://emby.example.test/web/") === true && k.username === "Demo" && k.password === "pw", k);
    const l = parseAccountText("服务器：（私聊获取）\n今天天气不错");
    check("认不出地址：null", l === null && parseAccountText("") === null && parseAccountText("用户名：demo\n密码：1") === null);
    const m = parseAccountText("线路1：https://a.example.test\n线路2：https://a.example.test/\n用户名：demo");
    check("重复的线路去掉", m?.lines.length === 1, m);
    const n = parseAccountText("服务器：https://emby.example.test　\n用户名：　demo\n密码：ab:cd");
    check("全角空格、密码里带冒号", n?.username === "demo" && n.password === "ab:cd", n);
    const o = parseAccountText("1.2.3.4:8096\n用户名：demo");
    check("整行就是 IP:端口", o?.lines[0].url === "1.2.3.4:8096", o);
    const q = parseAccountText("emby.example.test:8096,备用\n用户名：demo\n密码：x");
    check("不带协议的地址后面跟着别的字（「:」前面是域名，不是标签）", q?.lines[0].url === "emby.example.test:8096" && q.username === "demo" && q.password === "x", q);
    const r = parseAccountText("https://img.example.test/logo.png\nhttps://emby.example.test\n用户名：demo");
    check("没标签的图片地址：当图标，不当线路", r?.icon === "https://img.example.test/logo.png" && r.lines.length === 1 && r.lines[0].url === "https://emby.example.test", r);
  }

  console.log("连服务器、线路测速（core/accountflow.ts）");
  {
    const calls: string[] = [];
    const sess = (url: string): Session => ({ server: url, userId: "u", token: "T", userName: "demo", serverId: "srv", serverName: "S" });
    const api = (map: Record<string, string | Error>, loginErr: Record<string, Error> = {}): ConnectApi => ({
      publicInfo: async (url) => {
        calls.push(`info:${url}`);
        const v = map[url];
        if (v === undefined || v instanceof Error) throw v ?? new EmbyError("network", "连不上");
        return { Id: v, ServerName: "S" };
      },
      login: async (url) => {
        calls.push(`login:${url}`);
        if (loginErr[url]) throw loginErr[url];
        return sess(url);
      },
    });
    const cands = (raw: string) => (/^https?:\/\//.test(raw) ? [raw] : [`https://${raw}`, `http://${raw}`]);
    const r1 = await connectAccount([{ name: "主", url: "main.example.test" }, { name: "备", url: "https://b.example.test" }, { name: "别家", url: "https://other.example.test" }, { name: "暂时不通", url: "https://down.example.test" }], "demo", "pw", api({ "http://main.example.test": "srv", "https://b.example.test": "srv", "https://other.example.test": "zzz" }), cands);
    check("第一条线路的 https 不通、http 通：用它登录；地址存成问通的写法", r1.session.server === "http://main.example.test" && r1.lines[0].url === "http://main.example.test" && calls.includes("login:http://main.example.test"), r1);
    check("别的线路：同一台的留着；不是同一台的不加（告诉用户）；这会儿不通的照留", JSON.stringify(r1.lines.map((x) => x.name)) === JSON.stringify(["主", "备", "暂时不通"]) && JSON.stringify(r1.dropped) === JSON.stringify(["别家"]), r1);
    calls.length = 0;
    const r2 = await connectAccount([{ name: "", url: "https://dead.example.test" }, { name: "", url: "https://ok.example.test" }], "demo", "pw", api({ "https://ok.example.test": "srv" }), cands);
    check("第一条不通：换下一条登录", r2.session.server === "https://ok.example.test" && calls.filter((c) => c.startsWith("login:")).length === 1, calls);
    calls.length = 0;
    let wrong = "";
    try {
      await connectAccount([{ name: "", url: "https://a.example.test" }, { name: "", url: "https://b.example.test" }], "demo", "bad", api({ "https://a.example.test": "srv", "https://b.example.test": "srv" }, { "https://a.example.test": new EmbyError("auth", "密码不对") }), cands);
    } catch (e) {
      wrong = e instanceof EmbyError ? e.kind : "other";
    }
    check("密码不对：不再换线路试，直接报", wrong === "auth" && !calls.includes("login:https://b.example.test"), calls);
    let none = "";
    try {
      await connectAccount([{ name: "", url: "https://a.example.test" }], "demo", "pw", api({}), cands);
    } catch (e) {
      none = e instanceof EmbyError ? e.kind : "other";
    }
    check("都连不上：报最后一次的错", none === "network");
    const checked = await checkLines([{ name: "主", url: "https://a.example.test" }, { name: "新加的", url: "b.example.test" }, { name: "别家", url: "https://other.example.test" }, { name: "不通", url: "https://down.example.test" }], "srv", api({ "https://a.example.test": "srv", "https://b.example.test": "srv", "https://other.example.test": "zzz" }), cands);
    check("只改了线路（不用重新登录）：同一台的换成问通的写法、不是同一台的不加、不通的照留", JSON.stringify(checked.lines) === JSON.stringify([{ name: "主", url: "https://a.example.test" }, { name: "新加的", url: "https://b.example.test" }, { name: "不通", url: "https://down.example.test" }]) && JSON.stringify(checked.dropped) === JSON.stringify(["别家"]), checked);
    check("换不换线路试：连不上、超时、证书、不像 Emby 换；别的不换", retryableConnectError(new EmbyError("timeout", "")) && retryableConnectError(new EmbyError("certificate", "")) && !retryableConnectError(new EmbyError("auth", "")) && !retryableConnectError(new Error("x")));

    let t = 0;
    const timed: ConnectApi = {
      publicInfo: async (url) => {
        const delay = url.includes("fast") ? 40 : url.includes("slow") ? 300 : 0;
        t += delay;
        if (url.includes("down")) throw new EmbyError("network", "x");
        return { Id: url.includes("other") ? "zzz" : "srv" };
      },
      login: async (url) => sess(url),
    };
    const probes = await probeLines([{ name: "", url: "https://slow.example.test" }, { name: "", url: "https://fast.example.test" }, { name: "", url: "https://down.example.test" }, { name: "", url: "https://other.example.test" }], "srv", timed, () => t);
    check("测速：每条线路记用时；不是这台的、不通的分开标", probes.length === 4 && probes[2].status === "down" && probes[3].status === "other" && probes.every((p) => p.status !== "ok" || typeof p.ms === "number"), probes);
    check("最快的那条；一条都不通是 null", fastestLine([{ url: "a", status: "ok", ms: 300 }, { url: "b", status: "ok", ms: 40 }, { url: "c", status: "down", ms: null }]) === "b" && fastestLine([{ url: "c", status: "down", ms: null }]) === null);
    check("测速结果给人看", probeText({ url: "a", status: "ok", ms: 120 }) === "120 ms" && probeText({ url: "a", status: "down", ms: null }) === "连不上" && probeText({ url: "a", status: "other", ms: null }) === "不是这台服务器" && probeText(undefined) === "");

    // 11-28 第二轮（用户：「线路自动加载，加载不出来就不显示」）：测完一条报一条、菜单只列通的、正在用的不通自动换
    const arrived: string[] = [];
    const staggered: ConnectApi = {
      publicInfo: (url) =>
        new Promise((resolve, reject) => {
          const ms = url.includes("fast") ? 5 : url.includes("down") ? 1 : 25;
          setTimeout(() => (url.includes("down") ? reject(new EmbyError("network", "x")) : resolve({ Id: "srv" })), ms);
        }),
      login: async (url) => sess(url),
    };
    const all = await probeLines([{ name: "", url: "https://slow.example.test" }, { name: "", url: "https://fast.example.test" }, { name: "", url: "https://down.example.test" }], "srv", staggered, Date.now, (p) => arrived.push(`${p.url.slice(8, 12)}:${p.status}`));
    check("测完一条报一条（先测完的先报）；返回的照线路顺序", arrived.join(",") === "down:down,fast:ok,slow:ok" && all.map((p) => p.url.slice(8, 12)).join(",") === "slow,fast,down", { arrived, all });

    const L = ["https://a.example.test", "https://b.example.test", "https://c.example.test", "https://d.example.test"].map((url) => ({ name: "", url }));
    const P = (url: string, status: LineProbe["status"], ms: number | null = null): LineProbe => ({ url, status, ms });
    check("线路菜单：还没测只列正在用的", eq(shownLines(L, "https://b.example.test/", null), [1]) && eq(shownLines(L, "https://b.example.test", []), [1]));
    check("…测了：正在用的（不通也列）+ 测通了的；连不上的、不是这台的、还没测完的不列；编号照原来的", eq(shownLines(L, "https://b.example.test", [P("https://A.example.test/", "ok", 30), P("https://b.example.test", "down"), P("https://c.example.test", "other")]), [0, 1]));
    check("自动换线：正在用的还没测完、或者通的，不换", failoverLine([P("https://a.example.test", "ok", 30)], "https://b.example.test") === null && failoverLine([P("https://b.example.test", "ok", 90), P("https://a.example.test", "ok", 30)], "https://b.example.test/") === null);
    check("…正在用的连不上 / 不是这台服务器、别的有通的：换到通了的里面最快的", failoverLine([P("https://b.example.test", "down"), P("https://a.example.test", "ok", 30), P("https://c.example.test", "ok", 10)], "https://b.example.test") === "https://c.example.test" && failoverLine([P("https://b.example.test", "other"), P("https://a.example.test", "ok", 30)], "https://b.example.test") === "https://a.example.test");
    check("…都不通：不换", failoverLine([P("https://b.example.test", "down"), P("https://a.example.test", "down")], "https://b.example.test") === null);
  }

  console.log("服务器图标从哪里找（core/servericon.ts，11-28 实测 Emby 网页端的写法）");
  {
    const page = `<!DOCTYPE html><html><head>
<link rel="manifest" href="manifest.json">
<link rel="apple-touch-icon" href="images/icon-192x192.png">
<link rel="apple-touch-icon" sizes="72x72" href="images/icon-72x72.png">
<link rel="apple-touch-icon" sizes="144x144" href="images/icon-144x144.png">
<link rel="apple-touch-icon" sizes="512x512" href="images/icon-512x512.png">
<link rel="apple-touch-startup-image" href="images/splash.png">
<link rel="shortcut icon" href="favicon.ico">
<link rel="mask-icon" href="safari.svg" color="#52b54b">
<link rel="icon" type="image/svg+xml" href="logo.svg">
<link rel="icon" href="data:image/png;base64,AAAA">
<meta name="msapplication-TileImage" content="images/icon-144x144.png">
</head><body></body></html>`;
    const web = "https://emby.example.test:8920/web";
    const found = iconsFromHtml(page, `${web}/index.html`);
    check("网页端首页：apple-touch-icon（没写尺寸按 180）、favicon、磁贴；manifest 地址补全", found.manifest === `${web}/manifest.json` && found.icons.some((i) => i.url === `${web}/images/icon-192x192.png` && i.size === 180 && i.kind === "touch") && found.icons.some((i) => i.url === `${web}/favicon.ico` && i.kind === "icon" && i.size === 32) && found.icons.some((i) => i.kind === "tile" && i.size === 144), found);
    check("…启动图、mask-icon、SVG、data: 不要", found.icons.length === 6 && !found.icons.some((i) => /splash|\.svg|data:/.test(i.url)), found.icons);
    check("排序：够大的在前、从小到大（144 先，省流量）；不够大的在后、从大到小；同一个地址只留一个", eq(rankIcons(found.icons), [`${web}/images/icon-144x144.png`, `${web}/images/icon-192x192.png`, `${web}/images/icon-512x512.png`, `${web}/images/icon-72x72.png`, `${web}/favicon.ico`]), rankIcons(found.icons));
    check("…一样大 apple-touch-icon 优先；同一个地址写了两次按大的算", eq(rankIcons([{ url: "https://x.example.test/f.png", size: 192, kind: "icon" }, { url: "https://x.example.test/t.png", size: 192, kind: "touch" }]), ["https://x.example.test/t.png", "https://x.example.test/f.png"]) && eq(rankIcons([{ url: "https://x.example.test/1.png", size: 72, kind: "touch" }, { url: "https://x.example.test/2.png", size: 300, kind: "touch" }, { url: "https://x.example.test/1.png", size: 192, kind: "manifest" }]), ["https://x.example.test/1.png", "https://x.example.test/2.png"]));
    // 网页地址在 /web/ 下、<base> 指到 /emby/web/：相对地址要按 <base> 补
    const odd = iconsFromHtml(`<HEAD><BASE HREF="/emby/web/"><LINK REL='Apple-Touch-Icon' SIZES='180x180' HREF='touch.png?v=1&amp;x=2'><link rel=icon href=//cdn.example.test/fav.png sizes=64x64><link rel="icon" href="/root.ico"></HEAD>`, "https://emby.example.test/web/index.html?x=1");
    check("<base href>、大写、单引号 / 不带引号、&amp;、// 开头、/ 开头", eq(odd.icons.map((i) => i.url), ["https://emby.example.test/emby/web/touch.png?v=1&x=2", "https://cdn.example.test/fav.png", "https://emby.example.test/root.ico"]) && odd.icons[0].size === 180 && odd.icons[1].size === 64 && odd.manifest === null, odd);
    const manifestText = "\uFEFF" + JSON.stringify({ icons: [{ src: "images/icon-96x96.png", sizes: "96x96", purpose: "any maskable" }, { src: "/abs/icon-256.png", sizes: "256x256" }, { src: "mono.png", sizes: "512x512", purpose: "monochrome" }, { src: "v.svg", sizes: "any", type: "image/svg+xml" }, { src: "nosize.png" }, { src: "" }, null] });
    const fromManifest = iconsFromManifest(manifestText, `${web}/manifest.json`);
    check("manifest.json：开头带 BOM 也认；相对地址按 manifest 的地址补全；只给单色用的、SVG 不要；没写尺寸按 96", eq(fromManifest.map((i) => [i.url, i.size]), [[`${web}/images/icon-96x96.png`, 96], ["https://emby.example.test:8920/abs/icon-256.png", 256], [`${web}/nosize.png`, 96]]), fromManifest);
    check("…不是 JSON、没有 icons：空的", iconsFromManifest("<html>", `${web}/manifest.json`).length === 0 && iconsFromManifest("{}", `${web}/manifest.json`).length === 0);
    check("找图标读哪几页：网页端首页、站点首页（地址带子路径的也对）；不是 http(s) 的没有", eq(iconPages("https://emby.example.test:8920/"), [`${web}/index.html`, "https://emby.example.test:8920/"]) && eq(iconPages("https://example.test/emby"), ["https://example.test/emby/web/index.html", "https://example.test/"]) && iconPages("emby.example.test").length === 0);
    check("网页里没找到时试的常见位置：新版网页端、老版网页端、favicon", eq(fallbackIcons("https://example.test/emby/"), ["https://example.test/emby/web/images/icon-192x192.png", "https://example.test/emby/web/touchicon144.png", "https://example.test/emby/web/touchicon.png", "https://example.test/emby/web/favicon.ico", "https://example.test/favicon.ico"]) && fallbackIcons("").length === 0);
    check("存本机的键：自己填了图标按地址；没填按服务器 Id（几条线路共用一个）、没有 Id 按域名", iconCacheKey({ server: "https://a.example.test", serverId: "s1", icon: " https://img.example.test/i.png " }) === "url:https://img.example.test/i.png" && iconCacheKey({ server: "https://a.example.test", serverId: "s1" }) === iconCacheKey({ server: "https://b.example.test", serverId: "s1", icon: "" }) && iconCacheKey({ server: "https://A.Example.test:8920/emby", serverId: "" }) === "server:a.example.test:8920");
  }

  console.log("播放页控制层");
  {
    check("进度换算", fractionOf(30, 120) === 0.25 && fractionOf(5, 0) === 0 && fractionOf(500, 100) === 1 && positionAt(0.5, 7200) === 3600 && positionAt(2, 100) === 100 && dragFraction(50, 200) === 0.25 && dragFraction(10, 0) === 0);
    check("缓冲比例：比当前位置靠前按当前位置算", bufferedFraction(10, 30, 120) === 0.25 && bufferedFraction(60, 30, 120) === 0.5 && bufferedFraction(Infinity, 0, 120) === 0 && bufferedFraction(10, 0, 0) === 0);
    check("拖动提示", JSON.stringify(seekHud(3723, 7200, 3678)) === JSON.stringify({ time: "1:02:03 / 2:00:00", delta: "+45 秒" }) && seekHud(10, 100, 18).delta === "-8 秒" && seekHud(5, 10, 5.2).delta === "0 秒");
    const timers: Array<{ fn: () => void; ms: number; id: number }> = [];
    let id = 0;
    const clock = {
      setTimer: (fn: () => void, ms: number) => {
        timers.push({ fn, ms, id: ++id });
        return id;
      },
      clearTimer: (h: unknown) => {
        const i = timers.findIndex((t) => t.id === h);
        if (i >= 0) timers.splice(i, 1);
      },
    };
    const fire = () => {
      const t = timers.shift();
      t?.fn();
      return t?.ms;
    };
    const states: Array<{ visible: boolean; locked: boolean }> = [];
    const v = new ControlsVisibility(clock, (s) => states.push(s));
    v.setPlaying(true);
    check("播放中 3 秒后收起", timers.length === 1 && timers[0].ms === AUTO_HIDE_MS && (fire(), states[states.length - 1].visible === false));
    v.show();
    check("点一下又出来、重新计时", states[states.length - 1].visible === true && timers.length === 1);
    v.setMenuOpen(true);
    check("开着菜单不收", timers.length === 0);
    v.setMenuOpen(false);
    v.setDragging(true);
    check("拖进度时不收", timers.length === 0);
    v.setDragging(false);
    v.setPlaying(false);
    check("暂停了不收、一直显示", timers.length === 0 && states[states.length - 1].visible === true);
    v.setLocked(true);
    check("锁住：控制条收起，点了也不出来", states[states.length - 1].locked === true && states[states.length - 1].visible === false && (v.show(), states[states.length - 1].visible === false));
    v.setLocked(false);
    check("解锁：重新显示", states[states.length - 1].visible === true && states[states.length - 1].locked === false);
    const n = states.length;
    v.setPlaying(false);
    check("状态没变不重复通知", states.length === n);
    v.dispose();

    // 手势面还没收到过触摸时关掉自动收起：万一点画面叫不回控制条，控制条（和关闭键）一直在
    const states2: Array<{ visible: boolean; locked: boolean }> = [];
    const v2 = new ControlsVisibility(clock, (s) => states2.push(s));
    v2.setAutoHide(false);
    v2.setPlaying(true);
    check("关了自动收起：播放中也不收", timers.length === 0 && states2.every((s) => s.visible));
    v2.toggle();
    check("…自己点（证明点得到）还是能收", states2[states2.length - 1].visible === false);
    v2.toggle();
    v2.setAutoHide(true);
    check("打开自动收起：马上开始计时", timers.length === 1 && timers[0].ms === AUTO_HIDE_MS);
    v2.setAutoHide(false);
    check("…再关掉：计时撤掉", timers.length === 0);
    v2.dispose();

    const shown: string[] = [];
    const hint = new Transient(clock, (t) => shown.push(t));
    hint.show("画中画没开成");
    hint.show("字幕没加载成", 3000);
    check("提示：后来的盖掉先来的、只留一个定时器", shown.join("|") === "画中画没开成|字幕没加载成" && timers.length === 1 && timers[0].ms === 3000);
    fire();
    check("提示：到点自己收掉", shown[shown.length - 1] === "" && timers.length === 0);
    hint.show("x");
    hint.dispose();
    check("提示：页面走了不再回调", timers.length === 0);
  }

  console.log(`\n${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
