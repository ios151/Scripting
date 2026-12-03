// 媒体库（2026-11-19 用户：「媒体库那个页面更专业」；2026-11-28 用户：「媒体库支持选择不同的 emby 账号进去以后再加载资源；
// 每个 emby 也支持多线路；也要支持显示 emby 的图标」）：
//   - 根页：每个添加过的账号一张卡片（服务器的图标、名字、用户名 · 正在用的线路；登录失效的写「要重新登录」）；
//     图标取不到就不画（2026-11-28 用户：「emby 服的图标能加载吧」，见 serverIcon.tsx）。
//     长按：编辑、删除。下面「本机」两块：播放链接、本机文件（不添加媒体库也能用）
//   - 点卡片：换成用这个账号，进它的页面再加载媒体库（ServerPage）；登录失效的点了弹出重新登录
//   - 服务器页：视频媒体库两列网格（宽屏三列，点开是海报墙）；右上角菜单：线路、测速、换到最快的、编辑账号。
//     不止一条线路的进来就自动测（2026-11-28 用户：「线路自动加载，加载不出来就不显示」）：菜单只列正在用的和测通了的（带用时），
//     连不上的、不是这台服务器的不列；正在用的不通、别的通了，自动换到最快的。下拉刷新再测一遍。
//     在别处换了正在用的账号（设置里切、删掉、登录失效），这一页自己退回去
// 不写说明文字。

import { Button, Divider, HStack, Image, LazyVGrid, Menu, NavigationLink, Navigation, NavigationStack, ScrollView, Spacer, Text, VStack, ZStack, useEffect, useRef, useState } from "scripting";

import { accountKey, accountName, activeLineIndex, lineLabel, linesOf, sameUrl, type AccountEntry } from "../core/account";
import { PROBE_TIMEOUT, failoverLine, fastestLine, probeLines, probeText, shownLines, type LineProbe } from "../core/accountflow";
import { libraryGridOf, libraryKindLabel } from "../core/home";
import { describe } from "../core/http";
import { isVideoLibrary } from "../core/library";
import { iconCacheKey } from "../core/servericon";
import type { BaseItem } from "../core/types";
import { openAccountEditor, openAddLibrary } from "./AddLibraryPage";
import { EmptyHint, LoadFooter } from "./components";
import { DirectPage, pickAndPlayFile } from "./DirectPage";
import { LibraryTile } from "./HomeParts";
import { ItemsPage } from "./ItemsPage";
import { probeClient, removeAccount, runtime, sessionSignal, showToast, switchAccount, switchLine, useAccounts, useSignal } from "./runtime";
import { ServerIconImage, pruneServerIcons, useServerIcon } from "./serverIcon";
import { GroupTitle } from "./SourceParts";
import { ACCENT, INK, PageBackdrop, SIDE, columnWidth, glass } from "./theme";

const GAP = 12;

function screenWidth(): number {
  return Device.sceneBounds?.width || Device.screen.width;
}

