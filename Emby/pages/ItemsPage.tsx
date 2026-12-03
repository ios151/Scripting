// 海报墙（2026-11-18 用户清单第 2 项「媒体库和海报墙」）：一个媒体库 / 合集 / 文件夹里的条目。
//   右上角三个菜单：排序（8 种，能倒过来；按名称排时能跳到某个首字母）、筛选（看没看过、画质、类型）、
//   显示（海报 / 横图 / 列表，大中小，片名，画质角标）。每个媒体库各自记住（core/wall.ts 的 WallStore）。
//   滚到底取下一页（随机只取一批，点「换一批」或下拉换）；长按标看过 / 收藏（只改这一张，不重取整页；重取第一页时以服务器为准）。

import { Button, HStack, Image, Menu, ScrollView, Text, VStack, ZStack, useEffect, useState } from "scripting";

import { describe } from "../core/http";
import { libraryQuery } from "../core/library";
import type { BaseItem, UserItemData } from "../core/types";
import { WALL_QUALITIES, WALL_SIZES, WALL_SORTS, WALL_STATUSES, WALL_VIEWS, filterSummary, prefixLetters, qualityBadges, wallLayout, wallPage, wallQuery, type WallPrefs } from "../core/wall";
import { EmptyHint, LoadFooter } from "./components";
import { destinationFor } from "./nav";
import { runtime, showToast, wallStore } from "./runtime";
import { ACCENT, INK, PageBackdrop, SIDE } from "./theme";
import { usePaged } from "./usePaged";
import { WallGrid } from "./WallParts";

const PAGE = 60;

function check(on: boolean): string | undefined {
  return on ? "checkmark" : undefined;
}

