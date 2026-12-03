// 添加 / 编辑账号时怎么连服务器、线路怎么测速（2026-11-28 用户：每个 emby 也支持多线路）。
//   - 登录：按线路的顺序试，每条线路按 serverCandidates 的几种写法试（没写协议的先 https 后 http，局域网反过来），
//     哪个先通就用哪个登录；账号密码不对就不再换线路试（换了也一样）
//   - 登上之后别的线路也问一下：是同一台服务器（公开信息的 Id 一样）就换成问通的那种写法存；不是同一台的不加（告诉用户）；
//     这会儿连不上的照样留着（可能只是这个网络下不通）
//   - 测速：每条线路问一次公开信息，记用时；不是这台服务器的、连不上的不算。最快的那条可以一键换过去
//   - 进服务器页自动测（2026-11-28 用户：「线路自动加载，加载不出来就不显示」）：菜单只列正在用的和测通了的；
//     正在用的不通、别的有通的，自动换到最快的
// 纯逻辑（请求注入），离线自测见 _selftest/emby-core.test.ts。

import { cleanLines, lineLabel, sameUrl, type ServerLine } from "./account";
import type { Session } from "./client";
import { EmbyError } from "./http";

/** 用到的两个请求（App 里是不带会话的临时 EmbyClient） */
export interface ConnectApi {
  publicInfo(url: string): Promise<{ Id?: string; ServerName?: string }>;
  login(url: string, username: string, password: string, serverName: string): Promise<Session>;
}

export interface ConnectResult {
  session: Session;
  /** 收拾好的线路：地址换成问通的写法，正在用的就是 session.server */
  lines: ServerLine[];
  /** 不是同一台服务器、没加进去的线路（给人看的名字） */
  dropped: string[];
}

/** 连不上 / 不像 Emby 这类：换个写法、换条线路还值得试；账号密码不对、存不进钥匙串这类不值得 */
export function retryableConnectError(e: unknown): boolean {
  return e instanceof EmbyError && ["network", "timeout", "certificate", "badResponse", "notFound"].includes(e.kind);
}

type Resolved = { kind: "same"; url: string } | { kind: "other" } | { kind: "down"; url: string };

/** 别的线路：哪种写法能通、是不是同一台服务器；问不通的留第一种写法 */
async function resolveLine(line: ServerLine, serverId: string, api: Pick<ConnectApi, "publicInfo">, candidatesOf: (raw: string) => string[]): Promise<Resolved> {
  const candidates = candidatesOf(line.url);
  for (const url of candidates) {
    try {
      const info = await api.publicInfo(url);
      return !serverId || !info.Id || info.Id === serverId ? { kind: "same", url } : { kind: "other" };
    } catch {
      /* 换下一种写法 */
    }
  }
  return { kind: "down", url: candidates[0] ?? line.url };
}

/** 按线路顺序登录；成功后把别的线路也核对一遍。都没登上时抛最后一次的错 */
export async function connectAccount(lines: readonly ServerLine[], username: string, password: string, api: ConnectApi, candidatesOf: (raw: string) => string[]): Promise<ConnectResult> {
  const all = cleanLines(lines);
  let last: unknown = new EmbyError("badResponse", "服务器地址不对");
  for (let i = 0; i < all.length; i++) {
    for (const url of candidatesOf(all[i].url)) {
      let session: Session;
      try {
        const info = await api.publicInfo(url);
        session = await api.login(url, username, password, info.ServerName ?? "");
      } catch (e) {
        last = e;
        if (!retryableConnectError(e)) throw e;
        continue;
      }
      const resolved = await Promise.all(all.map((line, j) => (j === i ? Promise.resolve<Resolved>({ kind: "same", url }) : resolveLine(line, session.serverId, api, candidatesOf))));
      const kept: ServerLine[] = [];
      const dropped: string[] = [];
      resolved.forEach((r, j) => {
        if (r.kind === "other") dropped.push(lineLabel(all, j));
        else kept.push({ name: all[j].name, url: r.url });
      });
      return { session, lines: cleanLines(kept), dropped };
    }
  }
  throw last;
}

