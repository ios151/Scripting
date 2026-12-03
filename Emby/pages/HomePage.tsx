// 首页（2026-11-18 用户要的第 1 项「首页和自定义首页」；11-19 按「太丑、太普通」重做成沉浸式，部件见 HomeParts.tsx）：
//   大图推荐（最近加入的、带剧照，左右滑动翻页）→ 继续观看 → 下一集 → 我的媒体库 → 各媒体库的最新 → 收藏 →（随便看看，默认藏着）
//   最上面是弧形轮播（正中间一张最大最高，两边沿弧线排开；左右滑跟手、松手弹到最近一张），从导航栏按钮下面开始，见 HomeParts.tsx。
//   整页背景是正中间那部的高清海报：只有背景订阅 focus 信号，换背景不重画首页；左右滑的时候锁住页面滚动。
//   哪些栏显示、什么顺序：右上角「自定义」（core/home.ts 管顺序和藏起来的，存 Storage）。只取显示着的栏的数据。
//   下拉刷新；看完一段回来也会刷新；自定义里新打开的栏马上取（只取它，不重取整页）。

import { Button, Image, Menu, Navigation, NavigationLink, NavigationStack, Rectangle, ScrollView, VStack, ZStack, useEffect, useMemo, useRef, useState } from "scripting";

import type { Session } from "../core/client";
import { homeSections, type HomeSection } from "../core/home";
import { describe } from "../core/http";
import { isVideoLibrary } from "../core/library";
import type { BaseItem } from "../core/types";
import { openAddLibrary } from "./AddLibraryPage";
import { EmptyHint, LoadFooter } from "./components";
import { openDirectSheet } from "./DirectPage";
import { HomeCustomizePage } from "./HomeCustomizePage";
import { Signal } from "../core/signal";
import { ContinueCard, FocusBackdrop, HOME_BG, HeroArc, HeroArcPlaceholder, HomeRow, LibraryTile, PosterTile, arcItemsOf, hasKeyArt } from "./HomeParts";
import { ItemsPage } from "./ItemsPage";
import { destinationFor } from "./nav";
import { runtime, useAccounts, useWatched } from "./runtime";
import { Welcome } from "./SourceParts";
import { PageBackdrop } from "./theme";

/** 右上角「+」：添加媒体库、播放链接或文件 */
function AddMenu() {
  return (
    <Menu label={<Image systemName="plus" />}>
      <Button title="添加媒体库" systemImage="server.rack" action={() => openAddLibrary()} />
      <Button title="播放链接或文件" systemImage="link" action={openDirectSheet} />
    </Menu>
  );
}

/** 首页：有正在用的媒体库就是它的首页；没有（还没添加 / 登录失效）是欢迎页（2026-11-18：打开不用先登录） */
export function HomePage({ session }: { session: Session | null }) {
  return session ? <LibraryHome /> : <WelcomeHome />;
}

function WelcomeHome() {
  const dismiss = Navigation.useDismiss(); // Tab 根页面：关掉 = 退出脚本
  const accounts = useAccounts();
  return (
    <NavigationStack>
      <ZStack>
        <PageBackdrop />
        <ScrollView navigationTitle="首页" navigationBarTitleDisplayMode="inline" toolbar={{ topBarLeading: [<Button key="close" title="关闭" action={() => dismiss()} />] }}>
          <Welcome accounts={accounts} />
        </ScrollView>
      </ZStack>
    </NavigationStack>
  );
}

