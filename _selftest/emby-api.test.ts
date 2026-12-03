// 离线自测：Emby 接口层（core/client.ts）对着本机假服务器（emby-fake-server.ts）跑：登录、浏览、播放信息、上报、已看 / 收藏、地址、出错。
//   npx -y -p tsx tsx _selftest/emby-api.test.ts
// 只连 127.0.0.1 上临时起的假服务器，不连任何真实服务器。

import { EmbyClient } from "../Emby/core/client";
import { SENPLAYER_UA } from "../Emby/core/settings";
import { NO_CAPS } from "../Emby/core/capabilities";
import { buildDeviceProfile } from "../Emby/core/deviceProfile";
import { EmbyError, type Transport } from "../Emby/core/http";
import { FAKE_SERVER_ID, FAKE_TOKEN, FAKE_USER, nodeTransport, startFakeServer } from "./emby-fake-server";

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail !== undefined ? `  ← ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  }
}

async function errorOf(run: () => Promise<unknown>): Promise<EmbyError | null> {
  try {
    await run();
    return null;
  } catch (e) {
    return e instanceof EmbyError ? e : new EmbyError("network", String(e));
  }
}

const FULL_CAPS = { ...NO_CAPS, native: true, system: true, dualLayerDolby: true, trueHDAtmosSpatial: true, dtsXSpatial: true };

async function main(): Promise<void> {
  const fake = await startFakeServer();
  const identity = { device: "iPhone iOS 27.1", deviceId: "dev-test-1" };
  const client = new EmbyClient(nodeTransport, identity);
  let unauthorized = 0;
  client.onUnauthorized = () => unauthorized++;
  const last = () => fake.requests[fake.requests.length - 1];

  try {
    console.log("不用登录");
    {
      const info = await client.publicInfo(fake.url);
      check("公开信息：服务器名、Id", info.ServerName === "假服务器" && info.Id === FAKE_SERVER_ID);
      check("路径挂在 /emby 下", last().path === "/emby/System/Info/Public");
      const e = await errorOf(() => client.publicInfo(`${fake.url}/not-emby`));
      check("不是 Emby 的地址 → 报错", e !== null && (e.kind === "notFound" || e.kind === "badResponse"), e?.message);
      const down = await errorOf(() => new EmbyClient(nodeTransport, identity).publicInfo("http://127.0.0.1:9"));
      check("连不上 → network", down?.kind === "network", down?.message);
    }

    console.log("登录");
    {
      const bad = await errorOf(() => client.login(fake.url, FAKE_USER.name, "wrong"));
      check("密码错 → auth（还没登录，不触发回登录页）", bad?.kind === "auth" && unauthorized === 0, bad?.message);
      const session = await client.login(fake.url, FAKE_USER.name, FAKE_USER.password, "假服务器");
      const req = last();
      check("登录：POST /Users/AuthenticateByName，密码放 Pw", req.method === "POST" && req.path === "/emby/Users/AuthenticateByName" && JSON.stringify(req.body) === JSON.stringify({ Username: FAKE_USER.name, Pw: FAKE_USER.password }));
      check("登录：授权头是 Emby 开头、带 DeviceId、没有令牌", String(req.headers["x-emby-authorization"]).startsWith('Emby Client="Scripting Emby"') && String(req.headers["x-emby-authorization"]).includes('DeviceId="dev-test-1"') && req.headers["x-emby-token"] === undefined);
      check("会话：令牌、用户、服务器 Id", session.token === FAKE_TOKEN && session.userId === FAKE_USER.id && session.serverId === FAKE_SERVER_ID && session.serverName === "假服务器" && client.current === session);
    }

    console.log("浏览");
    {
      const views = await client.views();
      check("媒体库", views.length === 3 && views[0].CollectionType === "movies");
      const req = last();
      check("登录后：令牌放 X-Emby-Token，授权头带 UserId", req.headers["x-emby-token"] === FAKE_TOKEN && String(req.headers["x-emby-authorization"]).includes(`UserId="${FAKE_USER.id}"`));
      check("媒体库：带上规范里必填的 IncludeExternalContent=false", req.query.IncludeExternalContent === "false");
      const items = await client.items({ parentId: "v-movies", includeItemTypes: "Movie", recursive: true, sortBy: "SortName", sortOrder: "Ascending", startIndex: 0, limit: 50 });
      check("列表：只要电影", items.Items.length === 2 && items.TotalRecordCount === 2);
      const q = last().query;
      check("列表：参数名照官方（ParentId / IncludeItemTypes / Recursive / Fields …）", q.ParentId === "v-movies" && q.IncludeItemTypes === "Movie" && q.Recursive === "true" && q.SortBy === "SortName" && q.Limit === "50" && (q.Fields ?? "").includes("PrimaryImageAspectRatio") && q.EnableUserData === "true");
      const found = await client.searchItems("示例影片", "Movie", 0, 20);
      const sq = last().query;
      check("搜片子：SearchTerm + IncludeItemTypes + 递归 + 分页，不传 SortBy（服务器按匹配程度排）", found.Items.length === 2 && found.TotalRecordCount === 2 && sq.SearchTerm === "示例影片" && sq.IncludeItemTypes === "Movie" && sq.Recursive === "true" && sq.StartIndex === "0" && sq.Limit === "20" && sq.SortBy === undefined, sq);
      const people = await client.persons("甲", 0, 20);
      const pq = last();
      check("搜人：GET /Persons，带 UserId、SearchTerm，要头像", pq.path === "/emby/Persons" && pq.query.UserId === FAKE_USER.id && pq.query.SearchTerm === "甲" && pq.query.EnableImageTypes === "Primary" && people.TotalRecordCount === 2 && people.Items[0].Type === "Person", pq.query);
      const item = await client.item("m-dv81");
      check("单个条目带 MediaSources", item.MediaSources?.[0]?.Id === "ms-dv81" && (last().query.Fields ?? "").includes("MediaStreams"));
      const fields = (last().query.Fields ?? "").split(",");
      check("详情页点名要的字段：演职员、资料库编号、出品、外部链接、网上预告片、原名、地区、标签、花絮 / 预告片个数（都是 ItemFields 里有的名字）", ["People", "ProviderIds", "Studios", "ExternalUrls", "RemoteTrailers", "OriginalTitle", "ProductionLocations", "Tags", "LocalTrailerCount", "SpecialFeatureCount"].every((f) => fields.includes(f)) && !fields.includes("CriticRating"), fields);
      check("继续观看", (await client.resume()).length === 1 && last().query.MediaTypes === "Video");
      check("最新（返回数组）", (await client.latest("v-movies", 10)).length === 2 && last().query.ParentId === "v-movies");
      check("下一集", (await client.nextUp(5)).length === 1 && last().query.UserId === FAKE_USER.id);
      check("季", (await client.seasons("s-1")).length === 2);
      const eps = await client.episodes("s-1", "season-1");
      check("一季的剧集，不要缺失的占位集", eps.length === 2 && last().query.SeasonId === "season-1" && last().query.IsMissing === "false");
      check("整部剧的剧集", (await client.episodes("s-1")).length === 3);
    }

    console.log("详情页下面那几排、人物页（11-19 第 3 项）");
    {
      const similar = await client.similar("m-dv81", 12);
      check("相似推荐：GET /Items/{Id}/Similar，带 UserId、Limit", last().path === "/emby/Items/m-dv81/Similar" && last().query.UserId === FAKE_USER.id && last().query.Limit === "12" && similar.length === 1 && similar[0].Id === "m-dv7", last().query);
      const features = await client.specialFeatures("m-dv81");
      check("花絮：GET /Users/{UserId}/Items/{Id}/SpecialFeatures（返回数组）", last().path === `/emby/Users/${FAKE_USER.id}/Items/m-dv81/SpecialFeatures` && features.length === 1 && features[0].Id === "x-1");
      const trailers = await client.localTrailers("m-dv81");
      check("媒体库里的预告片：…/LocalTrailers", last().path === `/emby/Users/${FAKE_USER.id}/Items/m-dv81/LocalTrailers` && trailers[0]?.Id === "t-1");
      const person = await client.item("person-1");
      check("人物条目：同一个取单个条目的接口（出生日期、出生地、简介）", person.Type === "Person" && person.PremiereDate?.startsWith("1980-01-02") === true && person.ProductionLocations?.[0] === "北京");
      const works = await client.personItems("person-1", "Movie,Series,Episode", 300);
      const wq = last().query;
      check("这个人的作品：PersonIds + 递归 + 按首映日期新的在前", works.Items.length === 1 && works.Items[0].Id === "m-dv81" && wq.PersonIds === "person-1" && wq.Recursive === "true" && wq.SortBy === "PremiereDate,ProductionYear,SortName" && wq.SortOrder === "Descending" && wq.IncludeItemTypes === "Movie,Series,Episode" && wq.Limit === "300", wq);
      await client.items({ includeItemTypes: "Movie,Series", recursive: true, studioIds: "42", tags: "经典", studios: "某影业" });
      const bq = last().query;
      check("同一出品方 / 标签：StudioIds、Studios、Tags 原样带上", bq.StudioIds === "42" && bq.Studios === "某影业" && bq.Tags === "经典", bq);
    }

    console.log("海报墙的接口（排序筛选参数、类型、首字母）");
    {
      await client.items({ parentId: "v-movies", includeItemTypes: "Movie", recursive: true, sortBy: "SortName", sortOrder: "Ascending", genres: "科幻", extendedVideoTypes: "DolbyVision", nameStartsWithOrGreater: "M", filters: "IsUnplayed", fields: "X,MediaStreams", startIndex: 0, limit: 60 });
      const q = last().query;
      check("排序筛选参数原样带上：Genres、ExtendedVideoTypes、NameStartsWithOrGreater、Filters、Fields、SortBy", q.Genres === "科幻" && q.ExtendedVideoTypes === "DolbyVision" && q.NameStartsWithOrGreater === "M" && q.Filters === "IsUnplayed" && q.Fields === "X,MediaStreams" && q.SortBy === "SortName" && q.SortOrder === "Ascending", q);
      await client.items({ parentId: "v-movies" });
      check("…没给的不带", last().query.Genres === undefined && last().query.ExtendedVideoTypes === undefined && last().query.NameStartsWithOrGreater === undefined);
      const genres = await client.genres("v-movies", "Movie");
      check("类型：GET /Genres（带 UserId、ParentId、递归），去掉空的和两头空白", last().path === "/emby/Genres" && last().query.UserId === FAKE_USER.id && last().query.ParentId === "v-movies" && last().query.Recursive === "true" && JSON.stringify(genres) === JSON.stringify(["科幻", "剧情"]), genres);
      const prefixes = await client.prefixes("v-movies", "Movie");
      check("首字母：GET /Items/Prefixes（带 UserId、ParentId）", last().path === "/emby/Items/Prefixes" && last().query.UserId === FAKE_USER.id && last().query.ParentId === "v-movies" && prefixes.length === 3, prefixes);
    }

    console.log("播放信息");
    {
      const profile = buildDeviceProfile(FULL_CAPS);
      const body = { UserId: FAKE_USER.id, DeviceProfile: profile, MaxStreamingBitrate: 200_000_000, IsPlayback: true, AutoOpenLiveStream: true, EnableDirectPlay: true, EnableDirectStream: true, EnableTranscoding: true, AllowVideoStreamCopy: true, AllowAudioStreamCopy: true };
      const info = await client.playbackInfo("m-dv81", body);
      const req = last();
      check("POST /Items/{Id}/PlaybackInfo，请求体是 JSON", req.method === "POST" && req.path === "/emby/Items/m-dv81/PlaybackInfo" && String(req.headers["content-type"]).includes("application/json") && (req.body as { UserId?: string }).UserId === FAKE_USER.id);
      const src = info.MediaSources?.[0];
      check("MKV 报了能直放 → 服务器给直连", src?.SupportsDirectPlay === true && (src?.DirectStreamUrl ?? "").startsWith("/videos/m-dv81/original.mkv"));
      check("直连地址补上令牌", client.mediaUrl(src!.DirectStreamUrl!) === `${fake.url}/emby/videos/m-dv81/original.mkv?MediaSourceId=ms-dv81&PlaySessionId=ps-1&api_key=${FAKE_TOKEN}`);
      const avi = await client.playbackInfo("m-avi", body);
      check("AVI → 转码地址，令牌已在里面就不重复加", (avi.MediaSources?.[0]?.TranscodingUrl ?? "").includes("master.m3u8") && (client.mediaUrl(avi.MediaSources![0].TranscodingUrl!).match(/api_key=/g) ?? []).length === 1);
      const sysOnly = await client.playbackInfo("m-dv81", { ...body, DeviceProfile: buildDeviceProfile({ ...NO_CAPS, system: true }) });
      check("只报系统能力时，MKV 被判转码（说明 DeviceProfile 真的被用上了）", sysOnly.MediaSources?.[0]?.SupportsDirectPlay === false);
      const none = await client.playbackInfo("m-none", body);
      check("没有可播的 → ErrorCode", none.ErrorCode === "NoCompatibleStream");
    }

    console.log("上报 / 已看 / 收藏");
    {
      const report = { ItemId: "m-dv81", MediaSourceId: "ms-dv81", PlaySessionId: "ps-1", PlayMethod: "DirectPlay" as const, PositionTicks: 10_000_000 };
      await client.reportStart(report);
      check("开始：POST /Sessions/Playing", last().path === "/emby/Sessions/Playing" && (last().body as { PositionTicks?: number }).PositionTicks === 10_000_000);
      await client.reportProgress({ ...report, EventName: "Pause", IsPaused: true });
      check("进度：带 EventName", last().path === "/emby/Sessions/Playing/Progress" && (last().body as { EventName?: string }).EventName === "Pause");
      await client.reportStopped(report);
      check("结束：POST /Sessions/Playing/Stopped", last().path === "/emby/Sessions/Playing/Stopped");
      const played = await client.setPlayed("m-dv81", true);
      check("标已看：POST PlayedItems", last().method === "POST" && last().path === `/emby/Users/${FAKE_USER.id}/PlayedItems/m-dv81` && played.Played === true);
      await client.setPlayed("m-dv81", false);
      check("标未看：DELETE", last().method === "DELETE");
      const fav = await client.setFavorite("m-dv81", true);
      check("收藏：POST FavoriteItems", last().path === `/emby/Users/${FAKE_USER.id}/FavoriteItems/m-dv81` && fav.IsFavorite === true);
      await client.setFavorite("m-dv81", false);
      check("取消收藏：DELETE", last().method === "DELETE");
    }

    console.log("地址");
    {
      const img = client.imageUrl("m-dv81", "Primary", { tag: "p1", maxWidth: 360 });
      check("图片地址：/emby/Items/{Id}/Images/Primary，令牌在 api_key", img === `${fake.url}/emby/Items/m-dv81/Images/Primary?maxWidth=360&quality=90&tag=p1&api_key=${FAKE_TOKEN}`, img);
      check("背景图带序号", client.imageUrl("m-dv81", "Backdrop", { index: 0, tag: "b1" }).includes("/Images/Backdrop/0?"));
      const st = client.staticStreamUrl("m-dv81", "ms-dv81", "mkv,webm", "ps-1");
      check("自己拼的直放地址：static=true + MediaSourceId + PlaySessionId", st === `${fake.url}/emby/Videos/m-dv81/stream.mkv?static=true&MediaSourceId=ms-dv81&PlaySessionId=ps-1&DeviceId=dev-test-1&api_key=${FAKE_TOKEN}`, st);
      const subUrl = client.subtitleUrl("m-dv81", "ms-dv81", 3, "srt");
      const text = await client.fetchText(subUrl);
      check("字幕：/Videos/{Id}/{MediaSourceId}/Subtitles/{Index}/Stream.srt 取回文本", subUrl.includes("/emby/Videos/m-dv81/ms-dv81/Subtitles/3/Stream.srt?api_key=") && text.includes("字幕 3"));
    }

    console.log("出错");
    {
      fake.failNext("/Views", 401);
      const e = await errorOf(() => client.views());
      check("登录后 401 → auth，并通知回登录页", e?.kind === "auth" && unauthorized === 1, e?.message);
      fake.failNext("/Views", 500);
      const s = await errorOf(() => client.views());
      check("500 → server", s?.kind === "server" && s.message.includes("500"));
      const other = fake.url.replace("127.0.0.1", "localhost");
      await client.publicInfo(other).catch(() => undefined);
      check("别的服务器地址：不带令牌（免得发错服务器）", last().headers["x-emby-token"] === undefined);
    }

    console.log("多个媒体库（11-18 审查）：401 只算发请求的那个会话、登录不连累正在用的、每个账号自己的设备标识");
    {
      const fired: string[] = [];
      const a = new EmbyClient(nodeTransport, identity);
      a.onUnauthorized = (s) => void fired.push(s.userId);
      const sessionA = await a.login(fake.url, FAKE_USER.name, FAKE_USER.password);
      check("登录返回的会话带着这次用的设备标识（令牌按它发的）", sessionA.deviceId === "dev-test-1");
      const wrong = await errorOf(() => a.login(fake.url, FAKE_USER.name, "wrong"));
      check("已经有会话时登录（同一台服务器）密码错：是 auth 错，但不算正在用的登录失效、也不带它的令牌", wrong?.kind === "auth" && fired.length === 0 && last().headers["x-emby-token"] === undefined, fired);
      await a.publicInfo(fake.url);
      check("问公开信息也不带令牌", last().headers["x-emby-token"] === undefined);

      // 迟到的 401：请求发出去之后换了会话，回来的 401 不算现在这个的
      let release: () => void = () => undefined;
      const gated: Transport = async (request) => {
        if (request.url.includes("/Views")) await new Promise<void>((resolve) => (release = resolve));
        return nodeTransport(request);
      };
      const b = new EmbyClient(gated, identity, { ...sessionA });
      b.onUnauthorized = (s) => void fired.push(s.userId);
      fake.failNext("/Views", 401);
      const pending = b.views().catch(() => null);
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      b.setSession({ ...sessionA, userId: "someone-else" });
      release();
      await pending;
      check("请求发出去之后换了会话：回来的 401 不算现在这个的（不把新换的那个标成失效）", fired.length === 0, fired);
      fake.failNext("/Views", 401);
      const again = b.views().catch(() => null);
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      release();
      await again;
      check("…没换会话时的 401：通知，带上发请求的那个会话", fired.join() === "someone-else", fired);

      const pinned = a.pin();
      a.setSession(null);
      check("绑定会话的一份（播放页用）：原来的换了 / 清了，它还是开播时的那个", pinned.current?.token === sessionA.token && a.current === null);
      fired.length = 0;
      fake.failNext("/Views", 401);
      await pinned.views().catch(() => null);
      check("…它收到的 401 也通知出去（带的是开播时的那个会话，由外面按账号处理）", fired.join() === sessionA.userId, fired);
      check("没有会话时图片地址是空串（不抛错）", a.imageUrl("x", "Primary") === "");

      const own = new EmbyClient(nodeTransport, identity, { ...sessionA, deviceId: "dev-account-2" });
      fake.requests.length = 0;
      await own.views();
      check("账号自己的设备标识：授权头、直放地址里都用它", String(last().headers["x-emby-authorization"]).includes('DeviceId="dev-account-2"') && own.staticStreamUrl("m-dv81", "ms-dv81", "mkv", undefined).includes("DeviceId=dev-account-2"));
    }

    console.log("退出");
    {
      await client.logout();
      check("退出：POST /Sessions/Logout，会话清掉", last().path === "/emby/Sessions/Logout" && client.current === null);
      const e = await errorOf(() => client.views());
      check("退出后再调 → 还没登录", e?.kind === "auth" && e.message === "还没登录");

      // 服务器慢 / 连不上时：本地马上算退出；注销请求还在路上时又登录了，新会话不能被它清掉
      const slow: Transport = async (request) => {
        if (request.url.includes("/Sessions/Logout")) await new Promise<void>((resolve) => setTimeout(() => resolve(), 150));
        return nodeTransport(request);
      };
      const c2 = new EmbyClient(slow, identity);
      await c2.login(fake.url, FAKE_USER.name, FAKE_USER.password);
      const pending = c2.logout();
      check("退出不等网络：会话马上清掉", c2.current === null);
      const fresh = await c2.login(fake.url, FAKE_USER.name, FAKE_USER.password);
      await pending;
      const logoutReq = fake.requests.filter((r) => r.path === "/emby/Sessions/Logout").pop();
      check("注销请求晚到也不会清掉刚登录的新会话；注销带的是旧令牌", c2.current === fresh && logoutReq?.headers["x-emby-token"] === FAKE_TOKEN);
    }

    console.log("User-Agent（11-18 用户：选 SenPlayer 时所有请求都是 SenPlayer/6.3.0）");
    {
      const c3 = new EmbyClient(nodeTransport, identity);
      c3.userAgent = SENPLAYER_UA;
      fake.requests.length = 0;
      await c3.publicInfo(fake.url);
      await c3.login(fake.url, FAKE_USER.name, FAKE_USER.password);
      await c3.views();
      await c3.fetchText(`${fake.url}/emby/Videos/m-dv81/ms-dv81/Subtitles/5/Stream.ass?api_key=${FAKE_TOKEN}`).catch(() => "");
      await c3.logout();
      const uas = fake.requests.map((r) => `${r.path} ${String(r.headers["user-agent"] ?? "")}`);
      check("设了 UA：公开信息、登录、浏览、字幕、退出全都带 SenPlayer/6.3.0", SENPLAYER_UA === "SenPlayer/6.3.0" && fake.requests.length >= 5 && fake.requests.every((r) => r.headers["user-agent"] === SENPLAYER_UA), uas);
      const c4 = new EmbyClient(nodeTransport, identity);
      fake.requests.length = 0;
      await c4.publicInfo(fake.url);
      check("没设 UA（播放器默认）：不改，用系统默认的", fake.requests.length === 1 && fake.requests[0].headers["user-agent"] !== SENPLAYER_UA, fake.requests[0]?.headers["user-agent"]);
    }
  } finally {
    await fake.close();
  }

  console.log(`\n${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
