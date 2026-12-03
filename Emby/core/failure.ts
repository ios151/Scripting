// 本机没打开片源时卡片上怎么说（2026-11-19 用户看到「原生解码没打开：Cancelled.」问「到底是啥原因」，要求改得好一点）：
//   每次没打开写一行：哪条路、读的是直链还是服务器地址、等了多久、播放器的原话翻成大白话（原话留在括号里，截图给开发者看）；
//   再给一句「多半是……」；读不动、断了、超时、被取消这类网络上的问题，给「再试一次」。
// 播放器的原话是 Scripting 给的英文（闭源、没有错误码表），这里只按常见写法认，认不出的照原话写。
// 2026-11-20 新包：播放中途出错时 error 事件多带一个 readError（出错阶段、FFmpeg 错误码、HTTP 状态、读到第几个字节、脱敏的 FFmpeg 那行日志），
// 认错误时把 HTTP 状态和那行日志也算进去（光一句「Input/output error」分不清是被拒还是断了），卡片上多写一行读取细节。
// 纯逻辑，离线自测见 _selftest/emby-session.test.ts。

import { formatBytes } from "./mediainfo";
import { scrubUrls } from "./server";

/** 读的是哪个地址：直链（服务器 302 出去的网盘 / CDN 地址）、服务器地址、本机缓存 */
export type OpenVia = "direct" | "server" | "cache";

/** 一次没打开 */
export interface OpenFailure {
  /** 哪条路：「原生解码」「转封装 · 7.1.4」 */
  label: string;
  via: OpenVia;
  /** 等了多少毫秒才失败 */
  waitedMs: number;
  /** 播放器的原话（地址打过码） */
  message: string;
}

export type OpenErrorKind = "gaveUp" | "cancelled" | "cutOff" | "timedOut" | "denied" | "notFound" | "unsupported" | "broken" | "truncated" | "unknown";

/** 等了这么久才被取消的，算播放器等不下去、自己放弃（多半是读不动）；比这快的只说「取消了」 */
export const GAVE_UP_MS = 8_000;

/** 服务器（或它前面那一层）拒绝了播放器取文件 */
export function isAccessDenied(message: string): boolean {
  return /\b40[13]\b|forbidden|unauthorized|access denied/i.test(message);
}

/**
 * 网络抖一下的错（读到一半断了、超时）：同一条路再试一次再算失败。「end of file」不算：文件本身截断也报它，重开只会多等一倍。
 * 「Stream ends prematurely」是 FFmpeg 的回应在声明的长度之前就结束了（连接被提前断开），也算
 */
export function isTransientOpenError(message: string): boolean {
  return /input\/output error|timed? ?out|connection (?:was )?(?:reset|lost|closed)|network connection was lost|broken pipe|ends prematurely/i.test(message);
}

/**
 * 转封装撑不住：分片超出它的内存 / 工作额度（播放中的原话「Remux fragment input exceeds its memory/work budget.」，
 * 打开时的错误码 remuxFragmentInputLimit；文档没写）。高码率片子常见，换原生能放
 */
export function isRemuxBudgetError(message: string): boolean {
  return /fragment input exceeds|remuxFragmentInputLimit/i.test(message);
}

/**
 * 播放器读取出错的细节（新包快照 / error 事件里的 readError，dts 11-20 10:09 起有；这里都写成可选，旧包没有）：
 * stage 出错阶段、ffmpegCode FFmpeg 错误码、httpStatus HTTP 状态、byteOffset 读到第几个字节、line 脱敏的 FFmpeg 日志
 */
export interface ReadErrorInfo {
  stage?: string;
  ffmpegCode?: number;
  httpStatus?: number;
  byteOffset?: number;
  line?: string;
}

/** 认错误用的整段话：播放器的原话 + HTTP 状态 + FFmpeg 那行日志 */
export function errorSignature(message: string, readError?: ReadErrorInfo | null): string {
  return [message, typeof readError?.httpStatus === "number" ? `HTTP ${readError.httpStatus}` : "", readError?.line ?? ""].filter(Boolean).join(" ");
}

/** FFmpeg 那行日志在卡片上最多写多少字 */
const READ_LINE_MAX = 120;

