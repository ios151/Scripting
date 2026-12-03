// 各页面共用的小部件：海报卡、横图卡（带看到哪的进度条）、人物卡、横向一排、网格、列表尾部状态、空状态。
// 图片用 <Image imageUrl>：Emby 的图地址把令牌放在 api_key 里，不用带请求头（见 core/client.ts imageUrl）。

import {
  Button,
  Capsule,
  HStack,
  Image,
  LazyHStack,
  LazyVGrid,
  NavigationLink,
  ProgressView,
  Rectangle,
  ScrollView,
  Spacer,
  Text,
  VStack,
  ZStack,
  type VirtualNode,
} from "scripting";

import { cardSubtitle, cardTitle, personImageUrl, posterUrl, thumbUrl } from "../core/library";
import { playedFraction } from "../core/resume";
import type { CardKind } from "../core/search";
import type { BaseItem } from "../core/types";
import { runtime } from "./runtime";
import { ACCENT, CARD, DANGER, GLASS, INK, PillLabel, SIDE } from "./theme";

const RADIUS = 10;

function image() {
  const client = runtime().client;
  return (id: string, type: Parameters<typeof client.imageUrl>[1], options?: Parameters<typeof client.imageUrl>[2]) => client.imageUrl(id, type, options);
}

/** 图片：固定 frame（fill 的图会把自己的比例带进布局），加载中 / 没有图都画一块底色；icon：没有图时画的图标 */
export function CardImage({ url, width, height, icon = "film" }: { url: string; width: number; height: number; icon?: string }) {
  return (
    <ZStack frame={{ width, height }} background={CARD} clipShape={{ type: "rect", cornerRadius: RADIUS }}>
      {url ? (
        <Image imageUrl={url} resizable scaleToFill frame={{ width, height }} placeholder={<Rectangle fill={CARD} frame={{ width, height }} />} />
      ) : (
        <Image systemName={icon} font={22} foregroundStyle={INK.faint} />
      )}
    </ZStack>
  );
}

/** 胶囊里的字太长就截短（「…」结尾）：按字截，不靠 FlowLayout 怎么量子视图 */
export function shortLabel(text: string, max = 20): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** 人物卡（照豆瓣的演职员：竖的头像 + 名字 + 「饰 张三」/「导演」） */
export function PersonCard({ name, label, url, width }: { name: string; label: string; url: string; width: number }) {
  return (
    <VStack alignment="leading" spacing={5} frame={{ width }}>
      <CardImage url={url} width={width} height={Math.round(width * 1.5)} icon="person.fill" />
      <Text font="caption" fontWeight="medium" foregroundStyle={INK.strong} lineLimit={1}>
        {name}
      </Text>
      <Text font="caption2" foregroundStyle={INK.soft} lineLimit={1}>
        {label || " "}
      </Text>
    </VStack>
  );
}

/** 列表里的人物条目（搜索结果）→ 人物卡 */
function PersonItemCard({ item, width }: { item: BaseItem; width: number }) {
  return <PersonCard name={item.Name ?? ""} label="" url={personImageUrl(item.Id, item.ImageTags?.Primary, image(), Math.round(width * 3))} width={width} />;
}

/** 卡片底部那条看到哪的细线 */
export function ProgressLine({ fraction, width }: { fraction: number; width: number }) {
  if (!(fraction > 0)) return <Spacer frame={{ height: 0 }} />;
  const inner = width - 12;
  return (
    <ZStack alignment="leading" frame={{ width: inner, height: 3 }}>
      <Capsule fill="rgba(255,255,255,0.3)" frame={{ width: inner, height: 3 }} />
      <Capsule fill={ACCENT} frame={{ width: Math.max(3, inner * Math.min(1, fraction)), height: 3 }} />
    </ZStack>
  );
}

