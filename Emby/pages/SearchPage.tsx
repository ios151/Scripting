// 搜索（2026-11-19 用户清单第 3 项「搜索、详情和人物」）：
//   系统的搜索框（searchable；Tab 设成 role="search"，iOS 26 上是 Tab 栏右边单独的搜索键）；按搜索键才搜（11-19 用户：「不要输一个字母就搜」），
//   清空了马上回到搜索记录；人物那类没搜成不提（shownFailures）；
//   电影 / 剧集 / 人物 / 单集 / 合集 / 其他视频分开搜，哪类先回来先画（不等最慢的那类），各有总数（core/search.ts）；
//   「全部」里每类一排；点上面某一类先看已经拿到的（不重取），「显示全部 N」/ 一排右上角的「全部 N」才分页往下翻；
//   没输入时列搜索记录（点了再搜、长按删、能清空）；按搜索键、点开结果时记下这个词。
// 结果和它对应的词存在一起：换了新词先清掉旧结果，免得点到旧词的结果（2026-11-19 审查）。
// searchable + onSubmit(triggers: "search") 是 IPA-Tool 的写法（role="search" 的 Tab 里，真机在用）。

import { Button, FlowLayout, HStack, Image, Navigation, NavigationStack, ProgressView, ScrollView, Spacer, Text, VStack, ZStack, useRef, useState, type VirtualNode } from "scripting";

import type { Session } from "../core/client";
import { describe } from "../core/http";
import { SEARCH_KINDS, failedText, kindPaging, kindSpec, searchAll, searchKind, searchTabs, searchTermOf, shownFailures, type SearchKind, type SearchProgress } from "../core/search";
import type { BaseItem } from "../core/types";
import { openAddLibrary } from "./AddLibraryPage";
import { ChipRow, EmptyHint, ItemGrid, LoadFooter, Shelf, shortLabel } from "./components";
import { destinationFor } from "./nav";
import { runtime, searchHistory } from "./runtime";
import { ACCENT, DANGER, GLASS, INK, PageBackdrop, Pill, SIDE } from "./theme";
import { usePaged } from "./usePaged";

/** 搜索：搜的是正在用的媒体库；还没添加媒体库时只给提示和入口 */
export function SearchPage({ session }: { session: Session | null }) {
  return session ? <LibrarySearch /> : <NoLibrarySearch />;
}

function NoLibrarySearch() {
  const dismiss = Navigation.useDismiss();
  return (
    <NavigationStack>
      <ZStack>
        <PageBackdrop />
        <ScrollView navigationTitle="搜索" navigationBarTitleDisplayMode="inline" toolbar={{ topBarLeading: [<Button key="close" title="关闭" action={() => dismiss()} />] }}>
          <VStack spacing={16} padding={{ horizontal: SIDE, top: 30, bottom: 30 }}>
            <EmptyHint icon="magnifyingglass" lines={["添加媒体库之后能搜索里面的电影、剧和演员"]} />
            <Button title="添加媒体库" systemImage="plus.circle.fill" action={() => openAddLibrary()} />
          </VStack>
        </ScrollView>
      </ZStack>
    </NavigationStack>
  );
}

/** 绿色的「全部 25 ›」 */
function MoreButton({ text, onPress }: { text: string; onPress: () => void }) {
  return (
    <Button buttonStyle="plain" action={onPress}>
      <HStack spacing={3} contentShape="rect">
        <Text font="subheadline" foregroundStyle={ACCENT}>
          {text}
        </Text>
        <Image systemName="chevron.right" font={12} foregroundStyle={ACCENT} />
      </HStack>
    </Button>
  );
}

/** 只看一类、要全部：分页往下翻（人物一次取完，见 kindPaging） */
function KindResults({ term, kind, open }: { term: string; kind: SearchKind; open: (item: BaseItem) => VirtualNode }) {
  const client = runtime().client;
  const { size, single } = kindPaging(kind);
  const paged = usePaged<BaseItem>(
    `${term}|${kind}`,
    async (page) => {
      const start = (page - 1) * size;
      const r = await searchKind(client, term, kind, start, size);
      return { items: r.Items, done: single || start + r.Items.length >= r.TotalRecordCount };
    },
    (item) => item.Id,
  );
  return (
    <VStack spacing={14}>
      <ItemGrid items={paged.items} kind={kindSpec(kind).card} destinationFor={open} onNearEnd={paged.loadMore} />
      <LoadFooter loading={paged.loading} error={paged.error} onRetry={paged.retry} />
    </VStack>
  );
}

