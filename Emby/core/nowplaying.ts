// 锁屏 / 控制中心的「正在播放」（2026-11-19 第 4 项「播放器」）：MediaPlayer 的 nowPlayingInfo + 远程按键。
// 写法照网易云音乐脚本（scripts/网易云音乐/core/player.ts，真机验证过锁屏和控制中心）；文档说视频的「正在播放」也走 MediaPlayer。
// 这里只管给人看的字、开哪些按键、快进快退多少秒；设、清、响应按键在播放页。离线自测见 _selftest/emby-player.test.ts。

import { displayTitle } from "./resume";
import type { BaseItem } from "./types";

/** 开哪些远程按键（MediaPlayerRemoteCommand 的子集） */
export type RemoteCommand = "play" | "pause" | "togglePausePlay" | "skipBackward" | "skipForward" | "changePlaybackPosition" | "nextTrack";

/** 锁屏上的字：剧集是「S1E3 · 标题」+ 剧名，电影是片名 + 年份 */
export function nowPlayingTexts(item: Pick<BaseItem, "Type" | "Name" | "SeriesName" | "ParentIndexNumber" | "IndexNumber" | "IndexNumberEnd" | "ProductionYear">): { title: string; artist: string } {
  const title = displayTitle(item) || (item.Name ?? "").trim() || "正在播放";
  if (item.Type === "Episode") return { title, artist: (item.SeriesName ?? "").trim() };
  return { title, artist: item.ProductionYear ? String(item.ProductionYear) : "" };
}

/** 锁屏 / 控制中心 / 耳机能用的按键：播放暂停、快进快退、拖进度，有下一集时加「下一首」 */
export function remoteCommands(hasNext: boolean): RemoteCommand[] {
  const base: RemoteCommand[] = ["play", "pause", "togglePausePlay", "skipBackward", "skipForward", "changePlaybackPosition"];
  return hasNext ? [...base, "nextTrack"] : base;
}

/** 锁屏上快进快退一次多少秒：系统按钮上写着几秒就跳几秒（事件里带的），没带就用设置里的 */
export function remoteSkipSeconds(interval: unknown, fallback: number): number {
  return typeof interval === "number" && isFinite(interval) && interval > 0 ? interval : fallback;
}
