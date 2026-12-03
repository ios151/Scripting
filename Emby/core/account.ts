// 媒体库账号（2026-11-18 起：打开不用先登录，媒体库是「添加」进来的，能存多个、能切换；以后加别的类型的媒体库也放这里）。
// 服务器地址、用户名这些放 Storage；令牌放钥匙串（按脚本隔离、只存本机）。
// 令牌的钥匙串键带上服务器 Id 和用户 Id（官方 wiki：多服务器时令牌要跟服务器 Id 一起存，免得发错服务器）。
// 登录失效（服务器回 401）只删令牌、账号留着：列表里标「要重新登录」，地址和用户名下次直接带上。
// 设备标识第一次用时生成，之后一直用同一个（服务器的「设备」列表靠它认人）。离线自测见 _selftest/emby-core.test.ts。
//
// 2026-11-28 用户：「账号管理起码支持编辑账号密码；每个 emby 也支持多线路；也要支持显示 emby 的图标」——
//   - 线路（lines）：同一台服务器的几个地址（CDN、直连、备用域名），server 是正在用的那条；换线路令牌照用（同一台服务器）
//   - 自己起的名字（displayName）、自己填的图标地址（icon）
//   - 密码也进钥匙串（编辑账号时显示、重新登录时直接带上）；没密码的账号不存，记一笔 passwordKnown（和「这一版之前添加的、不知道密码」分开）

import type { Session } from "./client";
import type { KeyValueStore, SecretStore } from "./store";

const ACCOUNTS_KEY = "emby.accounts";
const ACTIVE_KEY = "emby.activeAccount";
/** 上一版只存一个账号 */
const OLD_ACCOUNT_KEY = "emby.account";
const DEVICE_KEY = "emby.deviceId";
const LAST_SERVER_KEY = "emby.lastServer";

/** 一条线路：同一台服务器的一个地址；name 可以是空的（显示「线路 N」） */
export interface ServerLine {
  name: string;
  url: string;
}

export interface SavedAccount {
  /** 正在用的线路的地址 */
  server: string;
  userId: string;
  userName: string;
  serverId: string;
  serverName: string;
  /** 这个账号自己的设备标识（令牌按它发的）；上一版存的没有，用全局的那个（那时的令牌就是按它发的） */
  deviceId?: string;
  /** 所有线路（含正在用的）；上一版存的没有（只有 server 这一条），用 linesOf 读 */
  lines?: ServerLine[];
  /** 自己起的名字；不填用服务器名 */
  displayName?: string;
  /** 自己填的图标地址；不填用服务器网页端的图标 */
  icon?: string;
  /** 密码存过了（在钥匙串里；钥匙串里没有 = 这个账号没密码）。这一版之前添加的没有：密码不知道，编辑时要输一次 */
  passwordKnown?: boolean;
}

/** 添加 / 编辑账号时一起存的：密码（进钥匙串；空串 = 没密码，删掉）、线路、名字、图标；不给的照旧 */
export interface AccountExtra {
  password?: string;
  lines?: ServerLine[];
  displayName?: string;
  icon?: string;
}

/** 线路名最长几个字 */
const MAX_LINE_NAME = 20;

/** 地址比较用：去掉结尾的斜杠、不分大小写 */
export function sameUrl(a: string, b: string): boolean {
  return a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();
}

/** 线路收拾干净：地址不能空、去重（先出现的留着）、名字去空白截长 */
export function cleanLines(lines: readonly unknown[]): ServerLine[] {
  const out: ServerLine[] = [];
  for (const raw of lines) {
    const l = raw as Partial<ServerLine> | null;
    if (!l || typeof l !== "object" || typeof l.url !== "string") continue;
    const url = l.url.trim();
    if (!url || out.some((x) => sameUrl(x.url, url))) continue;
    out.push({ name: typeof l.name === "string" ? l.name.trim().slice(0, MAX_LINE_NAME) : "", url });
  }
  return out;
}

