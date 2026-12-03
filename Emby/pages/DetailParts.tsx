// 详情页下半部分的几块（2026-11-19 第 3 项「搜索、详情和人物」）：
//   演职员一排（照豆瓣：竖头像 + 「饰 张三」，点了进人物页）、预告片和花絮（媒体库里的点了直接放，网上的交给系统打开）、
//   能点的小胶囊（类型 / 出品方 / 标签 → 同一类的片子；外部链接 → 系统浏览器）、「更多信息」卡。
// 推进来的页面一律 NavigationLink（Shelf、剧集都这么推，真机跑过）；外部链接只交 http / https 给系统（core/detail.ts 过滤）。

import { Button, FlowLayout, HStack, Image, LazyHStack, NavigationLink, ScrollView, Spacer, Text, VStack, ZStack, type VirtualNode } from "scripting";

import { collectionsOf, infoRows, siteOf, studioBrowse, studiosOf, tagBrowse, tagsOf, webLinks, type WebLink } from "../core/detail";
import { personImageUrl, thumbUrl } from "../core/library";
import { castCards } from "../core/people";
import { formatRuntime } from "../core/ticks";
import type { BaseItem } from "../core/types";
import { BrowsePage } from "./BrowsePage";
import { CardImage, PersonCard, SectionTitle, shortLabel } from "./components";
import { ItemsPage } from "./ItemsPage";
import { PersonPage } from "./PersonPage";
import { openPlayer } from "./PlayerPage";
import { runtime, showToast } from "./runtime";
import { CARD, GLASS, INK, Pill } from "./theme";

function image() {
  const client = runtime().client;
  return (id: string, type: Parameters<typeof client.imageUrl>[1], options?: Parameters<typeof client.imageUrl>[2]) => client.imageUrl(id, type, options);
}

/** 交给系统打开（浏览器，或者装了的 App：YouTube、豆瓣、IMDb） */
function openWeb(url: string): void {
  void Safari.openURL(url).then(
    (ok) => (ok ? undefined : showToast("没打开这个链接")),
    () => showToast("没打开这个链接"),
  );
}

function Nothing() {
  return <Spacer frame={{ height: 0 }} />;
}

/** 演职员一排：竖头像、名字、「饰 张三」/「导演」；有 Id 的点了进人物页 */
export function CastRow({ people }: { people: BaseItem["People"] }) {
  const cards = castCards(people);
  if (cards.length === 0) return <Nothing />;
  const img = image();
  return (
    <VStack alignment="leading" spacing={10}>
      <SectionTitle title="演职员" inset={0} />
      <ScrollView axes="horizontal" scrollIndicator="hidden" scrollClipDisabled>
        <LazyHStack alignment="top" spacing={12}>
          {cards.map((c) => {
            const card = <PersonCard name={c.name} label={c.label} url={personImageUrl(c.id, c.imageTag || undefined, img, 270)} width={88} />;
            if (!c.id) return <ZStack key={`name-${c.name}`}>{card}</ZStack>;
            const seed: BaseItem = { Id: c.id, Name: c.name, Type: "Person", ...(c.imageTag ? { ImageTags: { Primary: c.imageTag } } : {}) };
            return (
              <NavigationLink key={c.id} destination={<PersonPage key={c.id} seed={seed} />} buttonStyle="plain">
                {card}
              </NavigationLink>
            );
          })}
        </LazyHStack>
      </ScrollView>
    </VStack>
  );
}

const EXTRA_W = 200;
const EXTRA_H = Math.round((EXTRA_W * 9) / 16);

/** 预告片 / 花絮的卡：横图 + 中间一个播放图标；下面「预告片 · 2分钟」、名字 */
function ExtraCard({ item }: { item: BaseItem }) {
  const kind = item.Type === "Trailer" ? "预告片" : "花絮";
  return (
    <VStack alignment="leading" spacing={5} frame={{ width: EXTRA_W }}>
      <ZStack frame={{ width: EXTRA_W, height: EXTRA_H }}>
        <CardImage url={thumbUrl(item, image(), EXTRA_W * 2)} width={EXTRA_W} height={EXTRA_H} />
        <Image systemName="play.circle.fill" font={30} foregroundStyle="rgba(255,255,255,0.9)" />
      </ZStack>
      <Text font="caption" foregroundStyle={INK.soft} lineLimit={1}>
        {[kind, formatRuntime(item.RunTimeTicks)].filter(Boolean).join(" · ")}
      </Text>
      <Text font="subheadline" fontWeight="semibold" foregroundStyle={INK.strong} lineLimit={1}>
        {item.Name ?? kind}
      </Text>
    </VStack>
  );
}

