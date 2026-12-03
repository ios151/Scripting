// 离线自测：播放页 / 详情页用到的纯逻辑——画面手势识别（core/touch.ts）、剧集区间（core/episodes.ts）、
// 媒体信息（core/mediainfo.ts，含「不写线路」）、Signal、拖动提示的写法。
//   npx -y -p tsx tsx _selftest/emby-ui.test.ts
// 不验证：手势在真机上灵不灵、玻璃好不好看、菜单的样子——那些要真机。

import { seekHud } from "../Emby/core/controls";
import { RANGE_SIZE, episodeLabel, episodeRanges, rangeContaining } from "../Emby/core/episodes";
import { fileNameOf, formatBitrate, formatBytes, formatFrameRate, mediaInfoSections } from "../Emby/core/mediainfo";
import { Signal } from "../Emby/core/signal";
import { SpeedMeter, speedText, streamBitrate } from "../Emby/core/speed";
import { DOUBLE_TAP_MS, LONG_PRESS_MS, TouchRecognizer, doubleTapZone, inControlZone, swipeLevel, swipeSeekTarget, type TouchEventLike, type TouchIntent } from "../Emby/core/touch";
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

class FakeClock {
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private nextId = 1;
  now = 0;
  setTimer = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.push({ at: this.now + ms, fn, id });
    return id;
  };
  clearTimer = (handle: unknown): void => {
    this.timers = this.timers.filter((t) => t.id !== handle);
  };
  get pending(): number {
    return this.timers.length;
  }
  advance(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const t = this.timers[0];
      if (!t || t.at > until) break;
      this.timers.shift();
      this.now = t.at;
      t.fn();
    }
    this.now = until;
  }
}

/** 一根手指的一串事件 */
function finger(id: string, x: number, y: number) {
  const start = { x, y };
  const ev = (phase: TouchEventLike["phase"], px: number, py: number): TouchEventLike => ({ touchId: id, phase, location: { x: px, y: py }, startLocation: start });
  return {
    down: () => ev("began", x, y),
    move: (px: number, py: number) => ev("moved", px, py),
    up: (px = x, py = y) => ev("ended", px, py),
    cancel: (px = x, py = y) => ev("cancelled", px, py),
  };
}

function setup() {
  const clock = new FakeClock();
  const out: TouchIntent[] = [];
  const r = new TouchRecognizer(clock, (i) => out.push(i));
  const types = () => out.map((i) => i.type).join(",");
  return { clock, out, r, types };
}

