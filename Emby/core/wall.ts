// 海报墙（2026-11-18 用户清单第 2 项「媒体库和海报墙」）：一个媒体库里怎么排、怎么筛、怎么显示，按媒体库记住。
// 参数名、取值照 Emby 4.10.2 OpenAPI 核过：/Users/{UserId}/Items 的 SortBy（DateCreated / SortName / PremiereDate /
// CommunityRating / CriticRating / Runtime / DatePlayed / Random）、Filters（IsUnplayed / IsPlayed / IsFavorite / IsResumable）、
// Genres（竖线分隔）、ExtendedVideoTypes（None / Hdr10 / Hdr10Plus / HyperLogGamma / DolbyVision）、NameStartsWithOrGreater；
// /Genres 列这个库的类型，/Items/Prefixes 列库里实际出现的首字母。
// 纯逻辑，离线自测见 _selftest/emby-wall.test.ts。

import type { ItemsQuery } from "./client";
import { LIST_FIELDS } from "./client";
import { spatialFormatOf, streamsOf, videoFactsOf } from "./dolby";
import type { KeyValueStore } from "./store";
import type { BaseItem } from "./types";

export type WallSortKey = "added" | "name" | "premiere" | "rating" | "critic" | "runtime" | "played" | "random";
export type WallStatus = "all" | "unplayed" | "played" | "favorite" | "resumable";
export type WallQuality = "any" | "dolbyVision" | "hdr";
export type WallView = "poster" | "thumb" | "list";
export type WallSize = "small" | "medium" | "large";

export const WALL_SORTS: { key: WallSortKey; label: string; sortBy: string; order: "Ascending" | "Descending" }[] = [
  { key: "added", label: "加入时间", sortBy: "DateCreated,SortName", order: "Descending" },
  { key: "name", label: "名称", sortBy: "SortName", order: "Ascending" },
  { key: "premiere", label: "上映日期", sortBy: "PremiereDate,ProductionYear,SortName", order: "Descending" },
  { key: "rating", label: "评分", sortBy: "CommunityRating,SortName", order: "Descending" },
  { key: "critic", label: "影评人评分", sortBy: "CriticRating,SortName", order: "Descending" },
  { key: "runtime", label: "时长", sortBy: "Runtime,SortName", order: "Descending" },
  { key: "played", label: "最近播放", sortBy: "DatePlayed,SortName", order: "Descending" },
  { key: "random", label: "随机", sortBy: "Random", order: "Ascending" },
];

export const WALL_STATUSES: { key: WallStatus; label: string; filter: string }[] = [
  { key: "all", label: "全部", filter: "" },
  { key: "unplayed", label: "没看过", filter: "IsUnplayed" },
  { key: "played", label: "看过", filter: "IsPlayed" },
  { key: "favorite", label: "收藏", filter: "IsFavorite" },
  { key: "resumable", label: "看到一半", filter: "IsResumable" },
];

export const WALL_QUALITIES: { key: WallQuality; label: string; types: string }[] = [
  { key: "any", label: "不限", types: "" },
  { key: "dolbyVision", label: "杜比视界", types: "DolbyVision" },
  { key: "hdr", label: "HDR（含杜比视界）", types: "Hdr10,Hdr10Plus,HyperLogGamma,DolbyVision" },
];

export const WALL_VIEWS: { key: WallView; label: string; icon: string }[] = [
  { key: "poster", label: "海报", icon: "square.grid.3x3" },
  { key: "thumb", label: "横图", icon: "rectangle.grid.2x2" },
  { key: "list", label: "列表", icon: "list.bullet" },
];

export const WALL_SIZES: { key: WallSize; label: string }[] = [
  { key: "small", label: "小" },
  { key: "medium", label: "中" },
  { key: "large", label: "大" },
];

