// Emby 的时间单位是 ticks：1 秒 = 10,000,000 ticks（.NET 的 TimeSpan）。
// 这里只做换算和显示，不碰宿主对象；离线自测见 _selftest/emby-core.test.ts。

export const TICKS_PER_SECOND = 10_000_000;

/** ticks → 秒；读不到 / 负数 / 不是数字当 0 */
export function ticksToSeconds(ticks: unknown): number {
  return typeof ticks === "number" && isFinite(ticks) && ticks > 0 ? ticks / TICKS_PER_SECOND : 0;
}

/** 秒 → ticks（整数，服务器那边是 int64）；读不到 / 负数当 0 */
export function secondsToTicks(seconds: unknown): number {
  return typeof seconds === "number" && isFinite(seconds) && seconds > 0 ? Math.round(seconds * TICKS_PER_SECOND) : 0;
}

/** 秒数 → 「3:07」「1:02:03」；读不到 / 负数当 0 */
export function formatClock(seconds: number): string {
  if (!isFinite(seconds) || seconds <= 0) return "0:00";
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** 片长 → 「1小时52分钟」「45分钟」「不到1分钟」；读不到返回空串 */
export function formatRuntime(ticks: unknown): string {
  const total = Math.round(ticksToSeconds(ticks) / 60);
  if (total <= 0) return ticksToSeconds(ticks) > 0 ? "不到1分钟" : "";
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m}分钟`;
  return m === 0 ? `${h}小时` : `${h}小时${m}分钟`;
}

/** 还剩多久：「还剩 23 分钟」；剩不到 1 分钟写「快看完了」 */
export function formatRemaining(positionTicks: unknown, runtimeTicks: unknown): string {
  const left = ticksToSeconds(runtimeTicks) - ticksToSeconds(positionTicks);
  if (!(left > 0)) return "";
  const minutes = Math.round(left / 60);
  return minutes < 1 ? "快看完了" : `还剩 ${minutes} 分钟`;
}
