// 播放页叠在画面上的控制层（2026-11-18 按用户反馈重做：更专业、菜单用苹果原生的玻璃样式）：
//   顶栏：收起 · 片名 / 方式和杜比徽章 ……… 字幕 · 音轨 · 倍速 · 更多（版本 / 画面 / 按钮位置 / 画中画 / 播放信息 / 检查播放地址）
//   播放 / 快进快退三个按钮：位置可选（同日第二次反馈：别固定在屏幕中间）——底部（默认，进度条上面那一排）/ 中间 / 左边 / 右边 / 隐藏
//   底栏：锁 ……… 选集 · 下一集；进度条一行（PlayerTimeline：已看 / 已缓冲 / 没读到三层，下面小字写缓冲领先多少和下一集预加载进度）
// 字幕 / 音轨 / 倍速 / 更多都是系统 Menu：点开就是 iOS 自己的菜单（iOS 26 上是液态玻璃），选中的那项打勾。
// 按钮是圆形玻璃（iOS 26 液态玻璃，旧系统磨砂），见 theme.tsx 的 glass。
// 亮和灭只改透明度和能不能点，视图一直挂着：控制条自动收起时，开着的菜单不会被摘掉（照 JavBus 的 PlayerControls）。
// 锁住时只剩左下角的锁。

import { Button, HStack, Menu, ProgressView, Rectangle, Spacer, Text, VStack, ZStack, type Color, type VirtualNode } from "scripting";

import { skipIcon } from "../core/controls";
import { EXTERNAL_PLAYERS, type ExternalPlayerId } from "../core/external";
import type { CacheRequest } from "../core/precache";
import { bufferText, type LocalKind } from "../core/rebuffer";
import { SPEEDS, TRANSPORT_OPTIONS, type TransportPosition } from "../core/settings";
import { SLEEP_OPTIONS, type SleepChoice } from "../core/sleep";
import type { Signal } from "../core/signal";
import type { ControlZones } from "../core/touch";
import type { TrackChoice } from "../core/tracks";
import type { HudState } from "./PlayerHud";
import { PlayerTimeline } from "./PlayerTimeline";
import { useSignal } from "./runtime";
import { DANGER, DOLBY, GlassIcon, GlassText, glass } from "./theme";

const FULL = { maxWidth: "infinity", maxHeight: "infinity" } as const;

/** 三个按钮的大小：中间（大）、底部一排（小）、左右一列（中） */
const SIZES: Record<"center" | "row" | "side", { skip: number; play: number; skipFont: number; playFont: number; gap: number }> = {
  center: { skip: 56, play: 78, skipFont: 22, playFont: 32, gap: 44 },
  row: { skip: 40, play: 48, skipFont: 16, playFont: 20, gap: 10 },
  side: { skip: 48, play: 60, skipFont: 19, playFont: 25, gap: 16 },
};

/**
 * 控制条亮着时按钮占的几块（手势面不管这几块的触摸，见 core/touch.ts inControlZone），按下面的排法算、留了余量：
 * 顶栏 = 上边距 10 + 圆钮 44；底栏 = 一排按钮（44，播放钮在底部时 48）+ 间距 4 + 进度条 36 + 下边距 6；
 * 中间 = 56 + 44 + 78 + 44 + 56 宽、78 高；左右一列 = 边距 16 + 60 宽，48 + 16 + 60 + 16 + 48 高
 */
export function controlZonesFor(transport: TransportPosition): ControlZones {
  const base = { top: 70, bottom: transport === "bottom" ? 104 : 100 };
  if (transport === "center") return { ...base, center: { width: 300, height: 96 } };
  if (transport === "left") return { ...base, left: { width: 90, height: 210 } };
  if (transport === "right") return { ...base, right: { width: 90, height: 210 } };
  return base;
}

export interface Badge {
  text: string;
  tone: "gold" | "red" | "dim";
}