/** 正在用的服务器上的视频媒体库：两列（宽屏三列）网格 */
function ServerLibraries() {
  const client = runtime().client;
  const [views, setViews] = useState<BaseItem[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      setViews((await client.views()).filter(isVideoLibrary));
    } catch (e) {
      setError(describe(e) || "加载失败");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const grid = libraryGridOf(screenWidth(), SIDE, GAP);
  const columns = Array.from({ length: grid.columns }, (_, i) => ({ size: { type: "flexible" as const }, ...(i < grid.columns - 1 ? { spacing: GAP } : {}) }));
  return (
    <VStack spacing={14}>
      {views && views.length > 0 ? (
        <LazyVGrid columns={columns} spacing={GAP} padding={{ horizontal: SIDE }}>
          {views.map((view) => (
            <NavigationLink key={view.Id} destination={<ItemsPage parent={view} />} buttonStyle="plain">
              <LibraryTile view={view} width={grid.width} height={grid.height} detail={libraryKindLabel(view.CollectionType)} />
            </NavigationLink>
          ))}
        </LazyVGrid>
      ) : null}
      {views !== null && views.length === 0 ? <EmptyHint icon="square.grid.2x2" lines={["没有视频媒体库"]} /> : null}
      <LoadFooter loading={loading && views === null} error={error} onRetry={() => void load()} />
    </VStack>
  );
}

/** 一个服务器的页面：它的媒体库；右上角线路（自动测，只列通的）、测速、编辑 */
function ServerPage({ entryKey }: { entryKey: string }) {
  const dismiss = Navigation.useDismiss();
  const session = useSignal(sessionSignal());
  const accounts = useAccounts();
  const entry = accounts.find((a) => a.key === entryKey) ?? null;
  const [probes, setProbes] = useState<LineProbe[] | null>(null);
  const [testing, setTesting] = useState(false);
  // 换了线路、下拉刷新：媒体库重新取
  const [round, setRound] = useState(0);
  /** 第几次测：新的一次开始了、离开这页了，旧的结果不要 */
  const testId = useRef(0);
  /** 这次测的时候已经换过线路了（自动换的、自己点的）：不再自动换 */
  const moved = useRef(false);
  const current = session ? accountKey(session) : "";
  const lines = entry ? linesOf(entry) : [];
  const active = entry ? activeLineIndex(entry) : 0;
  const indexOf = (url: string) => lines.findIndex((l) => sameUrl(l.url, url));

  const pickLine = (url: string) => {
    if (!entry || sameUrl(url, entry.server)) return;
    switchLine(entryKey, url);
    setRound((n) => n + 1);
  };

  /** 测一遍线路，测完一条加一条；auto：正在用的不通、别的通了就自动换过去（进来、下拉刷新时） */
  const test = async (auto: boolean): Promise<LineProbe[]> => {
    if (!entry) return [];
    const id = ++testId.current;
    const from = entry.server;
    const client = probeClient();
    const seen: LineProbe[] = [];
    moved.current = false;
    setTesting(true);
    setProbes(null);
    const result = await probeLines(lines, entry.serverId, { publicInfo: (url) => client.publicInfo(url, PROBE_TIMEOUT) }, Date.now, (probe) => {
      if (id !== testId.current) return;
      seen.push(probe);
      setProbes([...seen]);
      const to = auto && !moved.current ? failoverLine(seen, from) : null;
      if (to) {
        moved.current = true;
        pickLine(to);
        showToast(`${lineLabel(lines, indexOf(from))} 连不上，换到了${lineLabel(lines, indexOf(to))}`);
      }
    });
    if (id === testId.current) setTesting(false);
    return result;
  };

  // 正在用的换成了别的账号（在设置里切了、删掉了、登录失效了）：这一页退回去
  useEffect(() => {
    if (current !== entryKey) dismiss();
  }, [current]);

  // 进来就测（不止一条线路时）；离开这页，没测完的不要了
  useEffect(() => {
    if (lines.length > 1) void test(true);
    return () => {
      testId.current++;
    };
  }, []);

  if (!entry || current !== entryKey) return <Spacer />;

  const choose = (url: string) => {
    moved.current = true;
    pickLine(url);
  };

  const fastest = async () => {
    const url = fastestLine(await test(false));
    if (!url) showToast("线路都连不上");
    else if (sameUrl(url, entry.server)) showToast("正在用的就是最快的");
    else {
      choose(url);
      showToast(`换到了${lineLabel(lines, indexOf(url))}`);
    }
  };

  const menu = (
    <Menu label={<Image systemName="antenna.radiowaves.left.and.right" />}>
      {shownLines(lines, entry.server, probes).map((i) => {
        const probe = probes?.find((p) => sameUrl(p.url, lines[i].url));
        return <Button key={lines[i].url} title={probe ? `${lineLabel(lines, i)} · ${probeText(probe)}` : lineLabel(lines, i)} systemImage={i === active ? "checkmark" : undefined} action={() => choose(lines[i].url)} />;
      })}
      <Divider />
      <Button title={testing ? "正在测线路…" : "测速"} systemImage="speedometer" disabled={testing} action={() => void test(false)} />
      {lines.length > 1 ? <Button title="换到最快的" systemImage="bolt" disabled={testing} action={() => void fastest()} /> : null}
      <Divider />
      <Button title="编辑账号" systemImage="pencil" action={() => void openAccountEditor(entryKey)} />
    </Menu>
  );

  return (
    <ZStack>
      <PageBackdrop />
      <ScrollView
        navigationTitle={accountName(entry)}
        navigationSubtitle={`${entry.userName} · ${lineLabel(lines, active)}`}
        navigationBarTitleDisplayMode="large"
        toolbar={{ topBarTrailing: [menu] }}
        refreshable={async () => {
          setRound((n) => n + 1);
          if (lines.length > 1) void test(true);
        }}
      >
        <VStack alignment="leading" spacing={24} padding={{ top: 6, bottom: 30 }}>
          <ServerLibraries key={`libs-${round}`} />
        </VStack>
      </ScrollView>
    </ZStack>
  );
}

/** 一个账号的卡片：图标、名字、用户名 · 线路；正在用的标出来；长按编辑、删除 */
function ServerCard({ entry, onOpen }: { entry: AccountEntry; onOpen: () => void }) {
  const icon = useServerIcon(entry);
  const lines = linesOf(entry);
  const detail = entry.signedIn ? [entry.userName, ...(lines.length > 1 ? [lineLabel(lines, activeLineIndex(entry))] : [])].join(" · ") : `${entry.userName} · 要重新登录`;
  const remove = async () => {
    const ok = await Dialog.confirm({ title: `删除「${accountName(entry)}」`, message: "从本机移除，再用要重新添加", confirmLabel: "删除", cancelLabel: "取消" });
    if (ok) removeAccount(entry.key);
  };
  return (
    <Button
      buttonStyle="plain"
      action={onOpen}
      contextMenu={{
        menuItems: (
          <>
            <Button title="编辑" systemImage="pencil" action={() => void openAccountEditor(entry.key)} />
            <Button title="删除" systemImage="trash" role="destructive" action={() => void remove()} />
          </>
        ),
      }}
    >
      <HStack spacing={12} padding={{ horizontal: 14, vertical: 12 }} frame={{ maxWidth: "infinity", alignment: "leading" }} contentShape="rect" {...glass({ type: "rect", cornerRadius: 18 }, { interactive: true })}>
        {icon ? <ServerIconImage image={icon} size={46} /> : null}
        <VStack alignment="leading" spacing={3}>
          <Text font="headline" foregroundStyle={INK.strong} lineLimit={1}>
            {accountName(entry)}
          </Text>
          <Text font="caption" foregroundStyle={entry.signedIn ? INK.soft : "systemOrange"} lineLimit={1}>
            {detail}
          </Text>
        </VStack>
        <Spacer />
        {entry.active && entry.signedIn ? <Image systemName="checkmark.circle.fill" font={16} foregroundStyle={ACCENT} /> : null}
        <Image systemName="chevron.right" font={12} foregroundStyle={INK.faint} />
      </HStack>
    </Button>
  );
}

/** 本机的一块玻璃小方块：单色图标 + 名字（宽度算死：按钮里写弹性宽度真机上不撑开） */
function QuickTile({ icon, title, width }: { icon: string; title: string; width: number }) {
  return (
    <VStack spacing={8} frame={{ width, height: 84 }} contentShape="rect" {...glass({ type: "rect", cornerRadius: 18 }, { interactive: true })}>
      <Image systemName={icon} font={20} foregroundStyle={INK.icon} />
      <Text font="subheadline" fontWeight="medium" foregroundStyle={INK.strong}>
        {title}
      </Text>
    </VStack>
  );
}

export function LibrariesPage() {
  const dismiss = Navigation.useDismiss();
  const accounts = useAccounts();
  /** 点开了哪个账号（换成用它之后推进它的页面） */
  const [opened, setOpened] = useState<string | null>(null);
  const tile = Math.floor((columnWidth() - GAP) / 2);

  // 本机存的服务器图标：账号删了、图标地址改了，用不上的清掉
  useEffect(() => {
    void pruneServerIcons(accounts);
  }, [accounts.map(iconCacheKey).join(" ")]);

  const open = (entry: AccountEntry) => {
    if (!entry.signedIn) {
      void openAccountEditor(entry.key, { activate: true });
      return;
    }
    switchAccount(entry.key);
    setOpened(entry.key);
  };

  return (
    <NavigationStack>
      <ZStack>
        <PageBackdrop />
        <ScrollView
          navigationTitle="媒体库"
          navigationBarTitleDisplayMode="large"
          toolbar={{
            topBarLeading: [<Button key="close" title="关闭" action={() => dismiss()} />],
            topBarTrailing: [<Button key="add" title="添加媒体库" systemImage="plus" action={() => void openAddLibrary()} />],
          }}
        >
          <VStack
            alignment="leading"
            spacing={24}
            padding={{ top: 6, bottom: 30 }}
            navigationDestination={{
              content: opened ? <ServerPage entryKey={opened} /> : <Spacer />,
              isPresented: opened !== null,
              onChanged: (presented: boolean) => {
                if (!presented) setOpened(null);
              },
            }}
          >
            <VStack alignment="leading" spacing={10} padding={{ horizontal: SIDE }}>
              {accounts.map((a) => (
                <ServerCard key={a.key} entry={a} onOpen={() => open(a)} />
              ))}
              {accounts.length === 0 ? <EmptyHint icon="server.rack" lines={["还没有添加媒体库"]} /> : null}
            </VStack>
            <VStack alignment="leading" spacing={10} padding={{ horizontal: SIDE }}>
              <GroupTitle text="本机" />
              <HStack spacing={GAP}>
                <NavigationLink destination={<DirectPage />} buttonStyle="plain">
                  <QuickTile icon="link" title="播放链接" width={tile} />
                </NavigationLink>
                <Button buttonStyle="plain" action={() => void pickAndPlayFile()}>
                  <QuickTile icon="folder" title="本机文件" width={tile} />
                </Button>
              </HStack>
            </VStack>
          </VStack>
        </ScrollView>
      </ZStack>
    </NavigationStack>
  );
}
