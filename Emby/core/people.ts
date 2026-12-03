// 演职员和人物页（2026-11-19 用户清单第 3 项「搜索、详情和人物」）：
//   详情页那一排演职员怎么排、每个人下面写什么；人物页的出生 / 去世 / 年龄 / 出生地；这个人在媒体库里的作品怎么分、怎么排。
// 字段照 Emby 4.10.2 OpenAPI：BaseItemPerson { Name, Id, Role, Type, PrimaryImageTag }，
// PersonType = Actor / Director / Writer / Producer / GuestStar / Composer / Conductor / Lyricist。
// 人物条目（Type = Person）沿用影片的字段：PremiereDate = 出生日期、EndDate = 去世日期、ProductionLocations = 出生地。
// 纯逻辑，离线自测见 _selftest/emby-people.test.ts。

import type { BaseItem } from "./types";

export type Person = NonNullable<BaseItem["People"]>[number];

/** 详情页演职员一排里的一张卡（同一个人身兼几职合成一张） */
export interface CastCard {
  /** 人物条目的 Id（点开人物页用）；服务器没给就是空串，点不开 */
  id: string;
  name: string;
  /** 名字下面那行：「饰 张三」「导演」「导演 · 编剧」 */
  label: string;
  /** 头像的图片标记；没有头像是空串 */
  imageTag: string;
}

const JOBS: Record<string, string> = { Director: "导演", Writer: "编剧", Producer: "制片", Composer: "配乐", Conductor: "指挥", Lyricist: "作词" };
/** 一排里的先后（照豆瓣）：导演、演员、客串，再是编剧、制片…… */
const RANK = ["Director", "Actor", "GuestStar", "Writer", "Producer", "Composer", "Conductor", "Lyricist"];

function rankOf(type: string): number {
  const i = RANK.indexOf(type);
  return i < 0 ? RANK.length : i;
}

interface CastGroup {
  first: number;
  rank: number;
  id: string;
  name: string;
  imageTag: string;
  /** 演员以外的职位（PersonType 原文） */
  jobs: string[];
  roles: string[];
  acted: boolean;
  guest: boolean;
}

function labelOf(g: CastGroup): string {
  // 职位按导演、编剧、制片……的先后，不按出现的先后
  const parts = [...g.jobs].sort((a, b) => rankOf(a) - rankOf(b)).map((type) => JOBS[type]);
  if (g.roles.length > 0) parts.push(`饰 ${g.roles.slice(0, 2).join(" / ")}`);
  else if (g.acted) parts.push("演员");
  else if (g.guest) parts.push("客串");
  return parts.join(" · ");
}

/** 演职员一排：同一个人合成一张（按 Id，没 Id 按名字），先导演、再演员、再其他；同一类里照服务器给的顺序（演员是番位） */
export function castCards(people: readonly Person[] | null | undefined, limit = 40): CastCard[] {
  const groups = new Map<string, CastGroup>();
  (people ?? []).forEach((p, index) => {
    const name = (p?.Name ?? "").trim();
    if (!name) return;
    const type = p.Type ?? "";
    const key = p.Id ? `id:${p.Id}` : `name:${name}`;
    let g = groups.get(key);
    if (!g) {
      g = { first: index, rank: rankOf(type), id: p.Id ?? "", name, imageTag: p.PrimaryImageTag ?? "", jobs: [], roles: [], acted: false, guest: false };
      groups.set(key, g);
    }
    g.rank = Math.min(g.rank, rankOf(type));
    if (!g.imageTag && p.PrimaryImageTag) g.imageTag = p.PrimaryImageTag;
    if (type === "Actor" || type === "GuestStar") {
      if (type === "Actor") g.acted = true;
      else g.guest = true;
      const role = (p.Role ?? "").trim();
      if (role && !g.roles.includes(role)) g.roles.push(role);
      return;
    }
    if (JOBS[type] && !g.jobs.includes(type)) g.jobs.push(type);
  });
  return [...groups.values()]
    .sort((a, b) => a.rank - b.rank || a.first - b.first)
    .slice(0, limit)
    .map((g) => ({ id: g.id, name: g.name, label: labelOf(g), imageTag: g.imageTag }));
}

// ---------- 人物资料 ----------

export interface Ymd {
  y: number;
  m: number;
  d: number;
}

const HOUR_MS = 3_600_000;

/**
 * 服务器给的日期（生日、上映日）是哪一天。这类资料本来只有日期，服务器存成 UTC 时间有两种存法：
 * 那天 0 点 UTC（`1974-11-11T00:00:00Z`），或者按服务器所在时区的 0 点换成 UTC（东八区存成 `1974-11-10T16:00:00Z`，
 * 开源版 Emby 的 TMDB 人物资料就这么换）。所以取离写着的时刻最近的 0 点那天（加 12 小时再看日期），两种都对；
 * 时区后缀不用管（0 点前后 12 小时内都算那天，带不带 Z、+08:00 结果一样），也不按手机的时区换（西半球会早一天）。
 * 自己解析字符串，不用 Date.parse（Emby 的小数秒有 7 位，各家引擎认不认不一样）
 */
export function ymdOf(iso: string | null | undefined): Ymd | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec((iso ?? "").trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1000 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  if (m[4] === undefined) return { y, m: mo, d }; // 只有日期
  const day = new Date(Date.UTC(y, mo - 1, d, Number(m[4]), Number(m[5])) + 12 * HOUR_MS);
  return { y: day.getUTCFullYear(), m: day.getUTCMonth() + 1, d: day.getUTCDate() };
}

export function ymdText(v: Ymd): string {
  return `${v.y} 年 ${v.m} 月 ${v.d} 日`;
}