function touchTests(): void {
  console.log("画面手势（单击 / 双击 / 滑动 / 长按）");
  {
    const { clock, out, r, types } = setup();
    const f = finger("t1", 100, 100);
    r.handle(f.down());
    r.handle(f.up());
    clock.advance(DOUBLE_TAP_MS - 1);
    check("单击：抬手后先等一下（看有没有第二下）", out.length === 0, types());
    clock.advance(1);
    check("…没有第二下才算单击（只亮 / 收控制条，不暂停）", types() === "tap" && out[0].type === "tap" && out[0].at.x === 100);
  }
  {
    const { clock, r, types } = setup();
    const a = finger("t1", 100, 100);
    const b = finger("t2", 110, 104);
    r.handle(a.down());
    r.handle(a.up());
    clock.advance(150);
    r.handle(b.down());
    r.handle(b.up());
    clock.advance(1000);
    check("双击：只报双击，不先报一次单击", types() === "doubleTap", types());
  }
  {
    const { clock, r, types } = setup();
    const a = finger("t1", 100, 100);
    const b = finger("t2", 600, 100);
    r.handle(a.down());
    r.handle(a.up());
    clock.advance(100);
    r.handle(b.down());
    r.handle(b.up());
    check("两下离得远：前一下马上算单击", types() === "tap", types());
    clock.advance(DOUBLE_TAP_MS);
    check("…后一下等完也是单击（不凑成双击）", types() === "tap,tap", types());
  }
  {
    const { clock, r, types } = setup();
    const a = finger("t1", 100, 100);
    const b = finger("t2", 102, 100);
    r.handle(a.down());
    r.handle(a.up());
    clock.advance(DOUBLE_TAP_MS + 10);
    r.handle(b.down());
    r.handle(b.up());
    clock.advance(DOUBLE_TAP_MS);
    check("两下隔太久：两次单击", types() === "tap,tap", types());
  }
  {
    const { clock, out, r, types } = setup();
    const f = finger("t1", 100, 100);
    r.handle(f.down());
    r.handle(f.move(105, 102));
    check("动得很少（10 点以内）：还不算滑动", out.length === 0);
    r.handle(f.move(130, 104));
    const start = out[0];
    check("横着动：开始横滑", start?.type === "panStart" && start.axis === "horizontal" && start.at.x === 100, out);
    r.handle(f.move(160, 90));
    r.handle(f.up(170, 95));
    clock.advance(1000);
    const end = out[out.length - 1];
    check("…之后一直按横滑报（中途偏竖也不换）", out.filter((i) => i.type === "panMove").every((i) => i.type === "panMove" && i.axis === "horizontal"), out);
    check("…松手报结束，带总位移；不算单击", end.type === "panEnd" && end.dx === 70 && end.dy === -5 && !end.cancelled && !types().includes("tap"), out);
  }
  {
    const { out, r } = setup();
    const f = finger("t1", 100, 100);
    r.handle(f.down());
    r.handle(f.move(103, 140));
    check("竖着动：开始竖滑", out[0]?.type === "panStart" && out[0].axis === "vertical");
    r.handle(f.cancel(103, 160));
    const end = out[out.length - 1];
    check("…系统打断：报结束且标成取消（不跳 / 不改）", end.type === "panEnd" && end.cancelled);
  }
  {
    const { clock, r, types } = setup();
    const f = finger("t1", 100, 100);
    r.handle(f.down());
    clock.advance(LONG_PRESS_MS);
    check("长按：按住 0.5 秒开始（2 倍速）", types() === "longPressStart", types());
    r.handle(f.move(300, 300));
    r.handle(f.up(300, 300));
    clock.advance(1000);
    check("…按住时动了不算滑动，松手结束（倍速还原），不算单击", types() === "longPressStart,longPressEnd", types());
  }
  {
    const { clock, r, types } = setup();
    const f = finger("t1", 100, 100);
    r.handle(f.down());
    clock.advance(200);
    r.handle(f.move(140, 100));
    clock.advance(LONG_PRESS_MS);
    check("先滑起来了：不会再变成长按", types().split(",").every((t) => t.startsWith("pan")), types());
  }
  {
    const { clock, r, types } = setup();
    const a = finger("t1", 100, 100);
    const b = finger("t2", 300, 300);
    r.handle(a.down());
    r.handle(b.down());
    r.handle(b.move(400, 300));
    r.handle(b.up());
    check("第二根手指整个忽略", types() === "", types());
    r.handle(a.up());
    clock.advance(DOUBLE_TAP_MS);
    check("…第一根照常算单击", types() === "tap", types());
  }
  {
    const { clock, r, types } = setup();
    const f = finger("t1", 100, 100);
    r.handle(f.down());
    r.handle(f.cancel());
    clock.advance(1000);
    check("点下去被系统打断：不算点击", types() === "", types());
  }
  {
    const { clock, r, types } = setup();
    const a = finger("t1", 100, 100);
    const b = finger("t2", 102, 101);
    r.handle(a.down());
    r.handle(a.up());
    r.handle(b.down());
    clock.advance(LONG_PRESS_MS);
    check("单击之后接着长按：单击照样报，长按也照样开始", types() === "tap,longPressStart", types());
  }
  {
    const { clock, r, types } = setup();
    const a = finger("t1", 100, 100);
    r.handle(a.down());
    r.handle(a.up());
    const b = finger("t2", 100, 100);
    r.handle(b.down());
    r.handle(b.move(150, 100));
    check("单击之后马上滑：先把单击算掉再开始滑", types() === "tap,panStart,panMove", types());
    clock.advance(1000);
  }
  {
    const { clock, r, types } = setup();
    const a = finger("t1", 100, 100);
    r.handle(a.down());
    r.dispose();
    check("页面走了：长按的定时器马上撤掉", clock.pending === 0, clock.pending);
    clock.advance(1000);
    const b = finger("t2", 100, 100);
    r.handle(b.down());
    r.handle(b.up());
    r.dispose();
    check("…等第二下的单击定时器也马上撤掉", clock.pending === 0, clock.pending);
    clock.advance(1000);
    check("页面走了：定时器全撤，什么都不再报", types() === "" && clock.pending === 0, types());
  }

  const zones = { top: 70, bottom: 100, center: { width: 300, height: 96 } };
  // 画面高 400、顶栏 70、底栏 100：中间那排在 70 到 300 之间居中，中心 y = 185（不是画面正中 200）
  check("按钮那几块（控制条亮着时交给按钮）：顶栏、底栏、正中那排圆钮", inControlZone({ x: 400, y: 30 }, 900, 400, zones) && inControlZone({ x: 400, y: 320 }, 900, 400, zones) && inControlZone({ x: 450, y: 185 }, 900, 400, zones) && inControlZone({ x: 590, y: 225 }, 900, 400, zones) && inControlZone({ x: 450, y: 140 }, 900, 400, zones));
  check("…别处照常是手势面", !inControlZone({ x: 100, y: 185 }, 900, 400, zones) && !inControlZone({ x: 610, y: 185 }, 900, 400, zones) && !inControlZone({ x: 450, y: 235 }, 900, 400, zones) && !inControlZone({ x: 450, y: 71 }, 900, 400, zones) && !inControlZone({ x: 450, y: 299 }, 900, 400, zones));
  check("…中间那排的中心在两栏之间（偏上），不是画面正中", inControlZone({ x: 450, y: 138 }, 900, 400, zones) && !inControlZone({ x: 450, y: 240 }, 900, 400, zones));
  const sides = { top: 70, bottom: 100, left: { width: 90, height: 200 }, right: { width: 90, height: 200 } };
  check("按钮在左右两边：贴边竖着的一列交给按钮", inControlZone({ x: 40, y: 185 }, 900, 400, sides) && inControlZone({ x: 860, y: 100 }, 900, 400, sides));
  check("…正中、贴边但偏上偏下的地方照常是手势面", !inControlZone({ x: 450, y: 185 }, 900, 400, sides) && !inControlZone({ x: 40, y: 80 }, 900, 400, sides) && !inControlZone({ x: 95, y: 185 }, 900, 400, sides) && !inControlZone({ x: 805, y: 185 }, 900, 400, sides));
  check("按钮在底部 / 隐藏：只有顶栏、底栏", !inControlZone({ x: 450, y: 200 }, 900, 400, { top: 70, bottom: 110 }) && inControlZone({ x: 450, y: 295 }, 900, 400, { top: 70, bottom: 110 }));
  check("双击分区：左三分之一快退、右三分之一快进、中间播放 / 暂停", doubleTapZone(100, 900) === "back" && doubleTapZone(450, 900) === "toggle" && doubleTapZone(800, 900) === "forward" && doubleTapZone(10, 0) === "toggle");
  check("…分界在三分之一处（不是一半）", doubleTapZone(299, 900) === "back" && doubleTapZone(350, 900) === "toggle" && doubleTapZone(550, 900) === "toggle" && doubleTapZone(601, 900) === "forward");
  check("横滑跳转：长片一屏 5 分钟", swipeSeekTarget(100, 450, 900, 7200) === 250 && swipeSeekTarget(100, -900, 900, 7200) === 0 && swipeSeekTarget(7100, 900, 900, 7200) === 7200);
  check("…短片一屏就是片长；宽度 / 片长不知道就不动", swipeSeekTarget(10, 450, 900, 60) === 40 && swipeSeekTarget(10, 450, 0, 60) === 10 && swipeSeekTarget(10, 450, 900, 0) === 10);
  check("竖滑：往上变大，半屏 = 0 到 1，夹在 0–1", swipeLevel(0.5, -200, 800) === 1 && swipeLevel(0.5, 100, 800) === 0.25 && swipeLevel(0.9, -400, 800) === 1 && swipeLevel(0.1, 400, 800) === 0 && swipeLevel(0.3, 50, 0) === 0.3);
}

