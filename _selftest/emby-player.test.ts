// 离线自测：第 4 项「播放器」的纯逻辑——章节和片头片尾（core/chapters.ts）、定时关闭（core/sleep.ts）、
// 用别的播放器打开（core/external.ts）、拖进度缩略图的 BIF（core/bif.ts）、锁屏「正在播放」（core/nowplaying.ts）、快进快退图标。
//   npx -y -p tsx tsx _selftest/emby-player.test.ts
// 不验证：锁屏 / 控制中心的样子和按键、别的播放器真的打不打得开、缩略图的样子、按钮位置——那些要真机。

import { bifFrameAt, bifIndexBytes, readBifHeader, readBifIndex, BIF_HEADER_BYTES } from "../Emby/core/bif";
import { IntroSkipper, NO_MARKERS, chapterAt, chapterName, chapterTicks, embyChapters, inCredits, inIntro, playerChapters, type Markers } from "../Emby/core/chapters";
import { skipIcon } from "../Emby/core/controls";
import { EXTERNAL_PLAYERS, encodeQueryValue, hasPlaceholder, launchFailedText, launchUrl } from "../Emby/core/external";
import { nowPlayingTexts, remoteCommands, remoteSkipSeconds } from "../Emby/core/nowplaying";
import { PlaybackAudio, type AudioSessionLike } from "../Emby/core/playbackAudio";
import { logFailure, logLine, logRequest, logResponse, setLogSink } from "../Emby/core/log";
import { SLEEP_OPTIONS, SleepTimer } from "../Emby/core/sleep";
import type { ChapterInfo } from "../Emby/core/types";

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

const T = 10_000_000; // 1 秒的 ticks
const ch = (seconds: number, extra: Partial<ChapterInfo> = {}): ChapterInfo => ({ StartPositionTicks: seconds * T, ...extra });

