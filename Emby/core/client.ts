// Emby 接口层：登录、浏览、播放信息、进度上报、已看 / 收藏，以及图片 / 播放 / 字幕地址。
// 端点和字段照官方 OpenAPI（Emby 4.10.2）和官方 wiki 核过；只依赖 Transport，自测里对着本机假服务器跑（_selftest/emby-api.test.ts）。

import { authHeaders, type ClientIdentity } from "./auth";
import { EmbyError, requestJson, requestText, type HttpRequest, type Transport } from "./http";
import { absolutize, apiBaseOf, buildUrl, withApiKey, type QueryValue } from "./server";
import type { AuthenticationResult, BaseItem, PlaybackInfoResponse, PublicSystemInfo, QueryResult, UserItemData } from "./types";

/** 登录后的会话：哪台服务器、谁、令牌 */
export interface Session {
  server: string;
  userId: string;
  token: string;
  userName: string;
  serverId: string;
  serverName: string;
  /**
   * 这个账号自己的设备标识（每个账号一个）：Emby 登录时会把同一个设备标识下别的用户的令牌作废（开源版 3.5 的
   * SessionManager 这么做，4.10 闭源没实测），同一台服务器加两个用户别互相顶掉。没有就用客户端的
   */
  deviceId?: string;
}

export type ImageType = "Primary" | "Backdrop" | "Thumb" | "Logo" | "Banner" | "Art" | "Chapter";

export interface ImageOptions {
  tag?: string;
  maxWidth?: number;
  maxHeight?: number;
  quality?: number;
  index?: number;
}

export interface ItemsQuery {
  parentId?: string;
  includeItemTypes?: string;
  recursive?: boolean;
  sortBy?: string;
  sortOrder?: "Ascending" | "Descending";
  startIndex?: number;
  limit?: number;
  searchTerm?: string;
  filters?: string;
  fields?: string;
  /** 只看这些类型（竖线分隔） */
  genres?: string;
  /** 只看这些画面类型（逗号分隔：DolbyVision、Hdr10 …） */
  extendedVideoTypes?: string;
  /** 名字排在这个字母（含）之后的（首字母跳转） */
  nameStartsWithOrGreater?: string;
  /** 有这个人参与的（人物页） */
  personIds?: string;
  /** 这家（这几家，竖线分隔）出品的：按 Id */
  studioIds?: string;
  /** 同上，按名字（没有 Id 时） */
  studios?: string;
  /** 带这个标签的（竖线分隔） */
  tags?: string;
}

/** 列表里要的附加字段（OpenAPI 里 Fields 的可选值） */
export const LIST_FIELDS = "PrimaryImageAspectRatio,Overview,Genres,DateCreated";
/**
 * 详情页要的附加字段（都是 ItemFields 里有的名字；单个条目的接口在 4.10 规范里没有 Fields 参数、默认全给，写上防旧服务器）。
 * 影评人评分、所属合集不用点名：BaseItemDto 默认就带
 */
export const DETAIL_FIELDS =
  "PrimaryImageAspectRatio,Overview,Genres,People,Taglines,MediaStreams,DateCreated,ProviderIds,Studios,ExternalUrls,RemoteTrailers,OriginalTitle,ProductionLocations,Tags,LocalTrailerCount,SpecialFeatureCount,Chapters";
/** 列表里每个条目要的图（海报、剧照、横图） */
const LIST_IMAGES = "Primary,Backdrop,Thumb";

const TIMEOUT = 20;
const PLAYBACK_INFO_TIMEOUT = 40; // 服务器第一次可能要探测文件，给长一点

/** PlaybackInfo 请求体里我们会填的那些（字段名照 OpenAPI 的 PlaybackInfoRequest） */
export interface PlaybackInfoBody {
  UserId: string;
  DeviceProfile: unknown;
  MaxStreamingBitrate: number;
  MediaSourceId?: string;
  AudioStreamIndex?: number;
  SubtitleStreamIndex?: number;
  StartTimeTicks?: number;
  IsPlayback: boolean;
  AutoOpenLiveStream: boolean;
  EnableDirectPlay: boolean;
  EnableDirectStream: boolean;
  EnableTranscoding: boolean;
  AllowVideoStreamCopy: boolean;
  AllowAudioStreamCopy: boolean;
  CurrentPlaySessionId?: string;
}

