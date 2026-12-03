// 离线自测：「检查一下」（core/probe.ts）——播放器取片子文件被拒时，查出是哪一层拒的。
//   npx -y -p tsx tsx _selftest/emby-probe.test.ts
// 对着本机假服务器的几种 403 场景跑（emby-fake-server.ts 的 streamMode）；取的动作用 Node 的 fetch（不跟着跳转）。

import { FFMPEG_UA, PARALLEL_CONNECTIONS, PER_CONNECTION_ADVICE, SPEED_MS, bodyHint, hostOf, mbpsOf, parallelOffsets, probeStream, readSome, resumeSupport, statusText, totalOfContentRange, type ProbeFetch, type ProbeRequest } from "../Emby/core/probe";
import { SENPLAYER_UA } from "../Emby/core/settings";
import { FAKE_TOKEN, startFakeServer, type StreamMode } from "./emby-fake-server";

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

/** 自测用的取法：Node 的 fetch，不跟着跳转（App 里是 scriptingProbeFetch）；要测速时跟 App 一样收到响应头后用 readSome 读 */
const nodeProbeFetch: ProbeFetch = async (request) => {
  const res = await fetch(request.url, { method: request.method, headers: request.headers, redirect: "manual", signal: AbortSignal.timeout(10000) });
  const type = res.headers.get("content-type") ?? "";
  const text = res.status >= 400 && /text|json|html/i.test(type) ? await res.text() : "";
  let taken = { bytes: 0, ms: 0 };
  if (request.read && res.body && !text) {
    const reader = res.body.getReader();
    taken = await readSome(reader, request.read, request.readMs);
    await reader.cancel().catch(() => undefined);
  } else if (!text) {
    await res.body?.cancel().catch(() => undefined);
  }
  const location = res.headers.get("location") ?? "";
  return {
    status: res.status,
    location: location ? new URL(location, request.url).href : "",
    server: res.headers.get("server") ?? "",
    text,
    contentRange: res.headers.get("content-range") ?? "",
    etag: res.headers.get("etag") ?? "",
    ...(request.read ? { bytesRead: taken.bytes, ms: taken.ms } : {}),
  };
};

