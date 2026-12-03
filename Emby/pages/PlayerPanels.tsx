// 播放页的面板和卡片（2026-11-18 重做成玻璃样式）：
//   右侧面板：播放信息（播放状态 + 起播用时 + 媒体信息）、检查播放地址、选集
//   正中卡片：要转码先问 / 被拒 / 出错 / 放完（下一集倒数）
// 面板是一块按屏幕定宽的玻璃，后面一层透明的遮罩，点空白处收起。

import { Button, HStack, Image, LazyVStack, ProgressView, Rectangle, ScrollView, Spacer, Text, VStack, ZStack, useState, type Color, type VirtualNode } from "scripting";

import { chapterTime, type Chapter } from "../core/chapters";
import { episodeLabel, episodeRanges, rangeContaining } from "../core/episodes";
import { thumbUrl } from "../core/library";
import { mediaInfoSections, type InfoRow } from "../core/mediainfo";
import { jobStateText, type CacheRequest } from "../core/precache";
import type { ProbeReport } from "../core/probe";
import { aheadText, stallText } from "../core/rebuffer";
import { resumeCacheText } from "../core/resumecache";
import type { Signal } from "../core/signal";
import { playedFraction } from "../core/resume";
import { attemptLabel, timingLines, type SessionState } from "../core/session";
import { formatRuntime } from "../core/ticks";
import type { BaseItem } from "../core/types";
import { CardImage, ChipRow, ProgressLine } from "./components";
import { runtime, useCacheJob, useSignal } from "./runtime";
import { ACCENT, DANGER, DOLBY, INK, glass } from "./theme";

const FULL = { maxWidth: "infinity", maxHeight: "infinity" } as const;
const WHITE = "rgba(255,255,255,0.92)";
const DIM = "rgba(255,255,255,0.6)";
/** 面板 / 卡片的玻璃上压一点暗色：亮画面上字也看得清 */
const SHADE = "rgba(0,0,0,0.4)";

export const METHOD_NAMES: Record<string, string> = { DirectPlay: "直接播放", DirectStream: "直接串流", Transcode: "服务器转码" };

/** 一句一行；每行最多两行高（失败原因可能很长，横屏时别把按钮挤出去） */
export function Lines({ lines, color, font = "footnote" }: { lines: string[]; color: Color; font?: "footnote" | "caption" }) {
  return (
    <VStack alignment="leading" spacing={3}>
      {lines.map((line, i) => (
        <Text key={String(i)} font={font} foregroundStyle={color} lineLimit={2}>
          {line}
        </Text>
      ))}
    </VStack>
  );
}

function Row({ label, value, tint }: { label: string; value: string; tint?: Color }) {
  if (!value) return <Spacer frame={{ height: 0 }} />;
  return (
    <HStack alignment="top" spacing={10} padding={{ vertical: 2 }}>
      <Text font="caption" foregroundStyle={DIM} frame={{ width: 64, alignment: "leading" }}>
        {label}
      </Text>
      <Text font="caption" foregroundStyle={tint ?? WHITE} frame={{ maxWidth: "infinity", alignment: "leading" }}>
        {value}
      </Text>
    </HStack>
  );
}

function SectionTitle({ text }: { text: string }) {
  return (
    <Text font="footnote" fontWeight="semibold" foregroundStyle={DIM} padding={{ top: 8, bottom: 2 }}>
      {text}
    </Text>
  );
}

/** 面板里的一行按钮 */
export function PanelButton({ title, icon, onTap }: { title: string; icon: string; onTap: () => void }) {
  return (
    <Button buttonStyle="plain" action={onTap}>
      <HStack spacing={10} padding={{ vertical: 10 }} frame={{ maxWidth: "infinity", alignment: "leading" }} contentShape="rect">
        <Image systemName={icon} font={14} foregroundStyle={ACCENT} frame={{ width: 20 }} />
        <Text font="subheadline" foregroundStyle={WHITE}>
          {title}
        </Text>
        <Spacer />
      </HStack>
    </Button>
  );
}