/** 读取细节一行（截图给开发者看）：「read · FFmpeg -5 · HTTP 206 · 读到 512 MB · Stream ends prematurely …」；什么都没有是空串 */
export function readErrorDetail(readError?: ReadErrorInfo | null): string {
  if (!readError) return "";
  const line = readError.line ? scrubUrls(readError.line.replace(/\s+/g, " ").trim()) : "";
  const offset = readError.byteOffset;
  return [
    readError.stage?.trim() ?? "",
    typeof readError.ffmpegCode === "number" ? `FFmpeg ${readError.ffmpegCode}` : "",
    typeof readError.httpStatus === "number" ? `HTTP ${readError.httpStatus}` : "",
    typeof offset === "number" && offset >= 0 ? `读到 ${formatBytes(offset) || `${offset} 字节`}` : "",
    line.length > READ_LINE_MAX ? `${line.slice(0, READ_LINE_MAX)}…` : line,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function classifyOpenError(message: string, waitedMs: number): OpenErrorKind {
  const m = message.toLowerCase();
  if (isAccessDenied(m)) return "denied";
  if (/\b404\b|not found|no such file/.test(m)) return "notFound";
  if (/cancel/.test(m)) return waitedMs >= GAVE_UP_MS ? "gaveUp" : "cancelled";
  if (/timed? ?out/.test(m)) return "timedOut";
  if (isTransientOpenError(m)) return "cutOff";
  if (/end of file|\beof\b|truncat/.test(m)) return "truncated";
  if (/invalid data/.test(m)) return "broken";
  if (/unsupported|not supported|no decoder|cannot decode|could not find codec|unknown codec/.test(m)) return "unsupported";
  return "unknown";
}

const PLAIN: Record<OpenErrorKind, string> = {
  gaveUp: "播放器等不下去，自己放弃了",
  cancelled: "播放器自己取消了",
  cutOff: "读到一半断了",
  timedOut: "一直没有回应",
  denied: "被服务器拒绝了",
  notFound: "服务器上找不到这个文件",
  unsupported: "播放器不支持这个文件的格式",
  broken: "播放器认不出这个文件的数据",
  truncated: "文件读到头了，可能不完整",
  unknown: "",
};

const VIA: Record<OpenVia, string> = { direct: "直链", server: "服务器地址", cache: "本机缓存" };

/** 一次没打开给人看：「原生解码（直链）：等了 30 秒，播放器等不下去，自己放弃了（Cancelled.）」 */
export function failureLine(f: OpenFailure): string {
  const plain = PLAIN[classifyOpenError(f.message, f.waitedMs)];
  const waited = f.waitedMs >= 1000 ? `等了 ${Math.round(f.waitedMs / 1000)} 秒，` : "";
  return `${f.label}（${VIA[f.via]}）：${waited}${plain ? `${plain}（${f.message}）` : f.message}`;
}

/** 播放中途读断了、没回应时悄悄重连的门槛：离上次重连的地方至少又放了（或跳开了）这么多秒，才再重连 */
export const RECONNECT_PROGRESS_SECONDS = 30;

/**
 * 播放中途出错要不要悄悄从断的地方重连（2026-11-19 用户：「基本都这样」——播到一半 Input/output error）：
 * 只认网络上的问题（读断了、超时、连接被断开）；被拒、找不到这些先认出来的不算（signature 里带着 HTTP 状态，见 errorSignature）；
 * 同一处反复断（离上次重连不到 30 秒）就不再试，免得一直转圈。
 * 2026-11-20 新包：符合条件的片源（支持 Range、知道文件长度、有强 ETag）播放器自己会从断开的字节续读（每次断最多两次），
 * 它也续不上才报到这里；不符合条件的片源还是全靠这里
 */
export function mayReconnect(signature: string, position: number, lastReconnectAt: number | null): boolean {
  const kind = classifyOpenError(signature, 0);
  if (kind !== "cutOff" && kind !== "timedOut") return false;
  return lastReconnectAt === null || Math.abs(position - lastReconnectAt) >= RECONNECT_PROGRESS_SECONDS;
}

/**
 * 播放中途出错卡片上的话：认得的翻成大白话（原话留在括号里，截图给开发者看），认不出的照原话；
 * 播放器给了读取细节（readError）的，换一行写「读取细节：…」
 */
export function midPlayErrorText(message: string, readError?: ReadErrorInfo | null): string {
  const detail = readErrorDetail(readError);
  const tail = detail ? `\n读取细节：${detail}` : "";
  if (!message) return `播放出错了${tail}`;
  const signature = errorSignature(message, readError);
  const kind = classifyOpenError(signature, 0);
  const plain =
    kind === "cutOff"
      ? /ends prematurely/i.test(signature)
        ? "播放中途连接被提前断开了"
        : "播放中途读不到数据了：连接断了，或者网速跟不上"
      : kind === "timedOut"
        ? "播放中途读片子一直没有回应"
        : PLAIN[kind];
  return `${plain ? `${plain}（${message}）` : message}${tail}`;
}

/** 卡片上最多写几行：超过的前面照写，最后一行写「还有 N 次也没打开」 */
export function failureLines(failures: readonly OpenFailure[], max: number): string[] {
  if (failures.length <= max) return failures.map(failureLine);
  const shown = Math.max(0, max - 1);
  return [...failures.slice(0, shown).map(failureLine), `还有 ${failures.length - shown} 次也没打开`];
}

const NETWORK: OpenErrorKind[] = ["gaveUp", "timedOut", "cutOff"];

/** 几次没打开合起来，多半是什么原因（一句话）；说不准是空串 */
export function likelyCause(failures: readonly OpenFailure[]): string {
  const kinds = new Set(failures.map((f) => classifyOpenError(f.message, f.waitedMs)));
  if (kinds.size === 0) return "";
  const only = (...allowed: OpenErrorKind[]) => [...kinds].every((k) => allowed.includes(k));
  if (only(...NETWORK, "cancelled") && [...kinds].some((k) => NETWORK.includes(k))) return "多半是网络读不动：文件大、码率高，读得跟不上，或者连接一直被断开";
  if (only("cancelled")) return "播放器没说为什么取消，点「检查一下」看看是不是网络的问题";
  if (only("unsupported", "broken")) return "多半是这台设备的播放器放不了这个文件";
  if (only("truncated")) return "多半是这个文件本身不完整";
  if (only("notFound")) return "服务器上找不到这个文件，可能被移走或删掉了";
  return "";
}

/** 值不值得「再试一次」：有网络上的问题（读不动、断了、超时、被取消）或者说不准的 */
export function retryable(failures: readonly OpenFailure[]): boolean {
  return failures.some((f) => ["gaveUp", "cancelled", "cutOff", "timedOut", "unknown"].includes(classifyOpenError(f.message, f.waitedMs)));
}
