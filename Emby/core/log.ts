// 调试日志：请求、交给播放器的地址、实际输出打到控制台，前缀「[Emby]」好过滤。
// 只写方法、域名和请求头的名字——路径、查询串（api_key、签名）和请求头的值（令牌）都不写。
// 自测里换成不出声的（setLogSink），免得刷屏。

import { hostOf } from "./server";

const PREFIX = "[Emby]";

let sink: (line: string) => void = (line) => console.log(line);

/** 换掉写日志的地方（自测里传个空函数） */
export function setLogSink(next: (line: string) => void): void {
  sink = next;
}

export function logLine(text: string): void {
  try {
    sink(`${PREFIX} ${text}`);
  } catch {
    /* 写不了日志不影响播放 */
  }
}

/** 发出去的请求：「[Emby] 请求 GET emby.example.test · 请求头 User-Agent, X-Emby-Token」 */
export function logRequest(label: string, method: string, url: string, headers?: Record<string, string> | null): void {
  const names = Object.keys(headers ?? {});
  logLine(`${label} ${method} ${hostOf(url) || "本机文件或媒体地址"} · 请求头 ${names.join(", ") || "（无）"}`);
}

export function logResponse(label: string, status: number, detail = ""): void {
  logLine(`${label} 返回 ${status}${detail ? ` ${detail}` : ""}`);
}

/** 失败只写哪个请求失败了（原因里可能夹着地址，不写） */
export function logFailure(label: string, method: string, url: string): void {
  logLine(`${label} ${method} ${hostOf(url) || "媒体地址"} 失败`);
}
