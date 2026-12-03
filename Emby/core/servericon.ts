// 媒体库账号的图标从哪里找（2026-11-28 用户：「媒体库的话 emby 服的图标能加载吧」）。纯逻辑，离线自测见 _selftest/emby-core.test.ts。
// 2026-11-28 实测 Emby 官方网页端（app.emby.media，网页端 26.0.49）：
//   index.html 的 apple-touch-icon 指向 images/icon-72x72.png … icon-512x512.png（没写 sizes 的那个是 192），
//   msapplication-TileImage 是 images/icon-144x144.png，manifest.json 的 icons 是同一套（文件开头带 BOM）；
//   老版本（开源的 dashboard-ui）用的 touchicon.png / touchicon144.png 在新版本上 404（回的是网页）。
// 所以不写死路径：先读服务器网页端的 index.html（和它指的 manifest.json）找图标，再试几个常见的位置；
// 改过网页端的服务器（换了图标）拿到的就是它自己的。取图、存本机在 pages/serverIcon.tsx。

import { absoluteUrl, hostOf } from "./server";

/** 网页里找到的一个图标 */
export interface IconRef {
  url: string;
  /** 声明的边长（像素）；没写按种类估 */
  size: number;
  /** touch：apple-touch-icon；manifest：manifest.json 里的；tile：msapplication-TileImage；icon：favicon 这类 */
  kind: "touch" | "manifest" | "tile" | "icon";
}

/** 卡片上最大 46pt（3 倍屏约 138 像素）：这么大就够了，不挑更大的 */
export const ICON_ENOUGH = 120;

const KIND_ORDER: Record<IconRef["kind"], number> = { touch: 0, manifest: 1, tile: 2, icon: 3 };
/** 没写尺寸时按种类估：apple-touch-icon 按 Apple 的默认 180，磁贴 144，manifest 的说不准，favicon 很小 */
const DEFAULT_SIZE: Record<IconRef["kind"], number> = { touch: 180, tile: 144, manifest: 96, icon: 32 };

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

/** 一个标签的属性（名字小写；同名的取第一个） */
function attrsOf(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (let m = re.exec(tag); m; m = re.exec(tag)) {
    const name = m[1].toLowerCase();
    if (!(name in out)) out[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "").trim();
  }
  return out;
}

/** sizes：「192x192」「72x72 144x144」取最大的；「any」、没写是 0 */
function sizeOf(sizes: string | undefined): number {
  let max = 0;
  const re = /(\d+)\s*[x×]\s*(\d+)/gi;
  for (let m = re.exec(sizes ?? ""); m; m = re.exec(sizes ?? "")) max = Math.max(max, Number(m[1]), Number(m[2]));
  return max;
}

