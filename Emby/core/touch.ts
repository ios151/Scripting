// 播放页画面上的手势：从原始触摸（onTouchGesture，iOS 18+）认出单击、双击、横滑、竖滑、长按。
//
// 为什么自己认：VideoPlaybackView 自带的手势把「单击」给了播放 / 暂停（用户要的是单击只显示 / 收起控制条），
// 而 Scripting 的 TapGesture 不能和双击组合成「等双击失败才算单击」。所以关掉自带手势（gestures={false}），
// 在画面上盖一层透明的触摸面，自己判断：
//   - 单击：抬手后等 250 毫秒，没有第二下才算单击（不然双击会先触发一次单击）
//   - 双击：两下间隔不到 250 毫秒、位置差不多
//   - 滑动：移动超过 10 点，按先动的方向定横 / 竖，之后一直按这个方向报
//   - 长按：按住 500 毫秒没怎么动；松手结束
// 只认第一根手指，后来的手指整个忽略（单手势面，不做双指缩放）。取消（系统打断等）不算点击。
// 纯逻辑（时钟注入），离线自测见 _selftest/emby-touch.test.ts。

export interface TouchPoint {
  x: number;
  y: number;
}

/** onTouchGesture 回调里用得到的那几项（TouchGestureEvent 的子集） */
export interface TouchEventLike {
  touchId: string;
  phase: "began" | "moved" | "ended" | "cancelled";
  location: TouchPoint;
  startLocation: TouchPoint;
}

export type Axis = "horizontal" | "vertical";

export type TouchIntent =
  | { type: "tap"; at: TouchPoint }
  | { type: "doubleTap"; at: TouchPoint }
  | { type: "panStart"; axis: Axis; at: TouchPoint }
  | { type: "panMove"; axis: Axis; dx: number; dy: number; at: TouchPoint }
  | { type: "panEnd"; axis: Axis; dx: number; dy: number; cancelled: boolean }
  | { type: "longPressStart"; at: TouchPoint }
  | { type: "longPressEnd" };