function chapters(): void {
  console.log("章节和片头片尾（Emby 的 ChapterInfo）");
  const list: ChapterInfo[] = [
    ch(0, { Name: "Chapter 01", ImageTag: "t0" }),
    ch(95, { MarkerType: "IntroStart" }),
    ch(600, { Name: "  决战  ", ImageTag: "t2" }),
    ch(185, { MarkerType: "IntroEnd" }),
    ch(300, { Name: "", MarkerType: "Chapter" }),
    ch(300.2, { Name: "同一时刻的第二个" }),
    ch(2580, { MarkerType: "CreditsStart" }),
    ch(1200, { Name: "Chapter 7", ChapterIndex: 9 }),
    ch(1500, { MarkerType: "SomethingNew" }),
  ];
  const { chapters: cs, markers } = embyChapters(list);
  check("普通章节按开始时间排好，片头片尾标记和不认识的类型不算章节", cs.map((c) => c.start).join(",") === "0,300,600,1200", cs.map((c) => c.start));
  check("同一时刻（差半秒内）只留第一个", cs.filter((c) => Math.abs(c.start - 300) < 1).length === 1);
  check("名字：「Chapter 01」写成「第 1 章」、空的按位置补、两边的空格去掉", cs[0].name === "第 1 章" && cs[1].name === "第 2 章" && cs[2].name === "决战" && cs[3].name === "第 7 章", cs.map((c) => c.name));
  check("章节图：序号是它在列表里的位置（ChapterIndex 有就用它），有 ImageTag 才带", cs[0].index === 0 && cs[0].imageTag === "t0" && cs[2].index === 2 && cs[2].imageTag === "t2" && cs[1].imageTag === undefined && cs[3].index === 9, cs);
  check("片头 95–185 秒、片尾从 2580 秒开始", markers.intro?.start === 95 && markers.intro?.end === 185 && markers.credits === 2580, markers);
  check("没有章节：空的、没有片头片尾", embyChapters(undefined).chapters.length === 0 && embyChapters([]).markers.intro === null && embyChapters([]).markers.credits === null);
  check("片头只有开头没有结尾 / 不到 3 秒 / 结尾在开头前：不算", embyChapters([ch(10, { MarkerType: "IntroStart" })]).markers.intro === null && embyChapters([ch(10, { MarkerType: "IntroStart" }), ch(12, { MarkerType: "IntroEnd" })]).markers.intro === null && embyChapters([ch(50, { MarkerType: "IntroStart" }), ch(20, { MarkerType: "IntroEnd" })]).markers.intro === null);
  check("片头从 0 秒开始也算", embyChapters([ch(0, { MarkerType: "IntroStart" }), ch(60, { MarkerType: "IntroEnd" })]).markers.intro?.start === 0);
  check("片尾标在 0 秒：不算", embyChapters([ch(0, { MarkerType: "CreditsStart" })]).markers.credits === null);
  check("章节名的写法", chapterName("chapter 12", 3) === "第 12 章" && chapterName("CHAPTER3", 1) === "第 3 章" && chapterName("Chapter 1 - 开场", 1) === "Chapter 1 - 开场" && chapterName(undefined, 4) === "第 4 章");

  const fromFile = playerChapters([
    { index: 1, start: 400, title: "B" },
    { index: 0, start: 0, title: "" },
    { index: 2, start: Number.NaN, title: "坏的" },
    { index: 3, start: -5, title: "负的" },
  ]);
  check("播放器读出来的章节：排好、坏的去掉、没名字的补", fromFile.length === 2 && fromFile[0].start === 0 && fromFile[0].name === "第 1 章" && fromFile[1].name === "B" && fromFile[1].index === 1, fromFile);
  check("…没有是空的", playerChapters(undefined).length === 0);

  check("现在在哪一章：第一章之前 -1，正好在开头算这一章，末尾算最后一章", chapterAt(cs, -1) === -1 && chapterAt(cs, 0) === 0 && chapterAt(cs, 299.9) === 1 && chapterAt(cs, 650) === 2 && chapterAt(cs, 99999) === 3 && chapterAt([], 10) === -1, [chapterAt(cs, 299.9), chapterAt(cs, 650)]);
  check("进度条上的点：开头那个不画、比例对", JSON.stringify(chapterTicks(cs, 3000)) === JSON.stringify([0.1, 0.2, 0.4]), chapterTicks(cs, 3000));
  check("…片长不知道：不画；超出片长的不画", chapterTicks(cs, 0).length === 0 && chapterTicks(cs, 1000).length === 2, chapterTicks(cs, 1000));
  const dense = Array.from({ length: 200 }, (_, i) => ({ index: i, start: i * 10, name: "" }));
  const many = chapterTicks(dense, 2000);
  check("…太挤的合掉、最多 60 个", many.length <= 60 && many.every((t, i) => i === 0 || t - many[i - 1] >= 0.005), many.length);

  const m: Markers = markers;
  check("片头里（离结束还有 1 秒以上）给「跳过片头」", !inIntro(m, 94.9) && inIntro(m, 95) && inIntro(m, 183.9) && !inIntro(m, 184) && !inIntro(m, 200) && !inIntro(NO_MARKERS, 100));
  check("片尾：开始之后、放完之前；片长不知道时只看开始", !inCredits(m, 2579, 2700) && inCredits(m, 2580, 2700) && inCredits(m, 2698.9, 2700) && !inCredits(m, 2699.5, 2700) && inCredits(m, 9999, 0) && !inCredits(NO_MARKERS, 2600, 2700));

  const skipper = new IntroSkipper();
  check("自动跳过片头：设置关着不跳", skipper.check(m, 100, true, false) === null);
  check("…暂停着不跳、片头外不跳", skipper.check(m, 100, false, true) === null && skipper.check(m, 50, true, true) === null);
  check("…放进片头：跳到片头结束", skipper.check(m, 100, true, true) === 185);
  check("…一次打开只跳一次（拖回片头里看不再跳）", skipper.check(m, 120, true, true) === null);
  skipper.reset();
  check("…换了一集（reset）又能跳", skipper.check(m, 96, true, true) === 185);
  skipper.reset();
  skipper.skipped();
  check("…用户自己点了「跳过片头」或者拖回片头里：这次不再自动跳", skipper.check(m, 100, true, true) === null);
}