function ep(n: number | undefined, extra: Partial<BaseItem> = {}): BaseItem {
  return { Id: `e${n ?? "x"}${extra.Name ?? ""}`, Type: "Episode", IndexNumber: n, Name: `第${n}集的名字`, ...extra };
}

function episodeTests(): void {
  console.log("剧集区间（1–20、21–40…）");
  const list = Array.from({ length: 45 }, (_, i) => ep(i + 1));
  const ranges = episodeRanges(list);
  check("每段 20 集", RANGE_SIZE === 20);
  check("45 集分三段：1–20 / 21–40 / 41–45", JSON.stringify(ranges.map((r) => r.label)) === JSON.stringify(["1–20", "21–40", "41–45"]) && ranges[1].start === 20 && ranges[1].end === 40 && ranges[2].end === 45, ranges);
  check("不到一段（20 集以内）不分", episodeRanges(list.slice(0, 20)).length === 0 && episodeRanges([]).length === 0);
  check("最后一段只有一集：写一个数", JSON.stringify(episodeRanges(list.slice(0, 21)).map((r) => r.label)) === JSON.stringify(["1–20", "21"]));
  const doubled = [...list.slice(0, 39), ep(40, { IndexNumberEnd: 41 })];
  check("双集在段尾：按结束的集号写（21–41）", episodeRanges(doubled)[1]?.label === "21–41", episodeRanges(doubled));
  const noNumbers = Array.from({ length: 25 }, (_, i) => ep(undefined, { Name: `第 ${i} 个` }));
  check("没有集号：按顺序数", JSON.stringify(episodeRanges(noNumbers).map((r) => r.label)) === JSON.stringify(["1–20", "21–25"]));
  const fromTen = Array.from({ length: 30 }, (_, i) => ep(i + 10));
  check("集号不从 1 开始：照服务器的集号写", episodeRanges(fromTen)[0].label === "10–29" && episodeRanges(fromTen)[1].label === "30–39");
  check("默认选含「接着看」那一集的段", rangeContaining(ranges, list, "e25") === 1 && rangeContaining(ranges, list, "e41") === 2 && rangeContaining(ranges, list, "e1") === 0);
  check("…找不到 / 没给就第一段", rangeContaining(ranges, list, "nope") === 0 && rangeContaining(ranges, list, undefined) === 0);
  check("集名：第 3 集 / 第 3–4 集 / 没集号用片名", episodeLabel(ep(3)) === "第 3 集" && episodeLabel(ep(3, { IndexNumberEnd: 4 })) === "第 3–4 集" && episodeLabel(ep(3, { IndexNumberEnd: 3 })) === "第 3 集" && episodeLabel({ Id: "x", Name: "特别篇" }) === "特别篇");
}