/** 一排可以横着滑的胶囊（季、剧集区间）：选中的白底黑字 */
export function ChipRow({ items, selected, onSelect }: { items: { key: string; label: string }[]; selected: string; onSelect: (key: string) => void }) {
  return (
    <ScrollView axes="horizontal" scrollIndicator="hidden">
      <HStack spacing={8}>
        {items.map((it) => {
          const on = it.key === selected;
          return (
            <Button key={it.key} buttonStyle="plain" action={() => (on ? undefined : onSelect(it.key))}>
              <Text font="subheadline" fontWeight={on ? "semibold" : "regular"} monospacedDigit foregroundStyle={on ? "black" : INK.strong} padding={{ horizontal: 14, vertical: 7 }} background={{ style: on ? "white" : GLASS, shape: "capsule" }}>
                {it.label}
              </Text>
            </Button>
          );
        })}
      </HStack>
    </ScrollView>
  );
}

/** 右上角：看完了打勾，剧集写还有几集没看 */
function Corner({ item }: { item: BaseItem }) {
  const unplayed = item.UserData?.UnplayedItemCount ?? 0;
  if (item.UserData?.Played) return <Image systemName="checkmark.circle.fill" font={16} foregroundStyle={ACCENT} padding={5} />;
  if (item.Type === "Series" && unplayed > 0) {
    return (
      <Text font={10} fontWeight="bold" foregroundStyle="white" padding={{ horizontal: 6, vertical: 2 }} background={{ style: ACCENT, shape: "capsule" }} offset={{ x: -4, y: 4 }}>
        {String(unplayed)}
      </Text>
    );
  }
  return <Spacer frame={{ width: 0 }} />;
}

/** 竖版海报卡 */
export function PosterCard({ item, width }: { item: BaseItem; width: number }) {
  const height = Math.round(width * 1.5);
  const fraction = playedFraction(item);
  return (
    <VStack alignment="leading" spacing={5} frame={{ width }}>
      <ZStack frame={{ width, height }}>
        <CardImage url={posterUrl(item, image(), Math.round(width * 3))} width={width} height={height} />
        <VStack frame={{ width, height }}>
          <HStack>
            <Spacer />
            <Corner item={item} />
          </HStack>
          <Spacer />
          <ProgressLine fraction={fraction} width={width} />
          {fraction > 0 ? <Spacer frame={{ height: 5 }} /> : null}
        </VStack>
      </ZStack>
      <Text font="caption" fontWeight="medium" foregroundStyle={INK.strong} lineLimit={1}>
        {cardTitle(item)}
      </Text>
      <Text font="caption2" foregroundStyle={INK.soft} lineLimit={1}>
        {cardSubtitle(item) || " "}
      </Text>
    </VStack>
  );
}

/** 横图卡（继续观看、下一集） */
export function ThumbCard({ item, width }: { item: BaseItem; width: number }) {
  const height = Math.round((width * 9) / 16);
  const fraction = playedFraction(item);
  return (
    <VStack alignment="leading" spacing={5} frame={{ width }}>
      <ZStack frame={{ width, height }}>
        <CardImage url={thumbUrl(item, image(), Math.round(width * 2))} width={width} height={height} />
        <Rectangle fill={{ colors: ["rgba(0,0,0,0)", "rgba(0,0,0,0.55)"], startPoint: "center", endPoint: "bottom" }} frame={{ width, height }} clipShape={{ type: "rect", cornerRadius: RADIUS }} />
        <VStack frame={{ width, height }}>
          <Spacer />
          <ProgressLine fraction={fraction} width={width} />
          <Spacer frame={{ height: 6 }} />
        </VStack>
      </ZStack>
      <Text font="caption" fontWeight="medium" foregroundStyle={INK.strong} lineLimit={1}>
        {cardTitle(item)}
      </Text>
      <Text font="caption2" foregroundStyle={INK.soft} lineLimit={1}>
        {cardSubtitle(item) || " "}
      </Text>
    </VStack>
  );
}

/** inset：两边留白（放在已经留了白的页面里传 0） */
export function SectionTitle({ title, trailing, inset = SIDE }: { title: string; trailing?: VirtualNode; inset?: number }) {
  return (
    <HStack padding={{ horizontal: inset }}>
      <Text font="title3" fontWeight="bold" foregroundStyle={INK.strong}>
        {title}
      </Text>
      <Spacer />
      {trailing ?? null}
    </HStack>
  );
}

