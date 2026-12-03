// 一键粘贴 Emby 账号信息（2026-11-28 用户：「一键粘贴 emby 账号信息解析」）：从别人发来的一段字里认出
// 服务器地址（可以几条线路）、用户名、密码、名字、图标。常见的几种写法：
//   - 一行一项「标签：值」：服务器：https://…／用户名：…／密码：…（全角冒号、等号也行），线路可以写「主线路：…」「备用：…」「CDN：…」
//   - 地址和端口分两行：地址：emby.example.test／端口：8096
//   - 一行里写完：https://… 用户名 密码（空格、竖线、逗号分开），或者「地址 https://… 用户名 demo 密码 123」
//   - JSON：{"server": "…", "username": "…", "password": "…"}，线路可以是 lines / servers 数组
// 「密码：无 / 空 / 没有」当成没密码；图片地址（.png / .jpg…）或者标着「图标 / logo」的当图标，不当线路。
// 认出来的只是填进表单，登录前用户还能改。纯逻辑，离线自测见 _selftest/emby-core.test.ts。

import { cleanLines, type ServerLine } from "./account";
import { serverCandidates } from "./server";

export interface ParsedAccount {
  /** 服务器的名字（写了才有） */
  name: string;
  /** 线路（至少一条） */
  lines: ServerLine[];
  username: string;
  password: string;
  /** 写了密码这一项（哪怕写的是「无」）：表单里才去改密码框 */
  hasPassword: boolean;
  /** 图标地址（写了才有） */
  icon: string;
}