const MOVIE: MediaSource = {
  Id: "ms-1",
  Name: "Movie.2023.2160p",
  Path: "/mnt/media/电影/Movie.2023.2160p.mkv",
  Protocol: "File",
  Container: "mkv",
  Size: 62_500_000_000,
  Bitrate: 65_200_000,
  MediaStreams: [
    { Index: 0, Type: "Video", Codec: "hevc", Profile: "Main 10", Width: 3840, Height: 2160, BitDepth: 10, RealFrameRate: 23.976023, BitRate: 58_000_000, ExtendedVideoType: "DolbyVision", ExtendedVideoSubType: "DoviProfile81" },
    { Index: 1, Type: "Audio", Codec: "truehd", Language: "eng", Channels: 8, SampleRate: 48000, BitDepth: 24, BitRate: 4_200_000, Profile: "Dolby TrueHD + Dolby Atmos", IsDefault: true },
    { Index: 2, Type: "Audio", Codec: "ac3", Language: "chi", Channels: 6, SampleRate: 48000, BitRate: 640_000 },
    { Index: 3, Type: "Subtitle", Codec: "subrip", Language: "chi", IsExternal: true, IsTextSubtitleStream: true },
    { Index: 4, Type: "Subtitle", Codec: "pgssub", Language: "eng", IsTextSubtitleStream: false },
  ],
  DefaultAudioStreamIndex: 1,
};

function rowsOf(source: MediaSource | null, options: Parameters<typeof mediaInfoSections>[1]): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const s of mediaInfoSections(source, options)) out[s.title] = Object.fromEntries(s.rows.map((r) => [r.label, r.value]));
  return out;
}