/** 一张卡：竖海报、横图、人物 */
function Card({ item, kind, width }: { item: BaseItem; kind: CardKind; width: number }) {
  if (kind === "thumb") return <ThumbCard item={item} width={width} />;
  if (kind === "person") return <PersonItemCard item={item} width={width} />;
  return <PosterCard item={item} width={width} />;
}

/** 横向一排卡片，点开去 destinationFor 给的页面；inset：两边留白（放在已经留了白的页面里传 0） */
export function Shelf({ title, items, kind, destinationFor, trailing, inset = SIDE }: { title: string; items: BaseItem[]; kind: CardKind; destinationFor: (item: BaseItem) => VirtualNode; trailing?: VirtualNode; inset?: number }) {
  if (items.length === 0) return <Spacer frame={{ height: 0 }} />;
  const width = kind === "thumb" ? 236 : kind === "person" ? 96 : 112;
  return (
    <VStack alignment="leading" spacing={10}>
      <SectionTitle title={title} trailing={trailing} inset={inset} />
      <ScrollView axes="horizontal" scrollIndicator="hidden" scrollClipDisabled={inset === 0}>
        <LazyHStack alignment="top" spacing={12} padding={{ horizontal: inset }}>
          {items.map((item) => (
            <NavigationLink key={item.Id} destination={destinationFor(item)} buttonStyle="plain">
              <Card item={item} kind={kind} width={width} />
            </NavigationLink>
          ))}
        </LazyHStack>
      </ScrollView>
    </VStack>
  );
}

function columns(n: number) {
  return Array.from({ length: n }, (_, i) => ({ size: { type: "flexible" as const }, ...(i < n - 1 ? { spacing: 10 } : {}) }));
}

/** 网格：海报、人物三列，横图两列；快滚到底时调 onNearEnd 取下一页 */
export function ItemGrid({ items, destinationFor, onNearEnd, kind = "poster" }: { items: BaseItem[]; destinationFor: (item: BaseItem) => VirtualNode; onNearEnd?: () => void; kind?: CardKind }) {
  const n = kind === "thumb" ? 2 : 3;
  const width = Math.floor((Math.min(Device.screen.width, 640) - SIDE * 2 - 10 * (n - 1)) / n);
  return (
    <LazyVGrid columns={columns(n)} spacing={14} padding={{ horizontal: SIDE }}>
      {items.map((item, index) => (
        <NavigationLink key={item.Id} destination={destinationFor(item)} buttonStyle="plain">
          <ZStack onAppear={onNearEnd && index >= items.length - 6 ? onNearEnd : undefined}>
            <Card item={item} kind={kind} width={width} />
          </ZStack>
        </NavigationLink>
      ))}
    </LazyVGrid>
  );
}

/** 列表底部：加载中转圈、出错给重试；空列表由页面自己给提示 */
export function LoadFooter({ loading, error, onRetry }: { loading: boolean; error: string; onRetry: () => void }) {
  if (loading) {
    return (
      <HStack padding={16}>
        <Spacer />
        <ProgressView progressViewStyle="circular" tint="white" />
        <Spacer />
      </HStack>
    );
  }
  if (error) {
    return (
      <VStack spacing={10} padding={16} frame={{ maxWidth: "infinity" }}>
        <Text font="footnote" foregroundStyle={DANGER} multilineTextAlignment="center">
          {error}
        </Text>
        <Button buttonStyle="plain" action={onRetry}>
          <PillLabel icon="arrow.clockwise" text="重试" />
        </Button>
      </VStack>
    );
  }
  return <Spacer frame={{ height: 8 }} />;
}

/** 空状态：一句一行 */
export function EmptyHint({ icon, lines }: { icon: string; lines: string[] }) {
  return (
    <VStack spacing={8} padding={{ vertical: 40, horizontal: SIDE }} frame={{ maxWidth: "infinity" }}>
      <Image systemName={icon} font={34} foregroundStyle={INK.faint} />
      {lines.map((line, i) => (
        <Text key={String(i)} font={i === 0 ? "subheadline" : "footnote"} foregroundStyle={i === 0 ? INK.body : INK.soft} multilineTextAlignment="center">
          {line}
        </Text>
      ))}
    </VStack>
  );
}