/** 进度上报的请求体（/Sessions/Playing、/Progress、/Stopped 共用，字段名照 PlaybackStartInfo / PlaybackProgressInfo / PlaybackStopInfo） */
export interface PlaybackReport {
  ItemId: string;
  MediaSourceId: string;
  PlaySessionId?: string;
  PlayMethod?: "DirectPlay" | "DirectStream" | "Transcode";
  PositionTicks: number;
  RunTimeTicks?: number;
  IsPaused?: boolean;
  IsMuted?: boolean;
  CanSeek?: boolean;
  AudioStreamIndex?: number;
  SubtitleStreamIndex?: number;
  PlaybackRate?: number;
  VolumeLevel?: number;
  EventName?: string;
  LiveStreamId?: string;
  Failed?: boolean;
}

export class EmbyClient {
  private session: Session | null;
  /**
   * 请求回 401、而且这次请求带的就是现在的会话时调一次（传的是发请求的那个会话）：
   * 添加别的媒体库时密码错、切换账号后才回来的旧请求都不算（2026-11-18 审查）
   */
  onUnauthorized: ((session: Session) => void) | null = null;
  /**
   * 所有接口请求带的 User-Agent（登录、浏览、播放信息、进度同步、字幕、退出都带）；空串 = 不改（用系统默认的）。
   * 2026-11-18 用户：设成 SenPlayer 时所有请求都是 SenPlayer/6.3.0，这个播放器默认就以它的身份出现
   */
  userAgent = "";

  constructor(
    private readonly transport: Transport,
    private readonly identity: ClientIdentity,
    session: Session | null = null,
  ) {
    this.session = session;
  }

  get current(): Session | null {
    return this.session;
  }

  setSession(session: Session | null): void {
    this.session = session;
  }

  private need(): Session {
    if (!this.session) throw new EmbyError("auth", "还没登录");
    return this.session;
  }

  /** 这个会话用的身份：账号自己的设备标识优先 */
  private identityFor(session: Session | null): ClientIdentity {
    return session?.deviceId ? { ...this.identity, deviceId: session.deviceId } : this.identity;
  }

  /** 每个接口请求的请求头：授权头（登录后带令牌）+ User-Agent */
  private headersFor(session: Session | null): Record<string, string> {
    const headers = authHeaders(this.identityFor(session), session);
    if (this.userAgent) headers["User-Agent"] = this.userAgent;
    return headers;
  }

  /** sessionless：不带会话（公开信息、登录：登录回 401 是密码错，不是令牌失效） */
  private async call<T>(method: HttpRequest["method"], server: string, path: string, query?: Record<string, QueryValue>, body?: unknown, timeout = TIMEOUT, sessionless = false): Promise<T> {
    // 这次请求用的会话（只给同一台服务器带令牌）：出错时按它判断，不按出错那一刻的
    const used = !sessionless && this.session && this.session.server === server ? this.session : null;
    const headers = this.headersFor(used);
    if (body !== undefined) headers["Content-Type"] = "application/json";
    try {
      return await requestJson<T>(this.transport, {
        method,
        url: buildUrl(apiBaseOf(server), path, query),
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        timeout,
      });
    } catch (error) {
      if (error instanceof EmbyError && error.kind === "auth" && used && used === this.session) this.onUnauthorized?.(used);
      throw error;
    }
  }

  /**
   * 绑定在现在这个会话上的一份（播放页用）：开播之后换了媒体库，还在放的那一集（比如在画中画里）的进度、
   * 「结束」照样报给原来的服务器、带原来的令牌
   */
  pin(): EmbyClient {
    const pinned = new EmbyClient(this.transport, this.identity, this.session);
    pinned.userAgent = this.userAgent;
    pinned.onUnauthorized = (s) => this.onUnauthorized?.(s);
    return pinned;
  }

  private get<T>(path: string, query?: Record<string, QueryValue>): Promise<T> {
    const s = this.need();
    return this.call<T>("GET", s.server, path, query);
  }

