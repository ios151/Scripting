// 人物页（2026-11-19 第 3 项「搜索、详情和人物」）：详情页的演职员、搜索结果里的人点进来。
//   上面：照片 + 名字 + 出生（几岁）/ 去世（享年）/ 出生地 + 媒体库里几部；收藏（Emby 的收藏对人也管用）、外部链接（IMDb / TMDB）。
//   中间：简介，点一下展开。下面：这个人在媒体库里的作品，按电影 / 剧集 / 其他视频分，新的在前；
//   单集另取另算（已经以整部剧出现的不列，剩下的用横图），免得常驻演员的几百集把电影挤没（core/people.ts）。
// 资料和作品分两路取，资料先回来先画；收藏照详情页的办法：比请求晚的本地修改优先（2026-11-19 审查）。
// 外观照详情页：照片糊成背景，深色沉浸，隐藏 Tab 栏。推进来的页面不调 useDismiss（会关掉整个脚本）。

import { Button, HStack, ScrollView, Spacer, Text, VStack, ZStack, useEffect, useRef, useState } from "scripting";

import { webLinks } from "../core/detail";
import { describe } from "../core/http";
import { posterUrl } from "../core/library";
import { EPISODE_TYPES, WORK_TYPES, creditTabs, creditsOf, guestEpisodes, personFacts, todayYmd, worksSummary, type CreditKind } from "../core/people";
import type { BaseItem, UserItemData } from "../core/types";
import { CardImage, ChipRow, EmptyHint, ItemGrid, LoadFooter } from "./components";
import { WebPills } from "./DetailParts";
import { destinationFor } from "./nav";
import { runtime, showToast, useWatched } from "./runtime";
import { CoverBackdrop, INK, Pill, SIDE } from "./theme";

/** 作品、单集各最多取这么多（再多写一句） */
const MAX_WORKS = 300;

function image() {
  const client = runtime().client;
  return (id: string, type: Parameters<typeof client.imageUrl>[1], options?: Parameters<typeof client.imageUrl>[2]) => client.imageUrl(id, type, options);
}