const USER_LABEL = /^(?:用户名?|用户名称|账号|帐号|账户|帐户|登录名|登陆名|user(?:name)?|login|account)$/i;
const PASS_LABEL = /^(?:密码|口令|登录密码|登陆密码|pass(?:word)?|pwd|pw)$/i;
const NAME_LABEL = /^(?:名称|名字|服务器名(?:称|字)?|服名|站名|emby\s*名(?:称|字)?|name|title|标题)$/i;
const ICON_LABEL = /^(?:图标|icon|logo|头像)$/i;
const PORT_LABEL = /^(?:端口|端口号|port)$/i;
/** 写着地址的标签（当线路）；其中这些通用的不拿来当线路名 */
const LINE_LABEL = /(?:地址|服务器|域名|网址|链接|线路|主线|备用|直连|cdn|url|server|host|address|line|节点|入口)/i;
const GENERIC_LINE_LABEL = /^(?:emby\s*)?(?:服务器地址|服务器|地址|域名|网址|链接|url|server|host|address|入口)$/i;
/** 「密码：无」这类：没密码 */
const EMPTY_PASSWORD = /^(?:无|空|没有|不需要|不用|none|null|empty|nil|n\/a|-|—|（无）|\(无\)|（空）|\(空\))$/i;
const URL_IN_TEXT = /https?:\/\/[^\s"'<>，。；、|]+/gi;
/** 不带协议的地址：域名或 IP，可以带端口和路径 */
const BARE_HOST = /^(?:\[[0-9a-f:.]+\]|(?:[a-z0-9-]+\.)+[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?(?:\/\S*)?$/i;
const IMAGE_URL = /\.(?:png|jpe?g|webp|gif|ico|svg)(?:[?#]\S*)?$/i;
/** 像个域名或 IP（「emby.example.test:8096,demo,pw」里冒号前面那段不是标签） */
const HOST_LIKE = /^(?:(?:[a-z0-9-]+\.)+[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})$/i;

/** 全角冒号、等号、竖线、空格换成半角，去掉零宽字符，换行统一 */
function normalize(text: string): string {
  return text
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/：/g, ":")
    .replace(/＝/g, "=")
    .replace(/｜/g, "|")
    .replace(/　/g, " ")
    .replace(/\r\n?/g, "\n");
}

/** 地址末尾粘着的标点去掉 */
function trimUrl(url: string): string {
  return url.trim().replace(/[)\]）】」』>,.;!?'"]+$/u, "");
}

/** 一段值里的地址：带协议的全拿；整段是个不带协议的域名 / IP 也算 */
function urlsIn(value: string): string[] {
  const found = (value.match(URL_IN_TEXT) ?? []).map(trimUrl);
  if (found.length > 0) return found;
  const v = trimUrl(value);
  return BARE_HOST.test(v) ? [v] : [];
}

/** 一行里用空格、逗号、竖线分开的几段中，不带协议的域名 / IP（「emby.example.test:8096,备用」） */
function hostsIn(line: string): string[] {
  return line
    .split(/[\s|,;，；]+/)
    .map(trimUrl)
    .filter((t) => BARE_HOST.test(t));
}

/** 能当服务器地址用（serverCandidates 认得）、不是图片 */
function isServerUrl(url: string): boolean {
  return !IMAGE_URL.test(url) && serverCandidates(url).length > 0;
}

/** 标签去掉两头的括号、末尾括号里的备注（「主线路（推荐）」→「主线路」） */
function cleanLabel(label: string): string {
  return label
    .trim()
    .replace(/[（(][^）)]*[）)]$/, "")
    .replace(/^[\s【\[(（「『<]+|[\s】\])）」』>]+$/g, "")
    .trim();
}

/** 去掉两头的引号、括号 */
function unquote(value: string): string {
  return value.trim().replace(/^[「『“"'【\[]+|[」』”"'】\]]+$/g, "");
}

/** 值里只取第一段（「用户名：demo（区分大小写）」→ demo） */
function firstToken(value: string): string {
  return unquote(value).split(/\s+/)[0]?.replace(/[（(].*$/, "") ?? "";
}

function passwordOf(value: string): string {
  const v = unquote(value);
  if (!v || EMPTY_PASSWORD.test(v)) return "";
  return v.split(/\s+/)[0] ?? "";
}

/** JSON 写法 */
function fromJson(text: string): ParsedAccount | null {
  const t = text.trim();
  if (!t.startsWith("{")) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(t);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const str = (...keys: string[]) => {
    for (const k of keys) {
      const v = o[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };
  const lines: ServerLine[] = [];
  const main = str("server", "url", "host", "address", "serverUrl", "server_url", "地址", "服务器");
  if (main) lines.push({ name: "", url: main });
  for (const key of ["lines", "servers", "urls", "线路"]) {
    const arr = o[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (typeof item === "string") lines.push({ name: "", url: item });
      else if (item && typeof item === "object") {
        const it = item as Record<string, unknown>;
        const url = typeof it.url === "string" ? it.url : typeof it.server === "string" ? it.server : "";
        if (url) lines.push({ name: typeof it.name === "string" ? it.name : "", url });
      }
    }
  }
  const passKeys = ["password", "pass", "pwd", "密码"];
  return finish({
    name: str("name", "serverName", "server_name", "title", "名称"),
    lines,
    username: str("username", "user", "userName", "account", "用户名", "账号"),
    password: passwordOf(str(...passKeys)),
    hasPassword: passKeys.some((k) => k in o),
    icon: str("icon", "logo", "图标"),
  });
}

/** 收尾：线路只留能用的、去重；端口单独写了的补到第一条；图标只认 http(s)；一条线路都没有是 null */
function finish(p: ParsedAccount, port = ""): ParsedAccount | null {
  let lines = cleanLines(p.lines.map((l) => ({ name: l.name, url: trimUrl(l.url) })).filter((l) => isServerUrl(l.url)));
  if (port && lines.length > 0) {
    const m = /^([a-z]+:\/\/)?([^/]+)(.*)$/i.exec(lines[0].url);
    if (m && !/:\d+$/.test(m[2])) lines = [{ ...lines[0], url: `${m[1] ?? ""}${m[2]}:${port}${m[3]}` }, ...lines.slice(1)];
  }
  if (lines.length === 0) return null;
  const icon = /^https?:\/\//i.test(p.icon) ? trimUrl(p.icon) : "";
  return { name: unquote(p.name), lines, username: p.username.trim(), password: p.password, hasPassword: p.hasPassword, icon };
}

/** 从一段字里认出 Emby 账号；认不出地址是 null */
export function parseAccountText(input: string): ParsedAccount | null {
  const text = normalize(input ?? "");
  if (!text.trim()) return null;
  const json = fromJson(text);
  if (json) return json;

  let name = "";
  let username = "";
  let password = "";
  let hasPassword = false;
  let icon = "";
  let port = "";
  const lines: ServerLine[] = [];
  /** 不是「标签：值」的那些行（一行里写完的写法要用） */
  const loose: string[] = [];
  const addUrls = (urls: string[], lineName: string) => {
    for (const url of urls) {
      if (IMAGE_URL.test(url)) icon = icon || url;
      else lines.push({ name: urls.length > 1 ? "" : lineName, url });
    }
  };

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    // 整行就是个不带协议的地址（emby.example.test:8096）
    if (BARE_HOST.test(line)) {
      addUrls([line], "");
      continue;
    }
    // 「标签：值」：冒号后面紧跟 // 的是地址里的（https://），标签像个域名 / IP 的是「地址:端口」，都不算
    const kv = /^([^:=\n]{1,24}?)\s*[:=]\s*(.*)$/.exec(line);
    if (kv && !kv[2].startsWith("//") && !HOST_LIKE.test(kv[1].trim())) {
      const label = cleanLabel(kv[1]);
      const value = kv[2];
      if (ICON_LABEL.test(label)) icon = urlsIn(value)[0] ?? icon;
      else if (USER_LABEL.test(label)) username = username || firstToken(value);
      else if (PASS_LABEL.test(label)) {
        hasPassword = true;
        password = passwordOf(value);
      } else if (NAME_LABEL.test(label)) name = name || unquote(value);
      else if (PORT_LABEL.test(label)) port = /\d{1,5}/.exec(value)?.[0] ?? port;
      else {
        const urls = urlsIn(value);
        addUrls(urls, GENERIC_LINE_LABEL.test(label) ? "" : label);
        if (urls.length === 0 && !LINE_LABEL.test(label)) loose.push(line);
      }
      continue;
    }
    // 单独一行的【标题】：当名字
    const title = /^[【「『\[]\s*([^】」』\]]{1,30}?)\s*[】」』\]]$/.exec(line);
    if (title) {
      name = name || title[1].trim();
      continue;
    }
    const urls = urlsIn(line);
    addUrls(urls.length > 0 ? urls : hostsIn(line), "");
    loose.push(line);
  }

  // 没有冒号的写法：「地址 https://… 用户名 demo 密码 123」
  const all = loose.join(" ");
  if (!username) {
    const m = /(?:用户名|账号|帐号|user(?:name)?)\s*[:=]?\s*(\S+)/i.exec(all);
    if (m && !/^https?:/i.test(m[1]) && !PASS_LABEL.test(m[1])) username = m[1];
  }
  if (!hasPassword) {
    const m = /(?:密码|pass(?:word)?|pwd)\s*[:=]?\s*(\S*)/i.exec(all);
    if (m) {
      hasPassword = true;
      password = passwordOf(m[1]);
    }
  }
  // 一行里只有地址、用户名、密码（空格、竖线、逗号、分号分开）
  if (!username && !hasPassword && loose.length === 1) {
    const tokens = loose[0].split(/[\s|,;，；]+/).filter(Boolean);
    const at = tokens.findIndex((t) => urlsIn(t).some(isServerUrl));
    if (at >= 0 && tokens.length > at + 1) {
      if (lines.length === 0) addUrls(urlsIn(tokens[at]), "");
      username = tokens[at + 1];
      if (tokens.length > at + 2) {
        hasPassword = true;
        password = passwordOf(tokens[at + 2]);
      }
    }
  }
  return finish({ name, lines, username, password, hasPassword, icon }, port);
}
