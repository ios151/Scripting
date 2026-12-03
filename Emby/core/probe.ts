// 「检查一下」：播放器取片子文件被拒（403 / 401…）或者读不下去（Input/output error）时，查清是哪一层、为什么。
//
// 播放器自己（FFmpeg / AVPlayer）只告诉我们「Server returned 403」「Input/output error」，看不到是谁回的、回了什么。
// 这里用 fetch 按同一个地址再取几次：
//   1. 照播放器的样子（不带登录请求头，令牌只在地址的 api_key 里）取：HEAD（服务器不支2持就 GET 只要 2 个字节）
//   2. 如果被跳转（302），只记下跳去哪个域名，再不带任何请求头单独取一次跳转后的地址——不把 Emby 的令牌发给别人
//   3. 带上 Emby 的登录请求头（X-Emby-Token / X-Emby-Authorization）再取一次（只发给 Emby 自己的地址）
//   4. 能取到时：按 User-Agent 对比（装成 FFmpeg / 换成 SenPlayer）；再照播放器的读法（带它的 User-Agent）查
//      分段读取（Range：续播、拖进度、读 MKV 末尾的索引都靠它）、能不能读到文件末尾、网速够不够片子的码率
//      （2026-11-18 真机：杜比视界 P5 转封装「Input/output error」——FFmpeg 读 HTTP 中途断了、跳着读被拒都报这个）；
//      2026-11-20 新包能多条连接一起读、断了从断开的字节续读，条件是 Range + 文件长度 + 强 ETag：分段读取那一步顺便看 ETag；
//      同日测网速改准：每条最多读 16 MB / 3 秒、不算等响应头的时间（见 SPEED_BYTES、ProbeResponse.ms），页面检查前先暂停播放
// 每一步记下状态码、响应头里的 Server（看得出是 Emby、nginx 还是 Cloudflare）、错误页的一句话，最后给一个结论。
// 纯逻辑（取的动作注入），离线自测见 _selftest/emby-probe.test.ts。

import { formatBytes } from "./mediainfo";
import { logFailure, logRequest, logResponse } from "./log";
import { absoluteUrl, hostOf, isInsecure } from "./server";

export interface ProbeRequest {
  url: string;
  method: "HEAD" | "GET";
  headers: Record<string, string>;
  /** 测网速：最多读这么多字节的正文（不给 = 不读正文） */
  read?: number;
  /** 测网速：正文最多读这么久（毫秒，从收到响应头算起），到了就停、按读到的算；不给 = 读够字节为止 */
  readMs?: number;
}

export interface ProbeResponse {
  status: number;
  /** 3xx 时跳去的地址；不跟着跳 */
  location: string;
  /** 响应头里的 Server（Emby / nginx / cloudflare…），没有是空串 */
  server: string;
  /** 出错时错误页的文字（只取一小段），成功时空串 */
  text: string;
  /** 响应头里的 Content-Range（「bytes 0-1/123456」），没有是空串 */
  contentRange?: string;
  /** 响应头里的 ETag（强的是 "…"，弱的是 W/"…"），没有是空串 */
  etag?: string;
  /**
   * 要求读正文时：读到的字节数、读正文用的毫秒数（从收到响应头算起，不含连接、等响应头的时间——
   * 那段经 CDN 回源时可能要一秒多，算进去高码率的片子测出来只有实际的一半）
   */
  bytesRead?: number;
  ms?: number;
}

/** 发一个请求，不跟着跳转；连不上就抛错 */
export type ProbeFetch = (request: ProbeRequest) => Promise<ProbeResponse>;

export type ProbeCause =
  /** 按 User-Agent 拦播放器：FFmpeg 的 UA 被拒、换个 UA（SenPlayer）能取 */
  | "userAgentBlocked"
  /** 这样取能取到：拒的只是播放器的读法（换 UA 也没解释清楚） */
  | "playerOnly"
  /** 地址里的令牌不认，请求头里的认：可以让播放器带上登录请求头 */
  | "needsAuthHeader"
  /** Emby 把播放跳到了别的地方（网盘 / CDN 直链），那边拒了 */
  | "redirectRefused"
  /** Emby（或它前面的反向代理）直接拒了这个账号取原文件 */
  | "serverRefused"
  /** 连不上 */
  | "unreachable"
  /** 服务器不支持分段读取（Range）：每次都从头给整个文件 */
  | "noRange"
  /** 读不到文件末尾（MKV 的索引在末尾） */
  | "tailRefused"
  /** 网速跟不上片子的码率 */
  | "tooSlow"
  /** 单条连接被限速：一条读不动，几条一起读够快（别的播放器多半是这样读的；这个播放器只用一条） */
  | "perConnectionLimit"
  /** 取片子、分段读取、文件末尾、网速都正常，但服务器没给续读要的东西（没有强 ETag / 不说文件多长）：中途一断播放器可能接不上 */
  | "notResumable"
  /** 取片子、分段读取、文件末尾、网速都正常：问题多半出在播放器读这个文件 */
  | "readOk"
  /** 读取检查有几项没查出结果（不能说「都正常」） */
  | "readUnclear"
  | "unknown";