function LibraryHome() {
  const rt = runtime();
  const client = rt.client;
  const dismiss = Navigation.useDismiss(); // Tab 根页面：关掉 = 退出脚本（整个 App 是 present 出来的）
  const [layout, setLayout] = useState(rt.home.value);
  const [views, setViews] = useState<BaseItem[] | null>(null);
  /** 每一栏的内容（按栏的 id） */
  const [data, setData] = useState<Record<string, BaseItem[]>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  /** 整页背景是哪部（轮播设，只有背景订阅） */
  const focus = useMemo(() => new Signal<string | null>(null), []);
  /** 在轮播上左右滑的时候锁住页面滚动 */
  const [locked, setLocked] = useState(false);
  const token = useRef(0);

  const fetchSection = (s: HomeSection): Promise<BaseItem[]> => {
    switch (s.kind) {
      case "hero":
        return client.featured(16).then((items) => items.filter(hasKeyArt).slice(0, 8));
      case "resume":
        return client.resume(20);
      case "nextUp":
        return client.nextUp(20);
      case "favorites":
        return client.favorites(30);
      case "random":
        return client.random(20);
      case "latest":
        return client.latest(s.viewId, 16);
      default:
        return Promise.resolve([]); // 我的媒体库：用 views
    }
  };

  /** 取这几栏的内容（一栏取失败不连累别的栏） */
  const fetchAll = (sections: HomeSection[]) => Promise.all(sections.map(async (s) => [s.id, await fetchSection(s).catch(() => [] as BaseItem[])] as const));

  const load = async () => {
    const mine = ++token.current;
    setLoading(true);
    setError("");
    try {
      const v = (await client.views()).filter(isVideoLibrary);
      if (mine !== token.current) return;
      setViews(v);
      const results = await fetchAll(homeSections(rt.home.value, v).filter((s) => s.visible && s.kind !== "libraries"));
      if (mine !== token.current) return;
      // 合进去而不是整个换掉：取的这会儿自定义里新打开的栏可能已经先取到了（藏着的栏留着旧的也不显示）
      setData((d) => ({ ...d, ...Object.fromEntries(results) }));
    } catch (e) {
      if (mine === token.current) setError(describe(e) || "加载失败");
    } finally {
      if (mine === token.current) setLoading(false);
    }
  };

  /** 自定义改了布局：只取新显示出来、还没取过的栏（调顺序、藏起来不用重取整页）；整页还没取完时由那次一起取 */
  const loadMissing = async () => {
    if (!views) return;
    const missing = homeSections(layout, views).filter((s) => s.visible && s.kind !== "libraries" && !(s.id in data));
    if (missing.length === 0) return;
    const mine = token.current;
    const results = await fetchAll(missing);
    if (mine !== token.current) return; // 这期间整页重取过了
    setData((d) => ({ ...d, ...Object.fromEntries(results) }));
  };

  useEffect(() => {
    void load();
    return rt.home.subscribe(setLayout);
  }, []);
  useWatched(() => void load());
  useEffect(() => {
    void loadMissing();
  }, [layout]);

  const sections = views ? homeSections(layout, views).filter((s) => s.visible) : [];
  const empty = views !== null && !loading && sections.every((s) => (s.kind === "libraries" ? views.length === 0 : (data[s.id] ?? []).length === 0));

  /** 轮播放哪几部；有轮播时整页背景跟着正中间那部 */
  const arcItems = useMemo(() => arcItemsOf(data.hero ?? []), [data.hero]);
  const arcShown = sections.some((s) => s.kind === "hero") && arcItems.length > 0;
  const wideWidth = Math.min(300, Math.round((Device.sceneBounds?.width || Device.screen.width) * 0.76));

  /** 媒体库列表到了才能自定义（各媒体库的「最新」栏要按它列出来） */
  const customize = () => {
    if (views) void Navigation.present({ element: <HomeCustomizePage views={views} /> });
  };

  const renderSection = (s: HomeSection) => {
    const items = data[s.id] ?? [];
    switch (s.kind) {
      case "hero":
        if (data.hero === undefined) return <HeroArcPlaceholder key={s.id} />;
        return arcItems.length > 0 ? <HeroArc key={s.id} items={arcItems} focus={focus} onLock={setLocked} /> : null;
      case "libraries":
        return views && views.length > 0 ? (
          <HomeRow key={s.id} title={s.title}>
            {views.map((view) => (
              <NavigationLink key={view.Id} destination={<ItemsPage parent={view} />} buttonStyle="plain">
                <LibraryTile view={view} width={168} height={100} />
              </NavigationLink>
            ))}
          </HomeRow>
        ) : null;
      case "resume":
      case "nextUp":
        return items.length > 0 ? (
          <HomeRow key={s.id} title={s.title}>
            {items.map((item) => (
              <NavigationLink key={item.Id} destination={destinationFor(item)} buttonStyle="plain">
                <ContinueCard item={item} width={wideWidth} />
              </NavigationLink>
            ))}
          </HomeRow>
        ) : null;
      default: {
        if (items.length === 0) return null;
        // 最新：标题带「›」，点了进这个媒体库
        const library = s.kind === "latest" ? views?.find((v) => v.Id === s.viewId) : undefined;
        return (
          <HomeRow key={s.id} title={s.title} destination={library ? <ItemsPage parent={library} /> : undefined}>
            {items.map((item) => (
              <NavigationLink key={item.Id} destination={destinationFor(item)} buttonStyle="plain">
                <PosterTile item={item} width={116} />
              </NavigationLink>
            ))}
          </HomeRow>
        );
      }
    }
  };

  return (
    <NavigationStack>
      <ZStack
        navigationTitle=""
        navigationBarTitleDisplayMode="inline"
        toolbar={{
          topBarLeading: [<Button key="close" title="关闭" action={() => dismiss()} />],
          topBarTrailing: [<AddMenu key="add" />, <Button key="customize" title="自定义" systemImage="slider.horizontal.3" disabled={views === null} action={customize} />],
        }}
        toolbarBackgroundVisibility={{ visibility: "hidden", bars: ["navigationBar"] }}
        toolbarColorScheme={{ colorScheme: "dark", bars: ["navigationBar"] }}
      >
        {arcShown ? <FocusBackdrop items={arcItems} focus={focus} /> : <Rectangle fill={HOME_BG} frame={{ maxWidth: "infinity", maxHeight: "infinity" }} ignoresSafeArea />}
        <ScrollView refreshable={load} scrollDisabled={locked}>
          <VStack alignment="leading" spacing={28} padding={{ top: 8, bottom: 36 }}>
            {sections.map(renderSection)}
            {empty ? <EmptyHint icon="film.stack" lines={["暂无内容"]} /> : null}
            <LoadFooter loading={loading && views === null} error={error} onRetry={() => void load()} />
          </VStack>
        </ScrollView>
      </ZStack>
    </NavigationStack>
  );
}
