// 首页有哪些栏、什么顺序、哪些藏起来（「自定义首页」页面改，存 Storage）。2026-11-18 用户要的第 1 项「首页和自定义首页」。
// 栏：大图推荐（轮播）、继续观看、下一集、我的媒体库、每个媒体库的最新、收藏、随便看看。
// 「最新」按媒体库一栏一栏；服务器上新加的媒体库自动接在后面（显示），已经没有的媒体库自动去掉。
// 纯逻辑，离线自测见 _selftest/emby-home.test.ts。

import { cardSubtitle } from "./library";
import { episodeCode } from "./resume";
import type { KeyValueStore } from "./store";
import { formatRemaining } from "./ticks";
import type { BaseItem } from "./types";

/** 弧形轮播放几部（首页最上面那一排） */
export const ARC_COUNT = 5;

/** 弧形轮播的卡片：宽 = 屏宽 × 0.6（最宽 300）、高 = 宽 × 1.45（海报比例）；step = 相邻两张中心的横向距离（宽 × 0.62） */
export function arcCardSize(screenWidth: number): { width: number; height: number; step: number } {
  const width = Math.round(Math.min(300, screenWidth * 0.6));
  return { width, height: Math.round(width * 1.45), step: Math.round(width * 0.62) };
}

/** 第 i 张离正中间差几张（active 可以是小数：拖到一半）；首尾相接转圈，折到 [-n/2, n/2) */
export function arcRel(i: number, active: number, n: number): number {
  if (n <= 0) return 0;
  let r = (i - active) % n;
  if (r < -n / 2) r += n;
  if (r >= n / 2) r -= n;
  return r;
}

/** 一张卡在弧线上的样子 */
export interface ArcPose {
  /** 横向位移（点） */
  dx: number;
  /** 往下沉多少（点） */
  dy: number;
  scale: number;
  /** 往外斜几度 */
  rotation: number;
  opacity: number;
  /** 层级：越靠中间越在上面 */
  z: number;
}

/** 下沉的系数：离中间 1 张沉 26 点、2 张沉 104 点（平方：越往外越陡，像一条弧线） */
const ARC_DIP = 26;

/**
 * 一张卡在弧线上的样子（rel = 离正中间差几张）：正中间最大、最高、不斜；往两边越来越小、越低、往外斜。
 * 左右滑时卡片沿着这条弧线走，一上一下；转圈的接缝（n/2 那里）完全透明，从一边换到另一边看不出来
 */
export function arcPose(rel: number, step: number, n: number): ArcPose {
  const a = Math.abs(rel);
  const k = Math.min(a, 2.2);
  const seam = n / 2;
  const fadeFrom = Math.max(0.5, seam - 0.7);
  const fade = a <= fadeFrom ? 1 : Math.max(0, (seam - a) / (seam - fadeFrom));
  return {
    dx: rel * step,
    dy: ARC_DIP * k * k,
    scale: 1 - 0.17 * k,
    rotation: Math.sign(rel) * 7 * k,
    opacity: (1 - 0.3 * Math.min(a, 2)) * fade,
    z: Math.round(100 - a * 10),
  };
}

/**
 * 松手停在哪一张：按甩出去的预计落点（甩得快）或拖了多远，四舍五入到整张；不到半张但超过三成也算换一张。
 * 往左拖（dx < 0）是下一张；首尾相接
 */
export function arcSettle(index: number, n: number, dx: number, predictedDx: number, step: number): number {
  if (n <= 1 || step <= 0) return 0;
  const moved = Math.abs(predictedDx) > Math.abs(dx) ? predictedDx : dx;
  const raw = -moved / step;
  let delta = Math.round(raw);
  if (delta === 0 && Math.abs(raw) >= 0.35) delta = Math.sign(raw);
  return (((index + delta) % n) + n) % n;
}

/** 手指在轮播上动了：横着为主是左右滑（锁住页面滚动），竖着为主是滚页面；动得还不够多时先不定（null） */
export function dragIntent(dx: number, dy: number, threshold = 6): "swipe" | "scroll" | null {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (Math.max(ax, ay) < threshold) return null;
  return ax > ay ? "swipe" : "scroll";
}

/** 大图上那一行：类型（最多两个）· 年份 · 评分 */
export function heroLine(item: Pick<BaseItem, "Genres" | "ProductionYear" | "CommunityRating">): string {
  const parts = (item.Genres ?? []).filter((g) => g.trim()).slice(0, 2);
  if (item.ProductionYear) parts.push(String(item.ProductionYear));
  if (typeof item.CommunityRating === "number" && item.CommunityRating > 0) parts.push(`★ ${item.CommunityRating.toFixed(1)}`);
  return parts.join(" · ");
}

/** 继续观看 / 下一集卡片上的小字：看了一半写还剩多久（单集前面带 S1E3）；没看过的单集写集名，电影写年份和片长 */
export function continueLine(item: BaseItem): string {
  const started = (item.UserData?.PlaybackPositionTicks ?? 0) > 0;
  const left = started ? formatRemaining(item.UserData?.PlaybackPositionTicks, item.RunTimeTicks) : "";
  if (item.Type === "Episode") return [episodeCode(item), left || (item.Name ?? "").trim()].filter(Boolean).join(" · ");
  return left || cardSubtitle(item);
}

/** 媒体库页的网格：手机两列，宽屏（≥ 700）三列；格子宽按屏宽减两边留白和缝算（取整），高 = 宽 × 0.62 */
export function libraryGridOf(screenWidth: number, side = 16, gap = 12): { columns: number; width: number; height: number } {
  const columns = screenWidth >= 700 ? 3 : 2;
  const width = Math.floor((screenWidth - side * 2 - gap * (columns - 1)) / columns);
  return { columns, width, height: Math.round(width * 0.62) };
}