function mediaInfoTests(): void {
  console.log("媒体信息（视频 / 音频 / 字幕 / 来源；来源只写服务器名，不写线路）");
  const sections = mediaInfoSections(MOVIE, { serverName: "我的服" });
  check("四段：视频、音频、字幕、来源", JSON.stringify(sections.map((s) => s.title)) === JSON.stringify(["视频", "音频", "字幕", "来源"]));
  const r = rowsOf(MOVIE, { serverName: "我的服" });
  check("视频：分辨率、编码、动态范围、帧率、码率", r["视频"]["分辨率"] === "3840×2160 · 4K" && r["视频"]["编码"] === "HEVC · Main 10 · 10bit" && r["视频"]["动态范围"] === "杜比视界 P8.1 · 兼容 HDR10" && r["视频"]["帧率"] === "23.976 fps" && r["视频"]["码率"] === "58.0 Mbps", r["视频"]);
  check("…杜比视界用金色强调", sections[0].rows.find((x) => x.label === "动态范围")?.highlight === true && sections[0].rows.find((x) => x.label === "帧率")?.highlight === undefined);
  check("音频：默认音轨、采样、码率、条数", r["音频"]["音轨"] === "英语 · TrueHD 全景声 7.1" && r["音频"]["采样"] === "48 kHz · 24bit" && r["音频"]["码率"] === "4.2 Mbps" && r["音频"]["数量"] === "共 2 条", r["音频"]);
  check("…全景声用金色强调", sections[1].rows[0].highlight === true);
  const ac3 = mediaInfoSections(MOVIE, { serverName: "我的服", audioIndex: 2 });
  check("…播放时换了音轨：写正在用的那条", ac3[1].rows[0].value === "中文 · AC3 5.1" && ac3[1].rows[0].highlight === undefined && ac3[1].rows.find((x) => x.label === "码率")?.value === "640 kbps", ac3[1]);
  check("字幕：详情页不写「当前」，写条数和语言", r["字幕"]["当前"] === undefined && r["字幕"]["数量"] === "共 2 条（图形字幕 1 条）" && r["字幕"]["语言"] === "中文、英语", r["字幕"]);
  check("…播放时写正在显示的那条 / 关闭", rowsOf(MOVIE, { serverName: "", subtitleIndex: -1 })["字幕"]["当前"] === "关闭" && rowsOf(MOVIE, { serverName: "", subtitleIndex: 3 })["字幕"]["当前"] === "中文 · SRT · 外挂");
  check("来源：服务器名（那个服）、文件名、格式大小码率", r["来源"]["服务器"] === "我的服" && r["来源"]["文件"] === "Movie.2023.2160p.mkv" && r["来源"]["格式"] === "MKV · 58.2 GB · 总码率 65.2 Mbps", r["来源"]);
  check("…版本名就是文件名去掉扩展名：不重复写", r["来源"]["版本"] === undefined);
  check("…多版本时写版本名", rowsOf({ ...MOVIE, Name: "4K 杜比视界" }, { serverName: "我的服" })["来源"]["版本"] === "4K 杜比视界");
  check("…没有服务器名：不写这一行", rowsOf(MOVIE, { serverName: "" })["来源"]["服务器"] === undefined);

  // 不写线路：远程片源（strm / 网盘直链）的地址、域名、令牌一个字都不出现
  const remote: MediaSource = { ...MOVIE, Protocol: "Http", Path: "https://cdn.example.test/v/abc.mkv?token=SECRET123", Name: "https://cdn.example.test/v/abc.mkv" };
  const leak = JSON.stringify(mediaInfoSections(remote, { serverName: "我的服" }));
  check("远程片源：地址、域名、令牌都不出现", !/example\.test|https?:|SECRET123|token/i.test(leak), leak);
  check("…文件、版本都不写", rowsOf(remote, { serverName: "我的服" })["来源"]["文件"] === undefined && rowsOf(remote, { serverName: "我的服" })["来源"]["版本"] === undefined);
  const strmLike: MediaSource = { ...MOVIE, Protocol: "File", Path: "http://192.168.1.9:5244/d/movie.mkv" };
  check("…标成本地、路径却是网址（strm 常见）：也不写", fileNameOf(strmLike) === "" && !JSON.stringify(mediaInfoSections(strmLike, { serverName: "" })).includes("192.168"));
  check("…标成远程、路径不像网址：也不写（远程的路径就是线路）", fileNameOf({ Protocol: "Http", Path: "cdn-node-3/movie.mkv" }) === "");
  check("文件名：Linux / Windows / 共享路径都只取最后一段", fileNameOf({ Path: "/a/b/c.mkv", Protocol: "File" }) === "c.mkv" && fileNameOf({ Path: "D:\\Movies\\A.mkv" }) === "A.mkv" && fileNameOf({ Path: "\\\\nas\\share\\B.mkv" }) === "B.mkv" && fileNameOf({}) === "");
  check("没有片源：什么都不写", mediaInfoSections(null, { serverName: "我的服" }).length === 0 && mediaInfoSections(undefined, { serverName: "" }).length === 0);
  check("只有服务器名（片源里什么都没有）：只剩来源一段", JSON.stringify(mediaInfoSections({}, { serverName: "我的服" }).map((s) => s.title)) === JSON.stringify(["来源"]));
  const sdr = rowsOf({ MediaStreams: [{ Index: 0, Type: "Video", Codec: "h264", Width: 1920, Height: 1080, BitDepth: 8 }] }, { serverName: "" });
  check("普通片源：写 SDR，不写帧率 / 码率空行", sdr["视频"]["动态范围"] === "SDR" && sdr["视频"]["编码"] === "H.264 · 8bit" && sdr["视频"]["帧率"] === undefined && sdr["视频"]["码率"] === undefined, sdr);
  const p5 = rowsOf({ MediaStreams: [{ Index: 0, Type: "Video", Codec: "hevc", ExtendedVideoSubType: "DoviProfile50" }] }, { serverName: "" });
  check("杜比视界 P5：没有可兼容的基础层，不写「兼容」", p5["视频"]["动态范围"] === "杜比视界 P5.0", p5);

  check("大小：GB 一位小数（≥100 GB 不要小数）/ MB", formatBytes(1.5 * 1024 ** 3) === "1.5 GB" && formatBytes(150 * 1024 ** 3) === "150 GB" && formatBytes(500 * 1024 ** 2) === "500 MB" && formatBytes(12.34 * 1024 ** 2) === "12.3 MB" && formatBytes(0) === "" && formatBytes(undefined) === "");
  check("码率：Mbps 一位小数 / kbps", formatBitrate(65_200_000) === "65.2 Mbps" && formatBitrate(640_000) === "640 kbps" && formatBitrate(0) === "" && formatBitrate(undefined) === "");
  check("帧率：最多三位小数", formatFrameRate(23.976023) === "23.976 fps" && formatFrameRate(25) === "25 fps" && formatFrameRate(59.94) === "59.94 fps" && formatFrameRate(0) === "");
}

