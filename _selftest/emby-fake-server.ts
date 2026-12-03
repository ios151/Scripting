// 本机假 Emby 服务器（Node 的 http）：给 emby-api / emby-session 自测用，不连任何真实服务器。
// 只挂在 /emby 下（真服务器两种路径都认，假的故意只认 /emby，好抓「少拼 / 多拼 /emby」的错）。
// 样例数据全是虚构的（片名、Id、地址都是编的）；令牌、密码也是假的。
// 端点和字段照 Emby 4.10.2 OpenAPI（MediaBrowser/Emby.SDK 的 openapi_v3.json）。

import http from "node:http";
import type { AddressInfo } from "node:net";

import type { Transport } from "../Emby/core/http";

/** 自测用的 Transport：Node 自带的 fetch（App 里用的是 Scripting 的 fetch，见 core/http.ts） */
export const nodeTransport: Transport = async (request) => {
  const res = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body, signal: AbortSignal.timeout(request.timeout * 1000) });
  return { status: res.status, text: await res.text() };
};

export const FAKE_USER = { name: "demo", password: "demo-pass", id: "u-0001" };
export const FAKE_TOKEN = "tok-fake-0001";
export const FAKE_SERVER_ID = "srv-fake-01";

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

/** 片源样例：几种杜比 / 全景声组合（字段照真实 Emby 会给的样子编） */
function stream(index: number, type: string, extra: Record<string, unknown>): Record<string, unknown> {
  return { Index: index, Type: type, IsDefault: index <= 1, IsExternal: false, ...extra };
}

