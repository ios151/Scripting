// 直接播放链接 / 本机文件（2026-11-18 用户：既然是播放器，也要能直接粘贴杜比视频链接、打开杜比视频文件）。
// 粘贴链接（或从剪贴板取）点播放；或者从「文件」App 选一个视频；下面是最近放过的，点了接着看。
// 播放走同一个播放页（core/direct.ts 把读出来的轨道拼成片源，选路、杜比视界、全景声都照常）。

import { Button, HStack, Image, Navigation, NavigationStack, ScrollView, Spacer, Text, TextField, VStack, ZStack, useState } from "scripting";

import { linkFrom, titleOf, type DirectHistoryEntry, type DirectTarget } from "../core/direct";
import { formatRuntime } from "../core/ticks";
import { openDirect } from "./PlayerPage";
import { directHistory, showToast, useWatched } from "./runtime";
import { ACCENT, CAPSULE_H, GLASS, INK, PageBackdrop, SIDE, columnWidth, glass } from "./theme";

/** 系统认得的视频类型（「文件」App 里只显示视频） */
const VIDEO_TYPES: UTType[] = ["public.movie", "public.audiovisual-content"];

/**
 * 从「文件」App 选一个视频来放。存成持久书签（pickFileBookmark，名字自己起、不会撞名弹窗），
 * 下次从「最近播放」打开也能读；这版 Scripting 没有书签接口时退回 pickFiles（只在这次运行里能读）
 */
