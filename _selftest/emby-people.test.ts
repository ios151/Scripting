// 离线自测：搜索、详情的「更多信息」、人物（core/search.ts、core/detail.ts、core/people.ts）——2026-11-19 用户清单第 3 项。
//   npx -y -p tsx tsx _selftest/emby-people.test.ts
// 字段对着 Emby 4.10.2 OpenAPI 核过（见各文件头）；接口层发出去的样子在 emby-api.test.ts 里对着假服务器测。样例全是编的。

import { collectionsOf, endsAt, genreBrowse, infoRows, isWebUrl, originalTitleOf, seriesStatusText, siteOf, similarSourceOf, studioBrowse, studiosOf, tagBrowse, taglineOf, tagsOf, trailerLinks, webLinks } from "../Emby/core/detail";
import { EPISODE_TYPES, WORK_TYPES, ageBetween, castCards, creditTabs, creditsOf, guestEpisodes, personFacts, todayYmd, worksSummary, ymdOf, type Person } from "../Emby/core/people";
import { HISTORY_MAX, SEARCH_KINDS, SearchHistory, failedText, kindPaging, searchAll, searchKind, searchTabs, searchTermOf, shownFailures, type SearchApi, type SearchProgress } from "../Emby/core/search";
import { memoryStore } from "../Emby/core/store";
import type { BaseItem, QueryResult } from "../Emby/core/types";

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

const TICKS_PER_MINUTE = 600_000_000;

function cast(): void {
  console.log("演职员一排（照豆瓣：导演、演员、客串，再是编剧、制片）");
  const people: Person[] = [
    { Name: "演员甲", Id: "p1", Type: "Actor", Role: "张三", PrimaryImageTag: "t1" },
    { Name: "演员乙", Id: "p2", Type: "Actor", Role: "李四" },
    { Name: "编剧丙", Id: "p3", Type: "Writer" },
    { Name: "导演丁", Id: "p4", Type: "Director", PrimaryImageTag: "t4" },
    { Name: "导演丁", Id: "p4", Type: "Writer" },
    { Name: "客串戊", Id: "p5", Type: "GuestStar", Role: "路人" },
    { Name: "演员己", Id: "p6", Type: "Actor" },
    { Name: "  ", Id: "p7", Type: "Actor" },
    { Name: "制片庚", Type: "Producer" },
    { Name: "演员甲", Id: "p1", Type: "Actor", Role: "张三（少年）" },
    { Name: "作曲辛", Id: "p8", Type: "Composer" },
    { Name: "不明壬", Id: "p9", Type: "SomethingNew" },
  ];
  const cards = castCards(people);
  const names = cards.map((c) => c.name);
  check("先导演、再演员（照番位）、客串，再编剧、制片、配乐；不认得的职位排最后", JSON.stringify(names) === JSON.stringify(["导演丁", "演员甲", "演员乙", "演员己", "客串戊", "编剧丙", "制片庚", "作曲辛", "不明壬"]), names);
  const byName = (n: string) => cards.find((c) => c.name === n);
  check("一人身兼几职合成一张：「导演 · 编剧」", byName("导演丁")?.label === "导演 · 编剧", byName("导演丁"));
  check("演员写「饰 角色」，演两个角色写两个", byName("演员甲")?.label === "饰 张三 / 张三（少年）" && byName("演员乙")?.label === "饰 李四", [byName("演员甲"), byName("演员乙")]);
  check("没写角色的演员写「演员」；客串写「饰 路人」；不认得的职位不写", byName("演员己")?.label === "演员" && byName("客串戊")?.label === "饰 路人" && byName("不明壬")?.label === "", [byName("演员己"), byName("不明壬")]);
  check("没有名字的不列；没有 Id 的照列、Id 是空串（点不开）", !names.includes("") && byName("制片庚")?.id === "" && byName("制片庚")?.label === "制片");
  check("头像标记：合并时取有的那个", byName("导演丁")?.imageTag === "t4" && byName("演员甲")?.imageTag === "t1" && byName("演员乙")?.imageTag === "");
  check("最多列几个", castCards(people, 3).length === 3 && castCards(null).length === 0 && castCards([{ Name: "甲" }])[0].label === "");
  const sameName = castCards([{ Name: "同名", Id: "a", Type: "Actor" }, { Name: "同名", Id: "b", Type: "Actor" }]);
  check("同名不同 Id：两个人，不合并", sameName.length === 2, sameName);
  const later = castCards([
    { Name: "演员", Id: "a", Type: "Actor" },
    { Name: "先编剧后导演", Id: "w", Type: "Writer" },
    { Name: "先编剧后导演", Id: "w", Type: "Director", PrimaryImageTag: "late" },
    { Name: "只客串", Id: "g", Type: "GuestStar" },
  ]);
  check("先以编剧出现、后面又是导演：排在导演那一档、职位写「导演 · 编剧」；头像后面才有也用上", later[0].name === "先编剧后导演" && later[0].label === "导演 · 编剧" && later[0].imageTag === "late", later);
  check("客串没写角色：写「客串」", later.find((c) => c.name === "只客串")?.label === "客串", later);
}