/** 今天（本地时间） */
export function todayYmd(now: Date = new Date()): Ymd {
  return { y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() };
}

/** 周岁：到了生日才算长一岁 */
export function ageBetween(from: Ymd, to: Ymd): number {
  const before = to.m < from.m || (to.m === from.m && to.d < from.d);
  return to.y - from.y - (before ? 1 : 0);
}

/** 年龄写不写：负的（数据错了、生日在今天之后）、超过 120 岁还没去世的（多半只有出生年份对不上）都不写 */
function sensibleAge(age: number): boolean {
  return age >= 0 && age <= 120;
}

/** 人物页资料那几行：出生（几岁）、去世（享年几岁）、出生地；服务器没给的那项不写 */
export function personFacts(person: Pick<BaseItem, "PremiereDate" | "EndDate" | "ProductionLocations">, today: Ymd): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  const born = ymdOf(person.PremiereDate);
  const died = ymdOf(person.EndDate);
  if (born) {
    const age = ageBetween(born, today);
    rows.push({ label: "出生", value: !died && sensibleAge(age) ? `${ymdText(born)}（${age} 岁）` : ymdText(born) });
  }
  if (died) {
    const age = born ? ageBetween(born, died) : -1;
    rows.push({ label: "去世", value: sensibleAge(age) ? `${ymdText(died)}（享年 ${age} 岁）` : ymdText(died) });
  }
  const place = (person.ProductionLocations ?? [])
    .map((s) => (s ?? "").trim())
    .filter(Boolean)
    .join("、");
  if (place) rows.push({ label: "出生地", value: place });
  return rows;
}

// ---------- 这个人在媒体库里的作品 ----------
// 作品（电影 / 剧 / 其他视频）和单集分两次取（2026-11-19 审查）：剧的常驻演员、按集挂名的导演编剧在几百集上都有名字，
// 混在一起会把电影挤到最后、把 300 的上限占满。单集里已经以整部剧出现的不再列；剩下的（客串、只参与了几集）单独一类。

export type CreditKind = "Movie" | "Series" | "Video" | "Episode";

export const CREDIT_KINDS: { key: CreditKind; label: string }[] = [
  { key: "Movie", label: "电影" },
  { key: "Series", label: "剧集" },
  { key: "Video", label: "其他视频" },
  { key: "Episode", label: "单集" },
];

/** 作品：电影、剧、其他视频 */
export const WORK_TYPES = "Movie,Series,Video,MusicVideo";
/** 单集（客串、只参与了几集的） */
export const EPISODE_TYPES = "Episode";

function kindOf(item: BaseItem): CreditKind {
  if (item.Type === "Movie" || item.Type === "Series" || item.Type === "Episode") return item.Type;
  return "Video";
}

/** 排先后用的日期：首映日期，没有就用年份 */
function dateKey(item: BaseItem): string {
  const ymd = ymdOf(item.PremiereDate);
  if (ymd) return `${ymd.y}-${String(ymd.m).padStart(2, "0")}-${String(ymd.d).padStart(2, "0")}`;
  return item.ProductionYear ? `${item.ProductionYear}-00-00` : "";
}

/** 新的在前；不知道日期的排最后（按名字） */
export function newestFirst(a: BaseItem, b: BaseItem): number {
  const da = dateKey(a);
  const db = dateKey(b);
  if (da !== db) {
    if (!da) return 1;
    if (!db) return -1;
    return da < db ? 1 : -1;
  }
  return (a.Name ?? "").localeCompare(b.Name ?? "");
}

/** 单集里去掉已经以整部剧出现的（这个人记在剧上了，不用每集再列一遍），新的在前 */
export function guestEpisodes(episodes: readonly BaseItem[], works: readonly BaseItem[]): BaseItem[] {
  const series = new Set(works.filter((w) => w.Type === "Series").map((w) => w.Id));
  return episodes.filter((e) => !(e.SeriesId && series.has(e.SeriesId))).sort(newestFirst);
}

/** 人物页上面那排分类：作品多于一类时「全部 12」+ 每类「电影 5」；单集另算一类「单集 3」，放最后 */
export function creditTabs(works: readonly BaseItem[], episodes: readonly BaseItem[]): { key: "all" | CreditKind; label: string }[] {
  const counts = new Map<CreditKind, number>();
  for (const item of works) counts.set(kindOf(item), (counts.get(kindOf(item)) ?? 0) + 1);
  const kinds = CREDIT_KINDS.filter((k) => k.key !== "Episode" && (counts.get(k.key) ?? 0) > 0).map((k) => ({ key: k.key as "all" | CreditKind, label: `${k.label} ${counts.get(k.key)}` }));
  const tabs = kinds.length > 1 ? [{ key: "all" as const, label: `全部 ${works.length}` }, ...kinds] : kinds;
  return episodes.length > 0 ? [...tabs, { key: "Episode", label: `单集 ${episodes.length}` }] : tabs;
}

/** 某一类（「全部」= 全部作品，不含单集）的条目，新的在前 */
export function creditsOf(works: readonly BaseItem[], episodes: readonly BaseItem[], kind: "all" | CreditKind): BaseItem[] {
  if (kind === "Episode") return [...episodes].sort(newestFirst);
  return works.filter((item) => kind === "all" || kindOf(item) === kind).sort(newestFirst);
}

/** 「媒体库里 12 部 · 3 集」（作品数用服务器给的总数，单集用去掉整部剧之后的个数） */
export function worksSummary(works: number, episodes: number): string {
  return [`媒体库里 ${works} 部`, episodes > 0 ? `${episodes} 集` : ""].filter(Boolean).join(" · ");
}
