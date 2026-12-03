// 详情页的「更多信息」（2026-11-19 用户清单第 3 项「搜索、详情和人物」）：
//   外部链接（豆瓣 / IMDb / TMDB / TheTVDB）、网上的预告片、现在开始看几点播完、原名 / 标语 / 上映 / 状态 / 地区 / 出品 / 标签，
//   点类型 / 出品方 / 标签去哪（同一类的片子列表）、相似推荐按哪个条目取。
// 字段照 Emby 4.10.2 OpenAPI 的 BaseItemDto：ExternalUrls（ExternalUrl）、RemoteTrailers（MediaUrl）、ProviderIds、
// Studios / Collections（NameLongIdPair，Id 是数字）、OriginalTitle、Taglines、ProductionLocations、CriticRating、Status、Tags。
// 链接只认 http / https（别的协议不交给系统打开）。纯逻辑，离线自测见 _selftest/emby-people.test.ts。

import type { ItemsQuery } from "./client";
import { ymdOf, ymdText } from "./people";
import { isPlayable } from "./library";
import type { BaseItem } from "./types";

export interface WebLink {
  name: string;
  url: string;
}

/** 只认 http / https、中间没有空白 */
export function isWebUrl(url: string | null | undefined): url is string {
  return /^https?:\/\/[^\s/?#]+[^\s]*$/i.test(url ?? "");
}

/** 链接的主机名（去掉 www.），认不出是空串 */
export function hostOf(url: string): string {
  const m = /^https?:\/\/([^/?#:\s]+)/i.exec(url);
  return m ? m[1].toLowerCase().replace(/^www\./, "") : "";
}

/** 资料库的叫法（服务器给的名字 → 给人看的） */
const SITE_NAMES: Array<[RegExp, string]> = [
  [/douban\.com$/, "豆瓣"],
  [/imdb\.com$/, "IMDb"],
  [/themoviedb\.org$/, "TMDB"],
  [/thetvdb\.com$/, "TheTVDB"],
  [/trakt\.tv$/, "Trakt"],
  [/youtube\.com$|youtu\.be$/, "YouTube"],
];
/** 外部链接的先后：国内常用的豆瓣在前 */
const SITE_ORDER = ["豆瓣", "IMDb", "TMDB", "TheTVDB", "Trakt"];

function siteName(url: string, fallback: string): string {
  const host = hostOf(url);
  return SITE_NAMES.find(([re]) => re.test(host))?.[1] ?? (fallback.trim() || host);
}

/** ProviderIds 里取一个（键名大小写不一） */
function providerId(item: BaseItem, ...names: string[]): string {
  const ids = item.ProviderIds ?? {};
  for (const [key, value] of Object.entries(ids)) {
    if (names.includes(key.toLowerCase()) && typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** 服务器没给拼好的链接时，按资料库编号自己拼（只拼格式认得的） */
function providerLinks(item: BaseItem): WebLink[] {
  const links: WebLink[] = [];
  const type = item.Type ?? "";
  const douban = providerId(item, "douban", "doubanid");
  if (/^\d+$/.test(douban) && (type === "Movie" || type === "Series")) links.push({ name: "豆瓣", url: `https://movie.douban.com/subject/${douban}/` });
  const imdb = providerId(item, "imdb");
  if (/^tt\d+$/.test(imdb)) links.push({ name: "IMDb", url: `https://www.imdb.com/title/${imdb}/` });
  else if (/^nm\d+$/.test(imdb)) links.push({ name: "IMDb", url: `https://www.imdb.com/name/${imdb}/` });
  const tmdb = providerId(item, "tmdb");
  const tmdbPath: Record<string, string> = { Movie: "movie", Series: "tv", Person: "person", BoxSet: "collection" };
  if (/^\d+$/.test(tmdb) && tmdbPath[type]) links.push({ name: "TMDB", url: `https://www.themoviedb.org/${tmdbPath[type]}/${tmdb}` });
  const tvdb = providerId(item, "tvdb");
  const tvdbPath: Record<string, string> = { Movie: "movie", Series: "series", Episode: "episode" };
  if (/^\d+$/.test(tvdb) && tvdbPath[type]) links.push({ name: "TheTVDB", url: `https://thetvdb.com/dereferrer/${tvdbPath[type]}/${tvdb}` });
  return links;
}

/** 外部链接：服务器拼好的（ExternalUrls）+ 按编号补上服务器没给的；同一个网站只留一个；豆瓣、IMDb、TMDB、TheTVDB 在前 */
export function webLinks(item: BaseItem): WebLink[] {
  const seen = new Set<string>();
  const links: WebLink[] = [];
  const add = (name: string, url: string) => {
    const host = hostOf(url);
    if (!isWebUrl(url) || !host || seen.has(host)) return;
    seen.add(host);
    links.push({ name: siteName(url, name), url });
  };
  for (const e of item.ExternalUrls ?? []) add(e?.Name ?? "", (e?.Url ?? "").trim());
  for (const p of providerLinks(item)) add(p.name, p.url);
  const rank = (name: string) => {
    const i = SITE_ORDER.indexOf(name);
    return i < 0 ? SITE_ORDER.length : i;
  };
  return links.map((l, i) => ({ l, i })).sort((a, b) => rank(a.l.name) - rank(b.l.name) || a.i - b.i).map((x) => x.l);
}

/** 网上的预告片：只要 http / https，同一个地址只留一个，最多几条（TMDB 常给十几条）；名字是服务器给的，没有就写「预告片」 */
export function trailerLinks(item: BaseItem, max = 4): WebLink[] {
  const seen = new Set<string>();
  const links: WebLink[] = [];
  for (const t of item.RemoteTrailers ?? []) {
    const url = (t?.Url ?? "").trim();
    if (!isWebUrl(url) || seen.has(url)) continue;
    seen.add(url);
    links.push({ name: (t?.Name ?? "").trim() || "预告片", url });
  }
  return links.slice(0, max);
}

/** 外部网站的名字（预告片下面写「YouTube」） */
export function siteOf(url: string): string {
  return siteName(url, "");
}

/**
 * 现在开始看，几点播完：「22:31」，过了午夜写「次日 00:15」；看到一半的按剩下的算。
 * 不能播的（剧、合集）、不知道片长的是空串
 */
export function endsAt(item: BaseItem, now: Date): string {
  const total = item.RunTimeTicks ?? 0;
  if (!isPlayable(item) || !(total > 0)) return "";
  const position = item.UserData?.PlaybackPositionTicks ?? 0;
  const left = position > 0 && position < total ? total - position : total;
  const end = new Date(now.getTime() + left / 10_000);
  const hm = `${String(end.getHours()).padStart(2, "0")}:${String(end.getMinutes()).padStart(2, "0")}`;
  const startDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime();
  const days = Math.round((endDay - startDay) / 86_400_000);
  if (days === 0) return hm;
  return days === 1 ? `次日 ${hm}` : "";
}

/** 剧的状态 */
export function seriesStatusText(status: string | null | undefined): string {
  const s = (status ?? "").trim().toLowerCase();
  if (s === "continuing") return "连载中";
  if (s === "ended") return "已完结";
  return "";
}

/** 原名：和片名不一样（不分大小写、去掉首尾空白）才写 */
export function originalTitleOf(item: BaseItem): string {
  const original = (item.OriginalTitle ?? "").trim();
  return original && original.toLowerCase() !== (item.Name ?? "").trim().toLowerCase() ? original : "";
}

/** 标语（第一条） */
export function taglineOf(item: BaseItem): string {
  return (item.Taglines ?? []).map((t) => (t ?? "").trim()).find(Boolean) ?? "";
}

/** 「更多信息」那张卡：上映 / 首播、完结、状态、地区、影评人评分；没有的那项不写（原名写在片名下面；出品、标签、链接另外画成能点的） */
export function infoRows(item: BaseItem): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  const premiere = ymdOf(item.PremiereDate);
  if (premiere) rows.push({ label: item.Type === "Series" ? "首播" : item.Type === "Episode" ? "播出" : "上映", value: ymdText(premiere) });
  if (item.Type === "Series") {
    const status = seriesStatusText(item.Status);
    const ended = ymdOf(item.EndDate);
    if (ended && status === "已完结") rows.push({ label: "完结", value: ymdText(ended) });
    if (status) rows.push({ label: "状态", value: status });
  }
  const places = (item.ProductionLocations ?? []).map((s) => (s ?? "").trim()).filter(Boolean);
  if (places.length > 0) rows.push({ label: "地区", value: places.join("、") });
  if (typeof item.CriticRating === "number" && item.CriticRating > 0 && item.CriticRating <= 100) rows.push({ label: "影评人", value: `烂番茄 ${Math.round(item.CriticRating)}%` });
  return rows;
}

// ---------- 点类型 / 出品方 / 标签：同一类的片子 ----------

/** 列表页要的：标题、一句说明、查什么（递归查所有媒体库） */
export interface BrowseSpec {
  title: string;
  subtitle: string;
  query: Pick<ItemsQuery, "includeItemTypes" | "genres" | "studioIds" | "studios" | "tags">;
}

/** 列哪几种：电影的类型列电影，剧（和单集）的列剧，别的两样都列 */
function typesLike(item: BaseItem): string {
  if (item.Type === "Movie") return "Movie";
  if (item.Type === "Series" || item.Type === "Episode") return "Series";
  return "Movie,Series";
}

/** 名字里有竖线会被服务器当成分隔符（Genres / Studios / Tags 都是竖线分隔），换成空格 */
function oneName(name: string): string {
  return name.replace(/\|/g, " ").trim();
}

export function genreBrowse(item: BaseItem, genre: string): BrowseSpec {
  const types = typesLike(item);
  return { title: genre.trim(), subtitle: types === "Series" ? "这个类型的剧" : types === "Movie" ? "这个类型的电影" : "这个类型的片子", query: { includeItemTypes: types, genres: oneName(genre) } };
}

/** 出品方：有 Id 按 Id 查（名字可能重名），没有按名字 */
export function studioBrowse(studio: { Name?: string; Id?: number | string }): BrowseSpec {
  const name = (studio.Name ?? "").trim();
  const id = studio.Id === undefined || studio.Id === null ? "" : String(studio.Id).trim();
  return { title: name, subtitle: "这家出品的电影和剧", query: { includeItemTypes: "Movie,Series", ...(id ? { studioIds: id } : { studios: oneName(name) }) } };
}

export function tagBrowse(tag: string): BrowseSpec {
  return { title: tag.trim(), subtitle: "带这个标签的电影和剧", query: { includeItemTypes: "Movie,Series", tags: oneName(tag) } };
}

/** 出品方、标签：去掉空的、重名的，最多几个 */
export function studiosOf(item: BaseItem, max = 6): { Name: string; Id?: number | string }[] {
  const seen = new Set<string>();
  const out: { Name: string; Id?: number | string }[] = [];
  for (const s of item.Studios ?? []) {
    const name = (s?.Name ?? "").trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ Name: name, ...(s.Id !== undefined && s.Id !== null ? { Id: s.Id } : {}) });
  }
  return out.slice(0, max);
}

export function tagsOf(item: BaseItem, max = 12): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of item.Tags ?? []) {
    const tag = (raw ?? "").trim();
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
  }
  return out.slice(0, max);
}

/** 收录这部片子的合集（点了进合集）：去掉没 Id 的 */
export function collectionsOf(item: BaseItem): { Id: string; Name: string }[] {
  return (item.Collections ?? [])
    .map((c) => ({ Id: c?.Id === undefined || c?.Id === null ? "" : String(c.Id).trim(), Name: (c?.Name ?? "").trim() }))
    .filter((c) => c.Id && c.Name);
}

/** 相似推荐按哪个条目取：单集按整部剧（单集之间「相似」没意义），别的按自己 */
export function similarSourceOf(item: BaseItem): string {
  return item.Type === "Episode" ? item.SeriesId || item.Id : item.Id;
}
