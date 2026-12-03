// 播放页控制层的纯逻辑：什么时候显示 / 自动收起、进度条的换算、拖动时的提示。
// 照搬 One 的 core/proControls.ts（同作者、已在 One 里用），只留播放页用得到的部分；离线自测见 _selftest/emby-core.test.ts。

import { formatClock } from "./ticks";

/** 播放中这么久没操作，控制层自动收起 */
export const AUTO_HIDE_MS = 3000;

export function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** 位置占总长的比例（0–1）；总长未知返回 0 */
export function fractionOf(position: number, duration: number): number {
  return duration > 0 ? clamp(position / duration, 0, 1) : 0;
}

/** 比例 → 秒数（落在 0 到总长之间） */
export function positionAt(fraction: number, duration: number): number {
  return duration > 0 ? clamp(fraction, 0, 1) * duration : 0;
}

/** 手指在进度条上的横坐标 → 比例；条的宽度还不知道（0）就当 0 */
export function dragFraction(x: number, width: number): number {
  return width > 0 ? clamp(x / width, 0, 1) : 0;
}

/** 已缓冲到的位置占总长的比例；比当前位置还靠前时按当前位置算 */
export function bufferedFraction(bufferedUntil: number, position: number, duration: number): number {
  if (!(duration > 0) || !isFinite(bufferedUntil)) return 0;
  return fractionOf(Math.max(bufferedUntil, position), duration);
}

/** 系统有带数字的快进快退图标的秒数（gobackward.10 这种）；别的秒数用不带数字的 */
const SKIP_ICON_SECONDS = [5, 10, 15, 30, 45, 60, 75, 90];

/** 快进快退按钮的图标：10 秒是「gobackward.10」「goforward.10」 */
export function skipIcon(seconds: number, forward: boolean): string {
  const base = forward ? "goforward" : "gobackward";
  return SKIP_ICON_SECONDS.includes(seconds) ? `${base}.${seconds}` : base;
}

/** 拖进度时中间的提示：「1:02:03 / 2:00:00」和「+45 秒」（一分钟以上写「+2:05」） */
export function seekHud(target: number, duration: number, from: number): { time: string; delta: string } {
  const n = Math.round(target - from);
  const abs = Math.abs(n);
  const delta = n === 0 ? "0 秒" : `${n > 0 ? "+" : "-"}${abs < 60 ? `${abs} 秒` : formatClock(abs)}`;
  return { time: `${formatClock(target)} / ${formatClock(duration)}`, delta };
}

export interface ControlsClock {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

/**
 * 一条会自己消失的提示（播放页是全屏弹出的，盖住了 Tab 上的轻提示，要在页面里自己画）：
 * show 之后 ms 毫秒收掉，后来的盖掉先来的
 */
export class Transient {
  private timer: unknown;

  constructor(
    private readonly clock: ControlsClock,
    private readonly onChange: (text: string) => void,
  ) {}

  show(text: string, ms = 2000): void {
    this.cancel();
    this.onChange(text);
    this.timer = this.clock.setTimer(() => {
      this.timer = undefined;
      this.onChange("");
    }, ms);
  }

  dispose(): void {
    this.cancel();
  }

  private cancel(): void {
    if (this.timer !== undefined) this.clock.clearTimer(this.timer);
    this.timer = undefined;
  }
}

export interface ControlsState {
  visible: boolean;
  locked: boolean;
}

/**
 * 控制层的显示 / 自动收起：
 *  - 播放中、没开菜单、没在拖进度：3 秒没操作就收起；任何操作（show）重新计时
 *  - 暂停了、开着菜单、正在拖进度：一直显示
 *  - 锁住：控制条一律收起，只剩锁；解锁后重新显示
 *  - 关了自动收起（setAutoHide(false)）：一直显示。播放页在确认画面的手势面收得到触摸之前关着它——
 *    叫回控制条只能靠点画面，万一点画面没反应，控制条收起来就再也叫不出来，连关闭键都点不到
 */
export class ControlsVisibility {
  private visible = true;
  private locked = false;
  private playing = false;
  private menuOpen = false;
  private dragging = false;
  private autoHide = true;
  private timer: unknown;
  private last: ControlsState = { visible: true, locked: false };

  constructor(
    private readonly clock: ControlsClock,
    private readonly onChange: (state: ControlsState) => void,
  ) {}

  show(): void {
    if (this.locked) return;
    this.set(true);
    this.arm();
  }

  toggle(): void {
    if (this.visible) {
      this.cancel();
      this.set(false);
    } else {
      this.show();
    }
  }

  setPlaying(playing: boolean): void {
    this.playing = playing;
    if (!playing && !this.locked) this.set(true);
    this.arm();
  }

  setMenuOpen(open: boolean): void {
    this.menuOpen = open;
    if (open && !this.locked) this.set(true);
    this.arm();
  }

  setDragging(dragging: boolean): void {
    this.dragging = dragging;
    if (dragging && !this.locked) this.set(true);
    this.arm();
  }

  setLocked(locked: boolean): void {
    this.locked = locked;
    this.cancel();
    this.set(!locked);
    this.arm();
  }

  /** 允不允许自动收起（关掉时收着的不会自己亮，亮着的不会再自己收） */
  setAutoHide(enabled: boolean): void {
    this.autoHide = enabled;
    this.arm();
  }

  dispose(): void {
    this.cancel();
  }

  private set(visible: boolean): void {
    this.visible = visible;
    const now = { visible: this.visible, locked: this.locked };
    if (now.visible === this.last.visible && now.locked === this.last.locked) return;
    this.last = now;
    this.onChange(now);
  }

  private cancel(): void {
    if (this.timer !== undefined) this.clock.clearTimer(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    this.cancel();
    if (!this.autoHide || this.locked || !this.visible || !this.playing || this.menuOpen || this.dragging) return;
    this.timer = this.clock.setTimer(() => {
      this.timer = undefined;
      if (!this.locked && this.playing && !this.menuOpen && !this.dragging) this.set(false);
    }, AUTO_HIDE_MS);
  }
}
