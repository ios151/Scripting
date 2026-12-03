// 海报墙的卡片：海报 / 横图 / 列表三种，角标（4K、DV、HDR、Atmos，看过的勾、剧还剩几集、看到哪），长按标看过 / 收藏。
// 页面见 ItemsPage.tsx，排序筛选的逻辑见 core/wall.ts。

import { Button, HStack, Image, LazyVGrid, NavigationLink, Spacer, Text, VStack, ZStack, type VirtualNode } from "scripting";

import { cardSubtitle, cardTitle, posterUrl, thumbUrl } from "../core/library";
import { playedFraction } from "../core/resume";
import type { BaseItem } from "../core/types";
import type { WallView } from "../core/wall";
import { CardImage, ProgressLine } from "./components";
import { runtime } from "./runtime";
import { ACCENT, DOLBY, INK, SIDE } from "./theme";

function image() {
  const client = runtime().client;
  return (id: string, type: Parameters<typeof client.imageUrl>[1], options?: Parameters<typeof client.imageUrl>[2]) => client.imageUrl(id, type, options);
}

/** 画质角标：DV / Atmos 金色，其余白色；小卡片上字也小 */
function QualityRow({ labels, small }: { labels: string[]; small: boolean }) {
  if (labels.length === 0) return <Spacer frame={{ height: 0 }} />;
  return (
    <HStack spacing={3}>
      {labels.map((l) => (
        <Text key={l} font={small ? 8 : 9} fontWeight="heavy" foregroundStyle={l === "DV" || l === "Atmos" || l === "DTS:X" ? DOLBY : "white"} padding={{ horizontal: 4, vertical: 1.5 }} background={{ style: "rgba(0,0,0,0.62)", shape: { type: "rect", cornerRadius: 3 } }}>
          {l}
        </Text>
      ))}
    </HStack>
  );
}

/** 右上角：看过打勾、剧还剩几集；左上角：收藏的心 */
function Corners({ item }: { item: BaseItem }) {
  const unplayed = item.UserData?.UnplayedItemCount ?? 0;
  const right = item.UserData?.Played ? (
    <Image systemName="checkmark.circle.fill" font={16} foregroundStyle={ACCENT} padding={5} />
  ) : item.Type === "Series" && unplayed > 0 ? (
    <Text font={10} fontWeight="bold" foregroundStyle="white" padding={{ horizontal: 6, vertical: 2 }} background={{ style: ACCENT, shape: "capsule" }} offset={{ x: -4, y: 4 }}>
      {String(unplayed)}
    </Text>
  ) : null;
  return (
    <HStack>
      {item.UserData?.IsFavorite ? <Image systemName="heart.fill" font={12} foregroundStyle="#ff6b81" padding={6} shadow={{ color: "rgba(0,0,0,0.5)", radius: 2 }} /> : null}
      <Spacer />
      {right}
    </HStack>
  );
}

/** 图片上叠的那一层：角上的状态、底部的画质角标和进度线 */
function Overlay({ item, width, height, badges }: { item: BaseItem; width: number; height: number; badges: string[] }) {
  const fraction = playedFraction(item);
  return (
    <VStack frame={{ width, height }}>
      <Corners item={item} />
      <Spacer />
      <HStack padding={{ horizontal: 5 }}>
        <QualityRow labels={badges} small={width < 100} />
        <Spacer />
      </HStack>
      {fraction > 0 ? <ProgressLine fraction={fraction} width={width} /> : null}
      <Spacer frame={{ height: fraction > 0 ? 5 : 4 }} />
    </VStack>
  );
}

function Titles({ item, show }: { item: BaseItem; show: boolean }) {
  if (!show) return <Spacer frame={{ height: 0 }} />;
  return (
    <VStack alignment="leading" spacing={2}>
      <Text font="caption" fontWeight="medium" foregroundStyle={INK.strong} lineLimit={1}>
        {cardTitle(item)}
      </Text>
      <Text font="caption2" foregroundStyle={INK.soft} lineLimit={1}>
        {cardSubtitle(item) || " "}
      </Text>
    </VStack>
  );
}

function PosterCell({ item, width, showTitles, badges }: { item: BaseItem; width: number; showTitles: boolean; badges: string[] }) {
  const height = Math.round(width * 1.5);
  return (
    <VStack alignment="leading" spacing={5} frame={{ width }}>
      <ZStack frame={{ width, height }}>
        <CardImage url={posterUrl(item, image(), Math.round(width * 3))} width={width} height={height} />
        <Overlay item={item} width={width} height={height} badges={badges} />
      </ZStack>
      <Titles item={item} show={showTitles} />
    </VStack>
  );
}

