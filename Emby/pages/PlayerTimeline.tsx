// 播放页的进度条一行：当前时间 · 进度条 · 剩余时间。
// 跟手（2026-11-18 用户反馈拖进度不丝滑）：拖动的状态、两头的时间都在这个小组件里，手指每动一下只重画这一行；
// 播放页只在开始拖 / 松手时收到一次通知，中间的大字提示走 Signal（只重画提示框）。
// 自己订阅播放器的进度（progress / seeked / ready / state），控制条收起时不读；播放时进度条用 0.25 秒的线性动画补间，不一跳一跳。
// 进度条是 4 个图形加章节点（最多 60 条细竖线，不随进度变），按下去变粗、圆点变大：
//   暗底 = 还没读到；亮灰 = 已缓冲（播放器读到的地方；整个文件在本机——本机缓存、本机文件——画满）；绿 = 已看；圆点 = 播放位置。
// 进度条下面一行小字（2026-11-19 用户：「播放进度条不应该也要显示已缓存的、已经看的？这样我才知道预缓存到底有没有用」）：
//   左边缓冲领先多少「已缓冲 28 秒」/「本机缓存」，右边下一集预加载到哪了「下一集 缓存 42%」「下一集 已缓存」。
//   要写数字：预读最多 60 秒（播放器的上限），两小时的片子上只有一两个像素，还压在圆点下面，光看条看不出来。
//   Scripting 的本机缓存只能整个文件下（不能边放边存一段一段的），所以条上没有「缓存了哪几段」，只有「整个在本机」。
// 不用系统 Slider：Scripting 的 Slider 默认 step = 1，
// iOS 26 会给每一步画刻度，两小时的片子就是 7200 个（官方旧控制条在长片上卡死过，见记忆 scripting-tf-video-playback-api）。
// 松手后最多 2 秒内先停在松手的位置：跳转落地前播放器还会报旧位置，不然圆点会弹回去再弹过来。

import { Capsule, Circle, GeometryReader, HStack, Rectangle, Spacer, Text, ZStack, useEffect, useRef, useState } from "scripting";

import { bufferedFraction, dragFraction, fractionOf, positionAt } from "../core/controls";
import { nextCacheCaption, type CacheRequest } from "../core/precache";
import { bufferCaption, type LocalKind } from "../core/rebuffer";
import type { Signal } from "../core/signal";
import { formatClock } from "../core/ticks";
import type { HudState } from "./PlayerHud";
import { useCacheJob } from "./runtime";
import { ACCENT } from "./theme";

const SEEK_HOLD_MS = 2000;
const SEEK_LANDED = 1.5;
const THROTTLE_MS = 250;
/**
 * 拖着拖着手势被系统打断、收不到松手：这么久没动静就把样子还原（进度条、提示框、允许自动收起）。
 * 手指按着不动看时间也是「没动静」，所以给得长一点，而且还原后拖动本身还记着——这时再松手照样跳
 */
const DRAG_WATCHDOG_MS = 10_000;
/** 两头时间的宽度：定死，数字变的时候进度条不左右抖（1:02:03 也放得下） */
const CLOCK_W = 64;
/** 进度条三层的颜色：还没读到 / 已缓冲（已看是 ACCENT） */
const TRACK = "rgba(255,255,255,0.2)";
const BUFFERED = "rgba(255,255,255,0.5)";
const CAPTION = "rgba(255,255,255,0.6)";
/** 小字那一行往下挪多少：进度条在 36 高的触摸区正中，小字落在它下面、触摸区底边附近 */
const CAPTION_Y = 14;

interface Times {
  position: number;
  duration: number;
  buffered: number;
  /** 进度条下面左边的小字（bufferCaption） */
  caption: string;
}

type Snapshot = { position: number; duration: number | null; bufferedUntil?: number; state?: string; cached?: boolean };

/** 进度条下面的一段小字 */
function CaptionText({ text }: { text: string }) {
  return (
    <Text font="caption2" monospacedDigit foregroundStyle={CAPTION} lineLimit={1}>
      {text}
    </Text>
  );
}

