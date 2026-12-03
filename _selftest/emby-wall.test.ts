// 离线自测：海报墙（core/wall.ts）——排序筛选怎么变成接口参数、按媒体库记住、几列多宽、海报角标、首字母跳转。
//   npx -y -p tsx tsx _selftest/emby-wall.test.ts
// 参数名对着 Emby 4.10.2 OpenAPI 核过（见 core/wall.ts 文件头）；接口层发出去的样子在 emby-api.test.ts 里对着假服务器测。

import { memoryStore } from "../Emby/core/store";
import type { BaseItem, MediaStream } from "../Emby/core/types";
import { DEFAULT_WALL, RANDOM_BATCH, WallStore, filterSummary, prefixLetters, qualityBadges, sanitizeWall, sortOrderOf, wallLayout, wallPage, wallQuery } from "../Emby/core/wall";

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

const BASE = { parentId: "v-movies", includeItemTypes: "Movie", recursive: true };
const PAGE = { startIndex: 60, limit: 60 };

function prefs(): void {
  console.log("设置：默认、读回来、按媒体库记住");
  check("默认：加入时间、全部、海报、中等、写标题、标画质", JSON.stringify(sanitizeWall(undefined)) === JSON.stringify(DEFAULT_WALL) && DEFAULT_WALL.sort === "added" && DEFAULT_WALL.view === "poster" && DEFAULT_WALL.qualityBadges);
  check("合集 / 文件夹默认按名称", sanitizeWall(undefined, false).sort === "name" && sanitizeWall({ sort: "rating" }, false).sort === "rating");
  const bad = sanitizeWall({ sort: "foo", reverse: "yes", status: "x", quality: "8k", genre: 3, view: "wall", size: "huge", showTitles: "no", qualityBadges: 1 });
  check("乱值收成默认", bad.sort === "added" && bad.reverse === false && bad.status === "all" && bad.quality === "any" && bad.genre === "" && bad.view === "poster" && bad.size === "medium" && bad.showTitles === true && bad.qualityBadges === true, bad);
  const store = new WallStore(memoryStore());
  store.set("v-movies", { ...DEFAULT_WALL, sort: "rating", genre: "科幻", view: "list" });
  check("按媒体库记住：这个库读回来是改过的，别的库还是默认", store.get("v-movies", true).sort === "rating" && store.get("v-movies", true).genre === "科幻" && store.get("v-tv", true).sort === "added");
}

function queries(): void {
  console.log("排序、筛选 → 接口参数（/Users/{UserId}/Items）");
  const q = wallQuery(DEFAULT_WALL, BASE, PAGE);
  check("默认：最近加入的在前、第几页、带上画质要的轨道信息", q.sortBy === "DateCreated,SortName" && q.sortOrder === "Descending" && q.startIndex === 60 && q.limit === 60 && q.parentId === "v-movies" && q.includeItemTypes === "Movie" && q.recursive === true && (q.fields ?? "").includes("MediaStreams") && q.filters === undefined && q.genres === undefined && q.extendedVideoTypes === undefined, q);
  check("关掉画质角标：不要轨道信息（少传点）", !(wallQuery({ ...DEFAULT_WALL, qualityBadges: false }, BASE, PAGE).fields ?? "").includes("MediaStreams"));
  check("名称 A→Z；反过来是 Z→A", sortOrderOf({ sort: "name", reverse: false }) === "Ascending" && sortOrderOf({ sort: "name", reverse: true }) === "Descending" && sortOrderOf({ sort: "added", reverse: true }) === "Ascending");
  check("随机没有方向（反过来也一样）", sortOrderOf({ sort: "random", reverse: true }) === "Ascending" && wallQuery({ ...DEFAULT_WALL, sort: "random" }, BASE, PAGE).sortBy === "Random");
  const p2 = wallPage({ sort: "name" }, 2, 60);
  const r1 = wallPage({ sort: "random" }, 1, 60);
  check("翻页：第 2 页从 60 取 60 部；随机只取一批（从头取 RANDOM_BATCH 部、之后不再翻：每次请求各自打乱，翻页会重复、漏掉）", p2.startIndex === 60 && p2.limit === 60 && !p2.last && r1.startIndex === 0 && r1.limit === RANDOM_BATCH && r1.last && RANDOM_BATCH > 60, [p2, r1]);
  check("其它排序的参数名", wallQuery({ ...DEFAULT_WALL, sort: "premiere" }, BASE, PAGE).sortBy?.startsWith("PremiereDate") === true && wallQuery({ ...DEFAULT_WALL, sort: "critic" }, BASE, PAGE).sortBy?.startsWith("CriticRating") === true && wallQuery({ ...DEFAULT_WALL, sort: "runtime" }, BASE, PAGE).sortBy?.startsWith("Runtime") === true && wallQuery({ ...DEFAULT_WALL, sort: "played" }, BASE, PAGE).sortBy?.startsWith("DatePlayed") === true);
  check("状态：没看过 / 看过 / 收藏 / 看到一半", ["unplayed:IsUnplayed", "played:IsPlayed", "favorite:IsFavorite", "resumable:IsResumable"].every((pair) => {
    const [status, filter] = pair.split(":");
    return wallQuery({ ...DEFAULT_WALL, status: status as never }, BASE, PAGE).filters === filter;
  }));
  check("类型、画质：Genres、ExtendedVideoTypes", wallQuery({ ...DEFAULT_WALL, genre: "科幻" }, BASE, PAGE).genres === "科幻" && wallQuery({ ...DEFAULT_WALL, quality: "dolbyVision" }, BASE, PAGE).extendedVideoTypes === "DolbyVision" && (wallQuery({ ...DEFAULT_WALL, quality: "hdr" }, BASE, PAGE).extendedVideoTypes ?? "").split(",").length === 4);
  check("首字母跳转：只在按名称排时带上", wallQuery({ ...DEFAULT_WALL, sort: "name" }, BASE, PAGE, "M").nameStartsWithOrGreater === "M" && wallQuery(DEFAULT_WALL, BASE, PAGE, "M").nameStartsWithOrGreater === undefined);
  check("筛选摘要：没筛是空串；筛了一句话", filterSummary(DEFAULT_WALL) === "" && filterSummary({ ...DEFAULT_WALL, status: "unplayed", genre: "科幻", quality: "dolbyVision" }) === "没看过 · 科幻 · 杜比视界" && filterSummary({ ...DEFAULT_WALL, quality: "hdr" }) === "HDR");
}