  private post<T>(path: string, body?: unknown, query?: Record<string, QueryValue>, timeout = TIMEOUT): Promise<T> {
    const s = this.need();
    return this.call<T>("POST", s.server, path, query, body ?? {}, timeout);
  }

  // ---------- 不用登录 ----------

  /** 服务器公开信息（名字、版本、Id）：用来确认这个地址确实是 Emby；timeout：测线路时给短一点的（秒） */
  async publicInfo(server: string, timeout = TIMEOUT): Promise<PublicSystemInfo> {
    const info = await this.call<PublicSystemInfo>("GET", server, "/System/Info/Public", undefined, undefined, timeout, true);
    if (!info || typeof info !== "object" || (!info.Id && !info.ServerName)) {
      throw new EmbyError("badResponse", "这个地址不像是 Emby 服务器");
    }
    return info;
  }

  /** 用户名 + 密码登录（密码明文放在 Pw，官方 wiki 的写法）；成功后会话记在客户端里 */
  async login(server: string, username: string, password: string, serverName = ""): Promise<Session> {
    const result = await this.call<AuthenticationResult>("POST", server, "/Users/AuthenticateByName", undefined, { Username: username, Pw: password }, TIMEOUT, true);
    const token = result?.AccessToken ?? "";
    const userId = result?.User?.Id ?? "";
    if (!token || !userId) throw new EmbyError("badResponse", "登录没成功：服务器没给令牌");
    const session: Session = {
      server,
      userId,
      token,
      userName: result.User?.Name ?? username,
      serverId: result.ServerId ?? result.User?.ServerId ?? "",
      serverName,
      deviceId: this.identity.deviceId, // 令牌是按这个设备标识发的，之后这个账号的请求都要用它
    };
    this.session = session;
    return session;
  }

  /**
   * 退出登录：本地马上算退出（不等网络），再用退出前的令牌告诉服务器作废它（失败也算退出了）。
   * 先清后发：服务器连不上时不会卡住界面；请求还在路上时又登录了，也不会把新会话清掉
   */
  async logout(): Promise<void> {
    const s = this.session;
    if (!s) return;
    this.session = null;
    const headers = this.headersFor(s);
    headers["Content-Type"] = "application/json";
    try {
      await requestJson<void>(this.transport, { method: "POST", url: buildUrl(apiBaseOf(s.server), "/Sessions/Logout"), headers, body: "{}", timeout: 10 });
    } catch {
      /* 连不上也照样退出 */
    }
  }

  // ---------- 浏览 ----------

  async views(): Promise<BaseItem[]> {
    const s = this.need();
    // IncludeExternalContent 在官方规范里是必填；频道 / 电视直播这类外部视图首版不要
    const r = await this.get<QueryResult<BaseItem>>(`/Users/${s.userId}/Views`, { IncludeExternalContent: false });
    return r?.Items ?? [];
  }

  items(query: ItemsQuery): Promise<QueryResult<BaseItem>> {
    const s = this.need();
    return this.get<QueryResult<BaseItem>>(`/Users/${s.userId}/Items`, {
      ParentId: query.parentId,
      IncludeItemTypes: query.includeItemTypes,
      Recursive: query.recursive,
      SortBy: query.sortBy,
      SortOrder: query.sortOrder,
      StartIndex: query.startIndex,
      Limit: query.limit,
      SearchTerm: query.searchTerm,
      Filters: query.filters,
      Genres: query.genres,
      ExtendedVideoTypes: query.extendedVideoTypes,
      NameStartsWithOrGreater: query.nameStartsWithOrGreater,
      PersonIds: query.personIds,
      StudioIds: query.studioIds,
      Studios: query.studios,
      Tags: query.tags,
      Fields: query.fields ?? LIST_FIELDS,
      EnableUserData: true,
      ImageTypeLimit: 1,
      EnableImageTypes: "Primary,Backdrop,Thumb,Logo",
    }).then((r) => ({ Items: r?.Items ?? [], TotalRecordCount: r?.TotalRecordCount ?? 0 }));
  }

