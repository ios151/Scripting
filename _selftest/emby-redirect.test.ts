// 离线自测：直链先解析（core/redirect.ts）+ 地址小工具（core/server.ts 的 hostOf / absoluteUrl / scrubUrls）。
//   npx -y -p tsx tsx _selftest/emby-redirect.test.ts
// 解析用假的取法（按地址查表回状态码 / 跳转）；App 里的取法 scriptingRedirectFetch 用假的全局 fetch 验证它怎么认跳转。
// 不验证：Scripting 的 fetch 真的会调 handleRedirect、返回 null 真的不跟着跳——要真机。

import { DIRECT_LINK_TTL_MS, NO_LINK_TTL_MS, RedirectResolver, directLinkKey, scriptingRedirectFetch, type RedirectFetch, type RedirectRequest } from "../Emby/core/redirect";
import { absoluteUrl, hostOf, scrubUrls } from "../Emby/core/server";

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

type Reply = { status: number; location?: string } | Error;

/** 假的取法：按地址查表（表里没有回 404），记下每次请求 */
function fakeFetch(table: Record<string, Reply>): { fetcher: RedirectFetch; calls: RedirectRequest[] } {
  const calls: RedirectRequest[] = [];
  const fetcher: RedirectFetch = async (request) => {
    calls.push(request);
    const hit = table[request.url];
    if (!hit) return { status: 404, location: "" };
    if (hit instanceof Error) throw hit;
    return { status: hit.status, location: hit.location ?? "" };
  };
  return { fetcher, calls };
}

const UA = { "User-Agent": "SenPlayer/1.0" };
const SERVER = "https://emby.example.test/emby/Videos/i1/stream.mkv?static=true&MediaSourceId=s1&api_key=TOKEN";
const SERVER2 = SERVER.replace("/i1/", "/i2/");
const CDN = "https://cdn.example.test/file.mkv?sign=abc";