function facts(): void {
  console.log("人物资料：出生（几岁）、去世（享年）、出生地");
  const today = { y: 2026, m: 11, d: 19 };
  const ymd = (s: string) => JSON.stringify(ymdOf(s));
  const nov11 = JSON.stringify({ y: 1974, m: 11, d: 11 });
  check("日期：那天 0 点 UTC（7 位小数秒也认）、只有日期", ymd("1974-11-11T00:00:00.0000000Z") === nov11 && ymd("1974-11-11") === nov11, [ymd("1974-11-11T00:00:00.0000000Z"), ymd("1974-11-11")]);
  check("服务器按自己时区的 0 点换成 UTC 存的：东八区（前一天 16:00）、美东（当天 05:00）都还是 11 日", ymd("1974-11-10T16:00:00.0000000Z") === nov11 && ymd("1974-11-11T05:00:00Z") === nov11, [ymd("1974-11-10T16:00:00.0000000Z"), ymd("1974-11-11T05:00:00Z")]);
  check("带时区写法的也认：+08:00、-0500", ymd("1974-11-11T00:00:00+08:00") === nov11 && ymd("1974-11-11T00:00:00-0500") === nov11, [ymd("1974-11-11T00:00:00+08:00"), ymd("1974-11-11T00:00:00-0500")]);
  check("认不出的是 null（空、别的格式、13 月、Emby 的「没有日期」0001 年）", ymdOf("") === null && ymdOf("11/11/1974") === null && ymdOf("1974-13-01") === null && ymdOf(undefined) === null && ymdOf("0001-01-01T00:00:00.0000000Z") === null);
  check("跨年：东八区存的 1 月 1 日（前一年 12-31 16:00）", ymd("1999-12-31T16:00:00Z") === JSON.stringify({ y: 2000, m: 1, d: 1 }), ymd("1999-12-31T16:00:00Z"));
  check("周岁：到了生日才长一岁", ageBetween({ y: 1974, m: 11, d: 20 }, today) === 51 && ageBetween({ y: 1974, m: 11, d: 19 }, today) === 52 && ageBetween({ y: 1974, m: 12, d: 1 }, today) === 51);
  const alive = personFacts({ PremiereDate: "1974-11-11T00:00:00Z", ProductionLocations: [" 北京 ", "", "中国"] }, today);
  check("在世：出生日期 + 几岁；出生地拼起来", JSON.stringify(alive) === JSON.stringify([{ label: "出生", value: "1974 年 11 月 11 日（52 岁）" }, { label: "出生地", value: "北京、中国" }]), alive);
  const dead = personFacts({ PremiereDate: "1940-11-27T00:00:00Z", EndDate: "1973-07-20T00:00:00Z" }, today);
  check("去世：出生不写岁数，去世写享年", JSON.stringify(dead) === JSON.stringify([{ label: "出生", value: "1940 年 11 月 27 日" }, { label: "去世", value: "1973 年 7 月 20 日（享年 32 岁）" }]), dead);
  check("只有去世日期：不写享年", JSON.stringify(personFacts({ EndDate: "2000-01-02" }, today)) === JSON.stringify([{ label: "去世", value: "2000 年 1 月 2 日" }]));
  check("数据不对（生日在今天之后、超过 120 岁还在世）：不写岁数", personFacts({ PremiereDate: "2030-01-01" }, today)[0].value === "2030 年 1 月 1 日" && personFacts({ PremiereDate: "1800-01-01" }, today)[0].value === "1800 年 1 月 1 日");
  check("什么都没有：一行都不写", personFacts({}, today).length === 0);
  const now = new Date(2026, 10, 19, 23, 0);
  check("今天按本地时间", JSON.stringify(todayYmd(now)) === JSON.stringify({ y: 2026, m: 11, d: 19 }));
}

