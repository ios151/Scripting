// 定时关闭（2026-11-19 第 4 项「播放器」）：15 / 30 / 45 / 60 / 90 分钟后暂停，或者放完这一集就停（不接下一集）。
// 换集时接着算（睡前看剧：设了 30 分钟，自动放到下一集也照样到点停）；页面关了就没了。
// 纯逻辑（钟是注入的），离线自测见 _selftest/emby-player.test.ts。

export type SleepChoice = 0 | 15 | 30 | 45 | 60 | 90 | "episode";

export const SLEEP_OPTIONS: { value: SleepChoice; label: string }[] = [
  { value: 0, label: "不定时" },
  { value: 15, label: "15 分钟" },
  { value: 30, label: "30 分钟" },
  { value: 45, label: "45 分钟" },
  { value: 60, label: "1 小时" },
  { value: 90, label: "1 小时 30 分钟" },
  { value: "episode", label: "放完这一集" },
];

export interface SleepClock {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export class SleepTimer {
  private current: SleepChoice = 0;
  private endsAt = 0;
  private timer: unknown = undefined;

  /** onFire：到点了——time = 分钟到了，episode = 选了「放完这一集」的这一集放完了 */
  constructor(
    private readonly clock: SleepClock,
    private readonly now: () => number,
    private readonly onFire: (reason: "time" | "episode") => void,
  ) {}

  get choice(): SleepChoice {
    return this.current;
  }

  /** 选了「放完这一集」：这一集放完别接下一集 */
  get stopsAfterEpisode(): boolean {
    return this.current === "episode";
  }

  /** 换一个（0 = 不定时）；分钟数从现在算起 */
  set(choice: SleepChoice): void {
    this.cancel();
    this.current = choice;
    if (typeof choice === "number" && choice > 0) {
      this.endsAt = this.now() + choice * 60_000;
      this.timer = this.clock.setTimer(() => {
        this.timer = undefined;
        this.fire("time");
      }, choice * 60_000);
    }
  }

  /** 一集放完了：选的是「放完这一集」就到点了，返回 true（这时别接下一集） */
  episodeEnded(): boolean {
    if (this.current !== "episode") return false;
    this.fire("episode");
    return true;
  }

  /** 菜单上的说明：「还剩 23 分钟」「放完这一集」；没定时是空串 */
  remainingText(): string {
    if (this.current === "episode") return "放完这一集";
    if (this.current === 0) return "";
    const left = Math.max(0, this.endsAt - this.now());
    const minutes = Math.ceil(left / 60_000);
    return minutes <= 1 ? "不到 1 分钟" : `还剩 ${minutes} 分钟`;
  }

  dispose(): void {
    this.cancel();
    this.current = 0;
  }

  private fire(reason: "time" | "episode"): void {
    this.cancel();
    this.current = 0;
    this.onFire(reason);
  }

  private cancel(): void {
    if (this.timer !== undefined) this.clock.clearTimer(this.timer);
    this.timer = undefined;
    this.endsAt = 0;
  }
}