export interface ControlsProps {
  controller: VideoPlaybackController;
  /** 控制条亮着 */
  shown: boolean;
  locked: boolean;
  title: string;
  /** 片名下面那一行：「S1E3 · 标题」 */
  subtitle: string;
  badges: Badge[];
  playing: boolean;
  /** 在等数据（打开 / 缓冲中）：播放键换成转圈 */
  waiting: boolean;
  /** 播放 / 快进快退那三个按钮先不画（正在问服务器 / 正在打开、卡片出来时） */
  transportHidden: boolean;
  /** 那三个按钮放哪 */
  transport: TransportPosition;
  speed: number;
  fill: boolean;
  audioChoices: TrackChoice[];
  audioIndex: number | null;
  subtitleChoices: TrackChoice[];
  subtitleIndex: number;
  sources: { id: string; name: string }[];
  sourceId: string;
  hasEpisodes: boolean;
  hasNext: boolean;
  canProbe: boolean;
  /** 快进快退一次多少秒（设置里选的） */
  skipSeconds: number;
  /** 进度条上的章节点（比例 0–1） */
  chapterTicks: number[];
  /** 整个文件在本机（本机缓存 / 本机文件）：进度条整条画成已缓冲、下面写「本机缓存」；在线放是 null */
  local: LocalKind;
  /** 下一集预加载的那个文件：进度条右下角写进度；没在预加载是 null */
  nextCache: CacheRequest | null;
  /** 有章节（「更多」里给「章节」） */
  hasChapters: boolean;
  /** 定时关闭：现在选的、菜单上写的「还剩 23 分钟」 */
  sleepChoice: SleepChoice;
  sleepText: string;
  /** 能交给别的播放器（本机文件不能） */
  canExternal: boolean;
  hud: Signal<HudState | null>;
  /** 实时网速的文字（估算；算不出来是空串） */
  netSpeed: Signal<string>;
  /** 任何一次操作：自动收起重新计时 */
  onInteract: () => void;
  onClose: () => void;
  onTogglePlay: () => void;
  onSkip: (seconds: number) => void;
  onSeek: (seconds: number) => void;
  onScrub: (active: boolean) => void;
  onAudio: (index: number) => void;
  onSubtitle: (index: number) => void;
  onSpeed: (rate: number) => void;
  onSource: (id: string) => void;
  onFill: () => void;
  onTransport: (position: TransportPosition) => void;
  onPip: () => void;
  onInfo: () => void;
  onProbe: () => void;
  onEpisodes: () => void;
  onNext: () => void;
  onLock: () => void;
  onChapters: () => void;
  onSleep: (choice: SleepChoice) => void;
  onExternal: (player: ExternalPlayerId) => void;
}

const BADGE_COLORS: Record<Badge["tone"], Color> = { gold: DOLBY, red: DANGER, dim: "rgba(255,255,255,0.7)" };

/** 实时网速（估算，见 core/speed.ts）：「↓ 2.3 MB/s」；算不出来不画。自己订阅，网速变了只重画这一小块 */
export function SpeedLabel({ speed, font = "footnote" }: { speed: Signal<string>; font?: "footnote" | "caption2" }) {
  const text = useSignal(speed);
  if (!text) return <Spacer frame={{ width: 0, height: 0 }} />;
  return (
    <Text font={font} monospacedDigit foregroundStyle="rgba(255,255,255,0.75)" lineLimit={1}>
      {`↓ ${text}`}
    </Text>
  );
}

/**
 * 卡住转圈时缓冲领先几秒：「已缓冲 3.2 秒」（见 core/rebuffer.ts）；不知道不画。
 * 自己订阅，只重画这一小块
 */
export function BufferLabel({ ahead }: { ahead: Signal<number | null> }) {
  const text = bufferText(useSignal(ahead));
  if (!text) return <Spacer frame={{ width: 0, height: 0 }} />;
  return (
    <Text font="footnote" monospacedDigit foregroundStyle="rgba(255,255,255,0.75)" lineLimit={1}>
      {text}
    </Text>
  );
}

function check(on: boolean): string | undefined {
  return on ? "checkmark" : undefined;
}