/** 没输入时：搜索记录（点了再搜，长按删） */
function History({ words, onPick, onRemove, onClear }: { words: string[]; onPick: (word: string) => void; onRemove: (word: string) => void; onClear: () => void }) {
  if (words.length === 0) return <EmptyHint icon="magnifyingglass" lines={["搜电影、剧集、演员"]} />;
  return (
    <VStack alignment="leading" spacing={10} padding={{ horizontal: SIDE }}>
      <HStack>
        <Text font="headline" foregroundStyle={INK.strong}>
          搜索记录
        </Text>
        <Spacer />
        <Button title="清空" action={onClear} />
      </HStack>
      <FlowLayout spacing={8}>
        {words.map((word) => (
          <Button
            key={word}
            buttonStyle="plain"
            action={() => onPick(word)}
            contextMenu={{
              menuItems: (
                <>
                  <Button title="删掉这条" systemImage="trash" action={() => onRemove(word)} />
                </>
              ),
            }}
          >
            <Text font="subheadline" foregroundStyle={INK.strong} lineLimit={1} padding={{ horizontal: 14, vertical: 7 }} background={{ style: GLASS, shape: "capsule" }}>
              {shortLabel(word)}
            </Text>
          </Button>
        ))}
      </FlowLayout>
    </VStack>
  );
}

/** 一次搜索的结果和它对应的词（存在一起：换了词旧结果马上清掉） */
interface Results extends SearchProgress {
  term: string;
}

const EMPTY: Results = { term: "", groups: [], pending: [], failed: [], error: null };