export interface TouchClock {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export const DOUBLE_TAP_MS = 250;
export const LONG_PRESS_MS = 500;
/** 移动超过这么多点才算滑动（之前都还可能是点击 / 长按） */
export const TOUCH_SLOP = 10;
/** 双击的第二下离第一下不能超过这么远 */
const DOUBLE_TAP_DISTANCE = 40;

function distance(a: TouchPoint, b: TouchPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export class TouchRecognizer {
  private owner: string | null = null;
  private start: TouchPoint = { x: 0, y: 0 };
  private axis: Axis | null = null;
  private longPressing = false;
  private longTimer: unknown;
  /** 等第二下的那个单击 */
  private pendingTap: { at: TouchPoint; timer: unknown } | null = null;

  constructor(
    private readonly clock: TouchClock,
    private readonly emit: (intent: TouchIntent) => void,
  ) {}

  handle(event: TouchEventLike): void {
    if (event.phase === "began") {
      if (this.owner !== null) return; // 已经有一根手指在管：后来的忽略
      this.owner = event.touchId;
      this.start = event.startLocation;
      this.axis = null;
      this.longPressing = false;
      this.cancelLong();
      this.longTimer = this.clock.setTimer(() => {
        this.longTimer = undefined;
        if (this.owner !== null && this.axis === null) {
          this.longPressing = true;
          this.emit({ type: "longPressStart", at: this.start });
        }
      }, LONG_PRESS_MS);
      return;
    }
    if (event.touchId !== this.owner) return;

    const dx = event.location.x - this.start.x;
    const dy = event.location.y - this.start.y;

    if (event.phase === "moved") {
      if (this.longPressing) return; // 长按中不管移动
      if (this.axis === null) {
        if (distance(event.location, this.start) <= TOUCH_SLOP) return;
        this.cancelLong();
        this.flushPendingTap();
        this.axis = Math.abs(dx) >= Math.abs(dy) ? "horizontal" : "vertical";
        this.emit({ type: "panStart", axis: this.axis, at: this.start });
      }
      this.emit({ type: "panMove", axis: this.axis, dx, dy, at: event.location });
      return;
    }

    // ended / cancelled
    const cancelled = event.phase === "cancelled";
    this.owner = null;
    this.cancelLong();
    if (this.longPressing) {
      this.longPressing = false;
      this.emit({ type: "longPressEnd" });
      return;
    }
    if (this.axis !== null) {
      const axis = this.axis;
      this.axis = null;
      this.emit({ type: "panEnd", axis, dx, dy, cancelled });
      return;
    }
    if (cancelled) return; // 取消的不算点击
    const at = event.location;
    if (this.pendingTap && distance(this.pendingTap.at, at) <= DOUBLE_TAP_DISTANCE) {
      this.clock.clearTimer(this.pendingTap.timer);
      this.pendingTap = null;
      this.emit({ type: "doubleTap", at });
      return;
    }
    this.flushPendingTap(); // 上一个单击离得太远：先把它算掉，这一下重新等
    const timer = this.clock.setTimer(() => {
      const pending = this.pendingTap;
      if (pending && pending.timer === timer) {
        this.pendingTap = null;
        this.emit({ type: "tap", at: pending.at });
      }
    }, DOUBLE_TAP_MS);
    this.pendingTap = { at, timer };
  }

  /** 页面走了：撤掉定时器，正在进行的手势按取消处理（不再报任何东西） */
  dispose(): void {
    this.cancelLong();
    if (this.pendingTap) this.clock.clearTimer(this.pendingTap.timer);
    this.pendingTap = null;
    this.owner = null;
    this.axis = null;
    this.longPressing = false;
  }

  private cancelLong(): void {
    if (this.longTimer !== undefined) this.clock.clearTimer(this.longTimer);
    this.longTimer = undefined;
  }

  /** 等着的单击马上算掉 */
  private flushPendingTap(): void {
    if (!this.pendingTap) return;
    const { at, timer } = this.pendingTap;
    this.clock.clearTimer(timer);
    this.pendingTap = null;
    this.emit({ type: "tap", at });
  }
}

/** 一块的宽、高 */
export interface ZoneSize {
  width: number;
  height: number;
}

/** 控制条亮着时按钮所在的几块（点：手势面的本地坐标）；播放 / 快进快退按钮的位置能改（中间 / 左边 / 右边 / 底部 / 隐藏） */
export interface ControlZones {
  /** 顶栏高 */
  top: number;
  /** 底栏高（进度条 + 那一排按钮） */
  bottom: number;
  /** 正中那一排圆钮（竖直、水平都居中） */
  center?: ZoneSize;
  /** 贴左边竖着的一列（竖直居中） */
  left?: ZoneSize;
  /** 贴右边竖着的一列（竖直居中） */
  right?: ZoneSize;
}

/**
 * 控制条亮着时，从按钮那几块开始的触摸交给按钮，手势面不管（不当单击 / 双击 / 滑动 / 长按）。
 * onTouchGesture 按视图的矩形收触摸，文档说它和按钮、菜单之间「不一定」照常分先后——手势面铺满全屏，
 * 万一按钮上的触摸它也收到，点播放键会顺带收起控制条、拖进度条会顺带横滑再跳一次。
 */
export function inControlZone(at: TouchPoint, width: number, height: number, zones: ControlZones): boolean {
  if (at.y < zones.top || at.y > height - zones.bottom) return true;
  // 中间那排 / 左右那列是在顶栏和底栏之间居中的（不是整块画面的正中；底栏比顶栏高，所以偏上一点）
  const midY = Math.abs(at.y - (zones.top + height - zones.bottom) / 2);
  const { center, left, right } = zones;
  if (center && Math.abs(at.x - width / 2) < center.width / 2 && midY < center.height / 2) return true;
  if (left && at.x < left.width && midY < left.height / 2) return true;
  if (right && at.x > width - right.width && midY < right.height / 2) return true;
  return false;
}

/** 双击落在哪一块：左三分之一快退、右三分之一快进、中间播放 / 暂停 */
export function doubleTapZone(x: number, width: number): "back" | "forward" | "toggle" {
  if (!(width > 0)) return "toggle";
  if (x < width / 3) return "back";
  if (x > (width * 2) / 3) return "forward";
  return "toggle";
}

/**
 * 横滑跳转：滑过整个屏幕宽度 = 多少秒。片子短就按片长，长片最多 5 分钟一屏（滑得精细）；
 * 返回目标位置（夹在 0 到片长之间）
 */
export function swipeSeekTarget(start: number, dx: number, width: number, duration: number): number {
  if (!(width > 0) || !(duration > 0)) return start;
  const perScreen = Math.min(duration, 300);
  return Math.min(duration, Math.max(0, start + (dx / width) * perScreen));
}

/** 竖滑调音量 / 亮度：往上滑变大，滑过屏幕高度的一半 = 从 0 到 1 */
export function swipeLevel(start: number, dy: number, height: number): number {
  if (!(height > 0)) return start;
  return Math.min(1, Math.max(0, start - dy / (height / 2)));
}