export interface ProbeLine {
  title: string;
  detail: string;
  ok: boolean | null;
}

export interface ProbeReport {
  lines: ProbeLine[];
  cause: ProbeCause;
  /** 结论，一句一行 */
  verdict: string[];
}

const RANGE = { Range: "bytes=0-1" };

/** 原生 / 转封装读 HTTP 用的是 FFmpeg，它默认的 User-Agent 是「Lavf/版本」；按 UA 拦的规则一般只看前缀 */
export const FFMPEG_UA = "Lavf/61.7.100";

export interface UaCheck {
  /** 换成哪个 User-Agent 试（比如 SenPlayer 的） */
  alternative: string;
  /** 给人看的名字：「SenPlayer」 */
  alternativeName: string;
  /** 播放器现在已经在用这个 User-Agent（那「改用它」就不是办法了） */
  inUse?: boolean;
}

/** 照播放器的读法查读取：请求头（播放器带的 User-Agent）、片源码率（bit/s，0 = 不知道）、测速读多少字节 */
export interface ReadCheck {
  headers: Record<string, string>;
  bitrate: number;
  speedBytes?: number;
  /** 这个文件能「先缓存再播放」（页面给这个按钮）：结论里才提它；不给按能算 */
  cacheable?: boolean;
}

/**
 * 断了能不能从断开的字节续读：支持 Range（调用前已确认）、知道文件多长、有强 ETag（标出是哪个版本的文件；W/ 开头的是弱的）。
 * 11-20 新包文档写的就是这三样；11-28 的新文档只说「符合条件的文件」，播放器自己带 If-Range 核对版本，条件没再写明——
 * 所以缺了只说「可能接不上」
 */
export function resumeSupport(etag: string | undefined, total: number): { ok: boolean; reason: string; detail: string } {
  const tag = (etag ?? "").trim();
  const reason = !(total > 0) ? "没说文件多长" : !tag ? "没给 ETag" : /^W\//i.test(tag) ? "给的是弱 ETag" : "";
  return reason ? { ok: false, reason, detail: `服务器${reason}：断了可能接不上` } : { ok: true, reason: "", detail: "断了能从断开的地方接着读" };
}

export interface ProbeOptions {
  /** 用播放器自己的读法读一次（App 里是 MediaProbe.inspect），确认问题能复现 */
  playerRead?: () => Promise<PlayerReadResult>;
  /** 能取到时，再装成 FFmpeg（播放器）和换成别的 UA 各取一次，看是不是按 User-Agent 拦的 */
  uaCheck?: UaCheck;
  /** 能取到时，照播放器的读法查分段读取、文件末尾、网速 */
  readCheck?: ReadCheck;
  /** 每一步都带的请求头（设置的 User-Agent：所有请求都用它）；UA 对比那两步用各自的 UA */
  baseHeaders?: Record<string, string>;
}

/**
 * 测网速每条连接最多读这么多字节、读这么久（先到先停）。原来固定读 4 MB：快的线路零点几秒就读完、
 * 还在 TCP 慢启动里，高码率的片子（2026-11-20 真机：杜比视界 P7 原盘，平均 74 Mbps）测出来偏低；慢的线路有时间上限兜着
 */
const SPEED_BYTES = 16 * 1024 * 1024;
export const SPEED_MS = 3000;
/** 单条读不动时，再同时开几条连接一起读，看是不是单条被限速 */
export const PARALLEL_CONNECTIONS = 4;
/** 网速至少是码率的这么多倍才算跟得上（留点余量给抖动） */
const SPEED_MARGIN = 1.2;