function LibrarySearch() {
  const client = runtime().client;
  const dismiss = Navigation.useDismiss();
  const [input, setInput] = useState("");
  const [results, setResults] = useState<Results>(EMPTY);
  const [tab, setTab] = useState<"all" | SearchKind>("all");
  /** 要了「全部」、分页往下翻的那一类 */
  const [expanded, setExpanded] = useState<SearchKind | null>(null);
  const [words, setWords] = useState<string[]>(() => searchHistory().list());
  const token = useRef(0);
  /** 最后一次发起搜索的词（effect 和定时器里读最新的） */
  const searched = useRef("");
  /** 搜索框里现在的字（按搜索键时读它：渲染还没跟上时闭包里的 input 会少最后一个字） */
  const typed = useRef("");

  const run = (raw: string) => {
    const q = searchTermOf(raw);
    searched.current = q;
    const mine = ++token.current;
    setTab("all");
    setExpanded(null);
    if (!q) {
      setResults(EMPTY); // 上一次搜索还在路上时清空了输入：它回来时已经作废
      return;
    }
    setResults({ ...EMPTY, term: q, pending: SEARCH_KINDS.map((k) => k.key) });
    void searchAll(client, q, (p) => {
      if (mine === token.current) setResults({ term: q, ...p });
    });
  };

  const remember = (raw: string) => {
    const q = searchTermOf(raw);
    if (!q) return;
    searchHistory().add(q);
    setWords(searchHistory().list());
  };

  /** 打字不搜（按搜索键才搜）；清空了马上回到搜索记录 */
  const onInput = (value: string) => {
    typed.current = value;
    setInput(value);
    if (!searchTermOf(value) && searched.current) run("");
  };

  /** 按搜索键：记下这个词；词变了、或者上次有没搜成的，就（再）搜一次 */
  const submit = () => {
    const q = searchTermOf(typed.current);
    remember(q);
    if (q !== searched.current || results.failed.length > 0) run(q);
  };
  const pick = (word: string) => {
    Keyboard.hide();
    remember(word);
    run(word);
    onInput(word);
  };
  /** 点开一个结果：记下这个词（页面出现时记，免得列表一画出来就全记了） */
  const open = (item: BaseItem): VirtualNode => <ZStack onAppear={() => remember(results.term)}>{destinationFor(item)}</ZStack>;

  const { term, groups, pending, failed, error } = results;
  const searching = pending.length > 0;
  const failedShown = shownFailures(failed);
  const tabs = searchTabs(groups);
  const current = tabs.some((t) => t.key === tab) ? tab : (tabs[0]?.key ?? "all");
  const shownGroup = current === "all" ? null : groups.find((g) => g.kind === current) ?? null;
  const expand = (kind: SearchKind) => {
    setTab(kind);
    setExpanded(kind);
  };

  return (
    <NavigationStack>
      <ZStack>
        <PageBackdrop />
        <ScrollView
          navigationTitle="搜索"
          navigationBarTitleDisplayMode="inline"
          toolbar={{ topBarLeading: [<Button key="close" title="关闭" action={() => dismiss()} />] }}
          scrollDismissesKeyboard="interactively"
          searchable={{ value: input, onChanged: onInput, prompt: "片名、剧名、演员" }}
          onSubmit={{ triggers: "search", action: submit }}
        >
          <VStack spacing={16} padding={{ top: 8, bottom: 30 }}>
            {!term ? (
              <History
                words={words}
                onPick={pick}
                onRemove={(word) => {
                  searchHistory().remove(word);
                  setWords(searchHistory().list());
                }}
                onClear={() => {
                  searchHistory().clear();
                  setWords([]);
                }}
              />
            ) : (
              <VStack spacing={16}>
                {tabs.length > 0 ? (
                  <HStack spacing={10} padding={{ horizontal: SIDE }}>
                    <ChipRow
                      items={tabs.map((t) => ({ key: t.key, label: t.label }))}
                      selected={current}
                      onSelect={(key) => {
                        setTab(key as "all" | SearchKind);
                        setExpanded(null);
                      }}
                    />
                    {searching ? <ProgressView progressViewStyle="circular" tint="white" /> : null}
                  </HStack>
                ) : null}

                {/* 有一类没搜成（人物不提）：其余有结果时说一句、能重搜；全空时当成搜索失败 */}
                {!searching && failedShown.length > 0 && groups.length > 0 ? (
                  <HStack spacing={10} padding={{ horizontal: SIDE }}>
                    <Text font="footnote" foregroundStyle={DANGER} lineLimit={2}>
                      {failedText(failedShown)}
                    </Text>
                    <Pill icon="arrow.clockwise" text="重搜" onPress={() => run(term)} />
                    <Spacer />
                  </HStack>
                ) : null}
                {!searching && failedShown.length === 0 && groups.length === 0 ? <EmptyHint icon="magnifyingglass" lines={[`没有找到「${term}」`]} /> : null}

                {current === "all"
                  ? groups.map((g) => {
                      const spec = kindSpec(g.kind);
                      const more = g.total > g.items.length ? <MoreButton text={`全部 ${g.total}`} onPress={() => expand(g.kind)} /> : undefined;
                      return <Shelf key={g.kind} title={spec.label} items={g.items} kind={spec.card} destinationFor={open} trailing={more} />;
                    })
                  : expanded === current
                    ? <KindResults key={`${term}|${current}`} term={term} kind={current} open={open} />
                    : shownGroup ? (
                        // 先看已经拿到的那些（不重取）；还有更多才给「显示全部」
                        <VStack spacing={14}>
                          <ItemGrid items={shownGroup.items} kind={kindSpec(shownGroup.kind).card} destinationFor={open} />
                          {shownGroup.total > shownGroup.items.length ? (
                            <HStack padding={{ horizontal: SIDE }}>
                              <Spacer />
                              <MoreButton text={`显示全部 ${shownGroup.total}`} onPress={() => expand(shownGroup.kind)} />
                              <Spacer />
                            </HStack>
                          ) : null}
                        </VStack>
                      ) : null}

                <LoadFooter loading={searching && groups.length === 0} error={!searching && groups.length === 0 && failedShown.length > 0 ? describe(error) || "搜索失败" : ""} onRetry={() => run(term)} />
              </VStack>
            )}
          </VStack>
        </ScrollView>
      </ZStack>
    </NavigationStack>
  );
}