/** 右侧的玻璃面板：标题 + 关闭，内容可以滚；后面一层透明遮罩，点空白处收起 */
export function SidePanel({ title, onClose, children }: { title: string; onClose: () => void; children: VirtualNode | (VirtualNode | null)[] }) {
  const width = Math.min(380, Math.min(Device.screen.width, Device.screen.height) - 24);
  return (
    <ZStack frame={FULL} alignment="trailing">
      <Rectangle fill="rgba(0,0,0,0.25)" frame={FULL} contentShape="rect" onTapGesture={onClose} ignoresSafeArea />
      <VStack alignment="leading" spacing={0} frame={{ width, maxHeight: "infinity" }} padding={{ vertical: 10, trailing: 12 }}>
        <VStack alignment="leading" spacing={0} frame={{ width, maxHeight: "infinity" }} {...glass({ type: "rect", cornerRadius: 26 }, { tint: SHADE })}>
          <HStack padding={{ leading: 18, trailing: 8, top: 10, bottom: 4 }}>
            <Text font="headline" foregroundStyle="white">
              {title}
            </Text>
            <Spacer />
            <Button buttonStyle="plain" action={onClose}>
              <Image systemName="xmark" font={14} fontWeight="semibold" foregroundStyle={DIM} frame={{ width: 40, height: 40 }} contentShape="rect" />
            </Button>
          </HStack>
          <ScrollView frame={{ maxHeight: "infinity" }}>
            <VStack alignment="leading" spacing={2} padding={{ horizontal: 18, bottom: 18 }}>
              {children}
            </VStack>
          </ScrollView>
        </VStack>
      </VStack>
    </ZStack>
  );
}

/** 一项下载的状态 / 进度（自己订阅，每秒变的进度只重画这一行）：排队中 → 「1.2 GB / 2.3 GB · 52%」→ 已下好 / 没下成 / 已取消 */
export function CacheJobText({ request }: { request: CacheRequest }) {
  const job = useCacheJob(request);
  return (
    <Text font="subheadline" monospacedDigit foregroundStyle={INK.body}>
      {job ? jobStateText(job) : "排队中"}
    </Text>
  );
}

/** 播放信息里「下一集缓存」那一行（自己订阅进度） */
function CacheJobRow({ label, request }: { label: string; request: CacheRequest }) {
  const job = useCacheJob(request);
  return job ? <Row label={label} value={jobStateText(job)} /> : <Spacer frame={{ height: 0 }} />;
}

/** 播放信息里「网速」那一行（自己订阅；按缓冲推进估算，算不出来不画）；need = 片子平均每秒要多少（比一比就知道跟不跟得上） */
function SpeedRow({ speed, need }: { speed: Signal<string>; need: string }) {
  const text = useSignal(speed);
  return <Row label="网速" value={text ? `约 ${text}（按缓冲推进估算）${need ? `\n片子平均要 ${need}` : ""}` : ""} />;
}

/** 播放信息里「缓冲」那一行：缓冲比播放位置领先几秒（自己订阅；播放器往前读了多少看这里） */
function BufferRow({ ahead }: { ahead: Signal<number | null> }) {
  return <Row label="缓冲" value={aheadText(useSignal(ahead))} />;
}

/** 一段里的行；key 带上段名（「码率」视频、音频各有一行，「数量」音频、字幕各有一行，摊在同一个数组里会重复） */
function infoRows(section: string, rows: InfoRow[]) {
  return rows.map((r) => <Row key={`${section}-${r.label}`} label={r.label} value={r.value} tint={r.highlight ? DOLBY : undefined} />);
}

