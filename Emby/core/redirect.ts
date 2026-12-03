// 直链先解析：服务器（或它前面的代理）按播放器的 User-Agent 把播放请求 302 到网盘 / CDN 直链时，
// 先自己按同样的 UA 跳一次，把直链交给播放器——播放器开片、跳着读、转封装读 MKV 末尾的索引，都直接找直链，
// 不再每读一次都先问一遍服务器（2026-11-18 真机「检查一下」：SenPlayer 的 UA 去取 = 302 跳转，FFmpeg 的 = 403 客户端被屏蔽；
// 用户：「既然知道了准确方法，能不要再每次问服务器了吗」）。
//   - 只跟着跳、不读正文（要的是跳到哪）；最多跟 3 次；跳到的地方回 4xx / 5xx 就不用（让播放器照常走服务器地址，报出真实的错）
//   - 跳转请求只带 User-Agent（和播放器带的一样，直链常绑着 UA），不带 Emby 的登录请求头
//   - 直链不给人看（不写进任何界面、日志）
//   - 解析结果按「条目 + 片源 + UA」记 10 分钟（网盘直链一般几小时内有效）；同一个还在解析就等同一个；过期 / 打不开时由播放流程忘掉它
//   - 没解析出来的（不跳 / 出错）记 1 分钟：点播放时预先解析过，紧接着播放流程里又要时不再问一遍
//   - 服务器直接给文件（不跳转）的：记住这个服务器不跳，播放流程里（要等它的那一次）不再多问；
//     点播放时的预先解析（和问服务器同时进行，不占起播时间）照样去跳——本地片和网盘片混着的服务器，跳到了就撤掉「不跳」的记号
// 纯逻辑（取的动作和时钟注入），离线自测见 _selftest/emby-redirect.test.ts。

import { logFailure, logRequest, logResponse } from "./log";
import { absoluteUrl, hostOf, isInsecure } from "./server";

/** App 里用的取法：Scripting 的 fetch，不跟着跳转（跳去哪记下来）；正文不要 */
export function scriptingRedirectFetch(): RedirectFetch {
  return async (request) => {
    let redirectedTo = "";
    logRequest("直链", "GET", request.url, request.headers);
    try {
      const response = await fetch(request.url, {
        method: "GET",
        headers: request.headers,
        timeout: 15,
        allowInsecureRequest: isInsecure(request.url),
        handleRedirect: async (next: { url: string }) => {
          redirectedTo = next.url;
          return null; // 不跟着跳
        },
      });
      try {
        await response.body.getReader().cancel(); // 片子正文不要
      } catch {
        /* 取消不了就算了 */
      }
      // 跳去哪只写域名（直链的签名不写）
      logResponse("直链", redirectedTo ? 302 : response.status, redirectedTo ? `跳到 ${hostOf(redirectedTo)}` : "");
      return { status: redirectedTo ? 302 : response.status, location: redirectedTo || response.headers.get("location") || "" };
    } catch (error) {
      // 取消跳转时有的运行时直接抛错（没验证过），这时按 302 算
      if (redirectedTo) return { status: 302, location: redirectedTo };
      logFailure("直链", "GET", request.url);
      throw error;
    }
  };
}

export interface RedirectRequest {
  url: string;
  headers: Record<string, string>;
}

export interface RedirectResponse {
  status: number;
  /** 3xx 时跳去的地址（相对地址也行）；不跟着跳 */
  location: string;
}

/** 发一个请求，不跟着跳转；连不上就抛错 */
export type RedirectFetch = (request: RedirectRequest) => Promise<RedirectResponse>;

export const DIRECT_LINK_TTL_MS = 10 * 60 * 1000;
/** 没解析出直链的记多久 */
export const NO_LINK_TTL_MS = 60 * 1000;
const MAX_HOPS = 3;

/** 缓存键：条目 + 片源 + UA（同一个文件、同一个 UA 才能复用） */
export function directLinkKey(itemId: string, mediaSourceId: string, userAgent: string): string {
  return `${itemId}|${mediaSourceId}|${userAgent}`;
}

export class RedirectResolver {
  private readonly cache = new Map<string, { at: number; ttl: number; target: Promise<string | null> }>();
  /** 直接给文件、不跳转的服务器（播放流程里不再问；见文件头） */
  private readonly plainHosts = new Set<string>();

  constructor(
    private readonly fetcher: RedirectFetch,
    private readonly now: () => number,
    private readonly ttlMs = DIRECT_LINK_TTL_MS,
  ) {}

  /**
   * 这个地址被跳到哪（跟到最后一跳）；没被跳 / 跳到的地方不让取 / 出错都返回 null。按 key 记着。
   *   evenIfPlain：记着「不跳」的服务器也去跳一次（点播放时的预先解析用：和问服务器同时进行，不占起播时间）
   *   reuse：key 没有时，用这个键下记着的结果（挪到 key 下，之后 forget(key) 就把它忘掉）——
   *          点播放时还不知道版本 Id（首页、列表里的条目不带版本），按「默认版本」解析的；开播时只有一个版本才拿来用
   */
  resolve(key: string, url: string, headers: Record<string, string>, options: { evenIfPlain?: boolean; reuse?: string } = {}): Promise<string | null> {
    const hit = this.fresh(key);
    if (hit) return hit.target;
    const borrowed = options.reuse ? this.fresh(options.reuse) : null;
    if (borrowed && options.reuse) {
      this.cache.set(key, borrowed);
      this.cache.delete(options.reuse);
      return borrowed.target;
    }
    if (!options.evenIfPlain && this.plainHosts.has(hostOf(url))) return Promise.resolve(null);
    const target = this.follow(url, headers).catch(() => null);
    const entry = { at: this.now(), ttl: this.ttlMs, target };
    this.cache.set(key, entry);
    // 没解析出来的只记一小会儿（过后再试）：等它有了结果再看
    void target.then((link) => {
      if (link === null) entry.ttl = Math.min(this.ttlMs, NO_LINK_TTL_MS);
    });
    return target;
  }

  /** 直链打不开了（过期 / 被拒）：忘掉，下次重新解析 */
  forget(key: string): void {
    this.cache.delete(key);
  }

  /** 记着、还没过期的那一项 */
  private fresh(key: string): { at: number; ttl: number; target: Promise<string | null> } | null {
    const entry = this.cache.get(key);
    return entry && this.now() - entry.at < entry.ttl ? entry : null;
  }

  private async follow(url: string, headers: Record<string, string>): Promise<string | null> {
    let current = url;
    let moved = false;
    // 最多跟 MAX_HOPS 次；第 MAX_HOPS + 1 个回应还是跳转就不对劲，不用（循环走完返回 null）
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      // 照播放器的样子：GET + Range 只要 2 个字节（有的代理只对 GET 跳转），不读正文
      const r = await this.fetcher({ url: current, headers: { ...headers, Range: "bytes=0-1" } });
      if (r.status >= 300 && r.status < 400 && r.status !== 304 && r.location) {
        if (hop === 0) this.plainHosts.delete(hostOf(url)); // 这个服务器也会跳（本地片、网盘片混着的）：播放流程里也要问
        current = absoluteUrl(r.location, current);
        moved = true;
        continue;
      }
      if (r.status >= 400) return null;
      if (!moved) this.plainHosts.add(hostOf(url)); // 第一跳就直接给了文件：这个服务器不跳
      return moved ? current : null;
    }
    return null;
  }
}
