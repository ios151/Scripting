// 搜索（2026-11-19 用户清单第 3 项「搜索、详情和人物」）：搜哪几类、每类长什么样、一次搜全部、搜索记录。
// 片子按类分开搜（每类一个请求、各有总数，上面的分类写「电影 12」）；人物走 /Persons（OpenAPI：SearchTerm + UserId；
// 开源版 Emby 不按这个用户能看的媒体库过滤、也不认 StartIndex，4.10 没实测：可能搜到看不到的库里的人，点进去没有作品）。
// 不传 SortBy：带 SearchTerm 时服务器按匹配程度排。每类回来就先画，不等最慢的那类（2026-11-19 审查）。
// 纯逻辑，离线自测见 _selftest/emby-people.test.ts。

import type { KeyValueStore } from "./store";
import type { BaseItem, QueryResult } from "./types";

export type SearchKind = "movie" | "series" | "person" | "episode" | "collection" | "video";
/** 卡片的样子：竖海报、横图、圆头像 */
export type CardKind = "poster" | "thumb" | "person";

export interface SearchKindSpec {
  key: SearchKind;
  label: string;
  /** IncludeItemTypes（人物不用：走 /Persons） */
  types: string;
  card: CardKind;
}

/** 结果里各类的先后 */
export const SEARCH_KINDS: SearchKindSpec[] = [
  { key: "movie", label: "电影", types: "Movie", card: "poster" },
  { key: "series", label: "剧集", types: "Series", card: "poster" },
  { key: "person", label: "人物", types: "Person", card: "person" },
  { key: "episode", label: "单集", types: "Episode", card: "thumb" },
  { key: "collection", label: "合集", types: "BoxSet", card: "poster" },
  { key: "video", label: "其他视频", types: "Video,MusicVideo", card: "thumb" },
];

/** 「全部」里每类先取几个 */
export const SEARCH_PREVIEW = 20;
/** 只看一类时每页几个 */
export const SEARCH_PAGE = 60;

export function kindSpec(kind: SearchKind): SearchKindSpec {
  return SEARCH_KINDS.find((k) => k.key === kind) ?? SEARCH_KINDS[0];
}

/** 输入 → 要搜的词：去掉首尾空白、连续空白并成一个、最长 64 个字（按字截，不把 emoji 截成半个：半个会让地址编码出错） */
export function searchTermOf(raw: string | null | undefined): string {
  return Array.from((raw ?? "").replace(/\s+/g, " ").trim())
    .slice(0, 64)
    .join("")
    .trim();
}

/** 搜索要用到的接口（EmbyClient 的子集；自测里换成假的） */
export interface SearchApi {
  searchItems(term: string, types: string, startIndex: number, limit: number): Promise<QueryResult<BaseItem>>;
  persons(term: string, startIndex: number, limit: number): Promise<QueryResult<BaseItem>>;
}

export interface SearchGroup {
  kind: SearchKind;
  items: BaseItem[];
  total: number;
}

/** 某一类的一页 */
export function searchKind(api: SearchApi, term: string, kind: SearchKind, startIndex: number, limit: number): Promise<QueryResult<BaseItem>> {
  return kind === "person" ? api.persons(term, startIndex, limit) : api.searchItems(term, kindSpec(kind).types, startIndex, limit);
}

/**
 * 只看一类时怎么翻页：片子 60 个一页往下翻；人物一次取 200 个、不翻页
 * （开源版 Emby 搜人只取前 Limit 个、不认 StartIndex，第二页会是重复的；4.10 没实测，先按不认的办）
 */
export function kindPaging(kind: SearchKind): { size: number; single: boolean } {
  return kind === "person" ? { size: 200, single: true } : { size: SEARCH_PAGE, single: false };
}

