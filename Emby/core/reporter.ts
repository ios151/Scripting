// 播放进度上报：开始 → 每 10 秒一次 + 暂停 / 继续 / 换轨时马上报 → 结束。照官方 wiki「Playback Check-ins」：
//   POST /Sessions/Playing（开始）、/Sessions/Playing/Progress（带 EventName：TimeUpdate / Pause / Unpause / AudioTrackChange …）、
//   /Sessions/Playing/Stopped（结束）；「不必比 10 秒更频繁地自动上报」。
// 请求按顺序排队发（结束一定在开始之后到），失败不打断播放，只记下最后一次错误给「播放信息」看。
// 纯逻辑（时钟、接口都注入），离线自测见 _selftest/emby-session.test.ts。

import type { PlaybackReport } from "./client";
import { describe } from "./http";
import { secondsToTicks } from "./ticks";

export const REPORT_INTERVAL_MS = 10_000;

export interface ReportApi {
  reportStart(report: PlaybackReport): Promise<void>;
  reportProgress(report: PlaybackReport): Promise<void>;
  reportStopped(report: PlaybackReport): Promise<void>;
}

export interface ReportClock {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

/** 每次上报时读的播放器现状 */
export interface PlayerSnapshot {
  position: number;
  paused: boolean;
  muted: boolean;
  rate: number;
  volume: number;
}

export type ReportBase = Pick<PlaybackReport, "ItemId" | "MediaSourceId" | "PlaySessionId" | "PlayMethod" | "RunTimeTicks" | "AudioStreamIndex" | "SubtitleStreamIndex" | "LiveStreamId">;

const ignore = (): void => undefined;

export type ProgressEventName = "TimeUpdate" | "Pause" | "Unpause" | "AudioTrackChange" | "SubtitleTrackChange" | "PlaybackRateChange" | "VolumeChange" | "QualityChange";

export class ProgressReporter {
  private started = false;
  private stopped = false;
  private timer: unknown;
  private queue: Promise<void> = Promise.resolve();
  private last: PlayerSnapshot = { position: 0, paused: true, muted: false, rate: 1, volume: 1 };
  lastError = "";
  /** 已经发出去的次数（诊断用） */
  sent = { start: 0, progress: 0, stopped: 0 };

  /**
   * after：前一个上报器的「结束」。新的请求排在它后面发（Emby 先收到旧的结束、再收到新的开始），
   * 但不用等它发完才开播——换音轨 / 换版本 / 下一集时省掉一次往返。
   */
  constructor(
    private readonly api: ReportApi,
    private readonly clock: ReportClock,
    private base: ReportBase,
    private readonly read: () => PlayerSnapshot,
    after?: Promise<unknown>,
  ) {
    if (after) this.queue = after.then(ignore, ignore);
  }

  get isStarted(): boolean {
    return this.started;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /** 换了音轨 / 字幕 / 播放方式：之后的上报用新的值 */
  update(patch: Partial<ReportBase>): void {
    this.base = { ...this.base, ...patch };
  }

  /** 真正播起来时报一次「开始」（重复调用不重复报） */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.send("start", (r) => this.api.reportStart(r));
    this.arm();
  }

  /** 暂停 / 继续 / 换轨这类事：马上报一次，并重新计 10 秒 */
  event(name: ProgressEventName): void {
    if (!this.started || this.stopped) return;
    this.send("progress", (r) => this.api.reportProgress(r), name);
    this.arm();
  }

  /** 结束（页面关了 / 放完了 / 换片源）：只报一次；没开始过就什么都不报。返回等它发完的 Promise */
  stop(failed = false): Promise<void> {
    this.cancel();
    if (this.stopped) return this.queue;
    this.stopped = true;
    if (!this.started) return this.queue;
    this.send("stopped", (r) => this.api.reportStopped(failed ? { ...r, Failed: true } : r));
    return this.queue;
  }

  /** 读播放器现状；读不到（控制器已经释放）就用上一次读到的 */
  private readSafely(): PlayerSnapshot {
    try {
      this.last = this.read();
    } catch {
      /* 用上一次的 */
    }
    return this.last;
  }

  private snapshot(eventName?: ProgressEventName): PlaybackReport {
    const s = this.readSafely();
    return {
      ...this.base,
      PositionTicks: secondsToTicks(s.position),
      IsPaused: s.paused,
      IsMuted: s.muted,
      CanSeek: true,
      PlaybackRate: s.rate,
      VolumeLevel: Math.round(Math.min(1, Math.max(0, s.volume)) * 100),
      ...(eventName ? { EventName: eventName } : {}),
    };
  }

  private send(kind: keyof ProgressReporter["sent"], call: (report: PlaybackReport) => Promise<void>, eventName?: ProgressEventName): void {
    const report = this.snapshot(eventName); // 现在就读位置，别等排到了再读
    this.queue = this.queue.then(async () => {
      try {
        await call(report);
        this.sent[kind] += 1;
      } catch (error) {
        this.lastError = describe(error) || "上报失败";
      }
    });
  }

  private arm(): void {
    this.cancel();
    if (!this.started || this.stopped) return;
    this.timer = this.clock.setTimer(() => {
      this.timer = undefined;
      if (this.stopped) return;
      if (!this.readSafely().paused) this.send("progress", (r) => this.api.reportProgress(r), "TimeUpdate");
      this.arm();
    }, REPORT_INTERVAL_MS);
  }

  private cancel(): void {
    if (this.timer !== undefined) this.clock.clearTimer(this.timer);
    this.timer = undefined;
  }
}