export const SOURCES: Record<string, Record<string, unknown>> = {
  // 杜比视界 P8.1 + E-AC3 全景声（WEB-DL 常见）
  "m-dv81": {
    Id: "ms-dv81",
    Name: "4K DV",
    Container: "mkv",
    Protocol: "File",
    RunTimeTicks: 72_000_000_000,
    Bitrate: 18_000_000,
    MediaStreams: [
      stream(0, "Video", { Codec: "hevc", CodecTag: "dvh1", Width: 3840, Height: 2160, BitDepth: 10, VideoRange: "HDR", ExtendedVideoType: "DolbyVision", ExtendedVideoSubType: "DoviProfile81", ExtendedVideoSubTypeDescription: "Dolby Vision Profile 8.1 (HDR10)" }),
      stream(1, "Audio", { Codec: "eac3", Language: "eng", Channels: 6, SampleRate: 48000, Profile: "Dolby Digital Plus + Dolby Atmos", DisplayTitle: "English DDP 5.1 Atmos" }),
      stream(2, "Audio", { Codec: "aac", Language: "chi", Channels: 2, SampleRate: 48000, IsDefault: false }),
      stream(3, "Subtitle", { Codec: "subrip", Language: "chi", IsTextSubtitleStream: true, IsDefault: false }),
      stream(4, "Subtitle", { Codec: "pgssub", Language: "eng", IsTextSubtitleStream: false, IsDefault: false }),
      { Index: 5, Type: "Subtitle", Codec: "ass", Language: "chi", IsExternal: true, IsTextSubtitleStream: true, DeliveryMethod: "External", DeliveryUrl: "/Videos/m-dv81/ms-dv81/Subtitles/5/0/Stream.ass" },
    ],
    DefaultAudioStreamIndex: 1,
    DefaultSubtitleStreamIndex: -1,
  },
  // 双层杜比视界 P7 FEL + TrueHD 全景声（原盘常见）
  "m-dv7": {
    Id: "ms-dv7",
    Name: "UHD Remux",
    Container: "mkv",
    Protocol: "File",
    RunTimeTicks: 90_000_000_000,
    Bitrate: 80_000_000,
    MediaStreams: [
      stream(0, "Video", { Codec: "hevc", Width: 3840, Height: 2160, BitDepth: 10, VideoRange: "HDR", ExtendedVideoType: "DolbyVision", ExtendedVideoSubType: "DoviProfile76" }),
      stream(1, "Audio", { Codec: "truehd", Language: "eng", Channels: 8, SampleRate: 48000, Profile: "Dolby TrueHD + Dolby Atmos" }),
      stream(2, "Audio", { Codec: "ac3", Language: "eng", Channels: 6, SampleRate: 48000, IsDefault: false }),
    ],
    DefaultAudioStreamIndex: 1,
  },
  // HDR10 + DTS:X
  "m-hdr": {
    Id: "ms-hdr",
    Container: "mkv",
    Protocol: "File",
    RunTimeTicks: 60_000_000_000,
    MediaStreams: [
      stream(0, "Video", { Codec: "hevc", Width: 3840, Height: 2160, BitDepth: 10, VideoRange: "HDR", ExtendedVideoType: "Hdr10", ColorTransfer: "smpte2084" }),
      stream(1, "Audio", { Codec: "dts", Language: "eng", Channels: 8, SampleRate: 48000, Profile: "DTS-HD MA + DTS:X" }),
    ],
    DefaultAudioStreamIndex: 1,
  },
  // 普通 1080p MP4
  "m-sdr": {
    Id: "ms-sdr",
    Container: "mp4",
    Protocol: "File",
    RunTimeTicks: 30_000_000_000,
    MediaStreams: [stream(0, "Video", { Codec: "h264", Width: 1920, Height: 1080, BitDepth: 8 }), stream(1, "Audio", { Codec: "aac", Language: "jpn", Channels: 2, SampleRate: 48000 })],
    DefaultAudioStreamIndex: 1,
  },
  // 默认字幕是外挂 PGS（服务器会为了烧它而判转码）
  "m-pgs": {
    Id: "ms-pgs",
    Container: "mkv",
    Protocol: "File",
    RunTimeTicks: 30_000_000_000,
    MediaStreams: [
      stream(0, "Video", { Codec: "h264", Width: 1920, Height: 1080 }),
      stream(1, "Audio", { Codec: "ac3", Language: "eng", Channels: 6, SampleRate: 48000 }),
      stream(2, "Subtitle", { Codec: "subrip", Language: "eng", IsTextSubtitleStream: true, IsDefault: false }),
      { Index: 3, Type: "Subtitle", Codec: "pgssub", Language: "chi", IsExternal: true, IsTextSubtitleStream: false },
    ],
    DefaultAudioStreamIndex: 1,
    DefaultSubtitleStreamIndex: 3,
  },
  // 两个版本（见下面 MULTI）：A 能直连，B 是 AVI 只能转码
  // AVI：只能转码
  "m-avi": {
    Id: "ms-avi",
    Container: "avi",
    Protocol: "File",
    RunTimeTicks: 30_000_000_000,
    MediaStreams: [stream(0, "Video", { Codec: "mpeg4", Width: 720, Height: 480 }), stream(1, "Audio", { Codec: "mp3", Channels: 2 })],
  },
};

/** 多版本的条目：PlaybackInfo 一次给出所有版本（真服务器也是这样），客户端按 MediaSourceId 挑 */
export const MULTI: Record<string, Array<Record<string, unknown>>> = {
  "m-multi": [
    { ...SOURCES["m-sdr"], Id: "ms-a", Name: "1080p MP4" },
    { ...SOURCES["m-avi"], Id: "ms-b", Name: "老版本 AVI" },
  ],
};

const DIRECT_CONTAINERS = ["mp4", "m4v", "mov", "mkv", "webm"];