/**
 * 多条连接测速各从哪读：接在单条测速那段后面错开（want、2×want…，不和它重叠，免得读到 CDN 刚缓存的）；
 * 文件不够长就在整个文件里均匀摆开；不知道文件多大照第一种
 */
export function parallelOffsets(total: number, want: number, n: number): number[] {
  if (total <= 0 || (n + 1) * want <= total) return Array.from({ length: n }, (_, k) => (k + 1) * want);
  const span = Math.max(0, total - want);
  return Array.from({ length: n }, (_, k) => Math.floor((span * (k + 1)) / (n + 1)));
}

/** 「bytes 0-1/123456」→ 123456；不知道（或者写的是 *）返回 0 */
export function totalOfContentRange(value: string | undefined): number {
  const m = /\/(\d+)\s*$/.exec(value ?? "");
  return m ? Number(m[1]) : 0;
}

/** 读到的字节、用的毫秒 → Mbps；算不出来返回 0 */
export function mbpsOf(bytes: number, ms: number): number {
  // 读到了字节、用时不到 1 毫秒（计时只到毫秒）：按 1 毫秒算，是「非常快」而不是「没测出来」
  return bytes > 0 && ms >= 0 ? (bytes * 8) / Math.max(1, ms) / 1000 : 0;
}

export function isOkStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

export function isRedirect(status: number): boolean {
  return status >= 300 && status < 400 && status !== 304;
}

export { hostOf };

/** 状态码说人话 */
export function statusText(status: number): string {
  if (status === 200 || status === 206) return `${status}，能取到`;
  if (isRedirect(status)) return `${status}，跳转`;
  if (status === 401) return "401，没认出登录信息";
  if (status === 403) return "403，拒绝";
  if (status === 404) return "404，找不到";
  if (status === 405 || status === 501) return `${status}，不支持这种请求`;
  if (status >= 500) return `${status}，服务器出错`;
  return String(status);
}

/** 错误页里的一句话：HTML 取 <title>，否则去掉标签取开头；最多 80 字 */
export function bodyHint(text: string): string {
  if (!text) return "";
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text);
  const raw = title ? title[1] : text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
  const plain = raw.replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  return plain.length > 80 ? `${plain.slice(0, 80)}…` : plain;
}

function describe(response: ProbeResponse): string {
  const parts = [statusText(response.status)];
  if (response.server) parts.push(`Server：${response.server}`);
  const hint = bodyHint(response.text);
  if (hint) parts.push(`「${hint}」`);
  return parts.join(" · ");
}

/**
 * 先 HEAD（不下载正文）；能取到或者是跳转就到此为止。HEAD 被拒（4xx / 5xx）时再用只要 2 个字节的 GET 取一次：
 * 播放器（FFmpeg）用的就是 GET，而且错误页只有 HEAD 拿不到的那句话要靠 GET 才看得到
 */
async function take(fetcher: ProbeFetch, url: string, headers: Record<string, string>): Promise<ProbeResponse> {
  const head = await fetcher({ url, method: "HEAD", headers: { ...RANGE, ...headers } });
  if (head.status < 400) return head;
  return fetcher({ url, method: "GET", headers: { ...RANGE, ...headers } });
}