function ThumbCell({ item, width, showTitles, badges }: { item: BaseItem; width: number; showTitles: boolean; badges: string[] }) {
  const height = Math.round((width * 9) / 16);
  return (
    <VStack alignment="leading" spacing={5} frame={{ width }}>
      <ZStack frame={{ width, height }}>
        <CardImage url={thumbUrl(item, image(), Math.round(width * 2))} width={width} height={height} />
        <Overlay item={item} width={width} height={height} badges={badges} />
      </ZStack>
      <Titles item={item} show={showTitles} />
    </VStack>
  );
}

/** 列表的一行：小海报 + 片名、年份时长、类型、评分、画质角标 */
function ListCell({ item, width, badges }: { item: BaseItem; width: number; badges: string[] }) {
  const pw = 62;
  const ph = 93;
  const genres = (item.Genres ?? []).slice(0, 3).join(" / ");
  const rating = typeof item.CommunityRating === "number" && item.CommunityRating > 0 ? `★ ${item.CommunityRating.toFixed(1)}` : "";
  return (
    <HStack spacing={12} frame={{ width, alignment: "leading" }} contentShape="rect">
      <ZStack frame={{ width: pw, height: ph }}>
        <CardImage url={posterUrl(item, image(), pw * 3)} width={pw} height={ph} />
        <Overlay item={item} width={pw} height={ph} badges={[]} />
      </ZStack>
      <VStack alignment="leading" spacing={4}>
        <Text font="subheadline" fontWeight="semibold" foregroundStyle={INK.strong} lineLimit={2}>
          {cardTitle(item)}
        </Text>
        <Text font="caption" foregroundStyle={INK.soft} lineLimit={1}>
          {[cardSubtitle(item), rating].filter(Boolean).join(" · ") || " "}
        </Text>
        {genres ? (
          <Text font="caption2" foregroundStyle={INK.faint} lineLimit={1}>
            {genres}
          </Text>
        ) : null}
        <QualityRow labels={badges} small={false} />
      </VStack>
      <Spacer />
    </HStack>
  );
}

export interface WallGridProps {
  items: BaseItem[];
  view: WallView;
  columns: number;
  cardWidth: number;
  showTitles: boolean;
  /** 每一张的画质角标（关了就给空数组） */
  badgesOf: (item: BaseItem) => string[];
  destinationFor: (item: BaseItem) => VirtualNode;
  onNearEnd: () => void;
  onTogglePlayed: (item: BaseItem) => void;
  onToggleFavorite: (item: BaseItem) => void;
}

/** 海报墙的网格（列表视图是一列）；快滚到底时取下一页；长按：标看过 / 收藏 */
export function WallGrid(p: WallGridProps) {
  const gap = p.view === "list" ? 12 : 10;
  const columns = Array.from({ length: p.columns }, (_, i) => (i < p.columns - 1 ? { size: { type: "flexible" as const }, spacing: gap } : { size: { type: "flexible" as const } }));
  return (
    <LazyVGrid columns={columns} spacing={p.view === "list" ? 12 : 16} padding={{ horizontal: SIDE }}>
      {p.items.map((item, index) => {
        const badges = p.badgesOf(item);
        const cell =
          p.view === "list" ? (
            <ListCell item={item} width={p.cardWidth} badges={badges} />
          ) : p.view === "thumb" ? (
            <ThumbCell item={item} width={p.cardWidth} showTitles={p.showTitles} badges={badges} />
          ) : (
            <PosterCell item={item} width={p.cardWidth} showTitles={p.showTitles} badges={badges} />
          );
        const played = item.UserData?.Played === true;
        const favorite = item.UserData?.IsFavorite === true;
        return (
          <NavigationLink key={item.Id} destination={p.destinationFor(item)} buttonStyle="plain">
            <ZStack
              onAppear={index >= p.items.length - 8 ? p.onNearEnd : undefined}
              contextMenu={{
                menuItems: (
                  <>
                    <Button title={played ? "标成没看" : "标成看过"} systemImage={played ? "circle" : "checkmark.circle"} action={() => p.onTogglePlayed(item)} />
                    <Button title={favorite ? "取消收藏" : "收藏"} systemImage={favorite ? "heart.slash" : "heart"} action={() => p.onToggleFavorite(item)} />
                  </>
                ),
              }}
            >
              {cell}
            </ZStack>
          </NavigationLink>
        );
      })}
    </LazyVGrid>
  );
}