/** 按我们发去的 DeviceProfile 粗略判一下能不能直连（只看容器，够测流程用） */
function decide(source: Record<string, unknown>, body: Record<string, unknown>, itemId: string): Record<string, unknown> {
  const s = JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
  const container = String(s.Container);
  const profile = (body.DeviceProfile ?? {}) as { DirectPlayProfiles?: Array<{ Container?: string; Type?: string }> };
  const declared = (profile.DirectPlayProfiles ?? []).filter((p) => p.Type === "Video").flatMap((p) => (p.Container ?? "").split(","));
  const containerOk = DIRECT_CONTAINERS.includes(container) && declared.includes(container);
  const allowDirect = body.EnableDirectPlay !== false && body.EnableDirectStream !== false;
  // 请求没说字幕时，真服务器按用户设置的默认字幕来判（这里用 DefaultSubtitleStreamIndex 代表）
  const sub = body.SubtitleStreamIndex === undefined ? s.DefaultSubtitleStreamIndex : body.SubtitleStreamIndex;
  if (typeof body.SubtitleStreamIndex === "number") s.DefaultSubtitleStreamIndex = body.SubtitleStreamIndex;
  const streams = (s.MediaStreams as Array<Record<string, unknown>>) ?? [];
  const burn = typeof sub === "number" && sub >= 0 && streams.some((m) => m.Index === sub && m.IsTextSubtitleStream === false && m.IsExternal === true);
  const direct = containerOk && allowDirect && !burn;
  s.SupportsDirectPlay = direct;
  s.SupportsDirectStream = direct;
  s.SupportsTranscoding = true;
  if (direct) {
    s.DirectStreamUrl = `/videos/${itemId}/original.${container}?MediaSourceId=${s.Id}&PlaySessionId=ps-1`;
    s.AddApiKeyToDirectStreamUrl = true;
  } else {
    const reasons = !containerOk ? "ContainerNotSupported" : burn ? "SubtitleCodecNotSupported" : "DirectPlayError";
    s.TranscodingUrl = `/videos/${itemId}/master.m3u8?MediaSourceId=${s.Id}&PlaySessionId=ps-1&TranscodeReasons=${reasons}&api_key=${FAKE_TOKEN}`;
    s.TranscodingSubProtocol = "hls";
    s.TranscodingContainer = "ts";
  }
  return s;
}

const ITEMS: Record<string, Record<string, unknown>> = {
  "m-dv81": {
    Id: "m-dv81",
    Name: "示例影片甲",
    Type: "Movie",
    ProductionYear: 2024,
    RunTimeTicks: 72_000_000_000,
    ImageTags: { Primary: "p1" },
    BackdropImageTags: ["b1"],
    UserData: { PlaybackPositionTicks: 6_000_000_000, PlayedPercentage: 8.3, Played: false, IsFavorite: false },
    People: [
      { Name: "演员甲", Id: "person-1", Type: "Actor", Role: "主角", PrimaryImageTag: "pt1" },
      { Name: "导演乙", Id: "person-2", Type: "Director" },
    ],
    Studios: [{ Name: "示例影业", Id: 42 }],
    ProviderIds: { Tmdb: "123" },
  },
  "m-dv7": { Id: "m-dv7", Name: "示例影片乙", Type: "Movie", ProductionYear: 2023, RunTimeTicks: 90_000_000_000, ImageTags: { Primary: "p2" }, UserData: { PlaybackPositionTicks: 0, Played: false } },
  "s-1": { Id: "s-1", Name: "示例剧集", Type: "Series", ProductionYear: 2022, ImageTags: { Primary: "p3" }, UserData: { UnplayedItemCount: 3 } },
};

/** 人物条目（只在取单个条目、搜人时用，不混进片子列表） */
const PEOPLE: Record<string, Record<string, unknown>> = {
  "person-1": { Id: "person-1", Name: "演员甲", Type: "Person", Overview: "虚构的演员简介。", PremiereDate: "1980-01-02T00:00:00.0000000Z", ProductionLocations: ["北京"], ImageTags: { Primary: "pt1" }, UserData: { IsFavorite: false } },
  "person-2": { Id: "person-2", Name: "导演乙", Type: "Person" },
  "person-3": { Id: "person-3", Name: "甲乙丙", Type: "Person" },
};

const EPISODES = [
  { Id: "e-101", Name: "第一集", Type: "Episode", SeriesId: "s-1", SeriesName: "示例剧集", SeasonId: "season-1", ParentIndexNumber: 1, IndexNumber: 1 },
  { Id: "e-102", Name: "第二集", Type: "Episode", SeriesId: "s-1", SeriesName: "示例剧集", SeasonId: "season-1", ParentIndexNumber: 1, IndexNumber: 2 },
  { Id: "e-201", Name: "新一季", Type: "Episode", SeriesId: "s-1", SeriesName: "示例剧集", SeasonId: "season-2", ParentIndexNumber: 2, IndexNumber: 1 },
];