/** 一个账号的全部线路：存了就用存的（正在用的那条不在里面就补到最前），没存就只有正在用的这一条 */
export function linesOf(a: Pick<SavedAccount, "server" | "lines">): ServerLine[] {
  const lines = cleanLines(a.lines ?? []);
  return lines.some((l) => sameUrl(l.url, a.server)) ? lines : [{ name: "", url: a.server }, ...lines];
}

/** 正在用的是第几条线路 */
export function activeLineIndex(a: Pick<SavedAccount, "server" | "lines">): number {
  return Math.max(0, linesOf(a).findIndex((l) => sameUrl(l.url, a.server)));
}

/** 线路给人看的名字：起了名字用名字，不然「线路 N」 */
export function lineLabel(lines: readonly ServerLine[], index: number): string {
  return lines[index]?.name || `线路 ${index + 1}`;
}

/** 账号给人看的名字：自己起的 → 服务器名 → 地址里的域名 */
export function accountName(a: Pick<SavedAccount, "server" | "serverName"> & { displayName?: string }): string {
  return a.displayName || a.serverName || a.server.replace(/^[a-z]+:\/\//i, "").replace(/[/?#].*$/, "");
}

/** 列表里的一项：存的信息 + 令牌还在不在 + 是不是正在用的 */
export interface AccountEntry extends SavedAccount {
  key: string;
  /** 令牌还在；不在 = 登录失效了，要重新登录 */
  signedIn: boolean;
  active: boolean;
}

export function tokenKey(serverId: string, userId: string): string {
  return `emby.token.${serverId || "server"}.${userId}`;
}

/** 密码在钥匙串里的键（和令牌一样按服务器 Id + 用户 Id） */
export function passwordKey(serverId: string, userId: string): string {
  return `emby.password.${serverId || "server"}.${userId}`;
}

/** 一个账号的标识：服务器 Id + 用户 Id */
export function accountKey(account: { serverId: string; userId: string }): string {
  return `${account.serverId || "server"}|${account.userId}`;
}

function isAccount(value: unknown): value is SavedAccount {
  const v = value as Partial<SavedAccount> | null;
  return !!v && typeof v === "object" && typeof v.server === "string" && !!v.server && typeof v.userId === "string" && !!v.userId;
}

function clean(a: SavedAccount): SavedAccount {
  const base: SavedAccount = { server: a.server, userId: a.userId, userName: a.userName ?? "", serverId: a.serverId ?? "", serverName: a.serverName ?? "" };
  if (typeof a.deviceId === "string" && a.deviceId) base.deviceId = a.deviceId;
  const lines = Array.isArray(a.lines) ? cleanLines(a.lines) : [];
  // 只有正在用的这一条、还没起名字：不存（和上一版一样）
  if (lines.length > 1 || (lines.length === 1 && (lines[0].name !== "" || !sameUrl(lines[0].url, a.server)))) base.lines = linesOf({ server: a.server, lines });
  if (typeof a.displayName === "string" && a.displayName.trim()) base.displayName = a.displayName.trim().slice(0, 40);
  if (typeof a.icon === "string" && /^https?:\/\//i.test(a.icon.trim())) base.icon = a.icon.trim();
  if (a.passwordKnown === true) base.passwordKnown = true;
  return base;
}

export class AccountStore {
  constructor(
    private readonly store: KeyValueStore,
    private readonly secrets: SecretStore,
    private readonly newId: () => string,
  ) {
    this.migrate();
  }

  /** 上一版的单个账号挪进列表、当成正在用的（令牌是按全局的设备标识发的，记上它） */
  private migrate(): void {
    const old = this.store.get<unknown>(OLD_ACCOUNT_KEY);
    if (old === null || old === undefined) return;
    if (isAccount(old) && this.saved().length === 0) {
      this.store.set(ACCOUNTS_KEY, [{ ...clean(old), deviceId: this.deviceId() }]);
      this.store.set(ACTIVE_KEY, accountKey(old));
    }
    this.store.remove(OLD_ACCOUNT_KEY);
  }

  private saved(): SavedAccount[] {
    const raw = this.store.get<unknown>(ACCOUNTS_KEY);
    return Array.isArray(raw) ? raw.filter(isAccount).map(clean) : [];
  }

  private activeKey(): string {
    const k = this.store.get<string>(ACTIVE_KEY);
    return typeof k === "string" ? k : "";
  }

  private sessionOf(a: SavedAccount): Session | null {
    const token = this.secrets.get(tokenKey(a.serverId, a.userId));
    return token ? { ...a, token, deviceId: a.deviceId || this.deviceId() } : null;
  }

  /** 这个账号的会话（令牌没了是 null）：退出别的账号时用它告诉服务器作废令牌 */
  sessionFor(key: string): Session | null {
    const a = this.saved().find((x) => accountKey(x) === key);
    return a ? this.sessionOf(a) : null;
  }

  /**
   * 登录要用的设备标识：这台服务器（地址是 servers 里的任一个）上同名的账号已经有了（重新登录）就用它原来的，
   * 不然新生成一个——每个账号一个，同一台服务器上的两个用户别互相把对方的令牌顶掉
   */
  deviceIdFor(servers: readonly string[], userName: string): string {
    const name = userName.trim().toLowerCase();
    const same = this.saved().find((a) => servers.includes(a.server) && a.userName.trim().toLowerCase() === name);
    return same ? same.deviceId || this.deviceId() : this.newId();
  }

  /** 所有添加过的媒体库账号（添加的先后顺序） */
  list(): AccountEntry[] {
    const active = this.activeKey();
    return this.saved().map((a) => {
      const key = accountKey(a);
      return { ...a, key, signedIn: this.secrets.get(tokenKey(a.serverId, a.userId)) !== null, active: key === active };
    });
  }

  /** 正在用的账号的会话；没有正在用的、或者令牌没了（登录失效 / 钥匙串被清）是 null */
  load(): Session | null {
    const active = this.activeKey();
    const a = this.saved().find((x) => accountKey(x) === active);
    return a ? this.sessionOf(a) : null;
  }

  /**
   * 登录成功：存进列表（同一个账号就更新，原来的线路、名字、图标没给新的就留着）、令牌（和密码）进钥匙串、设成正在用的
   */
  save(session: Session, extra: AccountExtra = {}): void {
    const key = accountKey(session);
    const list = this.saved();
    const i = list.findIndex((a) => accountKey(a) === key);
    const old = i >= 0 ? list[i] : null;
    if (!this.secrets.set(tokenKey(session.serverId, session.userId), session.token)) throw new Error("令牌没存进钥匙串");
    // 这次给了密码：存进去了才算知道；没给：照原来的
    const known = extra.password !== undefined ? this.setPassword(session, extra.password) : old?.passwordKnown === true;
    const account = clean({
      ...session,
      ...(extra.lines ? { lines: extra.lines } : old?.lines ? { lines: old.lines } : {}),
      ...(extra.displayName !== undefined ? { displayName: extra.displayName } : old?.displayName ? { displayName: old.displayName } : {}),
      ...(extra.icon !== undefined ? { icon: extra.icon } : old?.icon ? { icon: old.icon } : {}),
      ...(known ? { passwordKnown: true } : {}),
    });
    if (old) list[i] = account;
    else list.push(account);
    this.store.set(ACCOUNTS_KEY, list);
    this.store.set(ACTIVE_KEY, key);
    this.store.set(LAST_SERVER_KEY, session.server);
  }

  /**
   * 编辑账号、重新登录之后存回去：换了用户（键变了）就把原来那个换掉——位置不变，原来的令牌、密码删掉；
   * 原来是正在用的就换成新的，不是就不动正在用的。没换用户就是 save。返回新账号的键
   */
  replace(oldKey: string, session: Session, extra: AccountExtra = {}): string {
    const key = accountKey(session);
    const before = this.activeKey();
    if (key !== oldKey) {
      const list = this.saved();
      const i = list.findIndex((a) => accountKey(a) === oldKey);
      if (i >= 0) {
        const old = list[i];
        this.secrets.remove(tokenKey(old.serverId, old.userId));
        this.secrets.remove(passwordKey(old.serverId, old.userId));
        // 新的这个已经在列表里了（改成了另一个已经添加的用户）：去掉原来那个就行；不在就放到原来的位置
        const rest = list.filter((a) => accountKey(a) !== oldKey && accountKey(a) !== key);
        if (!list.some((a) => accountKey(a) === key)) rest.splice(Math.min(i, rest.length), 0, clean({ ...session, lines: old.lines, displayName: old.displayName, icon: old.icon }));
        this.store.set(ACCOUNTS_KEY, rest);
      }
    }
    this.save(session, extra);
    // save 会把它设成正在用的：原来正在用的是别的账号就设回去
    if (before && before !== oldKey && before !== key) this.store.set(ACTIVE_KEY, before);
    return key;
  }

  /** 只改不用登录的几项：正在用的线路、全部线路、名字、图标。返回改完的；没这个账号是 null */
  update(key: string, patch: Partial<Pick<SavedAccount, "server" | "lines" | "displayName" | "icon">>): SavedAccount | null {
    const list = this.saved();
    const i = list.findIndex((a) => accountKey(a) === key);
    if (i < 0) return null;
    const next = clean({ ...list[i], ...patch });
    list[i] = next;
    this.store.set(ACCOUNTS_KEY, list);
    return next;
  }

  /** 存着的密码：没密码的账号是空串；不知道（这一版之前添加的、没这个账号）是 null */
  password(key: string): string | null {
    const a = this.saved().find((x) => accountKey(x) === key);
    if (!a) return null;
    return this.secrets.get(passwordKey(a.serverId, a.userId)) ?? (a.passwordKnown ? "" : null);
  }

  /** 存密码（空串 = 没密码，删掉）；存不进钥匙串返回 false */
  private setPassword(a: Pick<SavedAccount, "serverId" | "userId">, password: string): boolean {
    const k = passwordKey(a.serverId, a.userId);
    if (password) return this.secrets.set(k, password);
    this.secrets.remove(k);
    return true;
  }

  /** 换成用这个账号；返回它的会话（令牌没了是 null：要重新登录） */
  activate(key: string): Session | null {
    if (!this.saved().some((a) => accountKey(a) === key)) return this.load();
    this.store.set(ACTIVE_KEY, key);
    return this.load();
  }

  /** 登录失效（服务器回 401）：只删令牌，账号留着 */
  expire(key: string): void {
    const a = this.saved().find((x) => accountKey(x) === key);
    if (a) this.secrets.remove(tokenKey(a.serverId, a.userId));
  }

  /** 删掉这个媒体库（退出）：令牌和账号都删；删的是正在用的，就换成剩下里第一个还登录着的。返回现在正在用的会话 */
  remove(key: string): Session | null {
    const list = this.saved();
    const a = list.find((x) => accountKey(x) === key);
    if (a) {
      this.secrets.remove(tokenKey(a.serverId, a.userId));
      this.secrets.remove(passwordKey(a.serverId, a.userId));
    }
    const rest = list.filter((x) => accountKey(x) !== key);
    this.store.set(ACCOUNTS_KEY, rest);
    if (this.activeKey() === key) {
      const next = rest.find((x) => this.sessionOf(x) !== null) ?? rest[0];
      if (next) this.store.set(ACTIVE_KEY, accountKey(next));
      else this.store.remove(ACTIVE_KEY);
    }
    return this.load();
  }

  /** 上次登录用的服务器地址（添加媒体库时先填上） */
  lastServer(): string {
    const s = this.store.get<string>(LAST_SERVER_KEY);
    return typeof s === "string" ? s : "";
  }

  deviceId(): string {
    const existing = this.store.get<string>(DEVICE_KEY);
    if (typeof existing === "string" && existing) return existing;
    const id = this.newId();
    this.store.set(DEVICE_KEY, id);
    return id;
  }
}
