// 离线自测：自定义首页（core/home.ts）——有哪些栏、默认顺序、用户排过的顺序、藏起来的、新加 / 删掉的媒体库、存取。
//   npx -y -p tsx tsx _selftest/emby-home.test.ts
// 不验证：首页的样子、拖动排序在真机上好不好用——那些要真机。

import { ARC_COUNT, DEFAULT_LAYOUT, HomeLayoutStore, arcCardSize, arcPose, arcRel, arcSettle, continueLine, dragIntent, heroLine, homeSections, latestSectionId, libraryGridOf, libraryIcon, libraryKindLabel, sameOrder, sanitizeLayout, withOrder, withVisible } from "../Emby/core/home";
import type { KeyValueStore } from "../Emby/core/store";
import type { BaseItem } from "../Emby/core/types";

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

function memoryStore(): KeyValueStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get<T>(key: string): T | null {
      return data.has(key) ? (JSON.parse(JSON.stringify(data.get(key))) as T) : null;
    },
    set<T>(key: string, value: T): void {
      data.set(key, value);
    },
    remove(key: string): void {
      data.delete(key);
    },
  };
}

const VIEWS = [
  { Id: "v-movies", Name: "电影" },
  { Id: "v-tv", Name: "剧集" },
];

const ids = (layout = DEFAULT_LAYOUT, views = VIEWS, onlyVisible = false) =>
  homeSections(layout, views)
    .filter((s) => !onlyVisible || s.visible)
    .map((s) => s.id);