/** 播放信息：播放状态（服务器怎么给、实际放出来是什么、起播用时）+ 媒体信息（视频 / 音频 / 字幕 / 来源） */
export function InfoPanel({
  st,
  reportError,
  sendsAuthHeaders,
  userAgent,
  cacheRows,
  nextCache,
  netSpeed,
  needSpeed,
  bufferAhead,
  sourceName,
  direct,
  canProbe,
  onRefresh,
  onProbe,
}: {
  st: SessionState;
  reportError: string;
  sendsAuthHeaders: boolean;
  userAgent: string;
  /** 放的是不是本机文件、读的是不是直链、有没有等服务器回答 */
  cacheRows: { label: string; value: string }[];
  /** 下一集预缓存的那个文件（这一行自己订阅进度） */
  nextCache: CacheRequest | null;
  /** 实时网速的文字（这一行自己订阅） */
  netSpeed: Signal<string>;
  /** 片子平均每秒要多少（「4.3 MB/s」）；不知道是空串 */
  needSpeed: string;
  /** 缓冲领先几秒（这一行自己订阅） */
  bufferAhead: Signal<number | null>;
  /** 媒体信息「来源」写的名字：媒体库的服务器名，或者「链接」「本机文件」（不写地址） */
  sourceName: string;
  /** 直接放的链接 / 文件（没有服务器：起播用时第一段叫「读取片源信息」） */
  direct: boolean;
  canProbe: boolean;
  onRefresh: () => void;
  onProbe: () => void;
}) {
  const sections = mediaInfoSections(st.mediaSource, { serverName: sourceName, audioIndex: st.audioIndex, subtitleIndex: st.subtitleIndex });
  const timing = st.timing ? timingLines(st.timing, direct ? "读取片源信息" : undefined) : null;
  const stall = stallText(st.stalls);
  const resume = resumeCacheText(st.resumeCache);
  const kept = (k: boolean | null | undefined): Color | undefined => (k === true ? DOLBY : k === false ? DANGER : undefined);
  return <Column>{[
    <SectionTitle key="t-status" text="播放状态" />,
    <Row key="method" label="方式" value={st.method ? METHOD_NAMES[st.method] ?? st.method : ""} tint={st.method === "Transcode" ? DANGER : undefined} />,
    <Row key="reasons" label="转码原因" value={st.reasons.join("、")} />,
    <Row key="decode" label="解码" value={st.attempt ? attemptLabel(st.attempt) : ""} />,
    <Row key="out-v" label="实际画面" value={st.output?.video ?? ""} tint={kept(st.output?.dolbyVisionKept)} />,
    <Row key="out-a" label="实际声音" value={st.output?.audio ?? ""} tint={kept(st.output?.spatialKept)} />,
    st.notes.length > 0 ? <Lines key="notes" lines={st.notes} color={DIM} font="caption" /> : null,
    timing ? <Row key="timing" label="起播用时" value={timing.total} /> : null,
    timing ? <Lines key="timing-parts" lines={timing.parts} color={DIM} font="caption" /> : null,
    <SpeedRow key="speed" speed={netSpeed} need={needSpeed} />,
    <BufferRow key="buffer" ahead={bufferAhead} />,
    stall ? <Row key="stalls" label="卡顿" value={stall} /> : null,
    resume ? <Row key="resume-cache" label="续播缓存" value={resume} /> : null,
    st.reconnects > 0 ? <Row key="reconnects" label="中途重连" value={`${st.reconnects} 次（读断了，从断的地方接着放）`} /> : null,
    st.lastReadError ? <Row key="read-error" label="读取出错" value={st.lastReadError} /> : null,
    <Row key="report" label="进度同步" value={reportError ? `出错：${reportError}` : "正常"} tint={reportError ? DANGER : undefined} />,
    sendsAuthHeaders ? <Row key="auth" label="登录信息" value="播放器带着请求头取文件" /> : null,
    userAgent ? <Row key="ua" label="User-Agent" value={userAgent} /> : null,
    ...cacheRows.map((r) => <Row key={`cache-${r.label}`} label={r.label} value={r.value} />),
    nextCache ? <CacheJobRow key="next-cache" label="下一集缓存" request={nextCache} /> : null,
    ...sections.flatMap((s) => [<SectionTitle key={`t-${s.title}`} text={s.title} />, ...infoRows(s.title, s.rows)]),
    <Spacer key="gap" frame={{ height: 8 }} />,
    <PanelButton key="refresh" title="刷新实际输出" icon="arrow.clockwise" onTap={onRefresh} />,
    canProbe ? <PanelButton key="probe" title="检查播放地址" icon="stethoscope" onTap={onProbe} /> : null,
  ]}</Column>;
}

/** 面板内容的一列（组件不直接返回数组） */
function Column({ children }: { children: (VirtualNode | null)[] }) {
  return (
    <VStack alignment="leading" spacing={2} frame={{ maxWidth: "infinity", alignment: "leading" }}>
      {children}
    </VStack>
  );
}