export interface WallPrefs {
  sort: WallSortKey;
  /** 反过来排（相对这种排序本来的方向） */
  reverse: boolean;
  status: WallStatus;
  quality: WallQuality;
  /** 只看这个类型；空串 = 不限 */
  genre: string;
  view: WallView;
  size: WallSize;
  /** 海报下面写片名、年份 */
  showTitles: boolean;
  /** 海报上标 4K、杜比视界、HDR、全景声（要服务器多给每部片的轨道信息） */
  qualityBadges: boolean;
}

export const DEFAULT_WALL: WallPrefs = { sort: "added", reverse: false, status: "all", quality: "any", genre: "", view: "poster", size: "medium", showTitles: true, qualityBadges: true };

/** 读回来的值收成合法的；isLibrary：媒体库默认按加入时间，合集 / 文件夹默认按名称 */
export function sanitizeWall(raw: unknown, isLibrary = true): WallPrefs {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const pick = <K extends string>(value: unknown, options: { key: K }[], fallback: K): K => (options.some((o) => o.key === value) ? (value as K) : fallback);
  return {
    sort: pick(r.sort, WALL_SORTS, isLibrary ? DEFAULT_WALL.sort : "name"),
    reverse: r.reverse === true,
    status: pick(r.status, WALL_STATUSES, DEFAULT_WALL.status),
    quality: pick(r.quality, WALL_QUALITIES, DEFAULT_WALL.quality),
    genre: typeof r.genre === "string" ? r.genre : "",
    view: pick(r.view, WALL_VIEWS, DEFAULT_WALL.view),
    size: pick(r.size, WALL_SIZES, DEFAULT_WALL.size),
    showTitles: typeof r.showTitles === "boolean" ? r.showTitles : DEFAULT_WALL.showTitles,
    qualityBadges: typeof r.qualityBadges === "boolean" ? r.qualityBadges : DEFAULT_WALL.qualityBadges,
  };
}

/** 随机排序一次取这么多：Emby 每次请求各自打乱，翻页会重复、漏掉一大截（300 部翻到底平均只见到不到 200 部），所以随机只取一批，想看别的就换一批 */
export const RANDOM_BATCH = 120;

/** 第 page 页（从 1 起）从哪取、取多少；last：这一页之后不再往下翻（随机只有一批） */
export function wallPage(prefs: Pick<WallPrefs, "sort">, page: number, size: number): { startIndex: number; limit: number; last: boolean } {
  if (prefs.sort === "random") return { startIndex: 0, limit: RANDOM_BATCH, last: true };
  return { startIndex: (page - 1) * size, limit: size, last: false };
}

/** 这次查询的排序方向：随机没有方向 */
export function sortOrderOf(prefs: Pick<WallPrefs, "sort" | "reverse">): "Ascending" | "Descending" {
  const s = WALL_SORTS.find((x) => x.key === prefs.sort) ?? WALL_SORTS[0];
  if (s.key === "random" || !prefs.reverse) return s.order;
  return s.order === "Ascending" ? "Descending" : "Ascending";
}

/** 列表接口的查询：媒体库里列什么（base）+ 排序筛选 + 第几页；prefix：按首字母跳（名称排序时） */
export function wallQuery(prefs: WallPrefs, base: { parentId: string; includeItemTypes?: string; recursive: boolean }, page: { startIndex: number; limit: number }, prefix = ""): ItemsQuery {
  const sort = WALL_SORTS.find((x) => x.key === prefs.sort) ?? WALL_SORTS[0];
  const status = WALL_STATUSES.find((x) => x.key === prefs.status)?.filter ?? "";
  const quality = WALL_QUALITIES.find((x) => x.key === prefs.quality)?.types ?? "";
  return {
    parentId: base.parentId,
    includeItemTypes: base.includeItemTypes,
    recursive: base.recursive,
    sortBy: sort.sortBy,
    sortOrder: sortOrderOf(prefs),
    startIndex: page.startIndex,
    limit: page.limit,
    ...(status ? { filters: status } : {}),
    ...(prefs.genre ? { genres: prefs.genre } : {}),
    ...(quality ? { extendedVideoTypes: quality } : {}),
    ...(prefix && prefs.sort === "name" ? { nameStartsWithOrGreater: prefix } : {}),
    fields: prefs.qualityBadges ? `${LIST_FIELDS},MediaStreams` : LIST_FIELDS,
  };
}