function main(): void {
  console.log("默认的首页");
  check("默认顺序：大图 → 继续观看 → 下一集 → 我的媒体库 → 各库最新 → 收藏 → 随便看看", JSON.stringify(ids()) === JSON.stringify(["hero", "resume", "nextUp", "libraries", "latest:v-movies", "latest:v-tv", "favorites", "random"]), ids());
  check("「随便看看」默认藏着，别的都显示", JSON.stringify(ids(DEFAULT_LAYOUT, VIEWS, true)) === JSON.stringify(["hero", "resume", "nextUp", "libraries", "latest:v-movies", "latest:v-tv", "favorites"]));
  const s = homeSections(DEFAULT_LAYOUT, VIEWS);
  check("每栏有名字；「最新」带媒体库名和它的 Id", s.find((x) => x.id === "latest:v-tv")?.title === "最新 · 剧集" && s.find((x) => x.id === "latest:v-tv")?.viewId === "v-tv" && s.find((x) => x.id === "hero")?.title === "大图推荐" && latestSectionId("x") === "latest:x");

  console.log("用户排过的顺序、藏起来的");
  const mine = withOrder(DEFAULT_LAYOUT, ["latest:v-tv", "resume", "hero"]);
  check("排过的在前，没排过的按默认顺序接在后面", JSON.stringify(ids(mine)) === JSON.stringify(["latest:v-tv", "resume", "hero", "nextUp", "libraries", "latest:v-movies", "favorites", "random"]), ids(mine));
  const hidden = withVisible(withVisible(mine, "hero", false), "random", true);
  check("藏起来 / 打开", !homeSections(hidden, VIEWS).find((x) => x.id === "hero")?.visible && homeSections(hidden, VIEWS).find((x) => x.id === "random")?.visible === true);
  check("…再打开一次不重复记", withVisible(withVisible(DEFAULT_LAYOUT, "hero", false), "hero", false).hidden.filter((h) => h === "hero").length === 1);
  check("排序去重", JSON.stringify(withOrder(DEFAULT_LAYOUT, ["resume", "resume", "hero"]).order) === JSON.stringify(["resume", "hero"]));
  // 自定义页的列表在开关、恢复默认时也会变：顺序没动就别存成「定死的顺序」
  check("顺序没动（只是开关 / 恢复默认）：不算改顺序", sameOrder(DEFAULT_LAYOUT, VIEWS, ids()) && sameOrder(mine, VIEWS, ids(mine)));
  check("…真拖过：算改了；少一栏（含少了最后一栏）、多一栏也算", !sameOrder(DEFAULT_LAYOUT, VIEWS, ["resume", "hero", ...ids().slice(2)]) && !sameOrder(DEFAULT_LAYOUT, VIEWS, ids().slice(1)) && !sameOrder(DEFAULT_LAYOUT, VIEWS, ids().slice(0, -1)) && !sameOrder(DEFAULT_LAYOUT, VIEWS, [...ids(), "x"]));

  console.log("媒体库变了");
  const withNew = ids(mine, [...VIEWS, { Id: "v-anime", Name: "动画" }]);
  check("服务器上新加的媒体库：接在后面、显示", withNew.includes("latest:v-anime") && withNew.indexOf("latest:v-anime") > withNew.indexOf("latest:v-movies") && homeSections(mine, [...VIEWS, { Id: "v-anime", Name: "动画" }]).find((x) => x.id === "latest:v-anime")?.visible === true, withNew);
  const removed = ids(withOrder(DEFAULT_LAYOUT, ["latest:v-gone", "resume"]), VIEWS);
  check("已经没有的媒体库：存的顺序里有也不出现", !removed.includes("latest:v-gone") && removed[0] === "resume", removed);
  check("没有媒体库：只剩固定的几栏", JSON.stringify(ids(DEFAULT_LAYOUT, [])) === JSON.stringify(["hero", "resume", "nextUp", "libraries", "favorites", "random"]));

  console.log("存取");
  check("读回来的乱值收成合法的", JSON.stringify(sanitizeLayout({ order: ["a", 1, "a", "", null], hidden: "x" })) === JSON.stringify({ order: ["a"], hidden: ["random"] }) && JSON.stringify(sanitizeLayout(null)) === JSON.stringify(DEFAULT_LAYOUT));
  const store = memoryStore();
  const a = new HomeLayoutStore(store);
  const seen: string[][] = [];
  a.subscribe((l) => seen.push(l.order));
  a.set(withOrder(a.value, ["favorites", "hero"]));
  check("改了马上存、通知首页", JSON.stringify((store.data.get("emby.home") as { order: string[] }).order) === JSON.stringify(["favorites", "hero"]) && seen.length === 1);
  const b = new HomeLayoutStore(store);
  check("下次打开读回来", JSON.stringify(b.value.order) === JSON.stringify(["favorites", "hero"]));
  b.reset();
  check("恢复默认", JSON.stringify(b.value) === JSON.stringify(DEFAULT_LAYOUT));

  console.log("首页的弧形轮播（11-19）：卡片多大、离中间差几张、弧线上的样子、松手停哪张、横滑还是竖滑；大图那行小字、卡片小字、媒体库图标");
  const phone = arcCardSize(402);
  check("卡片：手机宽 = 屏宽 × 0.6、高 = 宽 × 1.45、相邻两张差 宽 × 0.62（402 宽 → 241 × 349、间距 149）", phone.width === 241 && phone.height === 349 && phone.step === 149, phone);
  check("…宽屏最宽 300", arcCardSize(1024).width === 300 && arcCardSize(1024).height === 435 && arcCardSize(1024).step === 186, arcCardSize(1024));
  check("放 5 部", ARC_COUNT === 5);
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
  check("离中间差几张：右边正、左边负，首尾相接（5 张里第 4 张在第 0 张左边）", arcRel(0, 0, 5) === 0 && arcRel(1, 0, 5) === 1 && arcRel(4, 0, 5) === -1 && arcRel(3, 0, 5) === -2 && arcRel(2, 0, 5) === 2 && arcRel(0, 4, 5) === 1);
  check("…拖到一半（小数）也接得上；4 张时对面那张在接缝上（-2）；没有卡片是 0", near(arcRel(0, 4.6, 5), 0.4) && near(arcRel(1, 0.3, 5), 0.7) && arcRel(2, 0, 4) === -2 && arcRel(0, 0, 0) === 0, [arcRel(0, 4.6, 5), arcRel(1, 0.3, 5)]);
  const mid = arcPose(0, 149, 5);
  check("正中间：不动、不沉、不缩、不斜、不透明、最上层", mid.dx === 0 && mid.dy === 0 && mid.scale === 1 && mid.rotation === 0 && mid.opacity === 1 && mid.z === 100, mid);
  const r1 = arcPose(1, 149, 5);
  const l1 = arcPose(-1, 149, 5);
  check("旁边一张：挪一个间距、沉 26、缩到 0.83、往外斜 7°、70% 不透明、下一层", r1.dx === 149 && r1.dy === 26 && near(r1.scale, 0.83) && r1.rotation === 7 && near(r1.opacity, 0.7) && r1.z === 90, r1);
  check("…左右对称：沉得一样、缩得一样，斜的方向相反", l1.dx === -149 && l1.dy === r1.dy && l1.scale === r1.scale && l1.rotation === -7 && l1.opacity === r1.opacity, l1);
  const r2 = arcPose(2, 149, 5);
  check("隔一张：沉 104（越往外越陡）、缩到 0.66、斜 14°，靠近接缝开始变淡", r2.dy === 104 && near(r2.scale, 0.66) && r2.rotation === 14 && near(r2.opacity, 0.4 * (0.5 / 0.7)) && r2.z === 80, r2);
  check("…接缝上（4 张时的 ±2）完全透明，转圈换边看不出来", arcPose(-2, 149, 4).opacity === 0 && arcPose(1, 149, 4).opacity > 0.6);
  check("…再往外不再变：沉、缩、斜都封顶在 2.2 张", near(arcPose(3, 100, 8).dy, 26 * 2.2 * 2.2) && near(arcPose(3, 100, 8).scale, 1 - 0.17 * 2.2) && near(arcPose(3, 100, 8).rotation, 7 * 2.2));
  check("…半张之间是连着的（拖动时平滑过渡）", near(arcPose(0.5, 149, 5).dy, 6.5) && near(arcPose(0.5, 149, 5).scale, 1 - 0.085) && arcPose(0.5, 149, 5).dx === 74.5);
  check("松手：拖不到三成多回原位；超过三成多就换一张（往左拖是下一张）", arcSettle(0, 5, -50, -50, 149) === 0 && arcSettle(0, 5, -53, -53, 149) === 1 && arcSettle(2, 5, 0, 0, 149) === 2);
  check("…往右拖是上一张，首尾相接（第 0 张往右是第 4 张；第 4 张往左回到第 0 张）", arcSettle(0, 5, 60, 60, 149) === 4 && arcSettle(4, 5, -150, -150, 149) === 0);
  check("…甩得快按预计落点算（轻轻一甩也能换；甩得远能跳几张）", arcSettle(0, 5, -10, -200, 149) === 1 && arcSettle(0, 5, -20, -400, 149) === 3);
  check("…往回甩（预计落点比现在近）按现在拖到哪算；只有一张时不动", arcSettle(0, 5, -120, -30, 149) === 1 && arcSettle(0, 1, -500, -500, 149) === 0);
  check("横滑还是竖滑：动得不够多先不定；横着为主是左右滑，竖着为主（含一样多）是滚页面", dragIntent(3, 2) === null && dragIntent(10, 2) === "swipe" && dragIntent(-8, 5) === "swipe" && dragIntent(2, 10) === "scroll" && dragIntent(6, 6) === "scroll" && dragIntent(0, -7) === "scroll");
  const line = heroLine({ Genres: ["科幻", "冒险", "动作"], ProductionYear: 2024, CommunityRating: 8.06 });
  check("大图那行：类型最多两个 · 年份 · 评分", line === "科幻 · 冒险 · 2024 · ★ 8.1", line);
  check("…空的类型去掉、没评分不写、什么都没有是空串", heroLine({ Genres: [" ", "剧情"], ProductionYear: 2019 }) === "剧情 · 2019" && heroLine({ CommunityRating: 0 }) === "");
  const T = 10_000_000;
  const ep = { Id: "e", Type: "Episode", Name: "重逢", ParentIndexNumber: 2, IndexNumber: 5, RunTimeTicks: 45 * 60 * T } as BaseItem;
  const epHalf = continueLine({ ...ep, UserData: { PlaybackPositionTicks: 22 * 60 * T } } as BaseItem);
  check("单集看了一半：S2E5 · 还剩多久", epHalf === "S2E5 · 还剩 23 分钟", epHalf);
  check("…还没看的（下一集）：S2E5 · 集名", continueLine(ep) === "S2E5 · 重逢", continueLine(ep));
  const movie = { Id: "m", Type: "Movie", Name: "电影", ProductionYear: 2023, RunTimeTicks: 130 * 60 * T } as BaseItem;
  const movieHalf = continueLine({ ...movie, UserData: { PlaybackPositionTicks: 70 * 60 * T } } as BaseItem);
  check("电影看了一半写还剩多久；没看过写年份和片长", movieHalf === "还剩 60 分钟" && continueLine(movie) === "2023 · 2小时10分钟", [movieHalf, continueLine(movie)]);
  const g402 = libraryGridOf(402);
  const g1024 = libraryGridOf(1024);
  check("媒体库页网格：手机两列（402 宽 → 每格 179 × 111）、宽屏三列（1024 → 322 × 200），宽取整、加上缝和留白不超屏宽", g402.columns === 2 && g402.width === 179 && g402.height === 111 && g1024.columns === 3 && g1024.width === 322 && g1024.height === 200 && g402.width * 2 + 12 + 32 <= 402 && g1024.width * 3 + 24 + 32 <= 1024, [g402, g1024]);
  check("…正好 700 宽算宽屏", libraryGridOf(700).columns === 3 && libraryGridOf(699).columns === 2);
  check("媒体库类型的小字：电影 / 剧集 / 合集 / 音乐视频 / 家庭视频，认不出的不写（不分大小写）", libraryKindLabel("movies") === "电影" && libraryKindLabel("TVShows") === "剧集" && libraryKindLabel("boxsets") === "合集" && libraryKindLabel("musicvideos") === "音乐视频" && libraryKindLabel("homevideos") === "家庭视频" && libraryKindLabel("mixed") === "" && libraryKindLabel(undefined) === "");
  check("媒体库图标按类型（不分大小写）：电影 / 剧 / 合集 / 其他", libraryIcon("movies") === "film" && libraryIcon("TVShows") === "tv" && libraryIcon("boxsets") === "square.stack" && libraryIcon(undefined) === "folder" && libraryIcon("mixed") === "folder");

  console.log(`\n${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
}

main();