/**
 * 取片子文件（/emby/videos/{id}/original.*）时服务器怎么回，模拟真实里见过的几种情况：
 *   ok            206，能取
 *   needsHeader   地址里的 api_key 不认，只认请求头 X-Emby-Token（反向代理去掉了查询参数 / 只放行 Emby 请求头）
 *   redirect403   302 跳到 /cdn/…（网盘 / CDN 直链），那边回 403
 *   forbidden     Emby 直接 403（账号不许取原文件）
 *   headNotAllowed HEAD 回 405，GET 正常
 *   uaBlocked     按 User-Agent 拦播放器：FFmpeg（Lavf/…）、系统播放器（AppleCoreMedia/…）一律 403，别的 UA 放行（真机上遇到过）
 *   uaRedirect    前面一层代理按 UA 分：FFmpeg / 系统播放器 403（JSON 错误），别的 UA 302 到 /cdnok/…（直链，能分段读）；
 *                 2026-11-18 真机「检查一下」看到的就是这样（直链不认 Emby 令牌，也不需要）
 *   noRange       不支持分段读取（Range 一律回整个文件）
 *   tailRefused   后半截不给读（末尾 403）
 *   slow          很慢
 *   noEtag        能取，但不给 ETag（播放器不能并行读、断了不能续）
 *   weakEtag      能取，给的是弱 ETag（W/"…"，同上）
 * 别的能取的回应都带强 ETag（"fake-v1"）
 */
export type StreamMode = "ok" | "needsHeader" | "redirect403" | "forbidden" | "headNotAllowed" | "uaBlocked" | "uaRedirect" | "noRange" | "tailRefused" | "slow" | "noEtag" | "weakEtag";

/** 播放器的 UA（FFmpeg、系统播放器）：按 UA 拦的那几种模式里被拒 */
const PLAYER_UA = /lavf|applecoremedia/i;

/** 假片子的大小：2 MiB（按 Range 给对应的那一段） */
export const FAKE_FILE_SIZE = 2 * 1024 * 1024;

/** 假片子的强 ETag（播放器并行读取 / 续读要它，见 core/probe.ts 的 resumeSupport） */
export const FAKE_ETAG = '"fake-v1"';

/** 照 Range 给假片子的一段（不支持分段时给整个文件；慢的时候每 50 毫秒 16 KB，约 2.6 Mbps）；etag：null = 不给 */
function serveFile(req: http.IncomingMessage, res: http.ServerResponse, opts: { noRange?: boolean; tailRefused?: boolean; slow?: boolean; etag?: string | null } = {}): void {
  const head = req.method === "HEAD";
  const etag = opts.etag === undefined ? FAKE_ETAG : opts.etag;
  const tag: Record<string, string> = etag ? { ETag: etag } : {};
  const write = (length: number): void => {
    if (head) {
      res.end();
      return;
    }
    if (!opts.slow) {
      res.end(Buffer.alloc(length, 0x41));
      return;
    }
    let left = length;
    const tick = () => {
      if (left <= 0 || res.destroyed) {
        res.end();
        return;
      }
      const n = Math.min(16 * 1024, left);
      left -= n;
      res.write(Buffer.alloc(n, 0x41));
      setTimeout(tick, 50);
    };
    tick();
  };
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
  if (!m || opts.noRange) {
    res.writeHead(200, { "Content-Type": "video/x-matroska", Server: "FakeEmby", "Content-Length": String(FAKE_FILE_SIZE), ...tag });
    write(FAKE_FILE_SIZE);
    return;
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), FAKE_FILE_SIZE - 1) : FAKE_FILE_SIZE - 1;
  if (start >= FAKE_FILE_SIZE) {
    res.writeHead(416, { Server: "FakeEmby", "Content-Range": `bytes */${FAKE_FILE_SIZE}` });
    res.end();
    return;
  }
  if (opts.tailRefused && start > FAKE_FILE_SIZE / 2) {
    res.writeHead(403, { "Content-Type": "text/html", Server: "fakeedge" });
    res.end(head ? "" : "<html><head><title>403 Forbidden</title></head><body>range not allowed</body></html>");
    return;
  }
  res.writeHead(206, { "Content-Type": "video/x-matroska", Server: "FakeEmby", "Content-Range": `bytes ${start}-${end}/${FAKE_FILE_SIZE}`, "Content-Length": String(end - start + 1), ...tag });
  write(end - start + 1);
}

