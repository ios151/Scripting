// 离线自测：缓冲（core/rebuffer.ts）——交给播放器的缓冲设置（open 的 buffering，2026-11-28 新包）、卡了几次怎么数、给人看的几句话。
//   npx -y -p tsx tsx _selftest/emby-rebuffer.test.ts
// 不验证：播放器真的按 preferredForwardBufferDuration 攒够再放、fastStart 真的起播快、暂停时真的接着读——那些要真机
// （播放信息里的「卡顿」「缓冲」两行、起播用时）。

import { REBUFFER_SECONDS, STARVED_SECONDS, StallCounter, aheadOf, aheadText, bufferCaption, bufferText, bufferingOf, leadText, stallText, type BufferSnapshot } from "../Emby/core/rebuffer";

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

/** 片长 2 小时，放到 position、缓冲到 position + ahead */
function at(position: number, ahead: number): BufferSnapshot {
  return { position, bufferedUntil: position + ahead, duration: 7200 };
}

function buffering(): void {
  console.log("交给播放器的缓冲（open 的 buffering）");
  check("三项都照默认：不传这一项", bufferingOf({}) === undefined && bufferingOf({ maxBuffer: 0, rebuffer: false, quickStart: false }) === undefined);
  check("预读时长：maxBufferDuration", JSON.stringify(bufferingOf({ maxBuffer: 60 })) === JSON.stringify({ maxBufferDuration: 60 }));
  check("…0、负数、不是数：不传", bufferingOf({ maxBuffer: -5 }) === undefined && bufferingOf({ maxBuffer: NaN }) === undefined && bufferingOf({ maxBuffer: Infinity }) === undefined);
  check(`卡顿时预缓冲：开播、断供后攒够 ${REBUFFER_SECONDS} 秒（preferredForwardBufferDuration）`, REBUFFER_SECONDS === 10 && JSON.stringify(bufferingOf({ rebuffer: true })) === JSON.stringify({ preferredForwardBufferDuration: 10 }));
  check("…预读时长设得比它还小（10 秒那档以下）：不超过上水位（文档：首选不能大于上水位）", bufferingOf({ rebuffer: true, maxBuffer: 6 })?.preferredForwardBufferDuration === 6 && bufferingOf({ rebuffer: true, maxBuffer: 10 })?.preferredForwardBufferDuration === 10 && bufferingOf({ rebuffer: true, maxBuffer: 30 })?.preferredForwardBufferDuration === 10);
  check("起播更快：fastStart", JSON.stringify(bufferingOf({ quickStart: true })) === JSON.stringify({ fastStart: true }));
  check("…三项一起", JSON.stringify(bufferingOf({ maxBuffer: 30, rebuffer: true, quickStart: true })) === JSON.stringify({ maxBufferDuration: 30, preferredForwardBufferDuration: 10, fastStart: true }));
}

function stalls(): void {
  console.log("卡了几次（放着放着掉进缓冲、缓冲见底才算）");
  let now = 1000;
  const c = new StallCounter(() => now);
  check("还没卡过", c.stats.count === 0 && c.stats.ms === 0);
  c.onState("playing", at(10, 30));
  c.onProgress(at(40, 0.4));
  now += 1000;
  check("放着放着缓冲见底、掉进缓冲：算一次，统计变了", c.onState("buffering", at(40, 0.4)) === true && c.stats.count === 1, c.stats);
  now += 3200;
  check("…又进缓冲（还在卡）：不重复算", c.onState("buffering", at(40, 0.5)) === false && c.stats.count === 1);
  check("…放起来：这次卡了多久记上", c.onState("playing", at(40, 3)) === true && c.stats.ms === 3200, c.stats);
  c.onProgress(at(60, 5));
  check("缓冲还有却进了缓冲（不是网速的事）：不算", c.onState("buffering", at(60, 5)) === false && c.stats.count === 1);
  c.onState("playing", at(60, 5));
  check(`领先刚好 ${STARVED_SECONDS} 秒：不算见底`, c.onState("buffering", at(61, STARVED_SECONDS)) === false && c.stats.count === 1);
  c.onState("playing", at(61, 1));
  c.onState("seeking", at(100, 0));
  check("跳转之后的缓冲：不算", c.onState("buffering", at(100, 0)) === false && c.stats.count === 1);
  c.onState("paused", at(100, 0));
  check("暂停之后的缓冲：不算", c.onState("buffering", at(100, 0)) === false && c.stats.count === 1);
  c.onState("playing", at(7199, 0.1));
  check("快放完（离片尾不到 2 秒）：不算", c.onState("buffering", at(7199, 0.1)) === false && c.stats.count === 1);
  const blind = new StallCounter(() => now);
  blind.onState("playing", { position: 10 });
  check("不知道缓冲位置：不算", blind.onState("buffering", { position: 10 }) === false && blind.stats.count === 0);
  const fromProgress = new StallCounter(() => now);
  fromProgress.onState("playing", at(10, 20));
  fromProgress.onProgress(at(30, 0.2));
  check("状态事件没带缓冲位置：用最近一次进度的", fromProgress.onState("buffering", { position: 30 }) === true && fromProgress.stats.count === 1);
  now += 500;
  fromProgress.onState("paused", { position: 30 });
  check("…卡着的时候被暂停：这次也算完", fromProgress.stats.ms === 500, fromProgress.stats);
  fromProgress.reset();
  check("重新打开：从头算", fromProgress.stats.count === 0 && fromProgress.stats.ms === 0);
  fromProgress.onState("buffering", at(0, 0));
  check("…刚打开（之前没在放）的缓冲：不算", fromProgress.stats.count === 0);
}