/** SVG 解不了（UIImage 只认位图） */
function isSvg(url: string, type: string | undefined): boolean {
  return /svg/i.test(type ?? "") || /\.svgz?(?:[?#]|$)/i.test(url);
}

/** 补全成 http(s) 地址；data:、javascript: 这类不要（返回空串） */
function resolve(href: string, base: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^https?:/i.test(href)) return "";
  const url = absoluteUrl(href.replace(/^\.\//, ""), base);
  return /^https?:\/\//i.test(url) ? url : "";
}

/**
 * 网页里的图标：<link rel="apple-touch-icon / icon / shortcut icon">、<meta name="msapplication-TileImage">，
 * 还有 <link rel="manifest"> 指的 manifest.json。相对地址按 <base href> 或网页自己的地址补全。
 * 启动图（apple-touch-startup-image）、单色的 mask-icon、SVG 不要
 */
export function iconsFromHtml(html: string, pageUrl: string): { icons: IconRef[]; manifest: string | null } {
  const head = html.slice(0, 200_000);
  const baseHref = /<base\b[^>]*>/i.exec(head);
  const base = (baseHref && resolve(attrsOf(baseHref[0]).href ?? "", pageUrl)) || pageUrl;
  const icons: IconRef[] = [];
  let manifest: string | null = null;
  const push = (href: string, kind: IconRef["kind"], size: number, type: string | undefined) => {
    if (!href || isSvg(href, type)) return;
    const url = resolve(href, base);
    if (url) icons.push({ url, size: size || DEFAULT_SIZE[kind], kind });
  };
  const re = /<(link|meta)\b[^>]*>/gi;
  for (let m = re.exec(head); m; m = re.exec(head)) {
    const a = attrsOf(m[0]);
    if (m[1].toLowerCase() === "meta") {
      if ((a.name ?? "").toLowerCase() === "msapplication-tileimage") push(a.content ?? "", "tile", 0, undefined);
      continue;
    }
    const rels = (a.rel ?? "").toLowerCase().split(/\s+/);
    if (rels.includes("manifest")) {
      manifest ??= resolve(a.href ?? "", base) || null;
      continue;
    }
    const kind = rels.some((r) => r === "apple-touch-icon" || r === "apple-touch-icon-precomposed") ? "touch" : rels.includes("icon") ? "icon" : null;
    if (kind) push(a.href ?? "", kind, sizeOf(a.sizes), a.type);
  }
  return { icons, manifest };
}

/** manifest.json 的 icons（相对地址按 manifest 自己的地址补全）；只有单色用途（monochrome）的、SVG 不要。解析不了是空的 */
export function iconsFromManifest(text: string, manifestUrl: string): IconRef[] {
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return [];
  }
  const list = (json as { icons?: unknown } | null)?.icons;
  if (!Array.isArray(list)) return [];
  const out: IconRef[] = [];
  for (const raw of list) {
    const i = raw as { src?: unknown; sizes?: unknown; type?: unknown; purpose?: unknown } | null;
    if (!i || typeof i.src !== "string" || !i.src.trim()) continue;
    const purposes = typeof i.purpose === "string" ? i.purpose.toLowerCase().split(/\s+/).filter(Boolean) : [];
    if (purposes.length > 0 && purposes.every((p) => p === "monochrome")) continue;
    if (isSvg(i.src, typeof i.type === "string" ? i.type : undefined)) continue;
    const url = resolve(i.src.trim(), manifestUrl);
    if (url) out.push({ url, size: sizeOf(typeof i.sizes === "string" ? i.sizes : undefined) || DEFAULT_SIZE.manifest, kind: "manifest" });
  }
  return out;
}

/**
 * 按先后试的地址（去重）：够大的（≥ ICON_ENOUGH）在前，里面从小到大（够用就行、省流量）；不够大的在后，从大到小；
 * 一样大的 apple-touch-icon 优先（给 iOS 主屏的，方形、不透明）
 */
export function rankIcons(refs: readonly IconRef[]): string[] {
  const best = new Map<string, IconRef>();
  for (const r of refs) {
    const had = best.get(r.url);
    if (!had || r.size > had.size || (r.size === had.size && KIND_ORDER[r.kind] < KIND_ORDER[had.kind])) best.set(r.url, r);
  }
  const tier = (r: IconRef) => (r.size >= ICON_ENOUGH ? 0 : 1);
  return [...best.values()]
    .sort((a, b) => tier(a) - tier(b) || (tier(a) === 0 ? a.size - b.size : b.size - a.size) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
    .map((r) => r.url);
}

function originOf(base: string): string {
  return /^[a-z]+:\/\/[^/?#]+/i.exec(base)?.[0] ?? base;
}

/** 找图标要读的网页：服务器网页端的首页；有的服务器挡了 /web，再看站点首页。地址不是 http(s) 的没有 */
export function iconPages(server: string): string[] {
  const base = server.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^/?#]+/i.test(base)) return [];
  return [...new Set([`${base}/web/index.html`, `${originOf(base)}/`])];
}

/** 网页里没找到能用的时按常见的位置试：新版网页端、老版网页端、站点根目录的 favicon */
export function fallbackIcons(server: string): string[] {
  const base = server.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^/?#]+/i.test(base)) return [];
  return [...new Set([`${base}/web/images/icon-192x192.png`, `${base}/web/touchicon144.png`, `${base}/web/touchicon.png`, `${base}/web/favicon.ico`, `${originOf(base)}/favicon.ico`])];
}

/** 图标存本机用的键：自己填了图标地址按地址；没填按服务器（同一台服务器的几个账号、几条线路共用一个） */
export function iconCacheKey(a: { server: string; serverId?: string; icon?: string }): string {
  const custom = a.icon?.trim() ?? "";
  if (custom) return `url:${custom}`;
  return `server:${a.serverId || hostOf(a.server).toLowerCase()}`;
}