  /** 这个媒体库里有哪些类型（海报墙的「类型」筛选）：/Genres 按名字排 */
  async genres(parentId: string, includeItemTypes?: string): Promise<string[]> {
    const s = this.need();
    const r = await this.get<QueryResult<BaseItem>>("/Genres", { UserId: s.userId, ParentId: parentId, IncludeItemTypes: includeItemTypes, Recursive: true, SortBy: "SortName", SortOrder: "Ascending" });
    return (r?.Items ?? []).map((g) => (g.Name ?? "").trim()).filter(Boolean);
  }

  /** 这个媒体库里的片名实际出现的首字母（海报墙按首字母跳）：/Items/Prefixes */
  async prefixes(parentId: string, includeItemTypes?: string): Promise<Array<{ Name?: string; Value?: string }>> {
    const s = this.need();
    const r = await this.get<Array<{ Name?: string; Value?: string }>>("/Items/Prefixes", { UserId: s.userId, ParentId: parentId, IncludeItemTypes: includeItemTypes, Recursive: true });
    return Array.isArray(r) ? r : [];
  }

  item(id: string): Promise<BaseItem> {
    const s = this.need();
    return this.get<BaseItem>(`/Users/${s.userId}/Items/${encodeURIComponent(id)}`, { Fields: DETAIL_FIELDS });
  }

  async resume(limit = 20): Promise<BaseItem[]> {
    const s = this.need();
    const r = await this.get<QueryResult<BaseItem>>(`/Users/${s.userId}/Items/Resume`, {
      Limit: limit,
      Recursive: true,
      MediaTypes: "Video",
      Fields: LIST_FIELDS,
      EnableUserData: true,
      ImageTypeLimit: 1,
      EnableImageTypes: LIST_IMAGES,
    });
    return r?.Items ?? [];
  }

  async latest(parentId: string | undefined, limit = 16): Promise<BaseItem[]> {
    const s = this.need();
    const r = await this.get<BaseItem[]>(`/Users/${s.userId}/Items/Latest`, {
      ParentId: parentId,
      Limit: limit,
      Fields: LIST_FIELDS,
      EnableUserData: true,
      ImageTypeLimit: 1,
      EnableImageTypes: LIST_IMAGES,
    });
    return Array.isArray(r) ? r : [];
  }

  /** 首页大图推荐：所有媒体库最近加入的（带剧照和 Logo 的图片标记） */
  async featured(limit = 12): Promise<BaseItem[]> {
    const s = this.need();
    const r = await this.get<BaseItem[]>(`/Users/${s.userId}/Items/Latest`, {
      Limit: limit,
      Fields: LIST_FIELDS,
      EnableUserData: true,
      ImageTypeLimit: 1,
      EnableImageTypes: "Primary,Backdrop,Thumb,Logo",
    });
    return Array.isArray(r) ? r : [];
  }

  /** 收藏的电影 / 剧 / 单集 / 视频（最近加入的在前） */
  async favorites(limit = 30): Promise<BaseItem[]> {
    const r = await this.items({ filters: "IsFavorite", includeItemTypes: "Movie,Series,Episode,Video", recursive: true, sortBy: "DateCreated", sortOrder: "Descending", limit });
    return r.Items;
  }

  /** 随便看看：随机的电影和剧 */
  async random(limit = 20): Promise<BaseItem[]> {
    const r = await this.items({ includeItemTypes: "Movie,Series", recursive: true, sortBy: "Random", limit });
    return r.Items;
  }

  async nextUp(limit = 20, seriesId?: string): Promise<BaseItem[]> {
    const s = this.need();
    const r = await this.get<QueryResult<BaseItem>>("/Shows/NextUp", {
      UserId: s.userId,
      Limit: limit,
      SeriesId: seriesId,
      Fields: LIST_FIELDS,
      EnableUserData: true,
      ImageTypeLimit: 1,
      EnableImageTypes: LIST_IMAGES,
    });
    return r?.Items ?? [];
  }

  async seasons(seriesId: string): Promise<BaseItem[]> {
    const s = this.need();
    const r = await this.get<QueryResult<BaseItem>>(`/Shows/${encodeURIComponent(seriesId)}/Seasons`, {
      UserId: s.userId,
      Fields: "PrimaryImageAspectRatio",
      EnableUserData: true,
    });
    return r?.Items ?? [];
  }