function words(): void {
  console.log("给人看的");
  check("领先几秒：快照里算", aheadOf(at(100, 12.5)) === 12.5 && aheadOf({ position: 100, bufferedUntil: 90 }) === 0);
  check("…不知道：null", aheadOf({ position: 100 }) === null && aheadOf({ bufferedUntil: 10 }) === null && aheadOf({ position: 1, bufferedUntil: 0 }) === null && aheadOf({ position: NaN, bufferedUntil: 3 }) === null);
  check("卡住提示：10 秒以下带一位小数", bufferText(3.24) === "已缓冲 3.2 秒" && bufferText(0) === "已缓冲 0.0 秒" && bufferText(12.9) === "已缓冲 12 秒", bufferText(3.24));
  check("…不知道是空串", bufferText(null) === "" && bufferText(NaN) === "");
  check("播放信息「缓冲」：领先几秒", aheadText(12.5) === "领先 12 秒" && aheadText(2.04) === "领先 2.0 秒" && aheadText(null) === "");
  check("时长：一分钟以下照秒写（10 秒以下一位小数）", leadText(3.24) === "3.2 秒" && leadText(59.9) === "59 秒" && leadText(0) === "0.0 秒", leadText(59.9));
  check("…一分钟以上「2 分 5 秒」、整分「2 分钟」", leadText(60) === "1 分钟" && leadText(125.7) === "2 分 5 秒" && leadText(120) === "2 分钟" && leadText(3601) === "60 分 1 秒", [leadText(60), leadText(125.7), leadText(120)]);
  check("…卡住提示、播放信息都照这个写", bufferText(125) === "已缓冲 2 分 5 秒" && aheadText(90) === "领先 1 分 30 秒", [bufferText(125), aheadText(90)]);
  check("进度条小字：在线放写领先多少", bufferCaption(at(100, 28.4), null) === "已缓冲 28 秒" && bufferCaption(at(100, 3.24), null) === "已缓冲 3.2 秒" && bufferCaption(at(100, 150), null) === "已缓冲 2 分 30 秒", bufferCaption(at(100, 28.4), null));
  check("…缓冲比播放位置还落后：写 0", bufferCaption({ position: 100, bufferedUntil: 90, duration: 7200 }, null) === "已缓冲 0.0 秒");
  check("…读到片尾（差不到 2 秒）：「已缓冲到片尾」", bufferCaption(at(7000, 199), null) === "已缓冲到片尾" && bufferCaption({ position: 7000, bufferedUntil: 7198, duration: 7200 }, null) === "已缓冲到片尾" && bufferCaption({ position: 7000, bufferedUntil: 7197, duration: 7200 }, null) === "已缓冲 3 分 17 秒");
  check("…时长不知道（没有 / 0）：只写领先多少", bufferCaption({ position: 10, bufferedUntil: 40, duration: null }, null) === "已缓冲 30 秒" && bufferCaption({ position: 10, bufferedUntil: 40 }, null) === "已缓冲 30 秒" && bufferCaption({ position: 10, bufferedUntil: 40, duration: 0 }, null) === "已缓冲 30 秒");
  check("…播放器没报 / 正在跳转：不写", bufferCaption({ position: 10 }, null) === "" && bufferCaption({ position: 10, bufferedUntil: 0, duration: 7200 }, null) === "" && bufferCaption({ ...at(100, 20), state: "seeking" }, null) === "" && bufferCaption({ ...at(100, 20), state: "playing" }, null) === "已缓冲 20 秒");
  check("…本机缓存：「本机缓存」（跳转时也写）；本机文件不写", bufferCaption(at(100, 3), "cache") === "本机缓存" && bufferCaption({ state: "seeking" }, "cache") === "本机缓存" && bufferCaption(at(100, 3), "file") === "" && bufferCaption({ state: "seeking" }, null) === "");
  check("「卡顿」：没卡过不写；「3 次 · 共 25 秒」", stallText({ count: 0, ms: 0 }) === "" && stallText({ count: 3, ms: 25_400 }) === "3 次 · 共 25 秒", stallText({ count: 3, ms: 25_400 }));
}

buffering();
stalls();
words();
console.log(`\n${passed} 项通过，${failed} 项失败`);
if (failed > 0) process.exit(1);
