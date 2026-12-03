// 剧集按「第几集到第几集」分段：详情页剧集上方的区间标签（1–20、21–40 …），点一段只列这一段（横着滑）。
// 2026-11-18 用户反馈：剧集竖着一长条不好看，要「多少集到多少集」。
// 集号用服务器给的 IndexNumber（双集用 IndexNumberEnd），没有集号就按在列表里的位置。
// 纯逻辑，离线自测见 _selftest/emby-ui.test.ts。

import type { BaseItem } from "./types";

/** 每段多少集 */
export const RANGE_SIZE = 20;

export interface EpisodeRange {
  /** 第几段（从 0 起） */
  key: number;
  /** 「1–20」 */
  label: string;
  /** 在列表里的起止（含 start、不含 end） */
  start: number;
  end: number;
}

function firstNumber(ep: BaseItem, position: number): number {
  return typeof ep.IndexNumber === "number" ? ep.IndexNumber : position + 1;
}

function lastNumber(ep: BaseItem, position: number): number {
  return typeof ep.IndexNumberEnd === "number" ? ep.IndexNumberEnd : firstNumber(ep, position);
}

/** 分段；一段装得下（不超过 size 集）就不分，返回空数组 */
export function episodeRanges(episodes: readonly BaseItem[], size = RANGE_SIZE): EpisodeRange[] {
  if (size <= 0 || episodes.length <= size) return [];
  const ranges: EpisodeRange[] = [];
  for (let start = 0; start < episodes.length; start += size) {
    const end = Math.min(episodes.length, start + size);
    const from = firstNumber(episodes[start], start);
    const to = lastNumber(episodes[end - 1], end - 1);
    ranges.push({ key: ranges.length, label: from === to ? String(from) : `${from}–${to}`, start, end });
  }
  return ranges;
}

/** 默认选哪一段：含这一集（续看 / 正在放的）的那段；找不到就第一段 */
export function rangeContaining(ranges: readonly EpisodeRange[], episodes: readonly BaseItem[], id: string | undefined): number {
  const at = id ? episodes.findIndex((e) => e.Id === id) : -1;
  if (at < 0) return 0;
  return ranges.find((r) => at >= r.start && at < r.end)?.key ?? 0;
}

/** 一集的短名字：「第 3 集」「第 3–4 集」；没有集号就用片名 */
export function episodeLabel(ep: BaseItem): string {
  if (typeof ep.IndexNumber !== "number") return ep.Name ?? "";
  const end = typeof ep.IndexNumberEnd === "number" && ep.IndexNumberEnd > ep.IndexNumber ? `–${ep.IndexNumberEnd}` : "";
  return `第 ${ep.IndexNumber}${end} 集`;
}