async function main(): Promise<void> {
  console.log("小工具");
  check("域名：去掉协议、路径、查询串、账号", hostOf("https://u:p@cdn.example.test:8443/a/b.mkv?sign=x") === "cdn.example.test:8443" && hostOf("not a url") === "");
  check("状态码说人话", statusText(206) === "206，能取到" && statusText(302) === "302，跳转" && statusText(403) === "403，拒绝" && statusText(401) === "401，没认出登录信息" && statusText(502) === "502，服务器出错");
  check("错误页一句话：HTML 取标题", bodyHint("<html><head><title> 403 Forbidden </title></head><body>x</body></html>") === "403 Forbidden");
  check("错误页一句话：纯文本去空白、太长截断", bodyHint("  User   is\nnot allowed ") === "User is not allowed" && bodyHint("x".repeat(100)).length === 81 && bodyHint("") === "");

  const fake = await startFakeServer();
  const url = (path = "/emby/videos/m-dv81/original.mkv?MediaSourceId=ms-dv81&PlaySessionId=ps-1") => `${fake.url}${path}&api_key=${FAKE_TOKEN}`;
  const auth = { "X-Emby-Token": FAKE_TOKEN, "X-Emby-Authorization": 'Emby Client="Scripting Emby", Device="test", DeviceId="d", Version="1.0.0"' };
  const run = async (mode: StreamMode, playerRead?: () => Promise<{ ok: boolean; detail: string }>) => {
    fake.streamMode = mode;
    fake.requests.length = 0;
    return probeStream(url(), auth, nodeProbeFetch, playerRead ? { playerRead } : {});
  };
  const streamRequests = () => fake.requests.filter((r) => r.path.includes("/original.") || r.path.startsWith("/cdn/") || r.path.startsWith("/cdnok/"));

  try {
    console.log("几种被拒的情况");
    {
      const r = await run("ok");
      check("能取到：拒的只是播放器的读法", r.cause === "playerOnly" && r.lines[0].ok === true && r.lines[0].detail.startsWith("206"), r);
      const first = streamRequests()[0];
      check("第一步照播放器的样子：HEAD + Range，不带登录请求头", first.method === "HEAD" && first.headers.range === "bytes=0-1" && first.headers["x-emby-token"] === undefined && first.headers["x-emby-authorization"] === undefined, first);
      // 设置的 UA 每一步都带（所有请求都用它），跳转那一步也带；登录请求头照旧只发给 Emby 自己
      fake.streamMode = "redirect403";
      fake.requests.length = 0;
      await probeStream(url(), auth, nodeProbeFetch, { baseHeaders: { "User-Agent": SENPLAYER_UA } });
      const all = streamRequests();
      check("设了 UA：每一步（含跳转后那一步）都带 SenPlayer 的 UA；跳过去的不带登录请求头", all.length >= 3 && all.every((q) => q.headers["user-agent"] === SENPLAYER_UA) && all.filter((q) => q.path.startsWith("/cdn/")).every((q) => q.headers["x-emby-token"] === undefined), all.map((q) => [q.path.slice(0, 12), q.headers["user-agent"]]));
      fake.streamMode = "ok";
    }
    {
      const r = await run("needsHeader");
      check("地址里的令牌不认、请求头里的认 → 可以带登录信息播放", r.cause === "needsAuthHeader" && r.verdict.some((v) => v.includes("带上登录信息")), r);
      check("…看得出是谁拒的（Server：nginx）", r.lines[0].detail.includes("403") && r.lines[0].detail.includes("nginx"), r.lines[0]);
      const withAuthReq = streamRequests().find((q) => q.headers["x-emby-token"] !== undefined);
      check("前两次（HEAD 被拒后再 GET）都不带登录请求头，第三步才带", streamRequests().slice(0, 2).every((q) => q.headers["x-emby-token"] === undefined) && withAuthReq?.headers["x-emby-token"] === FAKE_TOKEN && typeof withAuthReq?.headers["x-emby-authorization"] === "string", streamRequests().map((q) => [q.method, q.headers["x-emby-token"] ?? ""]));
      const getAfterHead = streamRequests()[1];
      check("HEAD 被拒后用 GET 再取一次（播放器也是 GET），只要 2 个字节", getAfterHead.method === "GET" && getAfterHead.headers.range === "bytes=0-1");
    }
    {
      const r = await run("redirect403");
      check("跳到网盘 / CDN、那边拒了", r.cause === "redirectRefused" && r.lines.some((l) => l.title.startsWith("跳转到 127.0.0.1")), r);
      check("…写出那边的 Server 和错误页标题", r.lines.some((l) => l.detail.includes("fakecdn") && l.detail.includes("403 Forbidden")), r.lines);
      const cdn = streamRequests().filter((q) => q.path.startsWith("/cdn/"));
      check("跳过去的那一步不带任何 Emby 请求头（不把令牌发给别人）", cdn.length >= 1 && cdn.every((q) => q.headers["x-emby-token"] === undefined && q.headers["x-emby-authorization"] === undefined), cdn.map((q) => q.headers));
      check("结论里只写域名，不写跳转地址里的签名", !JSON.stringify(r).includes("secret-sign"));
    }
    {
      const r = await run("forbidden");
      check("Emby 直接拒：看账号权限", r.cause === "serverRefused" && r.verdict[0].includes("Emby Server") && r.verdict.some((v) => v.includes("权限")), r);
      check("…错误页那句话也写出来", r.lines[0].detail.includes("User is not allowed to download media"), r.lines[0]);
    }
    {
      const r = await run("headNotAllowed");
      const methods = streamRequests().map((q) => q.method);
      check("HEAD 不支持就退成只要 2 个字节的 GET", r.cause === "playerOnly" && methods[0] === "HEAD" && methods[1] === "GET" && streamRequests()[1].headers.range === "bytes=0-1", methods);
    }
    {
      const r = await run("forbidden", async () => ({ ok: false, detail: "Server returned 403 Forbidden (access denied)" }));
      check("播放器自己读的结果排在最前", r.lines[0].title === "播放器默认的读法" && r.lines[0].ok === false && r.lines[0].detail.includes("403"), r.lines[0]);
    }
    {
      const ua = { alternative: SENPLAYER_UA, alternativeName: "SenPlayer" };
      fake.streamMode = "uaBlocked";
      fake.requests.length = 0;
      const r = await probeStream(url(), auth, nodeProbeFetch, { uaCheck: ua });
      check("按 User-Agent 拦：FFmpeg 的被拒、SenPlayer 的能取 → 可以改用 SenPlayer 的", r.cause === "userAgentBlocked" && r.verdict.some((v) => v.includes("改用 SenPlayer")), r);
      const uas = streamRequests().map((q) => String(q.headers["user-agent"] ?? ""));
      check("…装成播放器那次发的是 Lavf/…，换 UA 那次发的是 SenPlayer/…", uas.some((u) => u === FFMPEG_UA) && uas.some((u) => u === SENPLAYER_UA), uas);
      check("…两次都只取 Emby 自己的地址、不带登录请求头", streamRequests().filter((q) => q.headers["user-agent"] === FFMPEG_UA || q.headers["user-agent"] === SENPLAYER_UA).every((q) => q.path.includes("/original.") && q.headers["x-emby-token"] === undefined));
      const inUse = await probeStream(url(), auth, nodeProbeFetch, { uaCheck: { ...ua, inUse: true } });
      check("已经在用 SenPlayer 的 UA：不再叫人「改用」，写一行「已经在用」", inUse.cause === "playerOnly" && !inUse.verdict.some((v) => v.includes("改用")) && inUse.lines.some((l) => l.title.startsWith("已经在用 SenPlayer")), inUse);
      fake.streamMode = "ok";
      const notUa = await probeStream(url(), auth, nodeProbeFetch, { uaCheck: ua });
      check("FFmpeg 的 UA 也能取：不是按 UA 拦的，结论还是「只拦播放器的读法」", notUa.cause === "playerOnly" && notUa.lines.some((l) => l.title.startsWith("装成播放器")), notUa.lines.map((l) => l.title));
      fake.streamMode = "forbidden";
      const noUaStep = await probeStream(url(), auth, nodeProbeFetch, { uaCheck: ua });
      check("这样取都取不到时，不做 UA 对比", !noUaStep.lines.some((l) => l.title.startsWith("装成播放器")) && noUaStep.cause === "serverRefused");
    }

    console.log("读不下去（Input/output error）：分段读取、文件末尾、网速");
    {
      const read = (bitrate: number) => ({ readCheck: { headers: { "User-Agent": SENPLAYER_UA }, bitrate, speedBytes: 256 * 1024 } });
      fake.streamMode = "ok";
      fake.requests.length = 0;
      const fine = await probeStream(url(), auth, nodeProbeFetch, read(1_000_000));
      check("都正常：结论是问题出在播放器读这个文件，建议先缓存再播放", fine.cause === "readOk" && fine.verdict.some((v) => v.includes("先缓存再播放")), fine);
      check("…服务器给了强 ETag、说了文件多长：多一行「断了续读」能接着读", fine.lines.some((l) => l.title === "断了续读" && l.ok === true && l.detail === "断了能从断开的地方接着读"), fine.lines);
      check("…分段读取支持、写出文件大小；读得到文件末尾；网速够", fine.lines.some((l) => l.title === "分段读取（Range）" && l.ok === true && l.detail.includes("MB")) && fine.lines.some((l) => l.title === "读文件末尾" && l.ok === true) && fine.lines.some((l) => l.title === "网速" && l.ok === true), fine.lines);
      const ranged = streamRequests().filter((q) => q.method === "GET" && typeof q.headers.range === "string" && q.headers["user-agent"] === SENPLAYER_UA);
      check("…照播放器的读法取（带它的 User-Agent），不带登录请求头", ranged.length >= 3 && ranged.every((q) => q.headers["x-emby-token"] === undefined), ranged.map((q) => q.headers.range));
      check("…末尾那次要的是最后两个字节", ranged.some((q) => /^bytes=\d+-\d+$/.test(String(q.headers.range)) && String(q.headers.range) !== "bytes=0-1" && !String(q.headers.range).startsWith("bytes=0-")), ranged.map((q) => q.headers.range));

      fake.streamMode = "noEtag";
      const noEtag = await probeStream(url(), auth, nodeProbeFetch, read(1_000_000));
      check("别的都正常、服务器没给 ETag：结论是断了可能接不上（11-28 新文档没再写明续读条件，不说死），给「先缓存」以外的转码建议", noEtag.cause === "notResumable" && noEtag.verdict[0] === "取片子正常，但服务器没给 ETag，断了可能接不上" && noEtag.verdict.some((v) => v.includes("服务器转码")) && noEtag.lines.some((l) => l.title === "断了续读" && l.ok === false && l.detail === "服务器没给 ETag：断了可能接不上"), noEtag);
      fake.streamMode = "weakEtag";
      const weak = await probeStream(url(), auth, nodeProbeFetch, read(1_000_000));
      check("…给的是弱 ETag（W/）：一样可能接不上", weak.cause === "notResumable" && weak.verdict[0].includes("弱 ETag") && weak.lines.some((l) => l.title === "断了续读" && l.ok === false), weak.verdict);
      check("续读条件：强 ETag + 知道文件多长；没 ETag、弱的、不知道多长都不行（原因说清楚）", resumeSupport('"v1"', 10).ok && resumeSupport(" \"v1\" ", 10).ok && resumeSupport("", 10).reason === "没给 ETag" && resumeSupport(undefined, 10).reason === "没给 ETag" && resumeSupport('W/"v1"', 10).reason === "给的是弱 ETag" && resumeSupport('w/"v1"', 10).reason === "给的是弱 ETag" && resumeSupport('"v1"', 0).reason === "没说文件多长" && resumeSupport('"v1"', 10).reason === "");
      fake.streamMode = "noRange";
      const noRange = await probeStream(url(), auth, nodeProbeFetch, read(1_000_000));
      check("服务器不支持分段读取：说清楚续播、拖进度、MKV 索引都会读不下去", noRange.cause === "noRange" && noRange.verdict.some((v) => v.includes("跳着读")) && noRange.lines.some((l) => l.title === "分段读取（Range）" && l.ok === false), noRange);

      fake.streamMode = "tailRefused";
      const tail = await probeStream(url(), auth, nodeProbeFetch, read(1_000_000));
      check("读不到文件末尾：说清楚 MKV 的索引在末尾", tail.cause === "tailRefused" && tail.verdict.some((v) => v.includes("索引")) && tail.lines.some((l) => l.title === "读文件末尾" && l.ok === false), tail);

      fake.streamMode = "slow";
      const slow = await probeStream(url(), auth, nodeProbeFetch, read(400_000_000));
      check("网速跟不上码率：写出网速和片子要的码率", slow.cause === "tooSlow" && slow.verdict[0].includes("Mbps") && slow.lines.some((l) => l.title === "网速" && l.ok === false), slow);
      check("…几条一起读也不够：多写一行「多条连接一起读」（也不够），结论还是网速跟不上", slow.lines.some((l) => l.title === "多条连接一起读" && l.ok === false && l.detail.startsWith(`${PARALLEL_CONNECTIONS} 条`)), slow.lines);
      // 假服务器慢的时候每条连接各自限速（每 50 毫秒 16 KB，约 2.6 Mbps）：几条一起读总速度跟着翻
      const perConn = await probeStream(url(), auth, nodeProbeFetch, read(6_000_000));
      check("单条读不动、几条一起读够快（11-19 用户：别的播放器同样的节点能放）：结论是单条连接被限速", perConn.cause === "perConnectionLimit" && perConn.verdict[0].startsWith("单条连接被限速") && perConn.lines.some((l) => l.title === "网速" && l.ok === false) && perConn.lines.some((l) => l.title === "多条连接一起读" && l.ok === true), perConn);
      check("…11-28 新包去掉了并行读取：说这个播放器只用一条连接，建议转码 / 限码率 / 别的播放器", JSON.stringify(perConn.verdict.slice(1)) === JSON.stringify(PER_CONNECTION_ADVICE) && PER_CONNECTION_ADVICE[1].includes("服务器转码") && PER_CONNECTION_ADVICE[1].includes("别的播放器"), perConn.verdict);
      // 单条慢、几条一起快，服务器又不给 ETag：结论照样是单条被限速（续读那行单独写）
      const noTagSlow: ProbeFetch = async (request) =>
        request.read
          ? { status: 206, location: "", server: "edge", text: "", contentRange: "", etag: "", bytesRead: request.read, ms: String(request.headers.Range).startsWith("bytes=0-") ? 1000 : 200 }
          : { status: 206, location: "", server: "edge", text: "", contentRange: `bytes 0-1/${8 * 1024 * 1024}`, etag: "" };
      const limitedNoTag = await probeStream("https://emby.example.test/v.mkv?api_key=t", auth, noTagSlow, { readCheck: { headers: {}, bitrate: 6_000_000, speedBytes: 256 * 1024 } });
      check("单条被限速、服务器又没给 ETag：结论是单条被限速（比续读要紧），续读那行照写", limitedNoTag.cause === "perConnectionLimit" && limitedNoTag.verdict[0].startsWith("单条连接被限速") && limitedNoTag.lines.some((l) => l.title === "断了续读" && l.ok === false), limitedNoTag);
      const parallelReads = streamRequests().filter((q) => q.method === "GET" && /^bytes=\d+-\d+$/.test(String(q.headers.range)) && !String(q.headers.range).startsWith("bytes=0-"));
      check("…几条一起读的位置错开、不和单条测速那段重叠", new Set(parallelReads.map((q) => String(q.headers.range))).size >= PARALLEL_CONNECTIONS, parallelReads.map((q) => q.headers.range));
      fake.streamMode = "ok";
      const unknownRate = await probeStream(url(), auth, nodeProbeFetch, read(0));
      check("不知道码率：只写网速，不下「跟不上」的结论", unknownRate.cause === "readOk" && unknownRate.lines.some((l) => l.title === "网速" && l.ok === null && !l.detail.includes("片子要")), unknownRate.lines);
      check("多条连接测速的位置：接在单条那段后面错开；文件不够长就在整个文件里均匀摆开；不知道多大照接着排", JSON.stringify(parallelOffsets(100, 10, 4)) === JSON.stringify([10, 20, 30, 40]) && JSON.stringify(parallelOffsets(40, 10, 4)) === JSON.stringify([6, 12, 18, 24]) && JSON.stringify(parallelOffsets(0, 10, 2)) === JSON.stringify([10, 20]), [parallelOffsets(40, 10, 4)]);
      check("Content-Range 取总大小 / 网速换算", totalOfContentRange("bytes 0-1/123456") === 123456 && totalOfContentRange("bytes 0-1/*") === 0 && totalOfContentRange(undefined) === 0 && Math.abs(mbpsOf(1_000_000, 1000) - 8) < 1e-9 && mbpsOf(0, 10) === 0 && mbpsOf(1000, 0) === 8 && mbpsOf(1000, -1) === 0);

      // 测网速改准（11-20 真机：杜比视界 P7 原盘平均 74 Mbps，原来固定读 4 MB、连等响应头的时间一起算，快的线路测出来偏低）
      const asked: ProbeRequest[] = [];
      const record: ProbeFetch = async (request) => {
        asked.push(request);
        return request.read
          ? { status: 206, location: "", server: "edge", text: "", contentRange: "", etag: '"v1"', bytesRead: request.read, ms: String(request.headers.Range).startsWith("bytes=0-") ? 4000 : 1000 }
          : { status: 206, location: "", server: "edge", text: "", contentRange: `bytes 0-1/${100 * 1024 * 1024 * 1024}`, etag: '"v1"' };
      };
      const big = await probeStream("https://emby.example.test/v.mkv?api_key=t", auth, record, { readCheck: { headers: {}, bitrate: 74_400_000 } });
      const speedAsks = asked.filter((q) => q.read);
      check("测网速：没指定就每条最多读 16 MB、最多读 3 秒（单条那次和几条一起那几次都是）", big.cause === "perConnectionLimit" && speedAsks.length === 1 + PARALLEL_CONNECTIONS && speedAsks.every((q) => q.read === 16 * 1024 * 1024 && q.readMs === SPEED_MS) && SPEED_MS === 3000, speedAsks.map((q) => [q.read, q.readMs]));
      check("…不测速的那几次（分段读取、文件末尾）不读正文", asked.filter((q) => !q.read).length >= 2 && asked.filter((q) => !q.read).every((q) => q.readMs === undefined), asked.map((q) => [q.headers.Range, q.read, q.readMs]));
      const fakeBody = (chunkCount: number, failAt = -1) => {
        const clock = { t: 5000 }; // 开始读之前已经过了 5 秒（等响应头）：不该算进用时
        let i = 0;
        const reader = {
          read: async () => {
            if (i === failAt) throw new Error("connection reset");
            clock.t += 400; // 每块 100 字节、400 毫秒
            return i++ < chunkCount ? { done: false, value: { length: 100 } } : { done: true };
          },
        };
        return { reader, now: () => clock.t };
      };
      const byBytes = fakeBody(100);
      const r1 = await readSome(byBytes.reader, 250, undefined, byBytes.now);
      const byTime = fakeBody(100);
      const r2 = await readSome(byTime.reader, 1e9, 1000, byTime.now);
      const ended = fakeBody(2);
      const r3 = await readSome(ended.reader, 1e9, 10_000, ended.now);
      const broken = fakeBody(100, 2);
      const r4 = await readSome(broken.reader, 1e9, 10_000, broken.now);
      check("测网速的读法：读够字节就停（多读的那一块照算），用时从开始读算、不含之前等响应头的时间", r1.bytes === 300 && r1.ms === 1200, r1);
      check("…时间到了就停，按读到的算（慢的线路不用读满 16 MB）", r2.bytes === 300 && r2.ms === 1200, r2);
      check("…读完了就停", r3.bytes === 200 && r3.ms === 1200, r3);
      check("…读着断了：读到的照算，不抛错", r4.bytes === 200 && r4.ms === 800, r4);

      // 照播放器的读法被拒（FFmpeg 的 UA 在 uaBlocked 下 403）：查不出结果，不能说「都正常」，也不能把错误页算成网速
      fake.streamMode = "uaBlocked";
      const refusedRead = await probeStream(url(), auth, nodeProbeFetch, { readCheck: { headers: { "User-Agent": FFMPEG_UA }, bitrate: 1_000_000, speedBytes: 256 * 1024 } });
      check("读法被拒：结论是「说不准」，网速写「没测出来：403」，不写 0.0 Mbps", refusedRead.cause === "readUnclear" && refusedRead.lines.some((l) => l.title === "网速" && l.ok === null && l.detail.startsWith("没测出来：403")) && !JSON.stringify(refusedRead).includes("0.0 Mbps"), refusedRead.lines);

      // App 里的取法错误回应也读正文：测速那次回 403、却读到了 64 KB，不能把它算成网速（只认 2xx）
      const errorBody: ProbeFetch = async (request) =>
        request.read ? { status: 403, location: "", server: "edge", text: "", contentRange: "", bytesRead: 64 * 1024, ms: 50 } : { status: 206, location: "", server: "edge", text: "", contentRange: "bytes 0-1/1000000" };
      const fromError = await probeStream("https://emby.example.test/v.mkv?api_key=t", auth, errorBody, read(1_000_000));
      check("测速那次回的是错误、却读到了字节：不算网速，结论「说不准」", fromError.cause === "readUnclear" && fromError.lines.some((l) => l.title === "网速" && l.ok === null && l.detail.startsWith("没测出来")), fromError.lines);

      // 给不了「先缓存再播放」（11-20：近百 GB 的原盘放不进缓存，页面没这个按钮）：结论里不叫人去点
      const noCache = (bitrate: number) => ({ readCheck: { headers: { "User-Agent": SENPLAYER_UA }, bitrate, speedBytes: 256 * 1024, cacheable: false } });
      const mentionsCache = (r: { verdict: string[] }) => r.verdict.some((v) => v.includes("先缓存"));
      fake.streamMode = "ok";
      const fineNoCache = await probeStream(url(), auth, nodeProbeFetch, noCache(1_000_000));
      fake.streamMode = "slow";
      const slowNoCache = await probeStream(url(), auth, nodeProbeFetch, noCache(400_000_000));
      fake.streamMode = "noRange";
      const noRangeNoCache = await probeStream(url(), auth, nodeProbeFetch, noCache(1_000_000));
      const unclearNoCache = await probeStream("https://emby.example.test/v.mkv?api_key=t", auth, errorBody, { readCheck: { headers: {}, bitrate: 1_000_000, speedBytes: 256 * 1024, cacheable: false } });
      check("给不了「先缓存再播放」：都正常时不提它，叫人截图", fineNoCache.cause === "readOk" && !mentionsCache(fineNoCache) && fineNoCache.verdict[fineNoCache.verdict.length - 1] === "把这页截图发给开发者", fineNoCache.verdict);
      check("…网速跟不上 / 不支持分段读取：只说转码", slowNoCache.cause === "tooSlow" && !mentionsCache(slowNoCache) && slowNoCache.verdict.some((v) => v.includes("服务器转码")) && noRangeNoCache.cause === "noRange" && !mentionsCache(noRangeNoCache) && noRangeNoCache.verdict.some((v) => v.includes("服务器转码")), [slowNoCache.verdict, noRangeNoCache.verdict]);
      check("…说不准时不提，叫人截图", unclearNoCache.cause === "readUnclear" && !mentionsCache(unclearNoCache) && unclearNoCache.verdict[unclearNoCache.verdict.length - 1] === "把这页截图发给开发者", unclearNoCache.verdict);
      check("…能给的时候（默认）照旧提：网速跟不上 / 不支持分段读取 / 说不准", mentionsCache(slow) && mentionsCache(noRange) && mentionsCache(fromError), [slow.verdict, noRange.verdict, fromError.verdict]);
      fake.streamMode = "ok";
    }

    console.log("前面一层按 UA 302 到直链（11-18 真机：SenPlayer 的跳走、FFmpeg 的 403）");
    {
      const ua = { alternative: SENPLAYER_UA, alternativeName: "SenPlayer" };
      fake.streamMode = "uaRedirect";
      fake.requests.length = 0;
      const blocked = await probeStream(url(), auth, nodeProbeFetch, { uaCheck: ua });
      check("FFmpeg 的 403、SenPlayer 的跳走（302 算能取）→ 可以改用 SenPlayer", blocked.cause === "userAgentBlocked", blocked);

      fake.requests.length = 0;
      const inUse = await probeStream(url(), auth, nodeProbeFetch, { uaCheck: { ...ua, inUse: true }, readCheck: { headers: { "User-Agent": SENPLAYER_UA }, bitrate: 1_000_000, speedBytes: 256 * 1024 } });
      check("已经在用 SenPlayer：读取检查跟着跳到直链去读，结论「都正常」（以前只看到 302，测出 0.0 Mbps）", inUse.cause === "readOk" && !JSON.stringify(inUse).includes("0.0 Mbps"), inUse);
      check("…分段读取、末尾、网速三行都写着「经跳转到」那个域名", ["分段读取（Range）", "读文件末尾", "网速"].every((t) => inUse.lines.some((l) => l.title === t && l.ok !== false && l.detail.startsWith(`经跳转到 ${hostOf(fake.url)}`))), inUse.lines);
      const cdn = streamRequests().filter((q) => q.path.startsWith("/cdnok/"));
      // 去直链的请求：第 2 步「跳转到」那一次本来就什么请求头都不带；读取检查的三次（开头、末尾、测速）要带着播放器的 UA
      const fromRead = cdn.filter((q) => q.headers["user-agent"] === SENPLAYER_UA);
      check("…跳过去读直链：读取检查的三次都带着同样的 UA，去直链的都不带 Emby 登录请求头", fromRead.length === 3 && cdn.every((q) => q.headers["x-emby-token"] === undefined && q.headers["x-emby-authorization"] === undefined), cdn.map((q) => [q.headers["user-agent"], q.headers.range]));
      check("…直链的地址里也没有 Emby 令牌；结论里不写直链的签名", cdn.every((q) => q.query.api_key === undefined) && !JSON.stringify(inUse).includes("secret-sign"));
      fake.streamMode = "ok";
    }
    {
      const r = await probeStream("http://127.0.0.1:9/emby/videos/x/original.mkv?api_key=t", auth, nodeProbeFetch);
      check("连不上 → 说连不上，后面不再试", r.cause === "unreachable" && r.lines.length === 1, r);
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