/** 媒体库是什么类型（卡片上的小字）；认不出的（混合、文件夹）不写 */
export function libraryKindLabel(collectionType: string | undefined): string {
  switch ((collectionType ?? "").toLowerCase()) {
    case "movies":
      return "电影";
    case "tvshows":
      return "剧集";
    case "boxsets":
      return "合集";
    case "musicvideos":
      return "音乐视频";
    case "homevideos":
      return "家庭视频";
    default:
      return "";
  }
}

/** 媒体库卡片的图标（按库的类型） */
export function libraryIcon(collectionType: string | undefined): string {
  switch ((collectionType ?? "").toLowerCase()) {
    case "movies":
      return "film";
    case "tvshows":
      return "tv";
    case "boxsets":
      return "square.stack";
    case "musicvideos":
      return "music.note.tv";
    case "homevideos":
      return "video";
    default:
      return "folder";
  }
}

export type SectionKind = "hero" | "resume" | "nextUp" | "libraries" | "latest" | "favorites" | "random";

export interface HomeSection {
  /** 固定栏是 kind 本身；媒体库的最新是「latest:媒体库 Id」 */
  id: string;
  kind: SectionKind;
  title: string;
  /** 「最新」那一栏是哪个媒体库 */
  viewId?: string;
  visible: boolean;
}

export interface HomeLayout {
  /** 用户排过的顺序（不在里面的栏按默认顺序接在后面） */
  order: string[];
  /** 藏起来的栏 */
  hidden: string[];
}

/** 默认藏起来的栏 */
export const DEFAULT_HIDDEN = ["random"];

export const DEFAULT_LAYOUT: HomeLayout = { order: [], hidden: DEFAULT_HIDDEN };

const FIXED_TITLES: Record<Exclude<SectionKind, "latest">, string> = {
  hero: "大图推荐",
  resume: "继续观看",
  nextUp: "下一集",
  libraries: "我的媒体库",
  favorites: "收藏",
  random: "随便看看",
};

export function latestSectionId(viewId: string): string {
  return `latest:${viewId}`;
}

function fixed(kind: Exclude<SectionKind, "latest">): Omit<HomeSection, "visible"> {
  return { id: kind, kind, title: FIXED_TITLES[kind] };
}

/** 默认顺序：大图 → 继续观看 → 下一集 → 我的媒体库 → 各媒体库的最新 → 收藏 → 随便看看 */
function naturalOrder(views: readonly { Id: string; Name?: string }[]): Omit<HomeSection, "visible">[] {
  return [
    fixed("hero"),
    fixed("resume"),
    fixed("nextUp"),
    fixed("libraries"),
    ...views.map((v) => ({ id: latestSectionId(v.Id), kind: "latest" as const, title: `最新 · ${v.Name ?? ""}`, viewId: v.Id })),
    fixed("favorites"),
    fixed("random"),
  ];
}

/** 按存的布局排出首页的栏（含藏起来的，visible 标着） */
export function homeSections(layout: HomeLayout, views: readonly { Id: string; Name?: string }[]): HomeSection[] {
  const all = naturalOrder(views);
  const byId = new Map(all.map((s) => [s.id, s]));
  const known = layout.order.filter((id) => byId.has(id));
  const ordered = [...known, ...all.map((s) => s.id).filter((id) => !known.includes(id))];
  const hidden = new Set(layout.hidden);
  return ordered.map((id) => ({ ...(byId.get(id) as Omit<HomeSection, "visible">), visible: !hidden.has(id) }));
}

/** 读回来的布局收成合法的：只留字符串、去重 */
export function sanitizeLayout(raw: unknown): HomeLayout {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const strings = (v: unknown, fallback: string[]): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && x.length > 0))] : fallback);
  return { order: strings(r.order, []), hidden: strings(r.hidden, DEFAULT_HIDDEN) };
}

/**
 * 这一列 id 和按布局现在排出来的一样：自定义页的列表在开关、恢复默认时也会变，那时顺序没动，不该存成「定死的顺序」
 * （存了的话恢复默认白恢复，服务器上新加的媒体库也不会排到自然的位置）
 */
export function sameOrder(layout: HomeLayout, views: readonly { Id: string; Name?: string }[], ids: readonly string[]): boolean {
  const now = homeSections(layout, views).map((s) => s.id);
  return ids.length === now.length && ids.every((id, i) => id === now[i]);
}

/** 新的顺序（拖动排好的整列 id） */
export function withOrder(layout: HomeLayout, order: string[]): HomeLayout {
  return { ...layout, order: [...new Set(order)] };
}

/** 显示 / 藏起来一栏 */
export function withVisible(layout: HomeLayout, id: string, visible: boolean): HomeLayout {
  const hidden = layout.hidden.filter((h) => h !== id);
  return { ...layout, hidden: visible ? hidden : [...hidden, id] };
}

const KEY = "emby.home";

export class HomeLayoutStore {
  private current: HomeLayout;
  private readonly listeners = new Set<(layout: HomeLayout) => void>();

  constructor(private readonly store: KeyValueStore) {
    this.current = sanitizeLayout(store.get(KEY));
  }

  get value(): HomeLayout {
    return this.current;
  }

  set(layout: HomeLayout): HomeLayout {
    this.current = sanitizeLayout(layout);
    this.store.set(KEY, this.current);
    for (const listener of [...this.listeners]) listener(this.current);
    return this.current;
  }

  reset(): HomeLayout {
    return this.set(DEFAULT_LAYOUT);
  }

  subscribe(listener: (layout: HomeLayout) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