/** 取一次，连不上回 null（UA 对比那两步，连不上就算没结果，不中断整个检查） */
async function takeOrNull(fetcher: ProbeFetch, url: string, headers: Record<string, string>): Promise<ProbeResponse | null> {
  try {
    return await take(fetcher, url, headers);
  } catch {
    return null;
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "连不上";
}

export interface PlayerReadResult {
  ok: boolean;
  detail: string;
}

const MAX_HOPS = 3;

/**
 * 带 Range 取一次（GET；read 给了就测速：最多读这么多正文、最多读 SPEED_MS）。被 3xx 跳走就跟着跳（最多 3 次），跟播放器一样去直链读——
 * 2026-11-18 真机：服务器对 SenPlayer 的 UA 回 302 到直链，不跟着跳的话分段读取、测速都只看到 302（测出「0.0 Mbps」的错结论）。
 * 跟着跳时只带同样的请求头（播放器的 User-Agent），不带 Emby 的登录请求头。via = 跳过的域名；连不上回 null
 */
async function ranged(fetcher: ProbeFetch, url: string, headers: Record<string, string>, range: string, read?: number): Promise<{ response: ProbeResponse; via: string[] } | null> {
  let current = url;
  const via: string[] = [];
  try {
    for (let hop = 0; ; hop++) {
      const response = await fetcher({ url: current, method: "GET", headers: { ...headers, Range: range }, ...(read ? { read, readMs: SPEED_MS } : {}) });
      if (!isRedirect(response.status) || !response.location || hop >= MAX_HOPS) return { response, via };
      current = absoluteUrl(response.location, current);
      via.push(hostOf(current) || "同一个服务器");
    }
  } catch {
    return null;
  }
}

/** 同时开 n 条连接各读 want 字节（错开位置），总字节按最慢那条的用时算总速度；有一条没读成就算没测出来（0） */
async function parallelSpeed(fetcher: ProbeFetch, url: string, headers: Record<string, string>, total: number, want: number, n: number): Promise<number> {
  const takes = await Promise.all(parallelOffsets(total, want, n).map((o) => ranged(fetcher, url, headers, `bytes=${o}-${o + want - 1}`, want)));
  if (takes.some((t) => !t || !isOkStatus(t.response.status))) return 0;
  const bytes = takes.reduce((sum, t) => sum + (t?.response.bytesRead ?? 0), 0);
  const ms = Math.max(...takes.map((t) => t?.response.ms ?? 0));
  return mbpsOf(bytes, ms);
}

/**
 * 单条被限速、几条一起够快时怎么办（结论的后两句）。11-28 新包去掉了并行读取（maxReadConnections），播放器只用一条连接：
 * 能做的只剩转码 / 限码率，或者交给几条连接一起读的播放器
 */
export const PER_CONNECTION_ADVICE = ["这个播放器只用一条连接读，读不动", "可以用服务器转码、在设置里限个码率，或者用别的播放器打开"];

/** 「经跳转到 xxx · 」前缀（只写域名） */
function viaText(via: string[]): string {
  return via.length > 0 ? `经跳转到 ${via[via.length - 1]} · ` : "";
}

/**
 * 照播放器的读法查读取：分段读取（Range）→ 文件末尾 → 网速。返回发现的问题（没问题是 null），检查的每一步写进 lines
 */
async function checkReading(fetcher: ProbeFetch, url: string, rc: ReadCheck, lines: ProbeLine[]): Promise<{ cause: ProbeCause; verdict: string[] } | null> {
  // 文件太大放不进缓存、缓存关了…页面不给「先缓存再播放」时，结论里也别叫人去点（2026-11-20：近百 GB 的原盘）
  const cacheable = rc.cacheable !== false;
  const fix = cacheable ? "可以点「先缓存再播放」（整个下到本机再放），或者用服务器转码" : "可以用服务器转码";
  const first = await ranged(fetcher, url, rc.headers, "bytes=0-1");
  const head = first?.response ?? null;
  const via = viaText(first?.via ?? []);
  let problem: { cause: ProbeCause; verdict: string[] } | null = null;
  /** 有一项没查出结果：最后不能说「都正常」 */
  let unclear = false;
  let total = 0;
  /** 没给续读要的东西时的原因（「没给 ETag」；只有分段读取支持时才查） */
  let notResumableReason = "";
  if (!head) {
    lines.push({ title: "分段读取（Range）", detail: "连不上", ok: false });
    unclear = true;
  } else if (head.status === 206) {
    total = totalOfContentRange(head.contentRange);
    lines.push({ title: "分段读取（Range）", detail: `${via}${total > 0 ? `支持 · 文件 ${formatBytes(total)}` : "支持"}`, ok: true });
    const support = resumeSupport(head.etag, total);
    notResumableReason = support.reason;
    lines.push({ title: "断了续读", detail: support.detail, ok: support.ok });
    if (total > 2) {
      const tail = await ranged(fetcher, url, rc.headers, `bytes=${total - 2}-${total - 1}`);
      const tailOk = tail?.response.status === 206;
      lines.push({ title: "读文件末尾", detail: tail ? `${viaText(tail.via)}${describe(tail.response)}` : "连不上", ok: tailOk });
      if (!tailOk) problem = { cause: "tailRefused", verdict: ["读不到文件末尾", "MKV 的索引在文件末尾，转封装要先读它，读不到就会报读写错误（Input/output error）", fix] };
    }
  } else if (head.status === 200) {
    lines.push({ title: "分段读取（Range）", detail: `${via}不支持：每次都从头给整个文件`, ok: false });
    problem = { cause: "noRange", verdict: ["服务器不支持分段读取（Range）", "续播、拖进度、读 MKV 末尾的索引都要跳着读，播放器会读不下去", fix] };
  } else {
    lines.push({ title: "分段读取（Range）", detail: `${via}${describe(head)}`, ok: false });
    unclear = true;
  }

  const want = rc.speedBytes ?? SPEED_BYTES;
  const speedTake = await ranged(fetcher, url, rc.headers, `bytes=0-${want - 1}`, want);
  const speed = speedTake?.response ?? null;
  // 只有真的取到了片子（2xx）才算网速：错误页、跳转页那几个字节算出来的是假的
  const mbps = speed && isOkStatus(speed.status) ? mbpsOf(speed.bytesRead ?? 0, speed.ms ?? 0) : 0;
  const need = rc.bitrate / 1_000_000;
  if (mbps > 0) {
    const enough = need > 0 ? mbps >= need * SPEED_MARGIN : null;
    lines.push({ title: "网速", detail: `${viaText(speedTake?.via ?? [])}约 ${mbps.toFixed(1)} Mbps${need > 0 ? ` · 片子要 ${need.toFixed(1)} Mbps` : ""}`, ok: enough });
    if (enough === false) {
      // 单条读不动：再同时开几条一起读。几条一起够快 = 单条连接被限速（CDN / 节点常见），别的播放器多半就是这样读的（2026-11-19 用户：别的播放器同样的节点能放）
      const multi = await parallelSpeed(fetcher, url, rc.headers, total, want, PARALLEL_CONNECTIONS);
      if (multi > 0) {
        const multiEnough = multi >= need * SPEED_MARGIN;
        lines.push({ title: "多条连接一起读", detail: `${PARALLEL_CONNECTIONS} 条 · 约 ${multi.toFixed(1)} Mbps`, ok: multiEnough });
        if (multiEnough && !problem) {
          problem = { cause: "perConnectionLimit", verdict: [`单条连接被限速：一条约 ${mbps.toFixed(1)} Mbps，${PARALLEL_CONNECTIONS} 条一起读约 ${multi.toFixed(1)} Mbps（片子要 ${need.toFixed(1)} Mbps）`, ...PER_CONNECTION_ADVICE] };
        }
      }
      if (!problem) {
        problem = { cause: "tooSlow", verdict: [`网速跟不上片子的码率（约 ${mbps.toFixed(1)} Mbps，片子要 ${need.toFixed(1)} Mbps）`, "会开得慢、一直卡，读得太慢时播放器会报读写错误（Input/output error）", cacheable ? "可以点「先缓存再播放」，或者在设置里限个码率让服务器转码" : "可以用服务器转码，或者在设置里限个码率"] };
      }
    }
  } else {
    lines.push({ title: "网速", detail: speed && !isOkStatus(speed.status) ? `没测出来：${describe(speed)}` : "没测出来", ok: null });
    unclear = true;
  }
  if (!problem && unclear) {
    problem = { cause: "readUnclear", verdict: ["有几项没查出结果（见上面），说不准是哪一层的问题", ...(cacheable ? ["可以试「先缓存再播放」：本机文件能放 = 在线读取的问题"] : []), "把这页截图发给开发者"] };
  }
  // 别的都正常、只是续不上：播放中途读写错误（Input/output error）多半就是连接断了接不上
  if (!problem && notResumableReason) {
    problem = {
      cause: "notResumable",
      verdict: [`取片子正常，但服务器${notResumableReason}，断了可能接不上`, "播放中途连接一断，播放器可能接不上，会报读写错误（Input/output error）；App 会从断的地方重连", "常断的话用服务器转码：一小段一小段取，断了只重取那一段"],
    };
  }
  return problem;
}

/**
 * 查一个播放地址。authHeaders 是 Emby 的登录请求头（只发给 Emby 自己的地址）；可选项见 ProbeOptions
 */
export async function probeStream(url: string, authHeaders: Record<string, string>, fetcher: ProbeFetch, options: ProbeOptions = {}): Promise<ProbeReport> {
  const { playerRead, uaCheck, readCheck } = options;
  const base = options.baseHeaders ?? {};
  const lines: ProbeLine[] = [];
  const host = hostOf(url);

  if (playerRead) {
    try {
      const r = await playerRead();
      lines.push({ title: "播放器默认的读法", detail: r.detail, ok: r.ok });
    } catch (error) {
      lines.push({ title: "播放器默认的读法", detail: errorText(error), ok: false });
    }
  }

  // 1. 照播放器的样子取（令牌只在地址里）
  let plain: ProbeResponse;
  try {
    plain = await take(fetcher, url, base);
  } catch (error) {
    lines.push({ title: `取片子（${host}）`, detail: `连不上：${errorText(error)}`, ok: false });
    return { lines, cause: "unreachable", verdict: ["连不上这个地址", "看看服务器地址、网络、代理设置"] };
  }
  lines.push({ title: `取片子（${host}）`, detail: describe(plain), ok: isOkStatus(plain.status) ? true : isRedirect(plain.status) ? null : false });

  // 2. 被跳走了：只记域名，跳过去的那一步不带 Emby 的登录请求头（只带 User-Agent）
  let after: ProbeResponse | null = null;
  const target = isRedirect(plain.status) ? plain.location : "";
  if (target) {
    const toHost = hostOf(target) || "（同一个服务器）";
    try {
      after = await take(fetcher, target, base);
      lines.push({ title: `跳转到 ${toHost}`, detail: describe(after), ok: isOkStatus(after.status) });
    } catch (error) {
      lines.push({ title: `跳转到 ${toHost}`, detail: `连不上：${errorText(error)}`, ok: false });
    }
  }

  // 3. 带上 Emby 的登录请求头再取（只发给 Emby 自己的地址）
  let withAuth: ProbeResponse | null = null;
  try {
    withAuth = await take(fetcher, url, { ...base, ...authHeaders });
    lines.push({ title: "带上登录信息再取", detail: describe(withAuth), ok: isOkStatus(withAuth.status) ? true : isRedirect(withAuth.status) ? null : false });
  } catch (error) {
    lines.push({ title: "带上登录信息再取", detail: `连不上：${errorText(error)}`, ok: false });
  }

  const plainOk = isOkStatus(plain.status) || (after !== null && isOkStatus(after.status));
  if (plainOk) {
    // 4. 能取到：再装成播放器（FFmpeg 的 UA）和换成别的 UA 各取一次（只取 Emby 自己的地址），看是不是按 User-Agent 拦的
    if (uaCheck) {
      const asPlayer = await takeOrNull(fetcher, url, { "User-Agent": FFMPEG_UA });
      lines.push({ title: "装成播放器（FFmpeg）去取", detail: asPlayer ? describe(asPlayer) : "连不上", ok: asPlayer ? isOkStatus(asPlayer.status) || (isRedirect(asPlayer.status) ? null : false) : false });
      const asAlt = await takeOrNull(fetcher, url, { "User-Agent": uaCheck.alternative });
      lines.push({ title: `用 ${uaCheck.alternativeName} 的 User-Agent 去取`, detail: asAlt ? describe(asAlt) : "连不上", ok: asAlt ? isOkStatus(asAlt.status) || (isRedirect(asAlt.status) ? null : false) : false });
      const playerRefused = asPlayer !== null && (asPlayer.status === 401 || asPlayer.status === 403);
      const altOk = asAlt !== null && (isOkStatus(asAlt.status) || isRedirect(asAlt.status));
      if (playerRefused && altOk && !uaCheck.inUse) {
        return {
          lines,
          cause: "userAgentBlocked",
          verdict: ["服务器按 User-Agent 拦了播放器", `播放器（FFmpeg）的被拒，${uaCheck.alternativeName} 的能取`, `可以改用 ${uaCheck.alternativeName} 的 User-Agent 播放`],
        };
      }
      if (playerRefused && altOk) lines.push({ title: `已经在用 ${uaCheck.alternativeName} 的 User-Agent`, detail: "服务器按 User-Agent 拦播放器，这一层已经绕过去了", ok: true });
    }
    // 5. 照播放器的读法查读取：分段读取、文件末尾、网速
    if (readCheck) {
      const problem = await checkReading(fetcher, url, readCheck, lines);
      if (problem) return { lines, ...problem };
      return {
        lines,
        cause: "readOk",
        verdict: [
          "取片子正常：分段读取、文件末尾、网速都没问题",
          "问题多半出在播放器读这个文件",
          readCheck.cacheable !== false ? "点「先缓存再播放」：本机文件能放 = 在线读取的问题；也放不了 = 这个文件和播放器的问题" : "把这页截图发给开发者",
        ],
      };
    }
    return {
      lines,
      cause: "playerOnly",
      verdict: ["这样取能取到文件", "拒的只是播放器的读法（可能按 User-Agent 之类拦的）", "可以先用服务器转码看"],
    };
  }
  if (target && after && !isOkStatus(after.status)) {
    return {
      lines,
      cause: "redirectRefused",
      verdict: [`Emby 把播放跳到了 ${hostOf(target) || "别的地址"}，那边拒绝了`, "网盘 / CDN 直链常见：要特定的 User-Agent、Referer，或者链接绑了 IP", "要在服务器那边改；先用服务器转码能看"],
    };
  }
  if (withAuth && isOkStatus(withAuth.status)) {
    return {
      lines,
      cause: "needsAuthHeader",
      verdict: ["地址里的登录信息不认，请求头里的认", "多半是服务器前面的反向代理只放行带 Emby 请求头的请求", "可以让播放器带上登录信息再放"],
    };
  }
  if (plain.status === 401 || plain.status === 403) {
    const refusedBy = plain.server ? `（Server：${plain.server}）` : "";
    return {
      lines,
      cause: "serverRefused",
      verdict: [`服务器拒绝这个账号取原文件${refusedBy}`, "看看 Emby 后台这个用户的权限：允许播放、允许下载、设备限制", "前面有反向代理的话，看看它有没有拦取原文件的请求"],
    };
  }
  return { lines, cause: "unknown", verdict: ["没查出明确原因", "把这页截图发给开发者"] };
}

/**
 * 测网速用的正文读法：读到 maxBytes 字节或者读了 maxMs 毫秒就停（先到先停），读完 / 断了也停，读到多少算多少；
 * 用时从开始读算（调用方收到响应头就调）
 */
export async function readSome(
  reader: { read(): Promise<{ done: boolean; value?: { length: number } }> },
  maxBytes: number,
  maxMs?: number,
  now: () => number = Date.now,
): Promise<{ bytes: number; ms: number }> {
  const start = now();
  let bytes = 0;
  try {
    while (bytes < maxBytes && !(maxMs !== undefined && now() - start >= maxMs)) {
      const chunk = await reader.read();
      if (chunk.done || !chunk.value) break;
      bytes += chunk.value.length;
    }
  } catch {
    /* 读着读着断了：读到的照算 */
  }
  return { bytes, ms: now() - start };
}

/**
 * App 里用的取法：Scripting 的 fetch，不跟着跳转；成功的一般不读正文（片子很大），出错的错误页读一小段；
 * 要测网速时（request.read）收到响应头后读正文（readSome），记下读到多少、用了多久
 */
export function scriptingProbeFetch(): ProbeFetch {
  return async (request) => {
    let redirectedTo = "";
    let response: Response;
    logRequest("检查", request.method, request.url, request.headers);
    try {
      response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        timeout: 15,
        allowInsecureRequest: isInsecure(request.url),
        handleRedirect: async (next: { url: string }) => {
          redirectedTo = next.url;
          return null; // 不跟着跳：跳去哪记下来，自己决定要不要去
        },
      });
    } catch (error) {
      // 取消跳转时有的运行时直接抛错（没验证过），这时按 302 算
      if (redirectedTo) return { status: 302, location: redirectedTo, server: "", text: "" };
      logFailure("检查", request.method, request.url);
      throw error;
    }
    const status = response.status;
    logResponse("检查", status, redirectedTo ? `跳到 ${hostOf(redirectedTo)}` : "");
    const location = redirectedTo || response.headers.get("location") || "";
    const server = response.headers.get("server") ?? "";
    const contentRange = response.headers.get("content-range") ?? "";
    const etag = response.headers.get("etag") ?? "";
    let text = "";
    let taken = { bytes: 0, ms: 0 };
    const type = response.headers.get("content-type") ?? "";
    if (status >= 400 && /text|json|html|xml/i.test(type)) {
      try {
        text = (await response.text()).slice(0, 4000);
      } catch {
        text = "";
      }
    } else if (request.method === "GET") {
      try {
        const reader = response.body.getReader();
        // 响应头已经到了：计时从这里开始（见 ProbeResponse.ms）
        if (request.read) taken = await readSome(reader, request.read, request.readMs);
        await reader.cancel(); // 剩下的正文不要
      } catch {
        /* 拿不到正文 / 取消不了就算了：读到多少算多少 */
      }
    }
    return { status, location, server, text, contentRange, etag, ...(request.read ? { bytesRead: taken.bytes, ms: taken.ms } : {}) };
  };
}