/** 「检查一下」的结果：每一步一行，最后一句结论，按结论给能点的办法 */
export function ProbePanel({
  running,
  report,
  actions,
  onRerun,
}: {
  running: boolean;
  report: ProbeReport | null;
  actions: { title: string; icon: string; onTap: () => void }[];
  onRerun: () => void;
}) {
  return <Column>{[
    running ? (
      <HStack key="running" spacing={8} padding={{ vertical: 6 }}>
        <ProgressView progressViewStyle="circular" tint="white" />
        <Text font="caption" foregroundStyle={DIM}>
          正在检查（播放已暂停），最多半分钟
        </Text>
      </HStack>
    ) : null,
    ...(report?.lines ?? []).map((line, i) => (
      <HStack key={`l${i}`} alignment="top" spacing={8} padding={{ vertical: 3 }}>
        <Image systemName={line.ok === true ? "checkmark.circle.fill" : line.ok === false ? "xmark.circle.fill" : "arrow.turn.down.right"} font={13} foregroundStyle={line.ok === true ? ACCENT : line.ok === false ? DANGER : DIM} />
        <VStack alignment="leading" spacing={1}>
          <Text font="caption" foregroundStyle={WHITE}>
            {line.title}
          </Text>
          <Text font="caption2" foregroundStyle={DIM}>
            {line.detail}
          </Text>
        </VStack>
      </HStack>
    )),
    report ? <Lines key="verdict" lines={report.verdict} color={DOLBY} font="caption" /> : null,
    ...actions.map((a) => <PanelButton key={a.title} title={a.title} icon={a.icon} onTap={a.onTap} />),
    report ? <PanelButton key="rerun" title="再查一次" icon="arrow.clockwise" onTap={onRerun} /> : null,
  ]}</Column>;
}

/** 选集：这一季的剧集（超过 20 集按区间分），正在放的那集标出来 */
export function EpisodesPanel({ episodes, currentId, onPick }: { episodes: BaseItem[]; currentId: string; onPick: (episode: BaseItem) => void }) {
  const client = runtime().client;
  const ranges = episodeRanges(episodes);
  const [picked, setPicked] = useState<number | null>(null);
  const key = picked ?? rangeContaining(ranges, episodes, currentId);
  const range = ranges.length > 0 ? ranges[Math.min(key, ranges.length - 1)] : null;
  const shown = range ? episodes.slice(range.start, range.end) : episodes;
  const thumbW = 112;
  const thumbH = 63;
  return <Column>{[
    range ? <ChipRow key="ranges" items={ranges.map((r) => ({ key: String(r.key), label: r.label }))} selected={String(range.key)} onSelect={(k) => setPicked(Number(k))} /> : null,
    <LazyVStack key="list" alignment="leading" spacing={10} padding={{ top: range ? 10 : 2 }}>
      {shown.map((ep) => {
        const now = ep.Id === currentId;
        return (
          <Button key={ep.Id} buttonStyle="plain" action={() => (now ? undefined : onPick(ep))}>
            <HStack spacing={12} frame={{ maxWidth: "infinity", alignment: "leading" }} contentShape="rect">
              <ZStack frame={{ width: thumbW, height: thumbH }}>
                <CardImage url={thumbUrl(ep, (id, type, o) => client.imageUrl(id, type, o), 320)} width={thumbW} height={thumbH} />
                <VStack spacing={0} frame={{ width: thumbW, height: thumbH }}>
                  <Spacer />
                  <ProgressLine fraction={now ? 0 : playedFraction(ep)} width={thumbW} />
                  <Spacer frame={{ height: 4 }} />
                </VStack>
                {now ? <Image systemName="waveform" font={18} foregroundStyle="white" frame={{ width: thumbW, height: thumbH }} background="rgba(0,0,0,0.45)" /> : null}
              </ZStack>
              <VStack alignment="leading" spacing={3} frame={{ maxWidth: "infinity", alignment: "leading" }}>
                <Text font="caption" foregroundStyle={now ? ACCENT : DIM} lineLimit={1}>
                  {[episodeLabel(ep), now ? "正在播放" : formatRuntime(ep.RunTimeTicks)].filter(Boolean).join(" · ")}
                </Text>
                <Text font="subheadline" fontWeight={now ? "semibold" : "regular"} foregroundStyle={WHITE} lineLimit={2}>
                  {ep.Name ?? ""}
                </Text>
              </VStack>
              {ep.UserData?.Played && !now ? <Image systemName="checkmark.circle.fill" font={15} foregroundStyle={ACCENT} /> : null}
            </HStack>
          </Button>
        );
      })}
    </LazyVStack>,
  ]}</Column>;
}

/**
 * 章节：章节图（Emby 有才有）+ 名字 + 开始时间，现在这一章标出来；点了跳过去。
 * imageOf：章节图的地址（没有图是空串，画一个带序号的占位）
 */