function credits(): void {
  console.log("这个人在媒体库里的作品：作品和单集分开、分类、新的在前（11-19 审查：单集会刷屏）");
  const works: BaseItem[] = [
    { Id: "m1", Name: "老电影", Type: "Movie", PremiereDate: "1999-05-01T00:00:00Z" },
    { Id: "m2", Name: "新电影", Type: "Movie", PremiereDate: "2024-03-01T00:00:00Z" },
    { Id: "m3", Name: "只有年份", Type: "Movie", ProductionYear: 2010 },
    { Id: "m4", Name: "啥都没有", Type: "Movie" },
    { Id: "s1", Name: "一部剧", Type: "Series", ProductionYear: 2020 },
    { Id: "v1", Name: "音乐录影带", Type: "MusicVideo" },
  ];
  // 常驻演员：一部剧（s1）的几百集上都挂着名字；另一部剧（s9）只客串了两集
  const regular = Array.from({ length: 298 }, (_, i) => ({ Id: `r${i}`, Name: `第${i}集`, Type: "Episode", SeriesId: "s1", PremiereDate: "2021-01-01T00:00:00Z" }));
  const guest: BaseItem[] = [
    { Id: "g1", Name: "客串一", Type: "Episode", SeriesId: "s9", PremiereDate: "2019-01-01T00:00:00Z" },
    { Id: "g2", Name: "客串二", Type: "Episode", SeriesId: "s9", PremiereDate: "2022-06-01T00:00:00Z" },
  ];
  const episodes = guestEpisodes([...regular, ...guest], works);
  check("单集里去掉已经以整部剧出现的（常驻演员的 298 集不列），剩下的新的在前", JSON.stringify(episodes.map((e) => e.Id)) === JSON.stringify(["g2", "g1"]), episodes.map((e) => e.Id));
  const tabs = creditTabs(works, episodes);
  check("分类：「全部 6」（不含单集）+ 每类（MusicVideo 算其他视频）+「单集 2」放最后", JSON.stringify(tabs.map((t) => t.label)) === JSON.stringify(["全部 6", "电影 4", "剧集 1", "其他视频 1", "单集 2"]), tabs);
  check("作品只有一类：不要「全部」；只有单集：就一个「单集」", JSON.stringify(creditTabs(works.slice(0, 2), []).map((t) => t.key)) === JSON.stringify(["Movie"]) && JSON.stringify(creditTabs([], episodes).map((t) => t.key)) === JSON.stringify(["Episode"]) && creditTabs([], []).length === 0);
  const movies = creditsOf(works, episodes, "Movie").map((i) => i.Id);
  check("新的在前：首映日期，没有就看年份；都没有的排最后", JSON.stringify(movies) === JSON.stringify(["m2", "m3", "m1", "m4"]), movies);
  check("全部：作品混在一起按时间排，不含单集；单集那类单独列", JSON.stringify(creditsOf(works, episodes, "all").map((i) => i.Id)) === JSON.stringify(["m2", "s1", "m3", "m1", "m4", "v1"]) && JSON.stringify(creditsOf(works, episodes, "Episode").map((i) => i.Id)) === JSON.stringify(["g2", "g1"]), creditsOf(works, episodes, "all").map((i) => i.Id));
  check("作品、单集分开取：作品不含单集、单集只要单集", !WORK_TYPES.split(",").includes("Episode") && WORK_TYPES.split(",").includes("MusicVideo") && EPISODE_TYPES === "Episode");
  check("数量：「媒体库里 12 部 · 3 集」，没有单集不写", worksSummary(12, 3) === "媒体库里 12 部 · 3 集" && worksSummary(5, 0) === "媒体库里 5 部");
}