export interface FakeServer {
  url: string;
  requests: RecordedRequest[];
  /** 下一个匹配这个路径的请求回这个状态码（只用一次） */
  failNext(pathPart: string, status: number): void;
  streamMode: StreamMode;
  close(): Promise<void>;
}

export async function startFakeServer(): Promise<FakeServer> {
  const requests: RecordedRequest[] = [];
  const failures: Array<{ part: string; status: number }> = [];
  const state = { streamMode: "ok" as StreamMode };

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const u = new URL(req.url ?? "/", "http://fake.invalid");
      const query = Object.fromEntries(u.searchParams.entries());
      let body: unknown = undefined;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      requests.push({ method: req.method ?? "", path: u.pathname, query, headers: req.headers, body });
      const send = (status: number, payload?: unknown, type = "application/json", extra: Record<string, string> = {}) => {
        res.writeHead(status, { "Content-Type": type, Server: "FakeEmby", ...extra });
        res.end(payload === undefined || req.method === "HEAD" ? "" : typeof payload === "string" ? payload : JSON.stringify(payload));
      };
      // 跳转之后的「网盘 / CDN」：不认任何人
      if (u.pathname.startsWith("/cdn/")) return send(403, "<html><head><title>403 Forbidden</title></head><body>denied by cdn</body></html>", "text/html", { Server: "fakecdn" });
      // 能取的直链（uaRedirect 跳过来的）：照 Range 给文件，不认也不要 Emby 令牌
      if (u.pathname.startsWith("/cdnok/")) return serveFile(req, res);
      const stream = /^\/emby\/videos\/[^/]+\/original\.\w+$/i.exec(u.pathname);
      if (stream) {
        const headerToken = req.headers["x-emby-token"] as string | undefined;
        const ok = () => serveFile(req, res);
        const tokenOk = query.api_key === FAKE_TOKEN || headerToken === FAKE_TOKEN;
        switch (state.streamMode) {
          case "ok":
            return tokenOk ? ok() : send(401, "unauthorized", "text/plain");
          case "noRange":
            return tokenOk ? serveFile(req, res, { noRange: true }) : send(401, "unauthorized", "text/plain");
          case "tailRefused":
            return tokenOk ? serveFile(req, res, { tailRefused: true }) : send(401, "unauthorized", "text/plain");
          case "slow":
            return tokenOk ? serveFile(req, res, { slow: true }) : send(401, "unauthorized", "text/plain");
          case "noEtag":
            return tokenOk ? serveFile(req, res, { etag: null }) : send(401, "unauthorized", "text/plain");
          case "weakEtag":
            return tokenOk ? serveFile(req, res, { etag: 'W/"fake-v1"' }) : send(401, "unauthorized", "text/plain");
          case "needsHeader":
            return headerToken === FAKE_TOKEN ? ok() : send(403, "Forbidden", "text/plain", { Server: "nginx" });
          case "redirect403":
            return send(302, "", "text/plain", { Location: `/cdn/file.mkv?sign=secret-sign` });
          case "forbidden":
            return send(403, "User is not allowed to download media", "text/plain", { Server: "Emby Server" });
          case "headNotAllowed":
            return req.method === "HEAD" ? send(405, "", "text/plain") : ok();
          case "uaBlocked":
            return PLAYER_UA.test(String(req.headers["user-agent"] ?? "")) ? send(403, "Forbidden", "text/plain", { Server: "fakeedge" }) : ok();
          case "uaRedirect":
            return PLAYER_UA.test(String(req.headers["user-agent"] ?? ""))
              ? send(403, { code: 403, message: "client blocked" }, "application/json", { Server: "fakeedge" })
              : send(302, "", "text/plain", { Server: "fakeedge", Location: `/cdnok/file.mkv?sign=secret-sign` });
        }
      }
      const failIndex = failures.findIndex((f) => u.pathname.includes(f.part));
      if (failIndex >= 0) {
        const [f] = failures.splice(failIndex, 1);
        send(f.status, { error: "injected" });
        return;
      }
      if (!u.pathname.startsWith("/emby/")) return send(404, "not under /emby", "text/plain");
      const path = u.pathname.slice("/emby".length);
      const token = (req.headers["x-emby-token"] as string | undefined) ?? query.api_key ?? "";
      const authed = token === FAKE_TOKEN;

      if (req.method === "GET" && path === "/System/Info/Public") return send(200, { ServerName: "假服务器", Version: "4.10.2.0", Id: FAKE_SERVER_ID });
      if (req.method === "POST" && path === "/Users/AuthenticateByName") {
        const b = (body ?? {}) as { Username?: string; Pw?: string };
        const auth = String(req.headers["x-emby-authorization"] ?? "");
        if (!/^Emby /.test(auth) || !/DeviceId="[^"]+"/.test(auth)) return send(400, "bad auth header", "text/plain");
        if (b.Username !== FAKE_USER.name || b.Pw !== FAKE_USER.password) return send(401, "bad credentials", "text/plain");
        return send(200, { AccessToken: FAKE_TOKEN, ServerId: FAKE_SERVER_ID, User: { Id: FAKE_USER.id, Name: FAKE_USER.name, ServerId: FAKE_SERVER_ID } });
      }
      if (!authed) return send(401, "unauthorized", "text/plain");

      if (req.method === "GET" && path === `/Users/${FAKE_USER.id}/Views`) {
        return send(200, { Items: [{ Id: "v-movies", Name: "电影", CollectionType: "movies", Type: "CollectionFolder" }, { Id: "v-tv", Name: "剧集", CollectionType: "tvshows", Type: "CollectionFolder" }, { Id: "v-music", Name: "音乐", CollectionType: "music", Type: "CollectionFolder" }], TotalRecordCount: 3 });
      }
      if (req.method === "GET" && path === `/Users/${FAKE_USER.id}/Items`) {
        let list = Object.values(ITEMS);
        if (query.SearchTerm) list = list.filter((i) => String(i.Name).includes(query.SearchTerm));
        if (query.PersonIds) list = list.filter((i) => ((i.People ?? []) as Array<{ Id?: string }>).some((p) => p.Id === query.PersonIds));
        if (query.StudioIds) list = list.filter((i) => ((i.Studios ?? []) as Array<{ Id?: number }>).some((s) => String(s.Id) === query.StudioIds));
        if (query.IncludeItemTypes) {
          const types = query.IncludeItemTypes.split(",");
          list = list.filter((i) => types.includes(String(i.Type)));
        }
        const start = Number(query.StartIndex ?? 0);
        const limit = Number(query.Limit ?? 100);
        return send(200, { Items: list.slice(start, start + limit), TotalRecordCount: list.length });
      }
      // 海报墙：这个库的类型、库里出现的首字母（返回的形状照 OpenAPI：QueryResult<BaseItemDto> / NameValuePair[]）
      if (req.method === "GET" && path === "/Genres") return send(200, { Items: [{ Id: "g1", Name: "科幻", Type: "Genre" }, { Id: "g2", Name: " 剧情 ", Type: "Genre" }, { Id: "g3", Name: "", Type: "Genre" }], TotalRecordCount: 3 });
      if (req.method === "GET" && path === "/Items/Prefixes") return send(200, [{ Name: "#", Value: "#" }, { Name: "A", Value: "A" }, { Name: "S", Value: "S" }]);
      // 搜人（/Persons：SearchTerm + UserId，形状照 OpenAPI 的 QueryResult<BaseItemDto>）
      if (req.method === "GET" && path === "/Persons") {
        if (query.UserId !== FAKE_USER.id) return send(400, "UserId required", "text/plain");
        const list = Object.values(PEOPLE).filter((p) => !query.SearchTerm || String(p.Name).includes(query.SearchTerm));
        const start = Number(query.StartIndex ?? 0);
        return send(200, { Items: list.slice(start, start + Number(query.Limit ?? 100)), TotalRecordCount: list.length });
      }
      // 详情页下面那几排：相似推荐（QueryResult）、花絮 / 媒体库里的预告片（数组）
      if (req.method === "GET" && /^\/Items\/[^/]+\/Similar$/.test(path)) return send(200, { Items: [ITEMS["m-dv7"]], TotalRecordCount: 1 });
      const extra = /^\/Users\/[^/]+\/Items\/([^/]+)\/(SpecialFeatures|LocalTrailers)$/.exec(path);
      if (req.method === "GET" && extra) {
        return send(200, extra[2] === "SpecialFeatures" ? [{ Id: "x-1", Name: "幕后花絮", Type: "Video", RunTimeTicks: 3_000_000_000 }] : [{ Id: "t-1", Name: "预告片", Type: "Trailer", RunTimeTicks: 1_200_000_000 }]);
      }
      const itemMatch = /^\/Users\/[^/]+\/Items\/([^/]+)$/.exec(path);
      if (req.method === "GET" && itemMatch && itemMatch[1] !== "Resume" && itemMatch[1] !== "Latest") {
        const id = decodeURIComponent(itemMatch[1]);
        if (PEOPLE[id]) return send(200, PEOPLE[id]);
        const item = ITEMS[id];
        return item ? send(200, { ...item, MediaSources: SOURCES[item.Id as string] ? [SOURCES[item.Id as string]] : undefined }) : send(404);
      }
      if (req.method === "GET" && path === `/Users/${FAKE_USER.id}/Items/Resume`) return send(200, { Items: [ITEMS["m-dv81"]], TotalRecordCount: 1 });
      if (req.method === "GET" && path === `/Users/${FAKE_USER.id}/Items/Latest`) return send(200, [ITEMS["m-dv7"], ITEMS["m-dv81"]]);
      if (req.method === "GET" && path === "/Shows/NextUp") return send(200, { Items: [EPISODES[1]], TotalRecordCount: 1 });
      if (req.method === "GET" && path === "/Shows/s-1/Seasons") return send(200, { Items: [{ Id: "season-1", Name: "第 1 季", IndexNumber: 1, Type: "Season" }, { Id: "season-2", Name: "第 2 季", IndexNumber: 2, Type: "Season" }], TotalRecordCount: 2 });
      if (req.method === "GET" && path === "/Shows/s-1/Episodes") {
        const list = query.SeasonId ? EPISODES.filter((e) => e.SeasonId === query.SeasonId) : EPISODES;
        return send(200, { Items: list, TotalRecordCount: list.length });
      }
      const pbMatch = /^\/Items\/([^/]+)\/PlaybackInfo$/.exec(path);
      if (req.method === "POST" && pbMatch) {
        const id = decodeURIComponent(pbMatch[1]);
        const list = MULTI[id] ?? (SOURCES[id] ? [SOURCES[id]] : []);
        if (list.length === 0) return send(200, { MediaSources: [], ErrorCode: "NoCompatibleStream" });
        return send(200, { MediaSources: list.map((src) => decide(src, (body ?? {}) as Record<string, unknown>, id)), PlaySessionId: "ps-1" });
      }
      if (req.method === "POST" && (path === "/Sessions/Playing" || path === "/Sessions/Playing/Progress" || path === "/Sessions/Playing/Stopped")) return send(204);
      if (req.method === "POST" && path === "/Sessions/Logout") return send(204);
      const played = /^\/Users\/[^/]+\/PlayedItems\/([^/]+)$/.exec(path);
      if (played && (req.method === "POST" || req.method === "DELETE")) return send(200, { Played: req.method === "POST", PlaybackPositionTicks: 0 });
      const fav = /^\/Users\/[^/]+\/FavoriteItems\/([^/]+)$/.exec(path);
      if (fav && (req.method === "POST" || req.method === "DELETE")) return send(200, { IsFavorite: req.method === "POST" });
      const sub = /^\/Videos\/[^/]+\/[^/]+\/Subtitles\/(\d+)(?:\/\d+)?\/Stream\.(\w+)$/.exec(path);
      if (req.method === "GET" && sub) return send(200, `1\n00:00:01,000 --> 00:00:02,000\n字幕 ${sub[1]}\n`, "text/plain; charset=utf-8");
      return send(404, `no route ${req.method} ${path}`, "text/plain");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    failNext(part, status) {
      failures.push({ part, status });
    },
    get streamMode() {
      return state.streamMode;
    },
    set streamMode(mode: StreamMode) {
      state.streamMode = mode;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