export function ChaptersPanel({ chapters, current, imageOf, onPick }: { chapters: Chapter[]; current: number; imageOf: (chapter: Chapter) => string; onPick: (chapter: Chapter) => void }) {
  const thumbW = 112;
  const thumbH = 63;
  return (
    <LazyVStack alignment="leading" spacing={10} padding={{ top: 2 }}>
      {chapters.map((c, i) => {
        const now = i === current;
        const url = imageOf(c);
        return (
          <Button key={`${c.index}-${c.start}`} buttonStyle="plain" action={() => onPick(c)}>
            <HStack spacing={12} frame={{ maxWidth: "infinity", alignment: "leading" }} contentShape="rect">
              {url ? (
                <CardImage url={url} width={thumbW} height={thumbH} />
              ) : (
                <Text font="headline" monospacedDigit foregroundStyle={DIM} frame={{ width: thumbW, height: thumbH }} background={{ style: "rgba(255,255,255,0.08)", shape: { type: "rect", cornerRadius: 8 } }}>
                  {String(i + 1)}
                </Text>
              )}
              <VStack alignment="leading" spacing={3} frame={{ maxWidth: "infinity", alignment: "leading" }}>
                <Text font="caption" monospacedDigit foregroundStyle={now ? ACCENT : DIM} lineLimit={1}>
                  {now ? `${chapterTime(c)} · 正在放` : chapterTime(c)}
                </Text>
                <Text font="subheadline" fontWeight={now ? "semibold" : "regular"} foregroundStyle={WHITE} lineLimit={2}>
                  {c.name}
                </Text>
              </VStack>
            </HStack>
          </Button>
        );
      })}
    </LazyVStack>
  );
}

// ---------- 正中的卡片 ----------

export function CenterCard({ children }: { children: VirtualNode | (VirtualNode | null)[] }) {
  return (
    <VStack frame={FULL}>
      <Spacer />
      {/* 卡片里的内容靠左排（frame 不写 alignment 时内容整块居中，2026-11-18 真机截图上字挤在卡片中间偏右） */}
      <VStack alignment="leading" spacing={12} padding={20} frame={{ width: Math.min(Device.screen.width, Device.screen.height) - 40, alignment: "leading" }} {...glass({ type: "rect", cornerRadius: 26 }, { tint: SHADE })}>
        {children}
      </VStack>
      <Spacer />
    </VStack>
  );
}

export function CardButton({ title, primary, onTap }: { title: string; primary?: boolean; onTap: () => void }) {
  return (
    <Button buttonStyle="plain" action={onTap}>
      <Text font="subheadline" fontWeight="semibold" foregroundStyle={primary ? "black" : WHITE} padding={{ horizontal: 16, vertical: 10 }} background={primary ? { style: "white", shape: "capsule" } : undefined} {...(primary ? {} : glass("capsule", { interactive: true }))}>
        {title}
      </Text>
    </Button>
  );
}

/** 放完了：下一集（剧照 + 片名 + 倒数）或「放完了」 */
export function EndedCard({
  next,
  countdown,
  onPlayNext,
  onCancelAuto,
  onReplay,
  onClose,
}: {
  next: BaseItem | null;
  countdown: number;
  onPlayNext: () => void;
  onCancelAuto: () => void;
  onReplay: () => void;
  onClose: () => void;
}) {
  const client = runtime().client;
  if (!next) {
    return (
      <CenterCard>
        <Text font="headline" foregroundStyle={WHITE}>
          放完了
        </Text>
        <HStack spacing={10}>
          <CardButton title="关闭" primary onTap={onClose} />
          <CardButton title="从头再看" onTap={onReplay} />
        </HStack>
      </CenterCard>
    );
  }
  return (
    <CenterCard>
      <HStack spacing={12}>
        <CardImage url={thumbUrl(next, (id, type, o) => client.imageUrl(id, type, o), 400)} width={128} height={72} />
        <VStack alignment="leading" spacing={3}>
          <Text font="caption" foregroundStyle={DIM}>
            {`下一集 · ${episodeLabel(next)}`}
          </Text>
          <Text font="headline" foregroundStyle={WHITE} lineLimit={2}>
            {next.Name ?? ""}
          </Text>
          {countdown > 0 ? (
            <Text font="footnote" foregroundStyle={ACCENT}>
              {`${countdown} 秒后自动播放`}
            </Text>
          ) : null}
        </VStack>
      </HStack>
      <HStack spacing={10}>
        <CardButton title="现在播放" primary onTap={onPlayNext} />
        <CardButton title={countdown > 0 ? "不自动播" : "关闭"} onTap={countdown > 0 ? onCancelAuto : onClose} />
      </HStack>
    </CenterCard>
  );
}