/** 下一集预加载到哪了（自己订阅下载进度：每秒在变，只重画这一小块） */
function NextCacheCaption({ request }: { request: CacheRequest }) {
  const text = nextCacheCaption(useCacheJob(request));
  return text ? <CaptionText text={text} /> : <Spacer frame={{ width: 0, height: 0 }} />;
}

export function PlayerTimeline({
  controller,
  shown,
  hud,
  ticks,
  local,
  nextCache,
  onScrub,
  onSeek,
}: {
  controller: VideoPlaybackController;
  /** 控制条亮着才读进度 */
  shown: boolean;
  hud: Signal<HudState | null>;
  /** 章节点（比例 0–1，最多 60 个，见 core/chapters.ts 的 chapterTicks）：进度条上画成细竖线 */
  ticks: number[];
  /** 整个文件在本机（本机缓存 / 本机文件）：进度条整条画成已缓冲；在线放是 null */
  local: LocalKind;
  /** 下一集预加载的那个文件（右下角写进度）；没在预加载是 null */
  nextCache: CacheRequest | null;
  /** 开始拖（true）/ 松手（false）：播放页据此暂停自动收起 */
  onScrub: (active: boolean) => void;
  onSeek: (seconds: number) => void;
}) {
  const [times, setTimes] = useState<Times>({ position: 0, duration: 0, buffered: 0, caption: "" });
  const localRef = useRef(local);
  localRef.current = local;
  /** 正在拖（画成拖动的样子）：手指所在的比例（0–1） */
  const [drag, setDrag] = useState<number | null>(null);
  /** 这次拖动从哪开始（按下时的位置）；null = 没在拖。看门狗还原样子后它还留着，迟到的松手照样跳 */
  const dragFrom = useRef<number | null>(null);
  /** 看门狗还原过样子：手指再动时按当时的位置重新算起点 */
  const restart = useRef(false);
  /** 告诉过播放页「在拖」（暂停自动收起） */
  const told = useRef(false);
  const hold = useRef<{ target: number; until: number } | null>(null);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const dragging = useRef(false);
  dragging.current = drag !== null;
  const watchdog = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopWatchdog = () => {
    if (watchdog.current) clearTimeout(watchdog.current);
    watchdog.current = null;
  };
  const untell = () => {
    if (!told.current) return;
    told.current = false;
    onScrub(false);
  };
  const armWatchdog = () => {
    stopWatchdog();
    watchdog.current = setTimeout(() => {
      watchdog.current = null;
      if (!dragging.current) return;
      dragging.current = false;
      restart.current = true;
      setDrag(null);
      hud.set(null);
      untell();
    }, DRAG_WATCHDOG_MS);
  };
  useEffect(() => stopWatchdog, []);

  useEffect(() => {
    let last = 0;
    const read = (s: Snapshot, force = false) => {
      if (!shownRef.current || dragging.current) return;
      const now = Date.now();
      if (!force && now - last < THROTTLE_MS) return;
      last = now;
      const held = hold.current;
      if (held) {
        if (now < held.until && Math.abs(s.position - held.target) > SEEK_LANDED) return;
        hold.current = null;
      }
      const duration = s.duration ?? 0;
      // 播放页没说在本机、播放器快照说是从本机缓存开的：也算本机缓存
      const where: LocalKind = localRef.current ?? (s.cached === true ? "cache" : null);
      setTimes({
        position: s.position,
        duration,
        buffered: where ? 1 : bufferedFraction(s.bufferedUntil ?? s.position, s.position, duration),
        caption: bufferCaption(s, where),
      });
    };
    const offs = [
      controller.on("progress", (s) => read(s)),
      controller.on("seeked", (s) => read(s, true)),
      controller.on("ready", (s) => read(s, true)),
      controller.on("state", (s) => read(s, true)),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [controller]);

  // 控制条亮起来时马上读一次（收起的时候没读）
  useEffect(() => {
    if (!shown) return;
    try {
      setTimes((t) => ({ ...t, position: controller.position, duration: controller.duration ?? t.duration }));
    } catch {
      /* 控制器已经销毁 */
    }
  }, [shown]);

  const { position, duration, buffered, caption } = times;
  const shownPosition = drag !== null ? positionAt(drag, duration) : position;
  const active = drag !== null;
  const barH = active ? 9 : 5;
  const knob = active ? 22 : 13;

  return (
    <HStack spacing={10}>
      <Text font="caption" fontWeight="medium" monospacedDigit foregroundStyle="white" lineLimit={1} frame={{ width: CLOCK_W, alignment: "leading" }}>
        {formatClock(shownPosition)}
      </Text>
      <ZStack frame={{ maxWidth: "infinity", height: 36 }}>
        <GeometryReader>
          {(proxy) => {
            const w = proxy.size.width;
            const f = drag ?? fractionOf(position, duration);
            const motion = active ? undefined : { animation: Animation.linear(0.25), value: Math.round(position * 4) };
            return (
              <ZStack
                alignment="leading"
                frame={{ width: w, height: 36 }}
                contentShape="rect"
                onDragGesture={{
                  minDistance: 0,
                  coordinateSpace: "local",
                  // 时长还不知道（还在打开 / 直播）：不响应，免得点一下跳到 0、顶掉正在做的续播定位
                  onChanged: (d) => {
                    if (!(duration > 0)) return;
                    const next = dragFraction(d.location.x, w);
                    if (dragFrom.current === null || restart.current) {
                      dragFrom.current = position;
                      restart.current = false;
                    }
                    if (!told.current) {
                      told.current = true;
                      onScrub(true);
                    }
                    dragging.current = true;
                    setDrag(next);
                    hud.set({ kind: "seek", target: positionAt(next, duration), from: dragFrom.current, duration });
                    armWatchdog();
                  },
                  onEnded: (d) => {
                    stopWatchdog();
                    const from = dragFrom.current;
                    dragFrom.current = null;
                    restart.current = false;
                    if (from === null || !(duration > 0)) return;
                    const target = positionAt(dragFraction(d.location.x, w), duration);
                    dragging.current = false;
                    hold.current = { target, until: Date.now() + SEEK_HOLD_MS };
                    setDrag(null);
                    // 跳到别处，原来的缓冲用不上了：缓冲那段和小字先清掉，等落地后的进度再画（整个在本机的照旧画满）
                    const where = localRef.current;
                    setTimes((t) => ({ ...t, position: target, buffered: where ? 1 : fractionOf(target, duration), caption: bufferCaption({ state: "seeking" }, where) }));
                    hud.set(null);
                    untell();
                    onSeek(target);
                  },
                }}
              >
                <Capsule fill={TRACK} frame={{ width: w, height: barH }} />
                <Capsule fill={BUFFERED} frame={{ width: w * buffered, height: barH }} animation={motion} />
                <Capsule fill={ACCENT} frame={{ width: Math.max(barH, w * f), height: barH }} animation={motion} />
                {ticks.map((t) => (
                  <Rectangle key={String(t)} fill="rgba(0,0,0,0.55)" frame={{ width: 2, height: barH }} offset={{ x: w * t - 1, y: 0 }} />
                ))}
                <Circle fill="white" frame={{ width: knob, height: knob }} offset={{ x: w * f - knob / 2, y: 0 }} shadow={{ color: "rgba(0,0,0,0.35)", radius: 3 }} animation={motion} />
              </ZStack>
            );
          }}
        </GeometryReader>
        {/* 小字：压在进度条触摸区的下半截、不接触摸；拖的时候收起（圆点变大会压到它，拖动时中间有大字提示） */}
        {!active && (caption || nextCache) ? (
          <HStack spacing={8} frame={{ maxWidth: "infinity" }} offset={{ x: 0, y: CAPTION_Y }} allowsHitTesting={false}>
            {caption ? <CaptionText text={caption} /> : null}
            <Spacer minLength={0} />
            {nextCache ? <NextCacheCaption request={nextCache} /> : null}
          </HStack>
        ) : null}
      </ZStack>
      <Text font="caption" fontWeight="medium" monospacedDigit foregroundStyle="rgba(255,255,255,0.7)" lineLimit={1} frame={{ width: CLOCK_W, alignment: "trailing" }}>
        {duration > 0 ? `-${formatClock(Math.max(0, duration - shownPosition))}` : "--:--"}
      </Text>
    </HStack>
  );
}