/** 预告片和花絮：媒体库里的（点了直接放）一排横图；网上的（多是 YouTube）一排小胶囊，交给系统打开 */
export function ExtrasRow({ items, trailers }: { items: BaseItem[]; trailers: WebLink[] }) {
  if (items.length === 0 && trailers.length === 0) return <Nothing />;
  return (
    <VStack alignment="leading" spacing={10}>
      <SectionTitle title="预告片和花絮" inset={0} />
      {items.length > 0 ? (
        <ScrollView axes="horizontal" scrollIndicator="hidden" scrollClipDisabled>
          <LazyHStack alignment="top" spacing={12}>
            {items.map((x) => (
              <Button key={x.Id} buttonStyle="plain" action={() => void openPlayer(x, 0)}>
                <ExtraCard item={x} />
              </Button>
            ))}
          </LazyHStack>
        </ScrollView>
      ) : null}
      {trailers.length > 0 ? (
        <FlowLayout spacing={6}>
          {trailers.map((t) => (
            <Pill key={t.url} icon="play.rectangle" text={shortLabel(`${t.name} · ${siteOf(t.url)}`, 28)} onPress={() => openWeb(t.url)} />
          ))}
        </FlowLayout>
      ) : null}
    </VStack>
  );
}

/** 一排能点的小胶囊（点了推进一页） */
export function LinkChips({ chips }: { chips: { key: string; label: string; destination: VirtualNode }[] }) {
  return (
    <FlowLayout spacing={6}>
      {chips.map((c) => (
        <NavigationLink key={c.key} destination={c.destination} buttonStyle="plain">
          <Text font="caption" foregroundStyle={INK.strong} lineLimit={1} padding={{ horizontal: 10, vertical: 5 }} background={{ style: GLASS, shape: "capsule" }}>
            {shortLabel(c.label)}
          </Text>
        </NavigationLink>
      ))}
    </FlowLayout>
  );
}

/** 外部链接：一排小胶囊，交给系统打开 */
export function WebPills({ links }: { links: WebLink[] }) {
  return (
    <FlowLayout spacing={6}>
      {links.map((l) => (
        <Pill key={l.url} icon="arrow.up.right" text={shortLabel(l.name)} onPress={() => openWeb(l.url)} />
      ))}
    </FlowLayout>
  );
}

/** 卡里的一行：左边小字标签，右边内容 */
function Labeled({ label, children }: { label: string; children: VirtualNode }) {
  return (
    <HStack alignment="top" spacing={10}>
      <Text font="caption" foregroundStyle={INK.faint} frame={{ width: 52, alignment: "leading" }} padding={{ top: 4 }}>
        {label}
      </Text>
      <VStack alignment="leading" frame={{ maxWidth: "infinity", alignment: "leading" }}>
        {children}
      </VStack>
    </HStack>
  );
}

/** 「更多信息」卡：上映 / 首播、状态、地区、影评人评分；合集、出品方、标签能点（同一类的片子）；外部链接交给系统打开 */
export function InfoCard({ item }: { item: BaseItem }) {
  const rows = infoRows(item);
  const collections = collectionsOf(item);
  const studios = studiosOf(item);
  const tags = tagsOf(item);
  const links = webLinks(item);
  if (rows.length + collections.length + studios.length + tags.length + links.length === 0) return <Nothing />;
  return (
    <VStack alignment="leading" spacing={10} padding={14} background={{ style: CARD, shape: { type: "rect", cornerRadius: 14 } }} frame={{ maxWidth: "infinity", alignment: "leading" }}>
      <Text font="headline" foregroundStyle={INK.strong}>
        更多信息
      </Text>
      {rows.map((r) => (
        <HStack key={r.label} alignment="top" spacing={10}>
          <Text font="caption" foregroundStyle={INK.faint} frame={{ width: 52, alignment: "leading" }}>
            {r.label}
          </Text>
          <Text font="caption" foregroundStyle={INK.body} frame={{ maxWidth: "infinity", alignment: "leading" }}>
            {r.value}
          </Text>
        </HStack>
      ))}
      {collections.length > 0 ? (
        <Labeled label="合集">
          <LinkChips chips={collections.map((c) => ({ key: `c-${c.Id}`, label: c.Name, destination: <ItemsPage key={c.Id} parent={{ Id: c.Id, Name: c.Name, Type: "BoxSet", IsFolder: true }} /> }))} />
        </Labeled>
      ) : null}
      {studios.length > 0 ? (
        <Labeled label="出品">
          <LinkChips chips={studios.map((s) => ({ key: `s-${s.Name}`, label: s.Name, destination: <BrowsePage spec={studioBrowse(s)} /> }))} />
        </Labeled>
      ) : null}
      {tags.length > 0 ? (
        <Labeled label="标签">
          <LinkChips chips={tags.map((t) => ({ key: `t-${t}`, label: t, destination: <BrowsePage spec={tagBrowse(t)} /> }))} />
        </Labeled>
      ) : null}
      {links.length > 0 ? (
        <Labeled label="链接">
          <WebPills links={links} />
        </Labeled>
      ) : null}
    </VStack>
  );
}