/** 筛选的摘要（标题下面那一行）：「没看过 · 科幻 · 杜比视界」；什么都没筛是空串 */
export function filterSummary(prefs: WallPrefs): string {
  const parts: string[] = [];
  if (prefs.status !== "all") parts.push(WALL_STATUSES.find((x) => x.key === prefs.status)?.label ?? "");
  if (prefs.genre) parts.push(prefs.genre);
  if (prefs.quality !== "any") parts.push(prefs.quality === "dolbyVision" ? "杜比视界" : "HDR");
  return parts.filter(Boolean).join(" · ");
}

/** 卡片多宽、几列：按视图和大小定一张卡大概多宽，再按屏幕放几列（海报至少 2 列，横图、列表至少 1 列） */
export function wallLayout(view: WallView, size: WallSize, width: number, side = 16, gap = 10): { columns: number; cardWidth: number } {
  const target: Record<WallView, Record<WallSize, number>> = {
    poster: { small: 92, medium: 118, large: 160 },
    thumb: { small: 160, medium: 220, large: 320 },
    list: { small: 9999, medium: 9999, large: 9999 },
  };
  const usable = Math.max(0, width - side * 2);
  const min = view === "poster" ? 2 : 1;
  const columns = Math.max(min, Math.floor((usable + gap) / (target[view][size] + gap)));
  return { columns, cardWidth: Math.floor((usable - gap * (columns - 1)) / columns) };
}

/** 海报上的角标：4K、DV / HDR10+ / HDR / HLG、Atmos / DTS:X（要服务器给了轨道信息才有；剧没有轨道） */
export function qualityBadges(item: BaseItem): string[] {
  const badges: string[] = [];
  const streams = item.MediaStreams ?? [];
  const video = videoFactsOf(streamsOf({ MediaStreams: streams }, "Video")[0]);
  const width = video?.width || item.Width || 0;
  const height = video?.height || item.Height || 0;
  if (width >= 3800 || height >= 2100) badges.push("4K");
  if (video?.dv) badges.push("DV");
  else if (video?.hdr === "hdr10plus") badges.push("HDR10+");
  else if (video?.hdr === "hdr10") badges.push("HDR");
  else if (video?.hdr === "hlg") badges.push("HLG");
  const spatial = streamsOf({ MediaStreams: streams }, "Audio")
    .map((a) => spatialFormatOf(a))
    .find((f) => f !== null);
  if (spatial === "dtsX") badges.push("DTS:X");
  else if (spatial) badges.push("Atmos");
  return badges;
}

/**
 * 首字母跳转那一栏：服务器给的（/Items/Prefixes 的 Name），只留单个的字母、数字和「#」，去重、排好（「#」的编码最小，自然在最前）。
 * 中文片名为主的库会给出几百个汉字，菜单放不下，也没法按笔画跳，不列
 */
export function prefixLetters(raw: readonly { Name?: string }[] | null | undefined): string[] {
  const seen = new Set<string>();
  for (const p of raw ?? []) {
    const name = (p?.Name ?? "").trim();
    if (/^[a-z0-9#]$/i.test(name)) seen.add(name);
  }
  return [...seen].sort();
}

const KEY_PREFIX = "emby.wall.";

/** 每个媒体库 / 合集各自记住（键带上它的 Id） */
export class WallStore {
  constructor(private readonly store: KeyValueStore) {}

  get(parentId: string, isLibrary: boolean): WallPrefs {
    return sanitizeWall(this.store.get(KEY_PREFIX + parentId), isLibrary);
  }

  set(parentId: string, prefs: WallPrefs): void {
    this.store.set(KEY_PREFIX + parentId, prefs);
  }
}
