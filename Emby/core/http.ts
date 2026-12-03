// 网络层：把「发一个请求」抽成 Transport，App 里用 Scripting 的 fetch，自测里换成 Node 的 fetch 连本机假服务器。
// 出错统一成 EmbyError（带种类 + 中文说明），界面直接拿 message 显示。

import { logFailure, logRequest, logResponse } from "./log";
import { isInsecure } from "./server";

export interface HttpRequest {
  method: "GET" | "POST" | "DELETE";
  url: string;
  headers: Record<string, string>;
  body?: string;
  /** 秒 */
  timeout: number;
}

export interface HttpResponse {
  status: number;
  text: string;
}

export type Transport = (request: HttpRequest) => Promise<HttpResponse>;

export type EmbyErrorKind = "network" | "timeout" | "certificate" | "auth" | "forbidden" | "notFound" | "server" | "badResponse" | "badInput";

export class EmbyError extends Error {
  constructor(
    readonly kind: EmbyErrorKind,
    message: string,
    readonly status: number = 0,
  ) {
    super(message);
    this.name = "EmbyError";
  }
}

/** HTTP 状态码 → 错误（说人话） */
export function errorFromStatus(status: number): EmbyError {
  if (status === 401) return new EmbyError("auth", "登录已失效，请重新登录", status);
  if (status === 403) return new EmbyError("forbidden", "服务器不允许这个操作", status);
  if (status === 404) return new EmbyError("notFound", "服务器上找不到这个内容", status);
  if (status >= 500) return new EmbyError("server", `服务器出错了（${status}）`, status);
  return new EmbyError("server", `服务器返回 ${status}`, status);
}

/** 请求本身失败（连不上、超时、证书不受信任）→ 错误 */
export function errorFromThrown(error: unknown): EmbyError {
  if (error instanceof EmbyError) return error;
  const name = typeof error === "object" && error !== null ? String((error as { name?: unknown }).name ?? "") : "";
  const message = describe(error);
  if (name === "TimeoutError" || /timed? ?out|超时/i.test(message)) return new EmbyError("timeout", "连接超时");
  if (/certificate|ssl|tls|trust|证书/i.test(message)) return new EmbyError("certificate", "服务器的证书不受信任");
  return new EmbyError("network", message ? `连不上服务器：${message}` : "连不上服务器");
}

export function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) return String((error as { message: unknown }).message);
  return error == null ? "" : String(error);
}

/** 发请求并把 2xx 的 JSON 解出来；空响应体回 undefined。非 2xx、解不开都抛 EmbyError */
export async function requestJson<T>(transport: Transport, request: HttpRequest): Promise<T> {
  let response: HttpResponse;
  try {
    response = await transport(request);
  } catch (error) {
    throw errorFromThrown(error);
  }
  if (response.status < 200 || response.status >= 300) throw errorFromStatus(response.status);
  const text = response.text.trim();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new EmbyError("badResponse", "服务器返回的内容看不懂（不是 Emby 接口？）", response.status);
  }
}

/** 发请求取文本（字幕用）；非 2xx 抛错 */
export async function requestText(transport: Transport, request: HttpRequest): Promise<string> {
  let response: HttpResponse;
  try {
    response = await transport(request);
  } catch (error) {
    throw errorFromThrown(error);
  }
  if (response.status < 200 || response.status >= 300) throw errorFromStatus(response.status);
  return response.text;
}

/** App 里用的 Transport：Scripting 的 fetch。明文 http 要显式允许（文档：默认会拦）。每个请求打一行日志（见 log.ts：只写域名和请求头的名字） */
export function scriptingTransport(): Transport {
  return async (request) => {
    logRequest("请求", request.method, request.url, request.headers);
    try {
      const response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        timeout: request.timeout,
        allowInsecureRequest: isInsecure(request.url),
      });
      const text = await response.text();
      logResponse("请求", response.status);
      return { status: response.status, text };
    } catch (error) {
      logFailure("请求", request.method, request.url);
      throw error;
    }
  };
}
