// 浏览用的小逻辑：哪些媒体库要显示、媒体库里列什么、卡片用哪张图、卡片下面写什么。纯逻辑，离线自测见 _selftest/emby-core.test.ts。

import type { ImageOptions, ImageType } from "./client";
import { displayTitle, episodeCode } from "./resume";
import { formatRuntime } from "./ticks";
import type { BaseItem } from "./types";

export type ImageUrl = (itemId: string, type: ImageType, options?: ImageOptions) => string;

/** 不是视频的媒体库（音乐、有声书、照片、电视直播…）首版不显示 */
const NON_VIDEO = new Set(["music", "books", "audiobooks", "photos", "livetv", "podcasts", "games"]);

export function isVideoLibrary(view: BaseItem): boolean {
  return !NON_VIDEO.has((view.CollectionType ?? "").toLowerCase());
}

/** 媒体库里列什么：电影库列电影，剧集库列剧，合集库列合集，其它（家庭视频、混合）递归列视频 */
export function libraryQuery(view: BaseItem): { includeItemTypes: string; recursive: boolean } {
  switch ((view.CollectionType ?? "").toLowerCase()) {
    case "movies":
      return { includeItemTypes: "Movie", recursive: true };
    case "tvshows":
      return { includeItemTypes: "Series", recursive: true };
    case "boxsets":
      return { includeItemTypes: "BoxSet", recursive: true };
    case "musicvideos":
      return { includeItemTypes: "MusicVideo", recursive: true };
    default:
      return { includeItemTypes: "Movie,Series,Video,Episode", recursive: true };
  }
}

/** 点开是详情（电影 / 剧 / 单集 / 视频）还是文件夹（合集、季、普通文件夹） */
export function isFolderLike(item: BaseItem): boolean {
  return item.Type === "BoxSet" || item.Type === "Folder" || item.Type === "CollectionFolder" || item.Type === "UserView" || (item.IsFolder === true && item.Type !== "Series" && item.Type !== "Season");
}

export function isPlayable(item: BaseItem): boolean {
  return item.Type === "Movie" || item.Type === "Episode" || item.Type === "Video" || item.Type === "MusicVideo";
}

/** 竖版海报：自己的 Primary；单集没有就用整部剧的海报 */
export function posterUrl(item: BaseItem, image: ImageUrl, maxWidth = 360): string {
  const tag = item.ImageTags?.Primary;
  if (tag && item.Type !== "Episode") return image(item.Id, "Primary", { tag, maxWidth });
  if (item.Type === "Episode" && item.SeriesId && item.SeriesPrimaryImageTag) return image(item.SeriesId, "Primary", { tag: item.SeriesPrimaryImageTag, maxWidth });
  if (tag) return image(item.Id, "Primary", { tag, maxWidth });
  return "";
}

/** 人物头像（竖的那张）：服务器给了图片标记才有图，没有是空串 */
export function personImageUrl(id: string, tag: string | undefined, image: ImageUrl, maxWidth = 300): string {
  return id && tag ? image(id, "Primary", { tag, maxWidth }) : "";
}

/** 横版缩略图（继续观看、剧集列表）：Thumb → Backdrop → 父级的 Thumb / Backdrop → 单集截图（单集的 Primary 就是横图） */
export function thumbUrl(item: BaseItem, image: ImageUrl, maxWidth = 640): string {
  if (item.ImageTags?.Thumb) return image(item.Id, "Thumb", { tag: item.ImageTags.Thumb, maxWidth });
  if (item.Type === "Episode" && item.ImageTags?.Primary) return image(item.Id, "Primary", { tag: item.ImageTags.Primary, maxWidth });
  const backdrop = item.BackdropImageTags?.[0];
  if (backdrop) return image(item.Id, "Backdrop", { tag: backdrop, maxWidth, index: 0 });
  if (item.ParentThumbItemId && item.ParentThumbImageTag) return image(item.ParentThumbItemId, "Thumb", { tag: item.ParentThumbImageTag, maxWidth });
  const parentBackdrop = item.ParentBackdropImageTags?.[0];
  if (item.ParentBackdropItemId && parentBackdrop) return image(item.ParentBackdropItemId, "Backdrop", { tag: parentBackdrop, maxWidth, index: 0 });
  if (item.ImageTags?.Primary) return image(item.Id, "Primary", { tag: item.ImageTags.Primary, maxWidth });
  return "";
}

/** 详情页背景：自己的 Backdrop → 父级的 → 海报 */
export function backdropUrl(item: BaseItem, image: ImageUrl, maxWidth = 1280): string {
  const own = item.BackdropImageTags?.[0];
  if (own) return image(item.Id, "Backdrop", { tag: own, maxWidth, index: 0 });
  const parent = item.ParentBackdropImageTags?.[0];
  if (item.ParentBackdropItemId && parent) return image(item.ParentBackdropItemId, "Backdrop", { tag: parent, maxWidth, index: 0 });
  return posterUrl(item, image, maxWidth);
}

/** Logo：自己的 → 父级的（剧集用剧的） */
export function logoUrl(item: BaseItem, image: ImageUrl, maxWidth = 600): string {
  if (item.ImageTags?.Logo) return image(item.Id, "Logo", { tag: item.ImageTags.Logo, maxWidth });
  if (item.ParentLogoItemId && item.ParentLogoImageTag) return image(item.ParentLogoItemId, "Logo", { tag: item.ParentLogoImageTag, maxWidth });
  return "";
}

/** 卡片标题：剧集写剧名，单集写「S1E3 · 标题」 */
export function cardTitle(item: BaseItem): string {
  if (item.Type === "Episode" && item.SeriesName) return item.SeriesName;
  return displayTitle(item);
}

/** 卡片副标题：单集「S1E3 · 标题」，电影「2023 · 2小时10分钟」，剧「2019–2023」 */
export function cardSubtitle(item: BaseItem): string {
  if (item.Type === "Episode") {
    const code = episodeCode(item);
    const name = (item.Name ?? "").trim();
    return [code, name].filter(Boolean).join(" · ");
  }
  if (item.Type === "Series") {
    const start = item.ProductionYear;
    const end = item.EndDate ? new Date(item.EndDate).getFullYear() : undefined;
    if (start && end && end !== start) return `${start}–${end}`;
    return start ? String(start) : "";
  }
  return [item.ProductionYear ? String(item.ProductionYear) : "", formatRuntime(item.RunTimeTicks)].filter(Boolean).join(" · ");
}

/** 详情页那一行：「2023 · 2小时10分钟 · PG-13 · ★ 7.8」 */
export function metaLine(item: BaseItem): string {
  const parts: string[] = [];
  if (item.ProductionYear) parts.push(String(item.ProductionYear));
  const runtime = formatRuntime(item.RunTimeTicks);
  if (runtime && item.Type !== "Series") parts.push(runtime);
  if (item.OfficialRating) parts.push(item.OfficialRating);
  if (typeof item.CommunityRating === "number" && item.CommunityRating > 0) parts.push(`★ ${item.CommunityRating.toFixed(1)}`);
  return parts.join(" · ");
}

/** 季的名字：服务器给的（「第 1 季」），没有就按编号写；特别篇（第 0 季）写「特别篇」 */
export function seasonName(season: BaseItem): string {
  if (season.IndexNumber === 0) return "特别篇";
  const name = (season.Name ?? "").trim();
  if (name) return name;
  return typeof season.IndexNumber === "number" ? `第 ${season.IndexNumber} 季` : "未知季";
}
