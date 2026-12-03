// 媒体库账号的图标（2026-11-28 用户：「也要支持显示 emby 的图标」「媒体库的话 emby 服的图标能加载吧」）：
//   自己填了图标地址先用它；不然读服务器网页端的 index.html（和 manifest.json）找图标——新版网页端在 images/icon-NNNxNNN.png，
//   老版是 touchicon*.png（上一版只试了老版的两个，新版服务器上都是 404，所以一直是占位图）；再试几个常见的位置（core/servericon.ts）。
//   取不到就不显示：媒体库卡片上不画占位图；账号行、编辑页用单色的系统图标顶上。
//   取到的存本机（Documents/EmbyIcons，PNG），下次打开直接显示；账号删了、图标地址改了，用不上的进媒体库页时清掉。
//   用 fetch 带设置的 User-Agent 取（有的服务器按 UA 拦），不带令牌。

import { Image, useEffect, useState, type VirtualNode } from "scripting";

import { isInsecure } from "../core/server";
import { ICON_ENOUGH, fallbackIcons, iconCacheKey, iconPages, iconsFromHtml, iconsFromManifest, rankIcons } from "../core/servericon";
import { runtime } from "./runtime";

/** 找图标用得到的账号信息 */
export type IconAccount = { server: string; serverId?: string; icon?: string };

/** Documents 下的目录名 */
const DIR = "EmbyIcons";
/** 一个账号最多试几张图（读网页、manifest 不算） */
const MAX_TRIES = 8;
/** 没取到的过多久再试（这次运行里） */
const RETRY_MS = 5 * 60_000;

/** 这次运行里取到的、从本机读出来的（键 → 图） */
const images = new Map<string, UIImage>();
/** 本机读过、没有的键（不用每次都去读文件） */
const missing = new Set<string>();
/** 没取到的：按「键 + 线路」记什么时候试的（换了线路马上再试） */
const failedAt = new Map<string, number>();
/** 正在找的（同一个键 + 线路同时只找一次） */
const pending = new Map<string, Promise<UIImage | null>>();

function dir(): string {
  return `${FileManager.documentsDirectory}/${DIR}`;
}

function fileName(key: string): string {
  const data = Data.fromString(key);
  return `${data ? Crypto.sha256(data).toHexString().slice(0, 24) : "icon"}.png`;
}

function requestInit(url: string): RequestInit {
  const ua = runtime().client.userAgent;
  return { ...(ua ? { headers: { "User-Agent": ua } } : {}), timeout: 8, allowInsecureRequest: isInsecure(url) };
}