function detail(): void {
  console.log("详情页的更多信息：外部链接、预告片、几点播完、原名、标语、状态");
  const movie: BaseItem = {
    Id: "m1",
    Name: "示例影片",
    Type: "Movie",
    ProviderIds: { Imdb: "tt0000001", Tmdb: "123", Douban: "456", Tvdb: "abc" },
    ExternalUrls: [
      { Name: "TheMovieDb", Url: "https://www.themoviedb.org/movie/123" },
      { Name: "Trakt", Url: "https://trakt.tv/search/tmdb/123?id_type=movie" },
      { Name: "坏的", Url: "javascript:alert(1)" },
      { Name: "空", Url: "" },
    ],
  };
  const links = webLinks(movie);
  check("外部链接：服务器给的 + 按编号补上没给的；同一网站只留一个；豆瓣、IMDb、TMDB 在前", JSON.stringify(links.map((l) => l.name)) === JSON.stringify(["豆瓣", "IMDb", "TMDB", "Trakt"]), links);
  check("…补上的地址拼法对；服务器给的原样用；不是 http(s) 的不要", links[0].url === "https://movie.douban.com/subject/456/" && links[1].url === "https://www.imdb.com/title/tt0000001/" && links[2].url === "https://www.themoviedb.org/movie/123" && !links.some((l) => l.url.startsWith("javascript")), links);
  const series = webLinks({ Id: "s", Type: "Series", ProviderIds: { tmdb: "77", TVDB: "88", imdb: "bad" } });
  check("剧：TMDB 走 /tv、TheTVDB 走 dereferrer/series；键名不分大小写；格式不对的编号不拼", JSON.stringify(series) === JSON.stringify([{ name: "TMDB", url: "https://www.themoviedb.org/tv/77" }, { name: "TheTVDB", url: "https://thetvdb.com/dereferrer/series/88" }]), series);
  const person = webLinks({ Id: "p", Type: "Person", ProviderIds: { Imdb: "nm0000002", Tmdb: "9", Douban: "1" } });
  check("人物：IMDb 走 /name、TMDB 走 /person；豆瓣人物页格式没核过，不拼", JSON.stringify(person.map((l) => l.url)) === JSON.stringify(["https://www.imdb.com/name/nm0000002/", "https://www.themoviedb.org/person/9"]), person);
  check("单集：TMDB 拼不出（要剧的编号和季集），不拼", webLinks({ Id: "e", Type: "Episode", ProviderIds: { Tmdb: "5" } }).length === 0);
  check("只认 http / https", isWebUrl("https://a.example.test/x") && isWebUrl("http://a.example.test") && !isWebUrl("ftp://a.example.test") && !isWebUrl("https:// a") && !isWebUrl("") && !isWebUrl(null));

  const trailers = trailerLinks({ Id: "m", RemoteTrailers: [{ Name: "Official Trailer", Url: "https://www.youtube.com/watch?v=abc" }, { Url: "https://youtu.be/def" }, { Url: "https://www.youtube.com/watch?v=abc" }, { Url: "file:///etc/passwd" }] });
  check("网上的预告片：去重、只要 http(s)、没名字写「预告片」", JSON.stringify(trailers) === JSON.stringify([{ name: "Official Trailer", url: "https://www.youtube.com/watch?v=abc" }, { name: "预告片", url: "https://youtu.be/def" }]), trailers);
  const lots = trailerLinks({ Id: "m", RemoteTrailers: Array.from({ length: 9 }, (_, i) => ({ Url: `https://youtu.be/${i}` })) });
  check("网上的预告片最多 4 条（TMDB 常给十几条，胶囊会堆一大片）", lots.length === 4 && lots[0].url === "https://youtu.be/0", lots.length);
  check("网站名：YouTube（含 youtu.be）、认不出的写主机名", siteOf("https://youtu.be/def") === "YouTube" && siteOf("https://m.youtube.com/watch?v=1") === "YouTube" && siteOf("https://video.example.test/a") === "video.example.test");

  const now = new Date(2026, 10, 19, 21, 0);
  const film: BaseItem = { Id: "f", Type: "Movie", RunTimeTicks: 130 * TICKS_PER_MINUTE };
  check("几点播完：21:00 开始看 2 小时 10 分钟 → 23:10", endsAt(film, now) === "23:10", endsAt(film, now));
  check("看到一半：按剩下的算", endsAt({ ...film, UserData: { PlaybackPositionTicks: 100 * TICKS_PER_MINUTE } }, now) === "21:30");
  check("过了午夜：「次日 00:15」", endsAt({ ...film, RunTimeTicks: 195 * TICKS_PER_MINUTE }, now) === "次日 00:15", endsAt({ ...film, RunTimeTicks: 195 * TICKS_PER_MINUTE }, now));
  check("剧、不知道片长、看完了的进度（超出片长）当从头算", endsAt({ Id: "s", Type: "Series", RunTimeTicks: 1 }, now) === "" && endsAt({ Id: "x", Type: "Movie" }, now) === "" && endsAt({ ...film, UserData: { PlaybackPositionTicks: 999 * TICKS_PER_MINUTE } }, now) === "23:10");
  check("超过一天的不写", endsAt({ ...film, RunTimeTicks: 2000 * TICKS_PER_MINUTE }, now) === "");

  check("原名：和片名不一样才写（不分大小写）", originalTitleOf({ Id: "a", Name: "盗梦空间", OriginalTitle: "Inception" }) === "Inception" && originalTitleOf({ Id: "a", Name: "Inception", OriginalTitle: " inception " }) === "" && originalTitleOf({ Id: "a" }) === "");
  check("标语：第一条不空的", taglineOf({ Id: "a", Taglines: ["  ", "梦境之中"] }) === "梦境之中" && taglineOf({ Id: "a" }) === "");
  check("剧的状态：连载中 / 已完结，不认得的不写", seriesStatusText("Continuing") === "连载中" && seriesStatusText("ended") === "已完结" && seriesStatusText("Unknown") === "" && seriesStatusText(undefined) === "");
  const rows = infoRows({ Id: "s", Name: "示例剧", OriginalTitle: "Sample Show", Type: "Series", PremiereDate: "2019-04-14T00:00:00Z", EndDate: "2023-05-28T00:00:00Z", Status: "Ended", ProductionLocations: ["美国", " "], CriticRating: 87.4 });
  check("更多信息：首播、完结、状态、地区、影评人（烂番茄）；原名写在片名下面，这里不重复", JSON.stringify(rows) === JSON.stringify([{ label: "首播", value: "2019 年 4 月 14 日" }, { label: "完结", value: "2023 年 5 月 28 日" }, { label: "状态", value: "已完结" }, { label: "地区", value: "美国" }, { label: "影评人", value: "烂番茄 87%" }]), rows);
  const running = infoRows({ Id: "s", Type: "Series", EndDate: "2023-05-28T00:00:00Z", Status: "Continuing" });
  check("连载中的剧不写完结日期；电影写「上映」、单集写「播出」；评分不在 0–100 不写", JSON.stringify(running) === JSON.stringify([{ label: "状态", value: "连载中" }]) && infoRows({ Id: "m", Type: "Movie", PremiereDate: "2010-07-16" })[0].label === "上映" && infoRows({ Id: "e", Type: "Episode", PremiereDate: "2010-07-16" })[0].label === "播出" && infoRows({ Id: "m", Type: "Movie", CriticRating: 0 }).length === 0 && infoRows({ Id: "m", Type: "Movie", CriticRating: 150 }).length === 0, running);
}