class FakeClock {
  timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private next = 1;
  now = 1_000;
  setTimer = (fn: () => void, ms: number): unknown => {
    const id = this.next++;
    this.timers.push({ at: this.now + ms, fn, id });
    return id;
  };
  clearTimer = (handle: unknown): void => {
    this.timers = this.timers.filter((t) => t.id !== handle);
  };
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

function sleep(): void {
  console.log("定时关闭");
  const clock = new FakeClock();
  const fired: string[] = [];
  const timer = new SleepTimer(clock, () => clock.now, (reason) => fired.push(reason));
  check("选项：不定时、15–90 分钟、放完这一集", SLEEP_OPTIONS[0].value === 0 && SLEEP_OPTIONS.some((o) => o.value === 90) && SLEEP_OPTIONS[SLEEP_OPTIONS.length - 1].value === "episode");
  check("没定时：说明是空的、一集放完不算到点", timer.remainingText() === "" && !timer.episodeEnded() && fired.length === 0);
  timer.set(30);
  check("定了 30 分钟：「还剩 30 分钟」", timer.choice === 30 && timer.remainingText() === "还剩 30 分钟", timer.remainingText());
  clock.advance(10 * 60_000 + 1);
  check("…过了 10 分钟：「还剩 20 分钟」（不足一分钟按一分钟算）", timer.remainingText() === "还剩 20 分钟", timer.remainingText());
  clock.advance(19 * 60_000 + 30_000);
  check("…最后一分钟：「不到 1 分钟」", timer.remainingText() === "不到 1 分钟", timer.remainingText());
  clock.advance(60_000);
  check("…到点：说一声「time」、回到不定时", fired.join(",") === "time" && timer.choice === 0 && timer.remainingText() === "", fired);
  timer.set(15);
  clock.advance(5 * 60_000);
  timer.set(45);
  clock.advance(15 * 60_000);
  check("改成 45 分钟（从改的时候算起）：原来 15 分钟的那个不再响", fired.length === 1 && timer.remainingText() === "还剩 30 分钟", [fired, timer.remainingText()]);
  timer.set(0);
  clock.advance(60 * 60_000);
  check("改成不定时：什么都不响", fired.length === 1 && clock.timers.length === 0);
  timer.set("episode");
  check("放完这一集：说明写「放完这一集」，没有计时器", timer.stopsAfterEpisode && timer.remainingText() === "放完这一集" && clock.timers.length === 0);
  check("…一集放完：到点了（episode）、回到不定时", timer.episodeEnded() && fired[fired.length - 1] === "episode" && timer.choice === 0 && !timer.stopsAfterEpisode);
  check("…再放完一集：不再算", !timer.episodeEnded() && fired.length === 2);
  timer.set(60);
  timer.dispose();
  clock.advance(2 * 3600_000);
  check("页面关了（dispose）：计时器撤掉、不再响", fired.length === 2 && clock.timers.length === 0 && timer.choice === 0);
}

function external(): void {
  console.log("用别的播放器打开");
  const media = "https://emby.example.test/emby/Videos/1/stream.mkv?static=true&api_key=abc&MediaSourceId=ms 1";
  const enc = encodeQueryValue(media);
  check("编码：连 : / ? & = 都编码，encodeURIComponent 放过的 !'()* 也编码", enc.startsWith("https%3A%2F%2F") && !enc.includes("&") && encodeQueryValue("a!b'c(d)e*f g") === "a%21b%27c%28d%29e%2Af%20g");
  check("SenPlayer：url 编码，带片名和外挂字幕", launchUrl("senplayer", media, { title: " 第一集 ", subtitle: "https://x.test/s.srt?a=1&b=2" }) === `senplayer://x-callback-url/play?url=${enc}&name=${encodeQueryValue("第一集")}&sub=${encodeQueryValue("https://x.test/s.srt?a=1&b=2")}`);
  check("…没有片名、字幕就不带", launchUrl("senplayer", media) === `senplayer://x-callback-url/play?url=${enc}`);
  check("Infuse / VLC：x-callback-url 的写法，不带字幕", launchUrl("infuse", media, { subtitle: "s" }) === `infuse://x-callback-url/play?url=${enc}` && launchUrl("vlc", media) === `vlc-x-callback://x-callback-url/stream?url=${enc}`);
  check("nPlayer：原地址前面加 nplayer-，不编码", launchUrl("nplayer", media) === `nplayer-${media}`);
  check("自定义：{url} 换成编码的、{raw} 换成原样的，出现几次换几次", launchUrl("custom", media, { template: " app://play?u={url}&r={raw}&again={url} " }) === `app://play?u=${enc}&r=${media}&again=${enc}`);
  check("…地址里有 $& 也不会被当成替换模式", launchUrl("custom", "https://a.test/$&x", { template: "app://{raw}" }) === "app://https://a.test/$&x");
  check("…没填 / 没有占位符：null", launchUrl("custom", media) === null && launchUrl("custom", media, { template: "app://play?u=fixed" }) === null);
  check("有没有占位符", hasPlaceholder("x{url}") && hasPlaceholder("{raw}") && !hasPlaceholder("{URL}") && !hasPlaceholder(""));
  check("播放器列表：SenPlayer 排第一，自定义最后", EXTERNAL_PLAYERS[0].id === "senplayer" && EXTERNAL_PLAYERS[EXTERNAL_PLAYERS.length - 1].id === "custom");
  check("打不开的提示", launchFailedText("infuse") === "没打开 Infuse：可能没装" && launchFailedText("custom").includes("自定义"));
}

/** 拼一个 BIF：frames = [时间戳, 内容][]；multiplier 毫秒 */
function bif(frames: Array<[number, number[]]>, multiplier = 1000, mutate?: (b: Uint8Array) => void): Uint8Array {
  const indexBytes = 8 * (frames.length + 1);
  const dataStart = BIF_HEADER_BYTES + indexBytes;
  const total = dataStart + frames.reduce((n, [, body]) => n + body.length, 0);
  const b = new Uint8Array(total);
  const put = (at: number, v: number) => {
    b[at] = v & 0xff;
    b[at + 1] = (v >>> 8) & 0xff;
    b[at + 2] = (v >>> 16) & 0xff;
    b[at + 3] = (v >>> 24) & 0xff;
  };
  b.set([0x89, 0x42, 0x49, 0x46, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  put(8, 0);
  put(12, frames.length);
  put(16, multiplier);
  let offset = dataStart;
  frames.forEach(([ts, body], i) => {
    put(BIF_HEADER_BYTES + i * 8, ts);
    put(BIF_HEADER_BYTES + i * 8 + 4, offset);
    b.set(body, offset);
    offset += body.length;
  });
  put(BIF_HEADER_BYTES + frames.length * 8, 0xffffffff);
  put(BIF_HEADER_BYTES + frames.length * 8 + 4, offset);
  mutate?.(b);
  return b;
}

function parse(b: Uint8Array) {
  const header = readBifHeader(b.subarray(0, BIF_HEADER_BYTES));
  if (!header) return null;
  return readBifIndex(b.subarray(BIF_HEADER_BYTES, BIF_HEADER_BYTES + bifIndexBytes(header)), header, b.length);
}

function bifTests(): void {
  console.log("拖进度缩略图（BIF）");
  const file = bif([
    [0, [1, 2, 3]],
    [10, [4, 5]],
    [20, [6, 7, 8, 9]],
  ]);
  const header = readBifHeader(file.subarray(0, 64));
  check("读头：3 张、单位 1000 毫秒", header?.count === 3 && header.multiplierMs === 1000, header);
  const frames = parse(file);
  check("读索引：时间、位置、长度都对", frames !== null && frames.length === 3 && frames[1].time === 10 && frames[1].length === 2 && file[frames[1].offset] === 4 && frames[2].length === 4, frames);
  check("第几秒用哪一张：不晚于它的最后一张", bifFrameAt(frames ?? [], 0)?.time === 0 && bifFrameAt(frames ?? [], 9.9)?.time === 0 && bifFrameAt(frames ?? [], 10)?.time === 10 && bifFrameAt(frames ?? [], 15)?.time === 10 && bifFrameAt(frames ?? [], 9999)?.time === 20);
  check("…比第一张还早用第一张；没有图 / 时间不对是 null", bifFrameAt(frames ?? [], -5)?.time === 0 && bifFrameAt([], 5) === null && bifFrameAt(frames ?? [], Number.NaN) === null);
  const ms = parse(bif([[0, [1]], [5000, [2]]], 1));
  check("单位是 1 毫秒时：5000 = 5 秒；单位写 0 当 1000", ms?.[1].time === 5 && readBifHeader(bif([[0, [1]]], 0).subarray(0, 64))?.multiplierMs === 1000, ms);
  check("不是 BIF（魔数不对）：null", readBifHeader(bif([[0, [1]]], 1000, (b) => (b[1] = 0x41)).subarray(0, 64)) === null);
  check("版本不是 0：null", readBifHeader(bif([[0, [1]]], 1000, (b) => (b[8] = 1)).subarray(0, 64)) === null);
  check("头不够 64 字节、张数是 0：null", readBifHeader(new Uint8Array(10)) === null && readBifHeader(bif([], 1000).subarray(0, 64)) === null);
  check("索引不够长：null", readBifIndex(new Uint8Array(8), { count: 3, multiplierMs: 1000 }, 999) === null);
  // 第二张的结尾指到文件外：跳过这一张（第一张还能用）
  const broken = parse(bif([[0, [1, 2]], [10, [3, 4]]], 1000, (b) => {
    const end = b.length + 50;
    b[64 + 2 * 8 + 4] = end & 0xff;
    b[64 + 2 * 8 + 5] = (end >>> 8) & 0xff;
  }));
  check("某一张的位置指到文件外：跳过它，别的照用", broken !== null && broken.length === 1 && broken[0].time === 0, broken);
  const allBad = parse(bif([[0, [1]]], 1000, (b) => {
    b[64 + 4] = 1; // 第一张的开头指到头里
    b[64 + 5] = 0;
  }));
  check("一张能用的都没有：null", allBad === null, allBad);
  const unsorted = parse(bif([[20, [1]], [10, [2]]]));
  check("时间没按顺序：排好", unsorted?.[0].time === 10 && unsorted?.[1].time === 20, unsorted);
}

function nowPlaying(): void {
  console.log("锁屏「正在播放」");
  const ep = nowPlayingTexts({ Type: "Episode", Name: "重逢", SeriesName: "  某部剧 ", ParentIndexNumber: 1, IndexNumber: 3 });
  check("剧集：「S1E3 · 重逢」+ 剧名", ep.title === "S1E3 · 重逢" && ep.artist === "某部剧", ep);
  const movie = nowPlayingTexts({ Type: "Movie", Name: "某部电影", ProductionYear: 2024 });
  check("电影：片名 + 年份", movie.title === "某部电影" && movie.artist === "2024", movie);
  check("没名字：「正在播放」", nowPlayingTexts({ Type: "Video" }).title === "正在播放" && nowPlayingTexts({ Type: "Video" }).artist === "");
  check("按键：播放暂停、快进快退、拖进度；有下一集才加「下一首」", remoteCommands(false).join(",") === "play,pause,togglePausePlay,skipBackward,skipForward,changePlaybackPosition" && remoteCommands(true).includes("nextTrack") && !remoteCommands(false).includes("nextTrack"));
  check("锁屏快进快退：系统带了秒数用它的，没带用设置的", remoteSkipSeconds(15, 10) === 15 && remoteSkipSeconds(undefined, 10) === 10 && remoteSkipSeconds(0, 30) === 30 && remoteSkipSeconds(Number.NaN, 5) === 5 && remoteSkipSeconds("15", 10) === 10);
  check("快进快退图标：有数字的用带数字的，别的用不带数字的", skipIcon(10, true) === "goforward.10" && skipIcon(5, false) === "gobackward.5" && skipIcon(30, true) === "goforward.30" && skipIcon(7, false) === "gobackward");
}


/** 播放用的音频会话（core/playbackAudio.ts）：配好再放、谁都不用了才停用、一件一件做 */
async function audioSession(): Promise<void> {
  console.log("音频会话：页面和画中画共用一个，配好再放，谁都不用了才停用");
  const calls: string[] = [];
  let failCategory = false;
  const fake: AudioSessionLike = {
    setCategory: async (category) => {
      calls.push(`category:${category}`);
      if (failCategory) throw new Error("不让设");
    },
    setMode: async (mode) => {
      calls.push(`mode:${mode}`);
      throw new Error("设不了模式"); // 设不了模式不要紧
    },
    setActive: async (active, options) => void calls.push(`active:${active}${options ? `:${options.join(",")}` : ""}`),
  };
  const audio = new PlaybackAudio(() => fake);
  const a = audio.claim();
  await a.ready;
  check("第一个用的：设类别、模式（设不了也行）、激活", calls.join("|") === "category:playback|mode:moviePlayback|active:true", calls);
  const b = audio.claim();
  await b.ready;
  check("…第二个（画中画里还留着上一个）：已经配好了，不再设", calls.length === 3 && audio.claims === 2, calls);
  await a.close(async () => void calls.push("dispose:a"));
  check("一个用完：先释放它的控制器；还有人用，不停用", calls.slice(3).join("|") === "dispose:a" && audio.claims === 1, calls.slice(3));
  await b.close(async () => void calls.push("dispose:b"));
  check("最后一个用完：先释放控制器，再停用（让被打断的音乐接着放）", calls.slice(4).join("|") === "dispose:b|active:false:notifyOthersOnDeactivation" && audio.claims === 0, calls.slice(4));
  await b.close(async () => void calls.push("dispose:again"));
  check("…再还一次：不理", calls.length === 6 && audio.claims === 0, calls);

  calls.length = 0;
  const quick = audio.claim();
  await quick.close(async () => void calls.push("dispose:quick"));
  await quick.ready;
  check("刚拿就还（页面一打开就关了）：不激活也不停用，只释放控制器", calls.join("|") === "dispose:quick", calls);

  calls.length = 0;
  failCategory = true;
  const broken = audio.claim();
  await broken.ready;
  check("配不上：照样算配好了（不拦着放），也没激活", calls.join("|") === "category:playback", calls);
  await broken.close(async () => undefined);
  check("…还的时候不去停用（本来就没激活）", !calls.some((c) => c.startsWith("active:false")), calls);
  await broken.close(async () => Promise.reject(new Error("已经释放过了")));
  check("…释放控制器出错也不抛", true);
}

/** 调试日志（core/log.ts）：只写方法、域名、请求头的名字 */
function logs(): void {
  console.log("调试日志：只写方法、域名和请求头的名字");
  const lines: string[] = [];
  setLogSink((line) => void lines.push(line));
  logRequest("请求", "GET", "https://user:pass@emby.example.test:8920/emby/Items?api_key=secret-token&x=1", { "X-Emby-Token": "secret-token", "User-Agent": "SenPlayer/6.3.0" });
  logResponse("请求", 200);
  logResponse("直链", 302, "跳到 cdn.example.test");
  logFailure("检查", "HEAD", "https://cdn.example.test/v.mkv?sign=secret-sign");
  logRequest("播放器", "OPEN", "", undefined);
  setLogSink(() => undefined);
  check("请求：方法 + 域名 + 请求头的名字，带「[Emby]」前缀", lines[0] === "[Emby] 请求 GET emby.example.test:8920 · 请求头 X-Emby-Token, User-Agent", lines[0]);
  check("…令牌、签名、账号、路径都不写", !lines.join("\n").includes("secret") && !lines.join("\n").includes("pass") && !lines.join("\n").includes("/emby/Items"), lines);
  check("返回：状态码和补一句", lines[1] === "[Emby] 请求 返回 200" && lines[2] === "[Emby] 直链 返回 302 跳到 cdn.example.test", lines.slice(1, 3));
  check("失败：只写哪个请求失败了", lines[3] === "[Emby] 检查 HEAD cdn.example.test 失败", lines[3]);
  check("没地址、没请求头：照写", lines[4] === "[Emby] 播放器 OPEN 本机文件或媒体地址 · 请求头 （无）", lines[4]);
  setLogSink(() => {
    throw new Error("写不了");
  });
  let threw = false;
  try {
    logLine("x");
  } catch {
    threw = true;
  }
  setLogSink(() => undefined);
  check("写日志出错：不影响播放（不抛）", !threw);
}

async function main(): Promise<void> {
  chapters();
  sleep();
  external();
  bifTests();
  nowPlaying();
  await audioSession();
  logs();
  console.log(`\n${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