/** 取一张图：回的不是图（找不到文件时有的服务器回网页）是 null */
async function fetchImage(url: string): Promise<UIImage | null> {
  try {
    const response = await fetch(url, requestInit(url));
    if (!response.ok || /^text\//i.test(response.headers.get("content-type") ?? "")) return null;
    return UIImage.fromData(await response.data());
  } catch {
    return null;
  }
}

/** 读网页 / manifest 的文字（跳转过的按跳转后的地址补全相对地址）；连不上会抛错，别的问题是 null */
async function fetchText(url: string): Promise<{ text: string; url: string } | null> {
  const response = await fetch(url, requestInit(url));
  if (!response.ok || /^image\//i.test(response.headers.get("content-type") ?? "") || (response.expectedContentLength ?? 0) > 2_000_000) return null;
  return { text: await response.text(), url: response.url || url };
}

/** 一个网页里的图标；页面上没有够大的就把它指的 manifest 也读了一起排 */
async function pageIcons(page: string): Promise<string[]> {
  const found = await fetchText(page);
  if (!found) return [];
  const { icons, manifest } = iconsFromHtml(found.text, found.url);
  if (!manifest || icons.some((i) => i.size >= ICON_ENOUGH)) return rankIcons(icons);
  const m = await fetchText(manifest).catch(() => null);
  return rankIcons(m ? [...icons, ...iconsFromManifest(m.text, m.url)] : icons);
}

/** 按顺序找：自己填的 → 网页端首页里的 → 常见的位置 → 站点首页里的。网页端首页连不上（服务器不通）就不接着试了 */
async function discover(account: IconAccount): Promise<UIImage | null> {
  const tried = new Set<string>();
  const tryAll = async (urls: readonly string[]): Promise<UIImage | null> => {
    for (const url of urls) {
      if (tried.has(url) || tried.size >= MAX_TRIES) continue;
      tried.add(url);
      const image = await fetchImage(url);
      if (image) return image;
    }
    return null;
  };
  const custom = account.icon?.trim() ?? "";
  const [webPage, sitePage] = iconPages(account.server);
  const steps: (() => Promise<string[]>)[] = [
    async () => (/^https?:\/\//i.test(custom) ? [custom] : []),
    async () => (webPage ? pageIcons(webPage) : []),
    async () => fallbackIcons(account.server),
    async () => (sitePage ? pageIcons(sitePage).catch(() => []) : []),
  ];
  for (const step of steps) {
    let urls: string[];
    try {
      urls = await step();
    } catch {
      return null;
    }
    const image = await tryAll(urls);
    if (image) return image;
  }
  return null;
}

async function save(key: string, image: UIImage): Promise<void> {
  try {
    const data = image.toPNGData();
    if (!data) return;
    if (!(await FileManager.exists(dir()))) await FileManager.createDirectory(dir(), true);
    await FileManager.writeAsData(`${dir()}/${fileName(key)}`, data);
  } catch {
    /* 存不进去：下次打开再取 */
  }
}

/** 这次运行里有的、本机存着的（同步：首屏直接显示，不闪） */
export function cachedServerIcon(account: IconAccount): UIImage | null {
  const key = iconCacheKey(account);
  const hit = images.get(key);
  if (hit || missing.has(key)) return hit ?? null;
  const image = UIImage.fromFile(`${dir()}/${fileName(key)}`);
  if (image) images.set(key, image);
  else missing.add(key);
  return image;
}

/** 取这个账号的图标：有现成的直接给；不然去服务器找（找到存本机）；刚找过没找到的过一会儿再找 */
export function loadServerIcon(account: IconAccount): Promise<UIImage | null> {
  const known = cachedServerIcon(account);
  if (known) return Promise.resolve(known);
  const key = iconCacheKey(account);
  const attempt = `${key} ${account.server}`;
  const failed = failedAt.get(attempt);
  if (failed !== undefined && Date.now() - failed < RETRY_MS) return Promise.resolve(null);
  let p = pending.get(attempt);
  if (!p) {
    p = discover(account).then(async (image) => {
      pending.delete(attempt);
      if (!image) {
        failedAt.set(attempt, Date.now());
        return null;
      }
      images.set(key, image);
      missing.delete(key);
      await save(key, image);
      return image;
    });
    pending.set(attempt, p);
  }
  return p;
}

/** 改了图标地址：新地址之前没取到的记录清掉，马上重找（用不上的旧图进媒体库页时清，见 pruneServerIcons） */
export function forgetServerIcon(account: IconAccount): void {
  const key = iconCacheKey(account);
  for (const k of [...failedAt.keys()]) if (k.startsWith(`${key} `)) failedAt.delete(k);
}

/** 本机存的图标里，现在这些账号都用不上的删掉（进媒体库页时） */
export async function pruneServerIcons(accounts: readonly IconAccount[]): Promise<void> {
  try {
    if (!(await FileManager.exists(dir()))) return;
    const keep = new Set(accounts.map((a) => fileName(iconCacheKey(a))));
    for (const item of await FileManager.readDirectory(dir())) {
      const name = item.split("/").pop() ?? "";
      if (name && !keep.has(name)) await FileManager.remove(`${dir()}/${name}`);
    }
  } catch {
    /* 下次再清 */
  }
}

/** 账号的图标：本机有的马上给；没有就去取、取到再给；取不到一直是 null */
export function useServerIcon(account: IconAccount): UIImage | null {
  const key = iconCacheKey(account);
  const [image, setImage] = useState<UIImage | null>(() => cachedServerIcon(account));
  useEffect(() => {
    let alive = true;
    const known = cachedServerIcon(account);
    setImage(known);
    if (!known)
      void loadServerIcon(account).then((found) => {
        if (alive && found) setImage(found);
      });
    return () => {
      alive = false;
    };
  }, [key, account.server]);
  return image;
}

/** 图标：圆角方块 */
export function ServerIconImage({ image, size }: { image: UIImage; size: number }) {
  return <Image image={image} resizable scaleToFit frame={{ width: size, height: size }} clipShape={{ type: "rect", cornerRadius: Math.round(size * 0.24) }} />;
}

/** 有图标显示图标；取不到（或者还在取）显示 placeholder（单色的系统图标这类） */
export function ServerIcon({ account, size, placeholder }: { account: IconAccount; size: number; placeholder: VirtualNode }) {
  const image = useServerIcon(account);
  return image ? <ServerIconImage image={image} size={size} /> : placeholder;
}