function miscTests(): void {
  console.log("Signal、拖动提示");
  const s = new Signal<number>(1);
  const seen: number[] = [];
  const off = s.subscribe((v) => seen.push(v));
  s.set(2);
  s.set(2);
  check("变了才通知，一样的值不通知", seen.join(",") === "2" && s.value === 2);
  off();
  s.set(3);
  check("取消订阅后不再通知", seen.join(",") === "2" && s.value === 3);
  const order: string[] = [];
  const s2 = new Signal<string>("a");
  s2.subscribe(() => {
    order.push("first");
    s2.subscribe(() => order.push("late"));
  });
  s2.set("b");
  check("通知途中新加的订阅：这一轮不收", order.join(",") === "first");

  check("拖动提示：一分钟以内写秒", JSON.stringify(seekHud(3723, 7200, 3678)) === JSON.stringify({ time: "1:02:03 / 2:00:00", delta: "+45 秒" }) && seekHud(10, 100, 18).delta === "-8 秒" && seekHud(5, 10, 5.2).delta === "0 秒");
  check("…一分钟以上写分秒", seekHud(225, 7200, 100).delta === "+2:05" && seekHud(100, 7200, 225).delta === "-2:05" && seekHud(60, 7200, 0).delta === "+1:00");
}

function speedTests(): void {
  console.log("实时网速（估算：缓冲推进 × 码率；11-18 用户要的）");
  const rate = 8_000_000; // 8 Mbps = 1 MB/s
  const m = new SpeedMeter(3000);
  check("第一次读数、不到一秒：算不出来", m.push(0, 10, rate) === null && m.push(500, 10.5, rate) === null);
  const steady = m.push(1000, 11, rate);
  check("缓冲跟着播放走（每秒推进 1 秒片长）：网速 ≈ 码率", steady !== null && Math.abs(steady - rate) < 1, steady);
  let r: number | null = null;
  for (let t = 1500, b = 11; t <= 4000; t += 500) r = m.push(t, (b += 2), rate);
  check("快速往前缓冲（每秒 4 秒片长）：网速 ≈ 4 倍码率（只看最近 3 秒）", r !== null && Math.abs(r - 4 * rate) < rate * 0.01, r);
  for (let t = 4500; t <= 8000; t += 500) r = m.push(t, 23, rate);
  check("缓冲满了、播放器停下不下：网速降到 0", r === 0, r);
  check("往回跳（拖回去）：重新开始算", m.push(8500, 5, rate) === null);
  check("一下跳太远（拖到后面）：也重新开始算", m.push(9000, 5.5, rate) === null && m.push(9500, 400, rate) === null && m.push(10_500, 401, rate) !== null);
  check("播放器没给缓冲位置（0）：算不出来", new SpeedMeter().push(0, 0, rate) === null);
  const noRate = new SpeedMeter();
  noRate.push(0, 10, 0);
  check("不知道码率：算不出来", noRate.push(1000, 11, 0) === null);
  const resetting = new SpeedMeter();
  resetting.push(0, 10, rate);
  resetting.reset();
  check("reset 后从头算", resetting.push(500, 11, rate) === null);
  const local = new SpeedMeter();
  local.push(0, 10, rate, { local: true });
  check("放的是本机的（缓存、文件）：不显示（读盘一下推进几十秒，不是网速）", local.push(1000, 50, rate, { local: true }) === null && local.push(1500, 90, rate, { local: true }) === null);
  const ending = new SpeedMeter();
  ending.push(0, 100, rate, { duration: 600 });
  const midway = ending.push(1000, 101, rate, { duration: 600 });
  check("缓冲到片尾（下完了）：不显示，不是一直写 0", midway !== null && ending.push(2000, 599.5, rate, { duration: 600 }) === null && ending.push(3000, 600, rate, { duration: 600 }) === null, midway);
  const seeking = new SpeedMeter();
  seeking.push(0, 10, rate);
  seeking.push(1000, 11, rate);
  check("正在跳转：不显示，之后从头算（跳到缓冲外时缓冲位置会乱跳）", seeking.push(1500, 60, rate, { seeking: true }) === null && seeking.push(2000, 61, rate) === null && seeking.push(3000, 62, rate) !== null);
  check("写法：1 MB/s 以上一位小数，以下按 KB/s；算不出来是空串", speedText(8 * 1024 * 1024) === "1.0 MB/s" && speedText(8 * 1024 * 1024 * 2.5) === "2.5 MB/s" && speedText(rate) === "977 KB/s" && speedText(8 * 1024 * 850) === "850 KB/s" && speedText(0) === "0 KB/s" && speedText(null) === "" && speedText(-1) === "");
  check("码率：直连按片源的总码率", streamBitrate(20_000_000, null) === 20_000_000 && streamBitrate(undefined, null) === 0);
  check("…服务器转码按转码地址里的视频 + 音频码率，没有就看 MaxStreamingBitrate", streamBitrate(80_000_000, "/videos/1/master.m3u8?VideoBitrate=8000000&AudioBitrate=384000") === 8_384_000 && streamBitrate(80_000_000, "/videos/1/master.m3u8?MaxStreamingBitrate=4000000") === 4_000_000 && streamBitrate(80_000_000, "/videos/1/master.m3u8") === 0);
}

touchTests();
episodeTests();
mediaInfoTests();
miscTests();
speedTests();
console.log(`\n${passed} 项通过，${failed} 项失败`);
if (failed > 0) process.exit(1);
