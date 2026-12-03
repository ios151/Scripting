// 预加载下一集：在什么网络下、什么时候开始（2026-11-18 用户：Wi-Fi / 流量分开设；等这一集放到设置的进度才开始）。
// 预加载 = 把下一集整集下到本机缓存（VideoPlaybackCache 只能下完整文件，没有「先缓冲开头一段」的接口）。
// 纯逻辑，离线自测见 _selftest/emby-cache.test.ts。

export type NetworkKind = "wifi" | "cellular" | "offline";

/** Device.getNetworkState() 的结果里用得到的几项 */
export interface NetworkStateLike {
  status: string;
  interfaces: readonly string[];
  isExpensive: boolean;
  isConstrained: boolean;
}

/**
 * 系统网络状态 → Wi-Fi / 流量 / 没网。
 * 个人热点（系统标成 isExpensive）和低数据模式（isConstrained）都按流量算：用户明确想省着用；
 * 只有 VPN 这类「其他」接口、认不出底下是 Wi-Fi 还是蜂窝时也按流量算：宁可少下，别偷用流量
 */
export function networkKindOf(state: NetworkStateLike | null): NetworkKind {
  if (!state || state.status !== "satisfied") return "offline";
  if (state.isExpensive || state.isConstrained) return "cellular";
  const has = (name: string) => state.interfaces.includes(name);
  return has("wifi") || has("wiredEthernet") ? "wifi" : "cellular";
}

/** 这种网络下要不要预加载下一集（磁盘缓存关了一律不要） */
export function preloadAllowed(kind: NetworkKind, settings: { cacheEnabled: boolean; preloadWifi: boolean; preloadCellular: boolean }): boolean {
  if (!settings.cacheEnabled) return false;
  if (kind === "wifi") return settings.preloadWifi;
  if (kind === "cellular") return settings.preloadCellular;
  return false;
}

/** 至少播这么久才开始预加载（别和起播、刚开始的缓冲抢网速） */
export const PRELOAD_MIN_PLAYED_MS = 60_000;

/**
 * 该开始预加载下一集了：这一集至少播了一分钟，并且放到了设置的进度（preloadAt 是百分比；0 = 不看进度）。
 * 时长不知道时只能按「一分钟」那条（preloadAt > 0 就一直等不到）
 */
export function preloadDue(playedMs: number, position: number, duration: number | null, preloadAt: number): boolean {
  if (playedMs < PRELOAD_MIN_PLAYED_MS) return false;
  if (preloadAt <= 0) return true;
  return duration !== null && duration > 0 && position / duration >= preloadAt / 100;
}
