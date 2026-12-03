// 章节和片头片尾（2026-11-19 第 4 项「播放器」）。
//
// Emby 4.10.2：章节在条目上（BaseItemDto.Chapters，单个条目的接口默认带）和片源上（MediaSourceInfo.Chapters，各版本可能不同）都有。
// ChapterInfo.MarkerType 分普通章节（Chapter）和片头片尾标记（IntroStart / IntroEnd / CreditsStart：服务器开了片头 / 片尾检测才有）。
// 章节图：/Items/{Id}/Images/Chapter/{序号}，有 ImageTag 才有图，序号是它在 Chapters 里的位置（ChapterIndex 有就用它）。
// 直接放的链接 / 文件没有服务器，章节用播放器从文件里读出来的（mediaInfo.chapters：index / start / end / title），没有片头片尾。
//
//   - 片头：片头期间（离片头结束还有 1 秒以上）给「跳过片头」；设置里开了自动跳过，就在放进片头时跳一次（一次打开只跳一次）
//   - 片尾：剧集放到片尾，给「下一集」（开着自动下一集就倒数）；用户点了「看片尾」这一集不再给
// 纯逻辑，离线自测见 _selftest/emby-player.test.ts。

import { formatClock, ticksToSeconds } from "./ticks";
import type { ChapterInfo } from "./types";

export interface Chapter {
  /** 章节图的序号（Emby）；播放器读出来的是它自己的序号 */
  index: number;
  /** 从第几秒开始 */
  start: number;
  name: string;
  /** Emby 的章节图标签：有才有图 */
  imageTag?: string;
}

export interface Markers {
  /** 片头 [start, end)（秒）；没有是 null */
  intro: { start: number; end: number } | null;
  /** 片尾从第几秒开始；没有是 null */
  credits: number | null;
}

export const NO_MARKERS: Markers = { intro: null, credits: null };

/** 片头至少要这么长（秒）才算：太短的多半是标错了，跳了也没意义 */
const MIN_INTRO_SECONDS = 3;
/** 离片头结束不到这么多秒就不给「跳过片头」了 */
const INTRO_TAIL_SECONDS = 1;
/** 进度条上的章节点：最多这么多个、相邻至少隔这么远（比例），开头这么近的不画 */
const MAX_TICKS = 60;
const MIN_TICK_GAP = 0.005;
const MIN_TICK_START = 0.01;

/** 章节名：服务器没给名字，或者给的是「Chapter 3」「Chapter 03」这种，写成「第 3 章」 */
export function chapterName(name: string | undefined, ordinal: number): string {
  const text = (name ?? "").trim();
  const m = /^chapter\s*(\d+)$/i.exec(text);
  if (m) return `第 ${Number(m[1])} 章`;
  return text || `第 ${ordinal} 章`;
}

/** Emby 的章节：分出普通章节（按开始时间排好、同一时刻的只留一个）和片头片尾标记 */
export function embyChapters(list: readonly ChapterInfo[] | undefined): { chapters: Chapter[]; markers: Markers } {
  const chapters: Chapter[] = [];
  let introStart: number | null = null;
  let introEnd: number | null = null;
  let credits: number | null = null;
  (list ?? []).forEach((c, i) => {
    const start = ticksToSeconds(c.StartPositionTicks);
    const type = c.MarkerType ?? "Chapter";
    if (type === "IntroStart") introStart = start;
    else if (type === "IntroEnd") introEnd = start;
    else if (type === "CreditsStart") credits = start > 0 ? start : null;
    else if (type === "Chapter") chapters.push({ index: typeof c.ChapterIndex === "number" ? c.ChapterIndex : i, start, name: c.Name ?? "", ...(c.ImageTag ? { imageTag: c.ImageTag } : {}) });
  });
  return { chapters: tidy(chapters), markers: { intro: introOf(introStart, introEnd), credits } };
}

function introOf(start: number | null, end: number | null): Markers["intro"] {
  if (start === null || end === null || !(end - start >= MIN_INTRO_SECONDS)) return null;
  return { start, end };
}

/** 播放器从文件里读出来的章节（直接放的链接 / 文件） */
export function playerChapters(list: readonly { index: number; start: number; title: string }[] | undefined): Chapter[] {
  return tidy((list ?? []).filter((c) => typeof c.start === "number" && isFinite(c.start) && c.start >= 0).map((c) => ({ index: c.index, start: c.start, name: c.title ?? "" })));
}

/** 按开始时间排好、同一时刻的只留第一个、名字补齐 */
function tidy(list: Chapter[]): Chapter[] {
  const sorted = [...list].sort((a, b) => a.start - b.start);
  const out: Chapter[] = [];
  for (const c of sorted) {
    if (out.length > 0 && Math.abs(out[out.length - 1].start - c.start) < 0.5) continue;
    out.push({ ...c, name: chapterName(c.name, out.length + 1) });
  }
  return out;
}

/** 现在在哪一章（chapters 里的下标）；第一章开始之前是 -1 */
export function chapterAt(chapters: readonly Chapter[], position: number): number {
  let found = -1;
  for (let i = 0; i < chapters.length; i++) {
    if (chapters[i].start <= position + 0.25) found = i;
    else break;
  }
  return found;
}

/** 章节列表里一行右边的时间：「12:34」 */
export function chapterTime(chapter: Chapter): string {
  return formatClock(chapter.start);
}

/** 进度条上的章节点（比例 0–1）：开头那个不画、太挤的合掉，最多 60 个 */
export function chapterTicks(chapters: readonly Chapter[], duration: number): number[] {
  if (!(duration > 0)) return [];
  const ticks: number[] = [];
  for (const c of chapters) {
    const f = c.start / duration;
    if (f < MIN_TICK_START || f >= 1) continue;
    if (ticks.length > 0 && f - ticks[ticks.length - 1] < MIN_TICK_GAP) continue;
    ticks.push(f);
    if (ticks.length >= MAX_TICKS) break;
  }
  return ticks;
}

/** 这会儿该不该给「跳过片头」：在片头里，离片头结束还有 1 秒以上 */
export function inIntro(markers: Markers, position: number): boolean {
  const intro = markers.intro;
  return intro !== null && position >= intro.start && position < intro.end - INTRO_TAIL_SECONDS;
}

/** 到片尾了（片尾开始之后、还没放完）；duration 不知道（0）时只看片尾开始 */
export function inCredits(markers: Markers, position: number, duration: number): boolean {
  const c = markers.credits;
  if (c === null || position < c) return false;
  return !(duration > 0) || position < duration - 1;
}

/**
 * 自动跳过片头：一次打开只跳一次（跳过之后用户拖回片头里看，不再跳）。
 * 放着的时候、放进片头了才跳；返回要跳到哪（秒），不用跳是 null
 */
export class IntroSkipper {
  private done = false;

  /** 换了一集 / 重新打开：又能跳一次 */
  reset(): void {
    this.done = false;
  }

  /** 用户自己点了「跳过片头」：这次打开不再自动跳 */
  skipped(): void {
    this.done = true;
  }

  check(markers: Markers, position: number, playing: boolean, auto: boolean): number | null {
    if (this.done || !auto || !playing || !inIntro(markers, position)) return null;
    this.done = true;
    return (markers.intro as { end: number }).end;
  }
}