  async episodes(seriesId: string, seasonId?: string): Promise<BaseItem[]> {
    const s = this.need();
    const r = await this.get<QueryResult<BaseItem>>(`/Shows/${encodeURIComponent(seriesId)}/Episodes`, {
      UserId: s.userId,
      SeasonId: seasonId,
      IsMissing: false, // 用户在 Emby 里开了「显示缺失的剧集」时，别把没有文件的占位集算进来
      Fields: "PrimaryImageAspectRatio,Overview",
      EnableUserData: true,
      ImageTypeLimit: 1,
      EnableImageTypes: "Primary,Thumb",
    });
    return r?.Items ?? [];
  }

  // ---------- 搜索、人物、详情页下面那几排 ----------

  /** 搜某几类片子（不传 SortBy：带 SearchTerm 时服务器按匹配程度排） */
  searchItems(term: string, types: string, startIndex: number, limit: number): Promise<QueryResult<BaseItem>> {
    return this.items({ searchTerm: term, includeItemTypes: types, recursive: true, startIndex, limit });
  }

  /** 搜人（/Persons，带 UserId；会不会按这个用户能看的媒体库过滤，4.10 没实测） */
  async persons(term: string, startIndex: number, limit: number): Promise<QueryResult<BaseItem>> {
    const s = this.need();
    const r = await this.get<QueryResult<BaseItem>>("/Persons", {
      UserId: s.userId,
      SearchTerm: term,
      StartIndex: startIndex,
      Limit: limit,
      Fields: "PrimaryImageAspectRatio",
      EnableImageTypes: "Primary",
      ImageTypeLimit: 1,
    });
    return { Items: r?.Items ?? [], TotalRecordCount: r?.TotalRecordCount ?? 0 };
  }

  /** 相似推荐 */
  async similar(itemId: string, limit = 16): Promise<BaseItem[]> {
    const s = this.need();
    const r = await this.get<QueryResult<BaseItem>>(`/Items/${encodeURIComponent(itemId)}/Similar`, {
      UserId: s.userId,
      Limit: limit,
      Fields: LIST_FIELDS,
      EnableUserData: true,
      ImageTypeLimit: 1,
      EnableImageTypes: LIST_IMAGES,
    });
    return r?.Items ?? [];
  }

  /** 花絮（片子的附加内容：幕后、删减片段……） */
  specialFeatures(itemId: string): Promise<BaseItem[]> {
    return this.extras(itemId, "SpecialFeatures");
  }

  /** 媒体库里的预告片（和正片放在一起的预告片文件） */
  localTrailers(itemId: string): Promise<BaseItem[]> {
    return this.extras(itemId, "LocalTrailers");
  }

  private async extras(itemId: string, kind: "SpecialFeatures" | "LocalTrailers"): Promise<BaseItem[]> {
    const s = this.need();
    const r = await this.get<BaseItem[]>(`/Users/${s.userId}/Items/${encodeURIComponent(itemId)}/${kind}`, {
      Fields: LIST_FIELDS,
      EnableUserData: true,
      ImageTypeLimit: 1,
      EnableImageTypes: LIST_IMAGES,
    });
    return Array.isArray(r) ? r : [];
  }

  /** 这个人在媒体库里的作品（types：要列的类型），新的在前 */
  personItems(personId: string, types: string, limit = 300): Promise<QueryResult<BaseItem>> {
    return this.items({ personIds: personId, includeItemTypes: types, recursive: true, sortBy: "PremiereDate,ProductionYear,SortName", sortOrder: "Descending", limit });
  }

  // ---------- 播放 ----------

  playbackInfo(itemId: string, body: PlaybackInfoBody): Promise<PlaybackInfoResponse> {
    return this.post<PlaybackInfoResponse>(`/Items/${encodeURIComponent(itemId)}/PlaybackInfo`, body, undefined, PLAYBACK_INFO_TIMEOUT);
  }

  reportStart(report: PlaybackReport): Promise<void> {
    return this.post<void>("/Sessions/Playing", report);
  }

  reportProgress(report: PlaybackReport): Promise<void> {
    return this.post<void>("/Sessions/Playing/Progress", report);
  }

  reportStopped(report: PlaybackReport): Promise<void> {
    return this.post<void>("/Sessions/Playing/Stopped", report);
  }