export async function pickAndPlayFile(): Promise<void> {
  try {
    if (typeof DocumentPicker.pickFileBookmark === "function") {
      const picked = await DocumentPicker.pickFileBookmark({ preferredName: `emby-video-${Date.now()}`, types: VIDEO_TYPES });
      if (!picked) return;
      await openDirect({ kind: "file", location: picked.path, title: titleOf(picked.path), bookmark: picked.bookmarkName });
      return;
    }
    const paths = await DocumentPicker.pickFiles({ types: VIDEO_TYPES });
    const path = paths?.[0];
    if (!path) return;
    await openDirect({ kind: "file", location: path, title: titleOf(path) });
  } catch (error) {
    showToast(`没打开：${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 记录里的本机文件现在的路径：有书签按书签找（文件被移走 / 删掉、书签失效是 null）；没书签的就用记下的路径（下次运行多半读不了） */
function filePathOf(target: DirectTarget): string | null {
  if (!target.bookmark) return target.location;
  try {
    return FileManager.bookmarkedPath(target.bookmark);
  } catch {
    return null;
  }
}

/** 一条最近播放：名字、链接 / 文件、看到哪 */
function HistoryRow({ entry, onPlay, onRemove }: { entry: DirectHistoryEntry; onPlay: () => void; onRemove: () => void }) {
  const where = entry.kind === "file" ? "本机文件" : "链接";
  const progress = entry.position >= 10 ? `看到 ${formatRuntime(entry.position)}${entry.duration > 0 ? ` / ${formatRuntime(entry.duration)}` : ""}` : "";
  return (
    <Button buttonStyle="plain" action={onPlay}>
      <HStack
        spacing={12}
        padding={{ horizontal: 14, vertical: 12 }}
        frame={{ maxWidth: "infinity", alignment: "leading" }}
        background={{ style: GLASS, shape: { type: "rect", cornerRadius: 14 } }}
        contentShape="rect"
        contextMenu={{ menuItems: <Button title="从记录里删掉" systemImage="trash" action={onRemove} /> }}
      >
        <Image systemName={entry.kind === "file" ? "doc.fill" : "link"} font={16} foregroundStyle={ACCENT} frame={{ width: 22 }} />
        <VStack alignment="leading" spacing={3}>
          <Text font="subheadline" foregroundStyle={INK.strong} lineLimit={2}>
            {entry.title}
          </Text>
          <Text font="caption" foregroundStyle={INK.faint} lineLimit={1}>
            {[where, progress].filter(Boolean).join(" · ")}
          </Text>
        </VStack>
        <Spacer />
        <Image systemName="play.fill" font={13} foregroundStyle={INK.soft} />
      </HStack>
    </Button>
  );
}

/** 从菜单里打开（弹出一页，左上角「完成」） */
export function openDirectSheet(): void {
  void Navigation.present({ element: <DirectSheet /> });
}

function DirectSheet() {
  const dismiss = Navigation.useDismiss();
  return (
    <NavigationStack preferredColorScheme="dark">
      <DirectPage onDone={() => dismiss()} />
    </NavigationStack>
  );
}

/** onDone：弹出来的时候给（左上角「完成」）；推进来的不给，用系统的返回 */
export function DirectPage({ onDone }: { onDone?: () => void } = {}) {
  const [input, setInput] = useState("");
  const [items, setItems] = useState<DirectHistoryEntry[]>(directHistory().list());
  const width = columnWidth();
  const refresh = () => setItems(directHistory().list());
  useWatched(refresh); // 放完回来：进度、顺序都变了

  const play = (target: DirectTarget) => {
    if (target.kind !== "file") {
      void openDirect(target);
      return;
    }
    const path = filePathOf(target);
    if (!path) {
      showToast("找不到这个文件了（可能被移走或删掉），请重新选");
      return;
    }
    void openDirect({ ...target, location: path });
  };

  const playInput = () => {
    const link = linkFrom(input);
    if (!link) {
      showToast("没认出链接：要 http:// 或 https:// 开头");
      return;
    }
    play({ kind: "url", location: link, title: titleOf(link) });
  };

  const paste = async () => {
    const text = await Pasteboard.getString().catch(() => null);
    const link = linkFrom(text);
    if (!link) {
      showToast("剪贴板里没有链接");
      return;
    }
    setInput(link);
    play({ kind: "url", location: link, title: titleOf(link) });
  };

  const remove = (location: string) => {
    directHistory().remove(location);
    refresh();
  };

  return (
    <ZStack>
      <PageBackdrop />
      <ScrollView
        navigationTitle="播放链接或文件"
        navigationBarTitleDisplayMode="inline"
        scrollDismissesKeyboard="interactively"
        toolbar={onDone ? { topBarLeading: [<Button key="done" title="完成" action={onDone} />] } : undefined}
      >
        <VStack alignment="leading" spacing={16} padding={{ horizontal: SIDE, top: 12, bottom: 30 }} frame={{ maxWidth: 640 }}>
          <VStack alignment="leading" spacing={8}>
            <Text font="footnote" foregroundStyle={INK.soft}>
              视频链接
            </Text>
            <HStack padding={{ horizontal: 14, vertical: 12 }} background={{ style: GLASS, shape: { type: "rect", cornerRadius: 14 } }}>
              <TextField
                title=""
                value={input}
                onChanged={setInput}
                prompt="https://…/movie.mkv"
                keyboardType="URL"
                autocorrectionDisabled
                textInputAutocapitalization="never"
                onSubmit={playInput}
                foregroundStyle={INK.strong}
                tint="white"
                frame={{ maxWidth: "infinity" }}
              />
            </HStack>
            <HStack spacing={10}>
              <Button buttonStyle="plain" action={() => void paste()}>
                <HStack spacing={6} padding={{ horizontal: 16 }} frame={{ height: 44 }} {...glass("capsule", { interactive: true })}>
                  <Image systemName="doc.on.clipboard" font={14} foregroundStyle="white" />
                  <Text font="subheadline" fontWeight="semibold" foregroundStyle="white">
                    粘贴并播放
                  </Text>
                </HStack>
              </Button>
              <Button buttonStyle="plain" action={playInput}>
                <HStack spacing={6} padding={{ horizontal: 18 }} frame={{ height: 44 }} background={{ style: "white", shape: "capsule" }}>
                  <Image systemName="play.fill" font={13} foregroundStyle="black" />
                  <Text font="subheadline" fontWeight="semibold" foregroundStyle="black">
                    播放
                  </Text>
                </HStack>
              </Button>
            </HStack>
          </VStack>

          <Button buttonStyle="plain" action={() => void pickAndPlayFile()}>
            <HStack spacing={10} frame={{ width, height: CAPSULE_H }} {...glass("capsule", { interactive: true })}>
              <Image systemName="folder.fill" font={16} foregroundStyle="white" />
              <Text font="headline" foregroundStyle="white">
                打开本机视频文件
              </Text>
            </HStack>
          </Button>

          <VStack alignment="leading" spacing={2}>
            {[
              "MP4、MKV、MOV、WebM 和 HLS 链接都能放",
              "杜比视界、全景声和媒体库里一样直连保留",
              "设置里选了 SenPlayer 的 UA 时，链接也用它去取",
              "本机文件记在「最近播放」里，下次也能接着看",
            ].map((line) => (
              <Text key={line} font="caption" foregroundStyle={INK.faint}>
                {line}
              </Text>
            ))}
          </VStack>

          {items.length > 0 ? (
            <VStack alignment="leading" spacing={10}>
              <HStack>
                <Text font="headline" foregroundStyle={INK.strong}>
                  最近播放
                </Text>
                <Spacer />
                <Button
                  title="清空"
                  action={() => {
                    directHistory().clear();
                    refresh();
                  }}
                />
              </HStack>
              {items.map((entry) => (
                <HistoryRow key={entry.location} entry={entry} onPlay={() => play(entry)} onRemove={() => remove(entry.location)} />
              ))}
              <Text font="caption" foregroundStyle={INK.faint}>
                长按一条可以删掉
              </Text>
            </VStack>
          ) : null}
        </VStack>
      </ScrollView>
    </ZStack>
  );
}
