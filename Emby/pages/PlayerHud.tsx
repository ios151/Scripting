// 播放页正中间的提示框：拖进度 / 横滑跳转时的目标时间，竖滑时的音量 / 亮度，双击快进快退、长按倍速。
// 状态走 Signal：手指每动一下只重画这个小框，不连累整个播放页。

import { Capsule, HStack, Image, Spacer, Text, VStack, ZStack } from "scripting";

import { fractionOf, seekHud } from "../core/controls";
import type { Signal } from "../core/signal";
import { formatClock } from "../core/ticks";
import { useSignal } from "./runtime";
import { ACCENT, glass } from "./theme";

export type HudState =
  /** 跳转：目标位置、从哪开始拖的、总长 */
  | { kind: "seek"; target: number; from: number; duration: number }
  /** 音量 / 亮度（0–1） */
  | { kind: "level"; icon: string; value: number }
  /** 一句话：「+10 秒」「2× 快进中」 */
  | { kind: "text"; icon: string; text: string };

function Bar({ value, width }: { value: number; width: number }) {
  return (
    <ZStack alignment="leading" frame={{ width, height: 4 }}>
      <Capsule fill="rgba(255,255,255,0.25)" frame={{ width, height: 4 }} />
      <Capsule fill="white" frame={{ width: Math.max(4, width * Math.min(1, Math.max(0, value))), height: 4 }} />
    </ZStack>
  );
}

/** 拖进度时的缩略图：宽 200、16:9 的框里按比例放 */
const THUMB_W = 200;
const THUMB_H = 112;

function Body({ state, thumbAt }: { state: HudState; thumbAt?: (seconds: number) => UIImage | null }) {
  if (state.kind === "seek") {
    const thumb = thumbAt?.(state.target) ?? null;
    return (
      <VStack spacing={6} padding={{ horizontal: 22, vertical: 14 }} {...glass({ type: "rect", cornerRadius: 22 }, { tint: "rgba(0,0,0,0.35)" })}>
        {thumb ? <Image image={thumb} resizable scaleToFit frame={{ width: THUMB_W, height: THUMB_H }} clipShape={{ type: "rect", cornerRadius: 10 }} /> : null}
        <HStack spacing={6}>
          <Text font={26} fontWeight="semibold" monospacedDigit foregroundStyle="white">
            {formatClock(state.target)}
          </Text>
          <Text font={17} monospacedDigit foregroundStyle="rgba(255,255,255,0.6)">
            {`/ ${formatClock(state.duration)}`}
          </Text>
        </HStack>
        <Bar value={fractionOf(state.target, state.duration)} width={180} />
        <Text font="footnote" monospacedDigit foregroundStyle={state.target >= state.from ? ACCENT : "rgba(255,255,255,0.75)"}>
          {seekHud(state.target, state.duration, state.from).delta}
        </Text>
      </VStack>
    );
  }
  if (state.kind === "level") {
    return (
      <HStack spacing={12} padding={{ horizontal: 18, vertical: 12 }} {...glass("capsule", { tint: "rgba(0,0,0,0.35)" })}>
        <Image systemName={state.icon} font={17} foregroundStyle="white" frame={{ width: 24 }} />
        <Bar value={state.value} width={150} />
        <Text font="footnote" monospacedDigit foregroundStyle="rgba(255,255,255,0.8)" frame={{ width: 38, alignment: "trailing" }}>
          {`${Math.round(state.value * 100)}%`}
        </Text>
      </HStack>
    );
  }
  return (
    <HStack spacing={8} padding={{ horizontal: 18, vertical: 11 }} {...glass("capsule", { tint: "rgba(0,0,0,0.35)" })}>
      <Image systemName={state.icon} font={16} fontWeight="semibold" foregroundStyle="white" />
      <Text font="subheadline" fontWeight="semibold" foregroundStyle="white">
        {state.text}
      </Text>
    </HStack>
  );
}

/**
 * 叠在画面正中偏上（别挡住字幕，也别和中间的播放键重叠）。
 * thumbAt：拖进度时第几秒的画面缩略图（Emby 的 BIF，见 thumbnails.ts）；没有就只写时间
 */
export function PlayerHud({ hud, thumbAt }: { hud: Signal<HudState | null>; thumbAt?: (seconds: number) => UIImage | null }) {
  const state = useSignal(hud);
  if (!state) return <Spacer frame={{ width: 0, height: 0 }} />;
  return (
    <VStack frame={{ maxWidth: "infinity", maxHeight: "infinity" }} allowsHitTesting={false}>
      <Spacer frame={{ height: 70 }} />
      <Body state={state} thumbAt={thumbAt} />
      <Spacer />
    </VStack>
  );
}
