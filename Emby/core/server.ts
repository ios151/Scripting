// 服务器地址：用户填的各种写法收成统一的「服务器根地址」，以及拼接口地址、补令牌、给地址打码。
// 纯字符串处理，不碰宿主对象；离线自测见 _selftest/emby-core.test.ts。
//
// Emby 的接口挂在根地址下的 /emby 里（官方 wiki 与 Web 客户端都这么拼）；服务器返回的 DirectStreamUrl / TranscodingUrl
// 是相对 /emby 的路径（如 /videos/1/stream.mkv?…），拼的时候要接在 /emby 后面。

export type QueryValue = string | number | boolean | null | undefined;

/** 局域网 / 本机地址：没写协议时先试 http（Emby 局域网默认 8096 明文） */
function looksLocal(hostPort: string): boolean {
  const host = hostPort.replace(/:\d+$/, "").toLowerCase();
  if (/:8096$/.test(hostPort)) return true;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".lan")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true; // IPv4
  return host.startsWith("[") && host.endsWith("]"); // IPv6 字面量
}

/**
 * 用户填的地址 → 要依次试的服务器根地址（不带结尾的 /emby，也不带结尾斜杠）。
 * 认得：带不带协议、结尾的斜杠、粘过来的网页地址（…/web/index.html）、结尾的 /emby。
 * 没写协议：局域网地址先 http 后 https，其它先 https 后 http。填得不对返回空数组。
 */
export function serverCandidates(input: string): string[] {
  let text = (input ?? "").trim();
  if (!text || /\s/.test(text)) return [];
  let scheme = "";
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text);
  if (m) {
    scheme = m[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") return [];
    text = text.slice(m[0].length);
  }
  text = text.replace(/[?#].*$/, ""); // 查询串、锚点不要
  text = text.replace(/\/+$/, "");
  text = text.replace(/\/web(\/index\.html)?$/i, "");
  text = text.replace(/\/+$/, "");
  text = text.replace(/\/emby$/i, "");
  text = text.replace(/\/+$/, "");
  const slash = text.indexOf("/");
  const hostPort = slash < 0 ? text : text.slice(0, slash);
  if (!hostPort || hostPort.includes("@")) return []; // 不收地址里带账号密码的写法
  if (!/^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d{1,5})?$/i.test(hostPort)) return [];
  if (scheme) return [`${scheme}://${text}`];
  return looksLocal(hostPort) ? [`http://${text}`, `https://${text}`] : [`https://${text}`, `http://${text}`];
}

/** 服务器根地址 → 接口根（加 /emby） */
export function apiBaseOf(server: string): string {
  return `${server.replace(/\/+$/, "")}/emby`;
}

export function isInsecure(url: string): boolean {
  return /^http:\/\//i.test(url);
}

/** 拼查询串：null / undefined / 空串跳过；值都做 URL 编码 */
export function queryString(query: Record<string, QueryValue> | undefined): string {
  if (!query) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === null || value === undefined || value === "") continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.join("&");
}

/** 在已有地址后面追加查询参数（原来有 ? 就用 &） */
export function appendQuery(url: string, query: Record<string, QueryValue>): string {
  const qs = queryString(query);
  if (!qs) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${qs}`;
}

/** 接口地址：apiBase + path（path 以 / 开头）+ 查询串 */
export function buildUrl(apiBase: string, path: string, query?: Record<string, QueryValue>): string {
  const p = path.startsWith("/") ? path : `/${path}`;
  return appendQuery(`${apiBase}${p}`, query ?? {});
}

/**
 * 服务器给的地址（DirectStreamUrl / TranscodingUrl / 字幕的 DeliveryUrl）→ 完整地址。
 * 已经是 http(s) 的原样；/emby/ 开头的接在根地址后面；其它相对路径接在 /emby 后面。
 */
export function absolutize(server: string, url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const root = server.replace(/\/+$/, "");
  const path = url.startsWith("/") ? url : `/${url}`;
  if (/^\/emby\//i.test(path)) return `${root}${path}`;
  return `${apiBaseOf(root)}${path}`;
}

/** 地址里已经有 api_key（不分大小写）就不动，没有就补上 */
export function withApiKey(url: string, token: string): string {
  if (!token) return url;
  if (/[?&]api_key=/i.test(url)) return url;
  return appendQuery(url, { api_key: token });
}

/** 给人看 / 写日志的地址：把令牌打码 */
export function redactUrl(url: string): string {
  return url.replace(/([?&](?:api_key|X-Emby-Token|ApiKey)=)[^&#]*/gi, "$1***");
}

/** 地址里查询参数的值（不分大小写；取第一个）；没有返回空串 */
export function queryParam(url: string, name: string): string {
  const q = url.indexOf("?");
  if (q < 0) return "";
  const target = name.toLowerCase();
  for (const part of url.slice(q + 1).split("#")[0].split("&")) {
    const eq = part.indexOf("=");
    const key = eq < 0 ? part : part.slice(0, eq);
    if (safeDecode(key).toLowerCase() === target) return eq < 0 ? "" : safeDecode(part.slice(eq + 1));
  }
  return "";
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return text;
  }
}

/** 只留域名（地址里的路径可能带文件名、查询串可能带令牌，都不给人看） */
export function hostOf(url: string): string {
  const m = /^[a-z]+:\/\/([^/?#]+)/i.exec(url);
  return m ? m[1].replace(/^[^@]*@/, "") : "";
}

/** 跳转地址可能是相对的：按当前地址补全 */
export function absoluteUrl(location: string, base: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(location)) return location;
  if (location.startsWith("//")) return `${/^([a-z][a-z0-9+.-]*:)/i.exec(base)?.[1] ?? "https:"}${location}`;
  const origin = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)/i.exec(base)?.[1] ?? "";
  if (location.startsWith("/")) return `${origin}${location}`;
  return `${base.replace(/[?#].*$/, "").replace(/[^/]*$/, "")}${location}`;
}

/** 给人看的错误文字里如果夹着地址（系统 / 播放器的错误有时带请求地址），只留域名，不露路径和令牌 */
export function scrubUrls(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>，。）)]+/gi, (url) => hostOf(url) || "（地址）");
}