function layout(): void {
  console.log("几列、多宽");
  const phone = 393;
  const s = wallLayout("poster", "small", phone);
  const m = wallLayout("poster", "medium", phone);
  const l = wallLayout("poster", "large", phone);
  check("手机竖屏的海报：小 3 列以上、中 2–3 列、大 2 列（至少 2 列）；越大越少", s.columns >= 3 && m.columns >= 2 && l.columns === 2 && s.columns > l.columns, [s, m, l]);
  check("卡片宽度 = (可用宽度 - 间隔) / 列数", m.cardWidth === Math.floor((phone - 32 - 10 * (m.columns - 1)) / m.columns));
  const pad = wallLayout("poster", "medium", 1024);
  check("iPad 宽屏：列数多", pad.columns > m.columns, pad);
  check("很窄时海报也至少 2 列", wallLayout("poster", "large", 250).columns === 2);
  check("横图至少 1 列；列表永远 1 列、占满一行", wallLayout("thumb", "large", 320).columns === 1 && wallLayout("list", "small", 1024).columns === 1 && wallLayout("list", "small", phone).cardWidth === phone - 32);
}

function badges(): void {
  console.log("海报角标");
  const v = (extra: Partial<MediaStream>): MediaStream => ({ Type: "Video", Index: 0, Codec: "hevc", Width: 3840, Height: 2160, ...extra });
  const a = (extra: Partial<MediaStream>): MediaStream => ({ Type: "Audio", Index: 1, ...extra });
  const item = (streams: MediaStream[], extra: Partial<BaseItem> = {}): BaseItem => ({ Id: "x", Type: "Movie", MediaStreams: streams, ...extra });
  check("4K + 杜比视界 + 全景声", JSON.stringify(qualityBadges(item([v({ ExtendedVideoType: "DolbyVision", ExtendedVideoSubType: "DoviProfile81" }), a({ Codec: "eac3", DisplayTitle: "Dolby Digital Plus + Dolby Atmos" })]))) === JSON.stringify(["4K", "DV", "Atmos"]));
  check("HDR10、HDR10+、HLG；DTS:X", qualityBadges(item([v({ ExtendedVideoType: "Hdr10", Width: 1920, Height: 1080 })])).join() === "HDR" && qualityBadges(item([v({ ExtendedVideoType: "Hdr10Plus" })])).includes("HDR10+") && qualityBadges(item([v({ ColorTransfer: "arib-std-b67", Width: 1920, Height: 1080 })])).join() === "HLG" && qualityBadges(item([v({ Width: 1920, Height: 1080 }), a({ Codec: "dts", DisplayTitle: "DTS-HD MA + DTS:X" })])).join() === "DTS:X");
  check("没给轨道时按条目的宽高标 4K；剧（没有轨道、没有宽高）不标", qualityBadges({ Id: "y", Type: "Movie", Width: 3840, Height: 1600 }).join() === "4K" && qualityBadges({ Id: "s", Type: "Series" }).length === 0);
  check("普通 1080p SDR：什么都不标", qualityBadges(item([v({ Width: 1920, Height: 1080 }), a({ Codec: "aac" })])).length === 0);
}

function letters(): void {
  console.log("首字母跳转");
  check("去掉空的、去重、「#」放最前、其余按字母", JSON.stringify(prefixLetters([{ Name: "M" }, { Name: "#" }, { Name: "" }, { Name: "A" }, { Name: "M" }, {}])) === JSON.stringify(["#", "A", "M"]) && prefixLetters(null).length === 0);
  check("只留单个的字母、数字、「#」：汉字（中文库会有几百个）、多个字的都不列", JSON.stringify(prefixLetters([{ Name: "我" }, { Name: "B" }, { Name: "7" }, { Name: "Ab" }, { Name: "の" }, { Name: " c " }])) === JSON.stringify(["7", "B", "c"]), prefixLetters([{ Name: "我" }, { Name: "B" }, { Name: "7" }, { Name: "Ab" }, { Name: "の" }, { Name: " c " }]));
}

prefs();
queries();
layout();
badges();
letters();
console.log(`\n${passed} 项通过，${failed} 项失败`);
if (failed > 0) process.exit(1);