function browse(): void {
  console.log("点类型 / 出品方 / 标签：同一类的片子");
  const g = genreBrowse({ Id: "m", Type: "Movie" }, " 科幻 ");
  check("电影的类型列电影；剧和单集的列剧；别的两样都列", g.query.includeItemTypes === "Movie" && g.query.genres === "科幻" && g.title === "科幻" && genreBrowse({ Id: "e", Type: "Episode" }, "剧情").query.includeItemTypes === "Series" && genreBrowse({ Id: "v", Type: "Video" }, "x").query.includeItemTypes === "Movie,Series", g);
  check("名字里的竖线换成空格（服务器拿竖线分隔多个）", genreBrowse({ Id: "m", Type: "Movie" }, "动作|冒险").query.genres === "动作 冒险" && tagBrowse("a|b").query.tags === "a b");
  const byId = studioBrowse({ Name: "某影业", Id: 42 });
  const byName = studioBrowse({ Name: "某|影业" });
  check("出品方：有 Id 按 Id 查，没有按名字", byId.query.studioIds === "42" && byId.query.studios === undefined && byName.query.studios === "某 影业" && byName.query.studioIds === undefined, [byId, byName]);
  check("出品方、标签：去掉空的和重名的、最多几个", JSON.stringify(studiosOf({ Id: "x", Studios: [{ Name: "甲", Id: 1 }, { Name: " 甲 " }, { Name: "" }, { Name: "乙" }] })) === JSON.stringify([{ Name: "甲", Id: 1 }, { Name: "乙" }]) && JSON.stringify(tagsOf({ Id: "x", Tags: ["a", "A", " ", "b"] })) === JSON.stringify(["a", "b"]) && tagsOf({ Id: "x", Tags: ["1", "2", "3"] }, 2).length === 2);
  check("所属合集：Id 是数字也行、没 Id 或没名字的不要", JSON.stringify(collectionsOf({ Id: "x", Collections: [{ Name: "三部曲", Id: 7 }, { Name: "无 Id" }, { Id: 8 }] })) === JSON.stringify([{ Id: "7", Name: "三部曲" }]));
  check("相似推荐：单集按整部剧取，别的按自己", similarSourceOf({ Id: "e", Type: "Episode", SeriesId: "s" }) === "s" && similarSourceOf({ Id: "e", Type: "Episode" }) === "e" && similarSourceOf({ Id: "m", Type: "Movie" }) === "m");
}

