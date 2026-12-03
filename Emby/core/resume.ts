// 续播、看过多少、下一集、剧集编号这些跟「看到哪了」有关的纯逻辑。离线自测见 _selftest/emby-core.test.ts。

import { ticksToSeconds } from "./ticks";
import type { BaseItem } from "./types";

/** 离片头不到这么久不算「看过」，从头放 */
export const RESUME_MIN_SECONDS = 10;
/** 离片尾不到这么久也从头放（服务器那边看到 90% 以后会直接标成已看） */
export const RESUME_TAIL_SECONDS = 15;

/** 续播位置（秒）：服务器记的 PlaybackPositionTicks；太靠前 / 太靠后 / 没有都返回 0（从头放） */
export function resumeSeconds(item: Pick<BaseItem, "UserData" | "RunTimeTicks"> | null | undefined): number {
  const position = ticksToSeconds(item?.UserData?.PlaybackPositionTicks);
  if (position < RESUME_MIN_SECONDS) return 0;
  const runtime = ticksToSeconds(item?.RunTimeTicks);
  if (runtime > 0 && position > runtime - RESUME_TAIL_SECONDS) return 0;
  return position;
}

/** 看了多少（0–1），给卡片底下那条进度用；看完了 / 没看过返回 0 */
export function playedFraction(item: Pick<BaseItem, "UserData" | "RunTimeTicks"> | null | undefined): number {
  const pct = item?.UserData?.PlayedPercentage;
  if (typeof pct === "number" && isFinite(pct) && pct > 0 && pct < 100) return pct / 100;
  const position = ticksToSeconds(item?.UserData?.PlaybackPositionTicks);
  const runtime = ticksToSeconds(item?.RunTimeTicks);
  return runtime > 0 && position > 0 ? Math.min(1, position / runtime) : 0;
}

/** 剧集编号：「S1E3」；多集合一的「S1E3-4」；特别篇（第 0 季）写「特别篇 3」；读不到返回空串 */
export function episodeCode(item: Pick<BaseItem, "ParentIndexNumber" | "IndexNumber" | "IndexNumberEnd">): string {
  const e = item.IndexNumber;
  if (typeof e !== "number") return "";
  const end = typeof item.IndexNumberEnd === "number" && item.IndexNumberEnd > e ? `-${item.IndexNumberEnd}` : "";
  const s = item.ParentIndexNumber;
  if (s === 0) return `特别篇 ${e}${end}`;
  return typeof s === "number" ? `S${s}E${e}${end}` : `第${e}${end}集`;
}

/** 剧集给人看的标题：「S1E3 · 标题」；电影就是片名 */
export function displayTitle(item: Pick<BaseItem, "Type" | "Name" | "ParentIndexNumber" | "IndexNumber" | "IndexNumberEnd">): string {
  const name = (item.Name ?? "").trim();
  if (item.Type !== "Episode") return name;
  const code = episodeCode(item);
  return code ? (name ? `${code} · ${name}` : code) : name;
}

/** 在按顺序排好的整部剧的剧集里，当前这一集的下一集；没有返回 null */
export function nextEpisodeOf(episodes: readonly BaseItem[], currentId: string): BaseItem | null {
  const i = episodes.findIndex((e) => e.Id === currentId);
  if (i < 0) return null;
  return episodes[i + 1] ?? null;
}

/** 片源的总时长（秒）：优先片源自己的（官方 wiki：各版本时长可能不同），再用条目的 */
export function runtimeSeconds(sourceTicks: number | undefined, itemTicks: number | undefined): number {
  return ticksToSeconds(sourceTicks) || ticksToSeconds(itemTicks);
}