export function PersonPage({ seed }: { seed: BaseItem }) {
  const client = runtime().client;
  const [person, setPerson] = useState<BaseItem>(seed);
  /** 作品（电影 / 剧 / 其他视频）；null = 还没取回来 */
  const [works, setWorks] = useState<BaseItem[] | null>(null);
  /** 单集（去掉已经以整部剧出现的） */
  const [episodes, setEpisodes] = useState<BaseItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<"all" | CreditKind | "">("");
  const [bioOpen, setBioOpen] = useState(false);
  const alive = useRef(true);
  /** 每次加载一个号：重试和看完回来的刷新同时在路上时，旧的晚回来别盖掉新的 */
  const infoToken = useRef(0);
  const worksToken = useRef(0);
  /** 用户刚点过的收藏：比它早发出去的资料请求回来时，别把按钮改回去（同详情页） */
  const edit = useRef<{ at: number; data: Partial<UserItemData> }>({ at: 0, data: {} });

  const loadInfo = async () => {
    const mine = ++infoToken.current;
    const startedAt = Date.now();
    try {
      const full = await client.item(seed.Id);
      if (!alive.current || mine !== infoToken.current) return;
      if (edit.current.at > startedAt) full.UserData = { ...full.UserData, ...edit.current.data };
      setPerson(full);
    } catch {
      /* 资料没取到：照片和名字用进来时带的，作品照样列 */
    }
  };

  const loadWorks = async () => {
    const mine = ++worksToken.current;
    setLoading(true);
    setError("");
    const [main, eps] = await Promise.allSettled([client.personItems(seed.Id, WORK_TYPES, MAX_WORKS), client.personItems(seed.Id, EPISODE_TYPES, MAX_WORKS)]);
    if (!alive.current || mine !== worksToken.current) return;
    if (main.status === "fulfilled") {
      setWorks(main.value.Items);
      setTotal(Math.max(main.value.TotalRecordCount, main.value.Items.length));
      setEpisodes(eps.status === "fulfilled" ? guestEpisodes(eps.value.Items, main.value.Items) : []);
    } else {
      setError(describe(main.reason) || "作品没取到");
    }
    setLoading(false);
  };

  const load = () => {
    void loadInfo();
    void loadWorks();
  };

  useEffect(() => {
    alive.current = true;
    load();
    return () => {
      alive.current = false;
    };
  }, [seed.Id]);
  useWatched(load); // 从这里点开放完回来：看过的对勾、进度条要更新

  const favorite = person.UserData?.IsFavorite === true;
  const toggleFavorite = async () => {
    try {
      const data = await client.setFavorite(person.Id, !favorite);
      edit.current = { at: Date.now(), data: { IsFavorite: data.IsFavorite } };
      if (!alive.current) return;
      setPerson((p) => ({ ...p, UserData: { ...p.UserData, IsFavorite: data.IsFavorite } }));
      showToast(data.IsFavorite ? "已收藏" : "已取消收藏");
    } catch (e) {
      if (alive.current) showToast(describe(e) || "没改成");
    }
  };

  const img = image();
  const photo = posterUrl(person, img, 480);
  const facts = personFacts(person, todayYmd());
  const links = webLinks(person);
  const list = works ?? [];
  const tabs = creditTabs(list, episodes);
  const kind = tabs.some((t) => t.key === picked) ? (picked as "all" | CreditKind) : (tabs[0]?.key ?? "all");
  const shown = creditsOf(list, episodes, kind);

  return (
    <ZStack
      navigationTitle={person.Name ?? ""}
      navigationBarTitleDisplayMode="inline"
      toolbarBackgroundVisibility={{ visibility: "hidden", bars: ["navigationBar"] }}
      toolbarColorScheme={{ colorScheme: "dark", bars: ["navigationBar"] }}
      toolbarVisibility={{ visibility: "hidden", bars: ["tabBar"] }}
      frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
    >
      <CoverBackdrop url={posterUrl(person, img, 48)} />
      <ScrollView environments={{ colorScheme: "dark" }}>
        <VStack alignment="leading" spacing={16} padding={{ top: 8, bottom: 40 }}>
          {/* 照片 + 资料 */}
          <HStack alignment="top" spacing={14} padding={{ horizontal: SIDE }}>
            <CardImage url={photo} width={110} height={165} icon="person.fill" />
            <VStack alignment="leading" spacing={8} frame={{ maxWidth: "infinity", alignment: "leading" }}>
              <Text font="title2" fontWeight="bold" foregroundStyle={INK.strong} lineLimit={2}>
                {person.Name ?? ""}
              </Text>
              {facts.map((row) => (
                <HStack key={row.label} alignment="top" spacing={6}>
                  <Text font="footnote" foregroundStyle={INK.soft}>
                    {row.label}
                  </Text>
                  <Text font="footnote" foregroundStyle={INK.strong} frame={{ maxWidth: "infinity", alignment: "leading" }}>
                    {row.value}
                  </Text>
                </HStack>
              ))}
              {works !== null ? (
                <Text font="footnote" foregroundStyle={INK.soft}>
                  {worksSummary(total, episodes.length)}
                </Text>
              ) : null}
            </VStack>
          </HStack>

          {/* 收藏 + 外部链接 */}
          <VStack alignment="leading" spacing={8} padding={{ horizontal: SIDE }}>
            <HStack>
              <Pill icon={favorite ? "heart.fill" : "heart"} text={favorite ? "已收藏" : "收藏"} active={favorite} onPress={() => void toggleFavorite()} />
              <Spacer />
            </HStack>
            {links.length > 0 ? <WebPills links={links} /> : null}
          </VStack>

          {/* 简介：点一下展开 */}
          {person.Overview ? (
            <Button buttonStyle="plain" action={() => setBioOpen(!bioOpen)}>
              <Text
                font="subheadline"
                foregroundStyle={INK.body}
                lineLimit={bioOpen ? undefined : 5}
                multilineTextAlignment="leading"
                padding={{ horizontal: SIDE }}
                frame={{ maxWidth: "infinity", alignment: "leading" }}
                contentShape="rect"
              >
                {person.Overview}
              </Text>
            </Button>
          ) : null}

          {/* 作品 */}
          {tabs.length > 1 ? (
            <VStack padding={{ horizontal: SIDE }}>
              <ChipRow items={tabs.map((t) => ({ key: t.key, label: t.label }))} selected={kind} onSelect={(key) => setPicked(key as "all" | CreditKind)} />
            </VStack>
          ) : null}
          {works !== null && list.length === 0 && episodes.length === 0 && !error ? (
            <EmptyHint icon="film" lines={["媒体库里还没有这个人的作品"]} />
          ) : (
            <ItemGrid items={shown} kind={kind === "Episode" ? "thumb" : "poster"} destinationFor={destinationFor} />
          )}
          {total > list.length && list.length > 0 ? (
            <Text font="caption" foregroundStyle={INK.faint} padding={{ horizontal: SIDE }}>
              {`作品太多，只列出最新的 ${list.length} 部`}
            </Text>
          ) : null}
          <LoadFooter loading={loading && works === null} error={error} onRetry={() => void loadWorks()} />
        </VStack>
      </ScrollView>
    </ZStack>
  );
}