/** 假的搜索接口：记下每次要的；某一类可以设成出错 */
class FakeSearch implements SearchApi {
  calls: string[] = [];
  failing = new Set<string>();
  constructor(private readonly data: Record<string, BaseItem[]>) {}
  private page(key: string, start: number, limit: number): Promise<QueryResult<BaseItem>> {
    this.calls.push(`${key}@${start}+${limit}`);
    if (this.failing.has(key)) return Promise.reject(new Error(`${key} 出错`));
    const all = this.data[key] ?? [];
    return Promise.resolve({ Items: all.slice(start, start + limit), TotalRecordCount: all.length });
  }
  searchItems(_term: string, types: string, start: number, limit: number) {
    return this.page(types, start, limit);
  }
  persons(_term: string, start: number, limit: number) {
    return this.page("@persons", start, limit);
  }
}

async function search(): Promise<void> {
  console.log("搜索：一次搜所有类、分类、某一类翻页、搜索记录");
  check("要搜的词：去空白、并空格、最长 64 字", searchTermOf("  星际   穿越 ") === "星际 穿越" && searchTermOf(null) === "" && searchTermOf("x".repeat(100)).length === 64);
  const cut = searchTermOf("字".repeat(63) + "😀😀");
  check("截到 64 个字时不把 emoji 截成半个（半个会让地址编码出错）", Array.from(cut).length === 64 && cut.endsWith("😀") && (() => { try { encodeURIComponent(cut); return true; } catch { return false; } })(), cut.length);
  const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ Id: `${prefix}${i}`, Name: `${prefix}${i}` }));
  const api = new FakeSearch({ Movie: many("m", 25), Series: many("s", 2), "@persons": many("p", 3), Episode: [] });
  const seen: SearchProgress[] = [];
  const final = await searchAll(api, "星", (p) => void seen.push(p), 20);
  const groups = final.groups;
  check("每类一个请求（同时发）、每类先取 20 个", api.calls.length === SEARCH_KINDS.length && api.calls.includes("Movie@0+20") && api.calls.includes("@persons@0+20") && api.calls.includes("Video,MusicVideo@0+20"), api.calls);
  check("只留有结果的类，按电影、剧集、人物……的先后；总数是服务器给的", JSON.stringify(groups.map((g) => [g.kind, g.items.length, g.total])) === JSON.stringify([["movie", 20, 25], ["series", 2, 2], ["person", 3, 3]]), groups.map((g) => [g.kind, g.items.length, g.total]));
  check("每类回来就报一次进度（先回来的先画），最后一次没有还在等的", seen.length === SEARCH_KINDS.length && seen[0].pending.length === SEARCH_KINDS.length - 1 && seen[seen.length - 1].pending.length === 0 && final.pending.length === 0 && final.failed.length === 0, seen.map((p) => p.pending.length));
  check("分类：「全部」+「电影 25」……；只有一类时不要「全部」", JSON.stringify(searchTabs(groups).map((t) => t.label)) === JSON.stringify(["全部", "电影 25", "剧集 2", "人物 3"]) && JSON.stringify(searchTabs(groups.slice(0, 1)).map((t) => t.key)) === JSON.stringify(["movie"]) && searchTabs([]).length === 0);

  // 慢的那类不挡先回来的
  let release: () => void = () => undefined;
  const slow = new FakeSearch({ Movie: many("m", 1) });
  const realPersons = slow.persons.bind(slow);
  slow.persons = (term, start, limit) => new Promise((resolve) => (release = () => void realPersons(term, start, limit).then(resolve)));
  const early: SearchProgress[] = [];
  const pendingSearch = searchAll(slow, "x", (p) => void early.push(p));
  await new Promise<void>((r) => setTimeout(r, 10));
  check("搜人很慢：别的几类先回来、先能画（电影已经有了，人物还在等）", early.length === SEARCH_KINDS.length - 1 && early[early.length - 1].groups.length === 1 && JSON.stringify(early[early.length - 1].pending) === JSON.stringify(["person"]), early.map((p) => p.pending));
  release();
  await pendingSearch;

  const partly = new FakeSearch({ Movie: many("m", 1) });
  partly.failing.add("@persons");
  const some = await searchAll(partly, "x");
  check("搜人出错（旧服务器、没权限）：别的照样给，出错的类记下来", some.groups.length === 1 && some.groups[0].kind === "movie" && JSON.stringify(some.failed) === JSON.stringify(["person"]) && failedText(some.failed) === "人物没搜成", some);
  check("…给人看的「没搜成」不提人物（11-19 用户）：只有人物出错时什么都不说；别的类出错照样说", shownFailures(some.failed).length === 0 && JSON.stringify(shownFailures(["movie", "person", "series"])) === JSON.stringify(["movie", "series"]) && failedText(shownFailures(["person"])) === "");
  const emptyButFailed = new FakeSearch({});
  emptyButFailed.failing.add("Movie");
  const ef = await searchAll(emptyButFailed, "x");
  check("电影那类出错、别的都空：不是「没有找到」，要能看出有一类没搜成", ef.groups.length === 0 && JSON.stringify(ef.failed) === JSON.stringify(["movie"]) && ef.error instanceof Error, ef);
  const broken = new FakeSearch({});
  for (const k of SEARCH_KINDS) broken.failing.add(k.key === "person" ? "@persons" : k.types);
  const all = await searchAll(broken, "x");
  check("全都出错：每类都记下、给出第一个错误", all.failed.length === SEARCH_KINDS.length && (all.error as Error).message === "Movie 出错" && failedText(all.failed).startsWith("电影、剧集、人物"), all.error);
  check("只看一类时：片子 60 个一页往下翻；人物一次取 200 个、不翻页（开源版搜人不认 StartIndex）", JSON.stringify(kindPaging("movie")) === JSON.stringify({ size: 60, single: false }) && JSON.stringify(kindPaging("person")) === JSON.stringify({ size: 200, single: true }));

  const paging = new FakeSearch({ Movie: many("m", 70), "@persons": many("p", 5) });
  const second = await searchKind(paging, "x", "movie", 60, 60);
  const people = await searchKind(paging, "x", "person", 0, 60);
  check("只看一类时翻页：电影第二页从 60 开始；人物走搜人的接口", second.Items.length === 10 && second.TotalRecordCount === 70 && people.Items.length === 5 && paging.calls.join() === "Movie@60+60,@persons@0+60", paging.calls);
  const odd = new FakeSearch({});
  odd.searchItems = () => Promise.resolve({ Items: [{ Id: "a" }], TotalRecordCount: 0 } as QueryResult<BaseItem>);
  const oddGroups = (await searchAll(odd, "x")).groups;
  check("服务器总数给小了（0）：至少按拿到的个数算", oddGroups.length > 0 && oddGroups[0].total === 1, oddGroups);

  const h = new SearchHistory(memoryStore());
  h.add(" 星际 ");
  h.add("盗梦");
  h.add("Inception");
  h.add("inception");
  h.add("  ");
  check("搜索记录：新的在前、不分大小写去重（留新写法）、空的不记", JSON.stringify(h.list()) === JSON.stringify(["inception", "盗梦", "星际"]), h.list());
  h.remove("盗梦");
  check("删掉一个", JSON.stringify(h.list()) === JSON.stringify(["inception", "星际"]));
  for (let i = 0; i < 20; i++) h.add(`词${i}`);
  check(`最多记 ${HISTORY_MAX} 个`, h.list().length === HISTORY_MAX && h.list()[0] === "词19");
  h.clear();
  check("清空", h.list().length === 0);
  const dirty = memoryStore();
  dirty.set("emby.searchHistory", ["好的", 3, null, "  ", "x".repeat(80)]);
  check("读回来的乱值收干净", JSON.stringify(new SearchHistory(dirty).list()) === JSON.stringify(["好的", "x".repeat(64)]));
}

async function main(): Promise<void> {
  cast();
  facts();
  credits();
  detail();
  browse();
  await search();
  console.log(`\n${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
}

void main();