  /** 标成已看 / 未看（官方：POST 已看、DELETE 未看） */
  setPlayed(itemId: string, played: boolean): Promise<UserItemData> {
    const s = this.need();
    return this.call<UserItemData>(played ? "POST" : "DELETE", s.server, `/Users/${s.userId}/PlayedItems/${encodeURIComponent(itemId)}`, undefined, played ? {} : undefined);
  }

  /** 收藏 / 取消收藏（POST 收藏、DELETE 取消） */
  setFavorite(itemId: string, favorite: boolean): Promise<UserItemData> {
    const s = this.need();
    return this.call<UserItemData>(favorite ? "POST" : "DELETE", s.server, `/Users/${s.userId}/FavoriteItems/${encodeURIComponent(itemId)}`, undefined, favorite ? {} : undefined);
  }

  // ---------- 地址 ----------

  /** 图片地址：带不了请求头，令牌放在 api_key 里；没有会话（登录失效、退出了）时是空串（页面上画占位，不抛错） */
  imageUrl(itemId: string, type: ImageType, options: ImageOptions = {}): string {
    const s = this.session;
    if (!s) return "";
    const path = options.index !== undefined ? `/Items/${encodeURIComponent(itemId)}/Images/${type}/${options.index}` : `/Items/${encodeURIComponent(itemId)}/Images/${type}`;
    return buildUrl(apiBaseOf(s.server), path, {
      maxWidth: options.maxWidth,
      maxHeight: options.maxHeight,
      quality: options.quality ?? 90,
      tag: options.tag,
      api_key: s.token,
    });
  }

  /** 服务器给的相对地址（DirectStreamUrl / TranscodingUrl / DeliveryUrl）→ 完整地址并带上令牌 */
  mediaUrl(serverUrl: string): string {
    const s = this.need();
    return withApiKey(absolutize(s.server, serverUrl), s.token);
  }

  /** 自己拼的直放地址（服务器没给 DirectStreamUrl 时用；官方 wiki：static=true + MediaSourceId + PlaySessionId） */
  staticStreamUrl(itemId: string, mediaSourceId: string, container: string | undefined, playSessionId: string | undefined): string {
    const s = this.need();
    const ext = container ? `.${container.split(",")[0].trim()}` : "";
    return buildUrl(apiBaseOf(s.server), `/Videos/${encodeURIComponent(itemId)}/stream${ext}`, {
      static: true,
      MediaSourceId: mediaSourceId,
      PlaySessionId: playSessionId,
      DeviceId: this.identityFor(s).deviceId,
      api_key: s.token,
    });
  }

  /**
   * 拖进度用的视频缩略图：Roku 的 BIF 格式，一个文件装着整部片的缩略图（4.10.2 的 GET /Videos/{Id}/index.bif?Width=）。
   * 服务器的媒体库开了「视频缩略图提取」才有，没有是 404
   */
  bifUrl(itemId: string, width: number): string {
    const s = this.need();
    return buildUrl(apiBaseOf(s.server), `/Videos/${encodeURIComponent(itemId)}/index.bif`, { Width: width, api_key: s.token });
  }

  /** 外挂 / 内封文本字幕的下载地址（服务器负责转成要的格式，官方 wiki「Subtitles」） */
  subtitleUrl(itemId: string, mediaSourceId: string, index: number, format: "srt" | "vtt" | "ass" | "ssa"): string {
    const s = this.need();
    return buildUrl(apiBaseOf(s.server), `/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(mediaSourceId)}/Subtitles/${index}/Stream.${format}`, { api_key: s.token });
  }

  /** 让播放器自己带的登录请求头（地址里的 api_key 被服务器前面那一层拦掉时用；只发给 Emby 自己的地址） */
  streamHeaders(): Record<string, string> {
    const s = this.need();
    const headers = authHeaders(this.identityFor(s), s);
    delete headers.Accept;
    return headers;
  }

  /** 取文本（字幕）；地址要是完整的、已带令牌的 */
  fetchText(url: string): Promise<string> {
    return requestText(this.transport, { method: "GET", url, headers: this.headersFor(this.session), timeout: TIMEOUT });
  }
}