export function PlayerControls(p: ControlsProps) {
  const act = (fn: () => void) => () => {
    p.onInteract();
    fn();
  };

  const subtitleMenu =
    p.subtitleChoices.length > 0 ? (
      <Menu label={<GlassIcon icon={p.subtitleIndex >= 0 ? "captions.bubble.fill" : "captions.bubble"} />}>
        <Button title="关闭字幕" systemImage={check(p.subtitleIndex < 0)} action={act(() => p.onSubtitle(-1))} />
        {p.subtitleChoices.map((c) => (
          <Button key={String(c.index)} title={c.label} systemImage={check(c.index === p.subtitleIndex)} action={act(() => p.onSubtitle(c.index))} />
        ))}
      </Menu>
    ) : null;

  const audioMenu =
    p.audioChoices.length > 1 ? (
      <Menu label={<GlassIcon icon="speaker.wave.2" />}>
        {p.audioChoices.map((c) => (
          <Button key={String(c.index)} title={c.label} systemImage={check(c.index === p.audioIndex)} action={act(() => p.onAudio(c.index))} />
        ))}
      </Menu>
    ) : null;

  const speedMenu = (
    <Menu label={<GlassText text={`${p.speed}×`} />}>
      {SPEEDS.map((r) => (
        <Button key={String(r)} title={r === 1 ? "1×（正常）" : `${r}×`} systemImage={check(Math.abs(p.speed - r) < 0.01)} action={act(() => p.onSpeed(r))} />
      ))}
    </Menu>
  );

  const moreMenu = (
    <Menu label={<GlassIcon icon="ellipsis" />}>
      {p.sources.length > 1 ? (
        <Menu title="版本" systemImage="square.stack">
          {p.sources.map((s) => (
            <Button key={s.id} title={s.name} systemImage={check(s.id === p.sourceId)} action={act(() => p.onSource(s.id))} />
          ))}
        </Menu>
      ) : null}
      {p.hasChapters ? <Button title="章节" systemImage="list.bullet.rectangle" action={act(p.onChapters)} /> : null}
      <Menu title={p.sleepText ? `定时关闭（${p.sleepText}）` : "定时关闭"} systemImage="moon.zzz">
        {SLEEP_OPTIONS.map((o) => (
          <Button key={String(o.value)} title={o.label} systemImage={check(o.value === p.sleepChoice)} action={act(() => p.onSleep(o.value))} />
        ))}
      </Menu>
      {p.canExternal ? (
        <Menu title="用别的播放器打开" systemImage="arrow.up.forward.app">
          {EXTERNAL_PLAYERS.map((e) => (
            <Button key={e.id} title={e.title} action={act(() => p.onExternal(e.id))} />
          ))}
        </Menu>
      ) : null}
      <Button title={p.fill ? "完整画面" : "铺满屏幕"} systemImage={p.fill ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right"} action={act(p.onFill)} />
      <Menu title="播放按钮位置" systemImage="rectangle.bottomthird.inset.filled">
        {TRANSPORT_OPTIONS.map((o) => (
          <Button key={o.value} title={o.label} systemImage={check(o.value === p.transport)} action={act(() => p.onTransport(o.value))} />
        ))}
      </Menu>
      <Button title="画中画" systemImage="pip.enter" action={act(p.onPip)} />
      <Button title="播放信息" systemImage="info.circle" action={act(p.onInfo)} />
      {p.canProbe ? <Button title="检查播放地址" systemImage="stethoscope" action={act(p.onProbe)} /> : null}
    </Menu>
  );

  const top = (
    <HStack spacing={12} padding={{ horizontal: 16, top: 10 }}>
      <Button buttonStyle="plain" action={act(p.onClose)}>
        <GlassIcon icon="chevron.down" />
      </Button>
      <VStack alignment="leading" spacing={3} frame={{ maxWidth: "infinity", alignment: "leading" }}>
        <Text font="headline" foregroundStyle="white" lineLimit={1} shadow={{ color: "rgba(0,0,0,0.5)", radius: 3 }}>
          {p.title}
        </Text>
        <HStack spacing={8}>
          {p.subtitle ? (
            <Text font="caption" foregroundStyle="rgba(255,255,255,0.75)" lineLimit={1}>
              {p.subtitle}
            </Text>
          ) : null}
          {p.badges.map((b) => (
            <Text key={b.text} font="caption2" fontWeight="semibold" foregroundStyle={BADGE_COLORS[b.tone]} lineLimit={1}>
              {b.text}
            </Text>
          ))}
          <SpeedLabel speed={p.netSpeed} font="caption2" />
        </HStack>
      </VStack>
      <HStack spacing={10}>
        {subtitleMenu}
        {audioMenu}
        {speedMenu}
        {moreMenu}
      </HStack>
    </HStack>
  );

  /** 快退 · 播放 / 暂停（缓冲时转圈）· 快进，按位置用不同大小；横着一排或竖着一列 */
  const transportButtons = (size: (typeof SIZES)["center"], vertical: boolean): VirtualNode => {
    const items = [
      <Button key="back" buttonStyle="plain" action={act(() => p.onSkip(-p.skipSeconds))}>
        <GlassIcon icon={skipIcon(p.skipSeconds, false)} size={size.skip} font={size.skipFont} />
      </Button>,
      <Button key="play" buttonStyle="plain" action={act(p.onTogglePlay)}>
        {p.waiting ? (
          <ZStack frame={{ width: size.play, height: size.play }} {...glass("circle", { interactive: true })}>
            <ProgressView progressViewStyle="circular" tint="white" />
          </ZStack>
        ) : (
          <GlassIcon icon={p.playing ? "pause.fill" : "play.fill"} size={size.play} font={size.playFont} />
        )}
      </Button>,
      <Button key="forward" buttonStyle="plain" action={act(() => p.onSkip(p.skipSeconds))}>
        <GlassIcon icon={skipIcon(p.skipSeconds, true)} size={size.skip} font={size.skipFont} />
      </Button>,
    ];
    return vertical ? <VStack spacing={size.gap}>{items}</VStack> : <HStack spacing={size.gap}>{items}</HStack>;
  };

  const showTransport = !p.transportHidden && p.transport !== "hidden";

  const bottom = (
    <VStack spacing={4} padding={{ horizontal: 16, bottom: 6 }}>
      <HStack spacing={10}>
        {/* 锁单独画（锁住时也要在），这里给它留位置 */}
        <Spacer frame={{ width: 44, height: 44 }} />
        {showTransport && p.transport === "bottom" ? transportButtons(SIZES.row, false) : null}
        <Spacer />
        {p.hasEpisodes ? (
          <Button buttonStyle="plain" action={act(p.onEpisodes)}>
            <GlassIcon icon="rectangle.stack" size={44} font={16} />
          </Button>
        ) : null}
        {p.hasNext ? (
          <Button buttonStyle="plain" action={act(p.onNext)}>
            <GlassIcon icon="forward.end.fill" size={44} font={16} />
          </Button>
        ) : null}
      </HStack>
      <PlayerTimeline
        controller={p.controller}
        shown={p.shown}
        hud={p.hud}
        ticks={p.chapterTicks}
        local={p.local}
        nextCache={p.nextCache}
        onScrub={p.onScrub}
        onSeek={p.onSeek}
      />
    </VStack>
  );

  /** 中间这一段：正中的一排，或者贴左 / 贴右的一列 */
  const middle =
    showTransport && p.transport === "center" ? (
      transportButtons(SIZES.center, false)
    ) : showTransport && (p.transport === "left" || p.transport === "right") ? (
      <HStack padding={{ horizontal: 16 }}>
        {p.transport === "right" ? <Spacer /> : null}
        {transportButtons(SIZES.side, true)}
        {p.transport === "left" ? <Spacer /> : null}
      </HStack>
    ) : (
      <Spacer frame={{ height: 0 }} />
    );

  return (
    <ZStack frame={FULL}>
      {/* 上下两道暗色渐变：亮画面上字也看得清 */}
      <VStack spacing={0} frame={FULL} allowsHitTesting={false} ignoresSafeArea opacity={p.shown ? 1 : 0} animation={{ animation: Animation.smooth({ duration: 0.25 }), value: p.shown ? 1 : 0 }}>
        <Rectangle fill={{ colors: ["rgba(0,0,0,0.6)", "rgba(0,0,0,0)"], startPoint: "top", endPoint: "bottom" }} frame={{ maxWidth: "infinity", height: 130 }} />
        <Spacer />
        <Rectangle fill={{ colors: ["rgba(0,0,0,0)", "rgba(0,0,0,0.7)"], startPoint: "top", endPoint: "bottom" }} frame={{ maxWidth: "infinity", height: 170 }} />
      </VStack>

      <VStack spacing={0} frame={FULL} opacity={p.shown ? 1 : 0} allowsHitTesting={p.shown} animation={{ animation: Animation.smooth({ duration: 0.25 }), value: p.shown ? 1 : 0 }}>
        {top}
        <Spacer />
        {middle}
        <Spacer />
        {bottom}
      </VStack>

      {/* 锁：控制条亮着、或者已经锁住时才有；锁住时别的都不响应 */}
      {p.shown || p.locked ? (
        <VStack frame={FULL}>
          <Spacer />
          <HStack padding={{ leading: 16, bottom: 6 + 36 + 4 + (p.transport === "bottom" ? 2 : 0) }}>
            <Button buttonStyle="plain" action={act(p.onLock)}>
              <GlassIcon icon={p.locked ? "lock.fill" : "lock.open"} size={44} font={17} />
            </Button>
            <Spacer />
          </HStack>
        </VStack>
      ) : null}
    </ZStack>
  );
}