export function ItemsPage({ parent }: { parent: BaseItem }) {
  const client = runtime().client;
  const isLibrary = parent.Type === "CollectionFolder" || parent.Type === "UserView" || !!parent.CollectionType;
  const what = isLibrary ? libraryQuery(parent) : { includeItemTypes: undefined, recursive: false };
  const [prefs, setPrefs] = useState<WallPrefs>(() => wallStore().get(parent.Id, isLibrary));
  /** 按首字母跳：从这个字母开始（只在按名称、正着排时） */
  const [prefix, setPrefix] = useState("");
  const [total, setTotal] = useState<number | null>(null);
  const [genres, setGenres] = useState<string[] | null>(null);
  const [letters, setLetters] = useState<string[] | null>(null);
  /** 长按改过的看过 / 收藏（不用整页重取）；重取第一页（下拉刷新、换排序筛选）时清掉，以服务器的为准 */
  const [overrides, setOverrides] = useState<Record<string, UserItemData>>({});

  const update = (patch: Partial<WallPrefs>) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    wallStore().set(parent.Id, next);
    if (next.sort !== "name" || next.reverse) setPrefix("");
  };

  const paged = usePaged<BaseItem>(
    JSON.stringify([parent.Id, prefs.sort, prefs.reverse, prefs.status, prefs.quality, prefs.genre, prefs.qualityBadges, prefix]),
    async (page) => {
      if (page === 1) setOverrides({});
      const at = wallPage(prefs, page, PAGE);
      const r = await client.items(wallQuery(prefs, { parentId: parent.Id, includeItemTypes: what.includeItemTypes, recursive: what.recursive }, { startIndex: at.startIndex, limit: at.limit }, prefix));
      setTotal(r.TotalRecordCount);
      return { items: r.Items, done: at.last || at.startIndex + r.Items.length >= r.TotalRecordCount };
    },
    (item) => item.Id,
  );

  // 筛选菜单里的「类型」：这个库实际有的（一次）；按名称排时的首字母（用到才取）
  useEffect(() => {
    void client.genres(parent.Id, what.includeItemTypes).then(setGenres, () => setGenres([]));
  }, []);
  useEffect(() => {
    if (prefs.sort !== "name" || letters !== null) return;
    void client.prefixes(parent.Id, what.includeItemTypes).then(
      (r) => setLetters(prefixLetters(r)),
      () => setLetters([]),
    );
  }, [prefs.sort]);

  const merge = (item: BaseItem): BaseItem => (overrides[item.Id] ? { ...item, UserData: { ...item.UserData, ...overrides[item.Id] } } : item);
  const toggle = async (item: BaseItem, kind: "played" | "favorite") => {
    const on = kind === "played" ? item.UserData?.Played !== true : item.UserData?.IsFavorite !== true;
    try {
      const data = kind === "played" ? await client.setPlayed(item.Id, on) : await client.setFavorite(item.Id, on);
      const patch: UserItemData = kind === "played" ? { ...data, Played: on } : { ...data, IsFavorite: on };
      setOverrides((o) => ({ ...o, [item.Id]: { ...o[item.Id], ...patch } }));
    } catch (e) {
      showToast(`没改成：${describe(e) || "原因不明"}`);
    }
  };

  // ---------- 右上角三个菜单 ----------
  const sort = WALL_SORTS.find((s) => s.key === prefs.sort) ?? WALL_SORTS[0];
  const canJump = prefs.sort === "name" && !prefs.reverse && (letters?.length ?? 0) > 0;
  const sortMenu = (
    <Menu key="sort" label={<Image systemName="arrow.up.arrow.down" />}>
      {WALL_SORTS.map((s) => (
        <Button key={s.key} title={s.label} systemImage={check(prefs.sort === s.key)} action={() => update({ sort: s.key })} />
      ))}
      {prefs.sort !== "random" ? <Button title="倒过来排" systemImage={check(prefs.reverse)} action={() => update({ reverse: !prefs.reverse })} /> : null}
      {canJump ? (
        <Menu title={prefix ? `跳到首字母（现在 ${prefix}）` : "跳到首字母"} systemImage="textformat.abc">
          <Button title="从头" systemImage={check(prefix === "")} action={() => setPrefix("")} />
          {(letters ?? []).map((l) => (
            <Button key={l} title={l} systemImage={check(prefix === l)} action={() => setPrefix(l)} />
          ))}
        </Menu>
      ) : null}
    </Menu>
  );

  const summary = filterSummary(prefs);
  // 画质筛选看的是视频轨道：剧集库列的是「剧」（没有轨道），不给
  const showQuality = (what.includeItemTypes ?? "Movie").split(",").some((t) => t !== "Series" && t !== "BoxSet");
  const filterMenu = (
    <Menu key="filter" label={<Image systemName={summary ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle"} />}>
      <Menu title="看没看过" systemImage="eye">
        {WALL_STATUSES.map((s) => (
          <Button key={s.key} title={s.label} systemImage={check(prefs.status === s.key)} action={() => update({ status: s.key })} />
        ))}
      </Menu>
      {showQuality ? (
        <Menu title="画质" systemImage="sparkles.tv">
          {WALL_QUALITIES.map((q) => (
            <Button key={q.key} title={q.label} systemImage={check(prefs.quality === q.key)} action={() => update({ quality: q.key })} />
          ))}
        </Menu>
      ) : null}
      {genres && genres.length > 0 ? (
        <Menu title="类型" systemImage="theatermasks">
          <Button title="不限" systemImage={check(prefs.genre === "")} action={() => update({ genre: "" })} />
          {genres.map((g) => (
            <Button key={g} title={g} systemImage={check(prefs.genre === g)} action={() => update({ genre: g })} />
          ))}
        </Menu>
      ) : null}
      {summary ? <Button title="清除筛选" systemImage="xmark.circle" role="destructive" action={() => update({ status: "all", quality: "any", genre: "" })} /> : null}
    </Menu>
  );

  const displayMenu = (
    <Menu key="display" label={<Image systemName={WALL_VIEWS.find((v) => v.key === prefs.view)?.icon ?? "square.grid.3x3"} />}>
      {WALL_VIEWS.map((v) => (
        <Button key={v.key} title={v.label} systemImage={prefs.view === v.key ? "checkmark" : v.icon} action={() => update({ view: v.key })} />
      ))}
      {prefs.view !== "list" ? (
        <Menu title="大小" systemImage="textformat.size">
          {WALL_SIZES.map((s) => (
            <Button key={s.key} title={s.label} systemImage={check(prefs.size === s.key)} action={() => update({ size: s.key })} />
          ))}
        </Menu>
      ) : null}
      {prefs.view !== "list" ? <Button title="显示片名" systemImage={check(prefs.showTitles)} action={() => update({ showTitles: !prefs.showTitles })} /> : null}
      <Button title="标画质（4K、杜比视界、全景声）" systemImage={check(prefs.qualityBadges)} action={() => update({ qualityBadges: !prefs.qualityBadges })} />
    </Menu>
  );

  const items = paged.items.map(merge);
  const { columns, cardWidth } = wallLayout(prefs.view, prefs.size, Device.screen.width);
  const random = prefs.sort === "random";
  // 随机只取了一批：写清楚挑了几部、能换一批
  const partial = random && total !== null && items.length < total;
  const sortLine = partial ? `随机挑了 ${items.length} 部` : `按${sort.label}${!random && prefs.reverse ? "（倒过来）" : ""}`;

  return (
    <ZStack>
      <PageBackdrop />
      <ScrollView navigationTitle={parent.Name ?? ""} navigationBarTitleDisplayMode="inline" toolbar={{ topBarTrailing: [sortMenu, filterMenu, displayMenu] }} refreshable={async () => paged.reload()}>
        <VStack spacing={14} padding={{ top: 8, bottom: 30 }}>
          <VStack alignment="leading" spacing={6} padding={{ horizontal: SIDE }} frame={{ maxWidth: "infinity", alignment: "leading" }}>
            <HStack spacing={8}>
              {total !== null ? (
                <Text font="caption" foregroundStyle={INK.faint}>
                  {prefix ? `从「${prefix}」起 ${total} 部` : `共 ${total} 部`}
                </Text>
              ) : null}
              <Text font="caption" foregroundStyle={INK.faint}>
                {sortLine}
              </Text>
              {summary ? (
                <Text font="caption" fontWeight="semibold" foregroundStyle={ACCENT} lineLimit={1}>
                  {summary}
                </Text>
              ) : null}
            </HStack>
            {prefix ? (
              <Button buttonStyle="plain" action={() => setPrefix("")}>
                <Text font="caption" foregroundStyle={ACCENT}>
                  点这里回到开头
                </Text>
              </Button>
            ) : null}
            {partial && !paged.loading ? (
              <Button buttonStyle="plain" action={paged.reload}>
                <Text font="caption" foregroundStyle={ACCENT}>
                  点这里换一批
                </Text>
              </Button>
            ) : null}
          </VStack>
          {items.length === 0 && !paged.loading && !paged.error ? (
            <EmptyHint icon="film" lines={summary ? ["没有符合筛选的", "右上角筛选里能清除"] : ["这里是空的"]} />
          ) : (
            <WallGrid
              items={items}
              view={prefs.view}
              columns={columns}
              cardWidth={cardWidth}
              showTitles={prefs.showTitles}
              badgesOf={(item) => (prefs.qualityBadges ? qualityBadges(item) : [])}
              destinationFor={destinationFor}
              onNearEnd={paged.loadMore}
              onTogglePlayed={(item) => void toggle(item, "played")}
              onToggleFavorite={(item) => void toggle(item, "favorite")}
            />
          )}
          <LoadFooter loading={paged.loading} error={paged.error} onRetry={paged.retry} />
        </VStack>
      </ScrollView>
    </ZStack>
  );
}