/**
 * 只改了线路（账号密码没动）：不用重新登录，挨个问一下是不是这台服务器——是的换成问通的写法、不是的不加、问不通的照留
 */
export async function checkLines(lines: readonly ServerLine[], serverId: string, api: Pick<ConnectApi, "publicInfo">, candidatesOf: (raw: string) => string[]): Promise<{ lines: ServerLine[]; dropped: string[] }> {
  const all = cleanLines(lines);
  const resolved = await Promise.all(all.map((line) => resolveLine(line, serverId, api, candidatesOf)));
  const kept: ServerLine[] = [];
  const dropped: string[] = [];
  resolved.forEach((r, j) => {
    if (r.kind === "other") dropped.push(lineLabel(all, j));
    else kept.push({ name: all[j].name, url: r.url });
  });
  return { lines: cleanLines(kept), dropped };
}

/** 测速的结果：ok = 是这台服务器、问通了（ms 是用时）；other = 通了但不是这台；down = 问不通 */
export interface LineProbe {
  url: string;
  status: "ok" | "other" | "down";
  ms: number | null;
}

/** 测线路时问一次最多等几秒：再慢的当连不上（默认的 20 秒太久，连不上的线路会拖着菜单一直「正在测」） */
export const PROBE_TIMEOUT = 8;

/** 每条线路问一次公开信息（同时问），记用时；onEach：哪条先测完先报哪条（菜单一条条加上，不等最慢的） */
export async function probeLines(lines: readonly ServerLine[], serverId: string, api: Pick<ConnectApi, "publicInfo">, now: () => number, onEach?: (probe: LineProbe) => void): Promise<LineProbe[]> {
  return Promise.all(
    cleanLines(lines).map(async (line): Promise<LineProbe> => {
      const started = now();
      let probe: LineProbe;
      try {
        const info = await api.publicInfo(line.url);
        const ms = Math.max(0, Math.round(now() - started));
        probe = !serverId || !info.Id || info.Id === serverId ? { url: line.url, status: "ok", ms } : { url: line.url, status: "other", ms: null };
      } catch {
        probe = { url: line.url, status: "down", ms: null };
      }
      onEach?.(probe);
      return probe;
    }),
  );
}

/**
 * 线路菜单里显示哪几条（2026-11-28 用户：「线路自动加载，加载不出来就不显示」）：正在用的一直显示；
 * 别的测过、通了才显示（连不上的、不是这台服务器的、还没测完的不显示）。返回在全部线路里的下标（「线路 N」照原来的编号）
 */
export function shownLines(lines: readonly ServerLine[], activeUrl: string, probes: readonly LineProbe[] | null): number[] {
  const out: number[] = [];
  lines.forEach((line, i) => {
    if (sameUrl(line.url, activeUrl) || probes?.some((p) => p.status === "ok" && sameUrl(p.url, line.url))) out.push(i);
  });
  return out;
}

/** 正在用的线路测过了、不通（连不上 / 不是这台服务器），别的有通的：换到通了的里面最快的那条；不用换（或者没得换）是 null */
export function failoverLine(probes: readonly LineProbe[], activeUrl: string): string | null {
  const active = probes.find((p) => sameUrl(p.url, activeUrl));
  if (!active || active.status === "ok") return null;
  return fastestLine(probes);
}

/** 最快的那条（问通的里面用时最短的）；一条都不通是 null */
export function fastestLine(probes: readonly LineProbe[]): string | null {
  let best: LineProbe | null = null;
  for (const p of probes) if (p.status === "ok" && p.ms !== null && (best === null || p.ms < (best.ms as number))) best = p;
  return best ? best.url : null;
}

/** 测速结果给人看：「120 ms」「连不上」「不是这台服务器」 */
export function probeText(p: LineProbe | undefined): string {
  if (!p) return "";
  if (p.status === "ok") return `${p.ms ?? 0} ms`;
  return p.status === "other" ? "不是这台服务器" : "连不上";
}