async function main(): Promise<void> {
  console.log("地址小工具");
  check("域名：去掉协议、路径、账号；不是完整地址回空", hostOf("https://u:p@cdn.example.test:8443/a?x=1") === "cdn.example.test:8443" && hostOf("/relative/path") === "");
  check(
    "跳转地址补全：完整的不动、//开头补协议、/开头补域名、相对的按目录补",
    absoluteUrl("https://a.example.test/x", SERVER) === "https://a.example.test/x" &&
      absoluteUrl("//cdn.example.test/f.mkv", SERVER) === "https://cdn.example.test/f.mkv" &&
      absoluteUrl("/cdn/f.mkv?s=1", SERVER) === "https://emby.example.test/cdn/f.mkv?s=1" &&
      absoluteUrl("f2.mkv", "https://h.example.test/a/b/c.mkv?q=1") === "https://h.example.test/a/b/f2.mkv",
  );
  const scrubbed = scrubUrls(`Failed to open ${SERVER} (403); then ${CDN}）`);
  check("错误文字里的地址只留域名：令牌、签名、路径都不露", !scrubbed.includes("TOKEN") && !scrubbed.includes("sign=") && !scrubbed.includes("/Videos/") && scrubbed.includes("emby.example.test") && scrubbed.includes("cdn.example.test"), scrubbed);
  check("…没有地址的文字原样", scrubUrls("Input/output error") === "Input/output error");

  console.log("直链解析：跟着跳、记 10 分钟、忘掉");
  {
    let now = 0;
    const mid = "https://mid.example.test/r?x=1";
    const final = "https://mid.example.test/final/file.mkv?sign=abc";
    const f = fakeFetch({ [SERVER]: { status: 302, location: mid }, [mid]: { status: 302, location: "/final/file.mkv?sign=abc" }, [final]: { status: 206 } });
    const r = new RedirectResolver(f.fetcher, () => now);
    const key = directLinkKey("i1", "s1", UA["User-Agent"]);
    const link = await r.resolve(key, SERVER, UA);
    check("跟着跳两次（第二次是相对地址）：拿到最后一跳", link === final, link);
    check("…每次都照播放器的样子：只带 UA 和「Range 两个字节」，没有别的请求头", f.calls.length === 3 && f.calls.every((c) => JSON.stringify(c.headers) === JSON.stringify({ ...UA, Range: "bytes=0-1" })), f.calls);
    const again = await r.resolve(key, SERVER, UA);
    check("10 分钟内同一个（条目 + 片源 + UA）：不再问服务器", again === final && f.calls.length === 3, f.calls.length);
    now += DIRECT_LINK_TTL_MS - 1;
    await r.resolve(key, SERVER, UA);
    check("…差一点到 10 分钟也不问", f.calls.length === 3, f.calls.length);
    now += 1;
    await r.resolve(key, SERVER, UA);
    check("到了 10 分钟：重新解析", f.calls.length === 6, f.calls.length);
    r.forget(key);
    await r.resolve(key, SERVER, UA);
    check("直链打不开时忘掉：下次重新解析", f.calls.length === 9, f.calls.length);
    const other = await r.resolve(directLinkKey("i1", "s1", "Other/1"), SERVER, { "User-Agent": "Other/1" });
    check("换了 UA 算另一个（直链常绑着 UA），用它自己的 UA 去跳", other === final && f.calls.length === 12 && f.calls[9].headers["User-Agent"] === "Other/1", f.calls.length);
    check("缓存键：条目 | 片源 | UA", directLinkKey("i1", "s1", "UA/1") === "i1|s1|UA/1");
  }
  {
    // 同时要同一个（点播放时预先解析 + 播放流程里又要）：只问一次
    let release: () => void = () => undefined;
    const calls: string[] = [];
    const gated: RedirectFetch = (request) => {
      calls.push(request.url);
      if (request.url !== SERVER) return Promise.resolve({ status: 206, location: "" });
      return new Promise((resolve) => (release = () => resolve({ status: 302, location: CDN })));
    };
    const r = new RedirectResolver(gated, () => 0);
    const a = r.resolve("k", SERVER, UA);
    const b = r.resolve("k", SERVER, UA);
    release();
    const [la, lb] = await Promise.all([a, b]);
    check("同时要同一个：只问一次服务器，两边拿到同一个直链", calls.filter((u) => u === SERVER).length === 1 && la === CDN && lb === CDN, calls);
  }

  console.log("直链解析：没有直链的几种情况");
  {
    const SERVER3 = SERVER.replace("/i1/", "/i3/");
    const f = fakeFetch({ [SERVER]: { status: 206 }, [SERVER2]: { status: 302, location: CDN }, [CDN]: { status: 206 }, [SERVER3]: { status: 302, location: CDN } });
    const r = new RedirectResolver(f.fetcher, () => 0);
    const first = await r.resolve("k1", SERVER, UA);
    const skipped = await r.resolve("k2", SERVER2, UA);
    check("服务器直接给文件（不跳）：没有直链；记住这个服务器不跳，播放流程里下一部不再多问那一次", first === null && skipped === null && f.calls.length === 1, f.calls.length);
    const forced = await r.resolve("k2b", SERVER2, UA, { evenIfPlain: true });
    check("…点播放时的预先解析照样去跳（不占起播时间）：这一部是网盘的，拿到直链", forced === CDN && f.calls.length === 3, f.calls.length);
    const third = await r.resolve("k3", SERVER3, UA);
    check("…跳到过一次就撤掉「不跳」的记号（本地片、网盘片混着的服务器）：播放流程里也去问", third === CDN && f.calls.length === 5, f.calls.length);
  }
  {
    let now = 0;
    const f = fakeFetch({ [SERVER]: { status: 302, location: CDN }, [CDN]: { status: 403 } });
    const r = new RedirectResolver(f.fetcher, () => now);
    const link = await r.resolve("k", SERVER, UA);
    await r.resolve("k", SERVER, UA);
    check("跳到的地方拒了（403）：不用直链（播放器照常走服务器地址，报出真实的错）；1 分钟内不再问", link === null && f.calls.length === 2, f.calls.length);
    now += NO_LINK_TTL_MS;
    await r.resolve("k", SERVER, UA);
    check("…过了 1 分钟再试（直链只记 10 分钟的那条不适用于没解析出来的）", f.calls.length === 4, f.calls.length);
  }
  {
    const f = fakeFetch({ [SERVER]: { status: 401 }, [SERVER2]: { status: 401 } });
    const r = new RedirectResolver(f.fetcher, () => 0);
    const link = await r.resolve("k1", SERVER, UA);
    await r.resolve("k2", SERVER2, UA);
    check("服务器自己拒了（401）：没有直链，但不当成「不跳的服务器」（下一部照样问）", link === null && f.calls.length === 2, f.calls.length);
  }
  {
    let now = 0;
    const f = fakeFetch({ [SERVER]: new Error("offline") });
    const r = new RedirectResolver(f.fetcher, () => now);
    const link = await r.resolve("k", SERVER, UA);
    now += NO_LINK_TTL_MS;
    await r.resolve("k", SERVER, UA);
    check("连不上：没有直链、不抛错；过了 1 分钟再试", link === null && f.calls.length === 2, f.calls.length);
  }

  {
    const hops = ["https://h1.example.test/", "https://h2.example.test/", "https://h3.example.test/", "https://h4.example.test/"];
    const three = fakeFetch({ [SERVER]: { status: 302, location: hops[0] }, [hops[0]]: { status: 301, location: hops[1] }, [hops[1]]: { status: 307, location: hops[2] }, [hops[2]]: { status: 200 } });
    const ok = await new RedirectResolver(three.fetcher, () => 0).resolve("k", SERVER, UA);
    const four = fakeFetch({ [SERVER]: { status: 302, location: hops[0] }, [hops[0]]: { status: 302, location: hops[1] }, [hops[1]]: { status: 302, location: hops[2] }, [hops[2]]: { status: 302, location: hops[3] }, [hops[3]]: { status: 206 } });
    const tooMany = await new RedirectResolver(four.fetcher, () => 0).resolve("k", SERVER, UA);
    check("最多跟 3 次（301 / 302 / 307 都算）；跳第 4 次就不对劲，不用", ok === hops[2] && tooMany === null && four.calls.length === 4, [ok, tooMany, four.calls.length]);
  }
  {
    const f = fakeFetch({ [SERVER]: { status: 304, location: CDN } });
    const link = await new RedirectResolver(f.fetcher, () => 0).resolve("k", SERVER, UA);
    check("304 不是跳转", link === null && f.calls.length === 1);
  }

  console.log("直链解析：点播放时还不知道版本（首页、列表里的条目）");
  {
    const DEFAULT = SERVER.replace("&MediaSourceId=s1", "");
    const f = fakeFetch({ [DEFAULT]: { status: 302, location: CDN }, [SERVER]: { status: 302, location: CDN }, [CDN]: { status: 206 } });
    const r = new RedirectResolver(f.fetcher, () => 0);
    const early = await r.resolve(directLinkKey("i1", "", "SenPlayer/1.0"), DEFAULT, UA, { evenIfPlain: true });
    const reuse = { reuse: directLinkKey("i1", "", "SenPlayer/1.0") };
    const later = await r.resolve(directLinkKey("i1", "s1", "SenPlayer/1.0"), SERVER, UA, reuse);
    check("按「默认版本」预先解析的：开播时（只有一个版本）拿来就用，不再问", early === CDN && later === CDN && f.calls.length === 2, f.calls.length);
    r.forget(directLinkKey("i1", "s1", "SenPlayer/1.0"));
    await r.resolve(directLinkKey("i1", "s1", "SenPlayer/1.0"), SERVER, UA, reuse);
    check("…用过就挪到版本的键下：打不开忘掉之后，不会又从「默认版本」那里拿回同一个", f.calls.length === 4, f.calls.length);
  }
  console.log("App 里的取法（假的全局 fetch）");
  {
    const g = globalThis as unknown as { fetch: unknown };
    const realFetch = g.fetch;
    let seenInit: Record<string, unknown> = {};
    let cancelled = 0;
    const response = (status: number, headers: Record<string, string> = {}) => ({ status, headers: new Headers(headers), body: { getReader: () => ({ cancel: async () => void cancelled++ }) } });
    try {
      g.fetch = async (_url: string, init: Record<string, unknown> & { handleRedirect?: (next: { url: string }) => Promise<unknown> }) => {
        seenInit = init;
        const next = await init.handleRedirect?.({ url: CDN });
        // 返回 null = 不跟着跳：拿到的是跳转那个回应。不给 Location（它可能是相对地址）：跳去哪要靠 handleRedirect 给的完整地址
        return next === null ? response(302) : response(206);
      };
      const res = await scriptingRedirectFetch()({ url: SERVER, headers: { ...UA, Range: "bytes=0-1" } });
      check("被跳转：记下跳去哪、按 302 算，不跟着跳", res.status === 302 && res.location === CDN, res);
      const headers = seenInit.headers as Record<string, string>;
      check("…GET、带着给的请求头、15 秒超时、https 不开不安全请求；正文不读（取消掉）", seenInit.method === "GET" && headers["User-Agent"] === UA["User-Agent"] && headers.Range === "bytes=0-1" && seenInit.timeout === 15 && seenInit.allowInsecureRequest === false && cancelled === 1, seenInit);
      g.fetch = async () => response(206);
      const plain = await scriptingRedirectFetch()({ url: SERVER, headers: UA });
      check("没被跳：照实回状态码", plain.status === 206 && plain.location === "", plain);
      g.fetch = async (_url: string, init: { handleRedirect: (next: { url: string }) => Promise<unknown> }) => {
        await init.handleRedirect({ url: CDN });
        throw new Error("redirect cancelled");
      };
      const thrown = await scriptingRedirectFetch()({ url: SERVER, headers: UA });
      check("取消跳转时运行时直接抛错：也按 302 算", thrown.status === 302 && thrown.location === CDN, thrown);
      g.fetch = async () => {
        throw new Error("offline");
      };
      let threw = false;
      try {
        await scriptingRedirectFetch()({ url: SERVER, headers: UA });
      } catch {
        threw = true;
      }
      check("没跳转就出错（连不上）：抛出去，解析那层当「没有直链」", threw);
    } finally {
      g.fetch = realFetch;
    }
  }

  console.log(`\n${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
