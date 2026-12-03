// Emby 接口里用到的数据结构（只取用得到的字段）。字段名对照 Emby 官方 SDK 里的 OpenAPI 规范（Emby 4.10.2，
// MediaBrowser/Emby.SDK 的 Resources/OpenApi/openapi_v3.json）核过；服务器不一定每个字段都给，所以全是可选的。

export type ItemType = "Movie" | "Series" | "Season" | "Episode" | "Video" | "BoxSet" | "Folder" | "CollectionFolder" | "UserView" | string;

export interface UserItemData {
  PlaybackPositionTicks?: number;
  PlayedPercentage?: number;
  Played?: boolean;
  IsFavorite?: boolean;
  UnplayedItemCount?: number;
  PlayCount?: number;
}

export interface MediaStream {
  Type?: "Video" | "Audio" | "Subtitle" | "EmbeddedImage" | "Data" | "Attachment" | string;
  Index?: number;
  Codec?: string;
  CodecTag?: string;
  Language?: string;
  DisplayLanguage?: string;
  Title?: string;
  DisplayTitle?: string;
  Profile?: string;
  Level?: number;
  IsDefault?: boolean;
  IsForced?: boolean;
  IsExternal?: boolean;
  IsTextSubtitleStream?: boolean;
  SupportsExternalStream?: boolean;
  DeliveryMethod?: "Encode" | "Embed" | "External" | "Hls" | "VideoSideData" | string;
  DeliveryUrl?: string;
  IsExternalUrl?: boolean;
  Width?: number;
  Height?: number;
  BitRate?: number;
  BitDepth?: number;
  Channels?: number;
  ChannelLayout?: string;
  SampleRate?: number;
  AverageFrameRate?: number;
  RealFrameRate?: number;
  VideoRange?: string;
  ColorTransfer?: string;
  ColorPrimaries?: string;
  ColorSpace?: string;
  PixelFormat?: string;
  /** Emby 4.8+：None / Hdr10 / Hdr10Plus / HyperLogGamma / DolbyVision */
  ExtendedVideoType?: string;
  /** Emby 4.8+：DoviProfile76 / DoviProfile81 / DoviProfile50 …（两位数字 = 档位 + 兼容号） */
  ExtendedVideoSubType?: string;
  ExtendedVideoSubTypeDescription?: string;
}

export interface MediaSource {
  Id?: string;
  Name?: string;
  Path?: string;
  Protocol?: "File" | "Http" | string;
  Container?: string;
  Size?: number;
  Bitrate?: number;
  RunTimeTicks?: number;
  IsRemote?: boolean;
  SupportsDirectPlay?: boolean;
  SupportsDirectStream?: boolean;
  SupportsTranscoding?: boolean;
  DirectStreamUrl?: string;
  AddApiKeyToDirectStreamUrl?: boolean;
  TranscodingUrl?: string;
  TranscodingSubProtocol?: string;
  TranscodingContainer?: string;
  RequiredHttpHeaders?: Record<string, string>;
  RequiresOpening?: boolean;
  LiveStreamId?: string;
  MediaStreams?: MediaStream[];
  DefaultAudioStreamIndex?: number;
  DefaultSubtitleStreamIndex?: number;
  Video3DFormat?: string;
  /** 这个版本的章节和片头片尾标记（4.10.2 的 MediaSourceInfo.Chapters；各版本可能不同） */
  Chapters?: ChapterInfo[];
}

/** 章节 / 片头片尾标记（Emby 4.10.2 的 ChapterInfo；MarkerType 是 Chapter / IntroStart / IntroEnd / CreditsStart） */
export interface ChapterInfo {
  StartPositionTicks?: number;
  Name?: string;
  /** 有这个才有章节图（/Items/{Id}/Images/Chapter/{序号}） */
  ImageTag?: string;
  MarkerType?: "Chapter" | "IntroStart" | "IntroEnd" | "CreditsStart" | string;
  ChapterIndex?: number;
}

export interface PlaybackInfoResponse {
  MediaSources?: MediaSource[];
  PlaySessionId?: string;
  ErrorCode?: "NotAllowed" | "NoCompatibleStream" | "RateLimitExceeded" | string;
}

export interface BaseItem {
  Id: string;
  Name?: string;
  Type?: ItemType;
  ServerId?: string;
  IsFolder?: boolean;
  CollectionType?: string;
  MediaType?: string;
  Overview?: string;
  ProductionYear?: number;
  PremiereDate?: string;
  EndDate?: string;
  OfficialRating?: string;
  CommunityRating?: number;
  RunTimeTicks?: number;
  Genres?: string[];
  Taglines?: string[];
  Status?: string;
  SeriesId?: string;
  SeriesName?: string;
  SeasonId?: string;
  SeasonName?: string;
  IndexNumber?: number;
  IndexNumberEnd?: number;
  ParentIndexNumber?: number;
  ChildCount?: number;
  RecursiveItemCount?: number;
  PrimaryImageAspectRatio?: number;
  /** 视频的画面宽高（BaseItemDto.Width / Height；海报上标 4K 用） */
  Width?: number;
  Height?: number;
  ImageTags?: Record<string, string>;
  BackdropImageTags?: string[];
  ParentBackdropItemId?: string;
  ParentBackdropImageTags?: string[];
  ParentThumbItemId?: string;
  ParentThumbImageTag?: string;
  ParentLogoItemId?: string;
  ParentLogoImageTag?: string;
  SeriesPrimaryImageTag?: string;
  UserData?: UserItemData;
  MediaSources?: MediaSource[];
  MediaStreams?: MediaStream[];
  /** 章节和片头片尾标记（单个条目的接口默认带；列表里没有） */
  Chapters?: ChapterInfo[];
  People?: Array<{ Name?: string; Role?: string; Type?: string; Id?: string; PrimaryImageTag?: string }>;
  // ---- 详情页的「更多信息」（OpenAPI 的 BaseItemDto；单个条目的接口默认全给，列表要在 Fields 里点名） ----
  OriginalTitle?: string;
  /** 影评人评分（烂番茄那种百分比） */
  CriticRating?: number;
  /** 出品国家 / 地区；人物条目里是出生地 */
  ProductionLocations?: string[];
  /** 服务器拼好的外部链接（IMDb、TheMovieDb …） */
  ExternalUrls?: Array<{ Name?: string; Url?: string }>;
  /** 网上的预告片（多是 YouTube） */
  RemoteTrailers?: Array<{ Name?: string; Url?: string }>;
  /** 各资料库里的编号（键名大小写不一：Imdb / Tmdb / Tvdb …） */
  ProviderIds?: Record<string, string>;
  /** 出品公司 / 电视网（Id 是数字） */
  Studios?: Array<{ Name?: string; Id?: number | string }>;
  /** 收录这部片子的合集（Id 是数字） */
  Collections?: Array<{ Name?: string; Id?: number | string }>;
  Tags?: string[];
  LocalTrailerCount?: number;
  SpecialFeatureCount?: number;
}

export interface QueryResult<T> {
  Items: T[];
  TotalRecordCount: number;
}

export interface PublicSystemInfo {
  ServerName?: string;
  Version?: string;
  Id?: string;
  LocalAddress?: string;
}

export interface AuthenticationResult {
  AccessToken?: string;
  ServerId?: string;
  User?: { Id?: string; Name?: string; ServerId?: string; Policy?: { EnableVideoPlaybackTranscoding?: boolean; EnablePlaybackRemuxing?: boolean } };
}

/** 播放方式（Emby 的 PlayMethod） */
export type PlayMethod = "DirectPlay" | "DirectStream" | "Transcode";