/** 一次搜索进行到哪了 */
export interface SearchProgress {
  /** 已经回来、有结果的类（按 SEARCH_KINDS 的先后） */
  groups: SearchGroup[];
  /** 还没回来的类 */
  pending: SearchKind[];
  /** 出错的类 */
  failed: SearchKind[];
  /** 第一个错误（全都出错时给人看它） */
  error: unknown;
}

/**
 * 一次搜所有类（同时发），每类回来就调一次 onProgress（先回来的先画，不等最慢的那类）；全部回来后 resolve 最后的样子。
 * 某一类出错（服务器不给搜人、超时）记在 failed 里，别的照样给
 */
export function searchAll(api: SearchApi, term: string, onProgress: (p: SearchProgress) => void = () => undefined, limit = SEARCH_PREVIEW): Promise<SearchProgress> {
  const done = new Map<SearchKind, SearchGroup | null>();
  const failed: SearchKind[] = [];
  let error: unknown = null;
  const snapshot = (): SearchProgress => ({
    groups: SEARCH_KINDS.map((k) => done.get(k.key)).filter((g): g is SearchGroup => !!g),
    pending: SEARCH_KINDS.map((k) => k.key).filter((k) => !done.has(k) && !failed.includes(k)),
    failed: SEARCH_KINDS.map((k) => k.key).filter((k) => failed.includes(k)),
    error,
  });
  const each = SEARCH_KINDS.map((k) =>
    searchKind(api, term, k.key, 0, limit).then(
      (r) => {
        const items = r?.Items ?? [];
        const total = Math.max(r?.TotalRecordCount ?? 0, items.length);
        done.set(k.key, total > 0 ? { kind: k.key, items, total } : null);
        onProgress(snapshot());
      },
      (e: unknown) => {
        failed.push(k.key);
        if (error === null) error = e;
        onProgress(snapshot());
      },
    ),
  );
  return Promise.all(each).then(snapshot);
}

/** 要给人看的「没搜成」：人物那类不提（2026-11-19 用户：「人物没搜成不用显示」——有的服务器搜人会出错，片子照样搜得到） */
export function shownFailures(failed: readonly SearchKind[]): SearchKind[] {
  return failed.filter((k) => k !== "person");
}

/** 出错的几类给人看：「人物、单集没搜成」 */
export function failedText(failed: readonly SearchKind[]): string {
  return failed.length > 0 ? `${failed.map((k) => kindSpec(k).label).join("、")}没搜成` : "";
}

/** 结果上面那排分类：「全部」+ 每类「电影 12」；只有一类时不要「全部」 */
export function searchTabs(groups: readonly SearchGroup[]): { key: "all" | SearchKind; label: string }[] {
  const kinds = groups.map((g) => ({ key: g.kind as "all" | SearchKind, label: `${kindSpec(g.kind).label} ${g.total}` }));
  return kinds.length > 1 ? [{ key: "all", label: "全部" }, ...kinds] : kinds;
}

// ---------- 搜索记录（只存本机，最近 12 个，新的在前，不分大小写去重） ----------

const HISTORY_KEY = "emby.searchHistory";
export const HISTORY_MAX = 12;

export class SearchHistory {
  constructor(private readonly store: KeyValueStore) {}

  list(): string[] {
    const raw = this.store.get<unknown>(HISTORY_KEY);
    if (!Array.isArray(raw)) return [];
    return raw
      .map((s) => (typeof s === "string" ? searchTermOf(s) : ""))
      .filter(Boolean)
      .slice(0, HISTORY_MAX);
  }

  add(term: string): void {
    const t = searchTermOf(term);
    if (!t) return;
    const rest = this.list().filter((s) => s.toLowerCase() !== t.toLowerCase());
    this.store.set(HISTORY_KEY, [t, ...rest].slice(0, HISTORY_MAX));
  }

  remove(term: string): void {
    const t = term.toLowerCase();
    this.store.set(
      HISTORY_KEY,
      this.list().filter((s) => s.toLowerCase() !== t),
    );
  }

  clear(): void {
    this.store.remove(HISTORY_KEY);
  }
}
