// 续播缓存（2026-11-28 新包 open 的 resumeCache）：读过的源文件区间跨会话留在本机，
// 下次续播先读本机的、缺的再上网取（播放器先用 HTTPS 的 Range 回应核对文件版本）。原生和转封装共用。
//   - 一个版本一个目录：媒体库 = 服务器地址 + 服务器 Id + 用户 Id + 条目 + 版本；直接放的链接 = 链接 + 条目 + 版本。
//     目录名是这些的 SHA-256（不带地址、令牌）；直链签名换了也用同一个目录（文档：同一片源始终用同一个目录）
//   - 每部最多 RESUME_CACHE_BYTES（播放器优先留播放点附近和容器索引，别的按最久没用的淘汰）
//   - 不清理的话看得越多占得越多：最多留 RESUME_CACHE_KEEP 部，最久没用的先删；正在用的不删（文档：先等用它的播放器停了再删）
//   - 设置 › 缓冲与缓存里能看占了多少、能清空；关了磁盘缓存就不用
// 纯逻辑（文件、存储、哈希注入），离线自测见 _selftest/emby-cache.test.ts。

import { formatBytes } from "./mediainfo";

/** 每部最多多少字节（256 MB） */
export const RESUME_CACHE_BYTES = 256 * 1024 * 1024;
/** 最多留几部（8 × 256 MB = 2 GB） */
export const RESUME_CACHE_KEEP = 8;
/** Documents 下的目录名 */
export const RESUME_CACHE_DIR = "EmbyResumeCache";
/** Storage 里记「哪个目录最近什么时候用过」的键 */
export const RESUME_CACHE_KEY = "emby.resumeCache";

/** 片源的身份（算目录名用）：owner = ["emby", 服务器地址, 服务器 Id, 用户 Id] 或 ["url", 链接] */
export function resumeIdentity(owner: readonly string[], itemId: string, sourceId: string): string {
  return JSON.stringify([...owner, itemId, sourceId]);
}

/**
 * 记下 name 刚用过；超过 keep 个时返回要删的（最久没用的先删；正在用的、刚用的不删）。
 * 记录里的乱值（不是数字）当成很久没用
 */
export function touchRecord(record: Readonly<Record<string, unknown>>, name: string, now: number, keep: number, inUse: ReadonlySet<string>): { record: Record<string, number>; evict: string[] } {
  const next: Record<string, number> = {};
  for (const [k, v] of Object.entries(record)) next[k] = typeof v === "number" && isFinite(v) ? v : 0;
  next[name] = now;
  const names = Object.keys(next);
  if (names.length <= keep) return { record: next, evict: [] };
  const removable = names.filter((k) => k !== name && !inUse.has(k)).sort((a, b) => next[a] - next[b]);
  const evict = removable.slice(0, names.length - keep);
  for (const k of evict) delete next[k];
  return { record: next, evict };
}

/** 播放信息里「续播缓存」那一行：「本机读 120 MB · 网络读 1.2 GB」；没用上写原因；没有是空串 */
export function resumeCacheText(status: Pick<VideoPlaybackResumeCacheStatus, "state" | "hitBytes" | "networkBytes" | "writeFailed"> | null): string {
  if (!status) return "";
  if (status.state === "bypassed") return "这次没用上";
  const parts = [`本机读 ${formatBytes(status.hitBytes) || "0 MB"}`, `网络读 ${formatBytes(status.networkBytes) || "0 MB"}`];
  if (status.writeFailed) parts.push("写入失败");
  return parts.join(" · ");
}

/** 设置页「续播缓存」那一行：「3 部 · 420 MB」 */
export function resumeUsageText(usage: { count: number; bytes: number }): string {
  return usage.count > 0 ? `${usage.count} 部 · ${formatBytes(usage.bytes) || "0 MB"}` : "没有";
}

/** 碰文件和存储的几样（App 里是 FileManager / Storage / Crypto，自测里换成假的） */
export interface ResumeCacheIo {
  /** Documents 的路径 */
  documents: string;
  exists(path: string): Promise<boolean>;
  createDirectory(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** 目录下的东西（名字或完整路径都行）；recursive = 连子目录 */
  list(path: string, recursive: boolean): Promise<string[]>;
  /** 文件多大；不是文件（目录）是 0 */
  fileSize(path: string): Promise<number>;
  load(): Readonly<Record<string, unknown>>;
  save(record: Record<string, number>): void;
  sha256(text: string): string;
  now(): number;
}

export class ResumeCacheStore {
  /** 正在用的目录（名字 → 几个播放流程在用） */
  private readonly using = new Map<string, number>();

  constructor(private readonly io: ResumeCacheIo) {}

  private get root(): string {
    return `${this.io.documents}/${RESUME_CACHE_DIR}`;
  }

  /**
   * 给这个版本一个目录（建好）、记下用过、删掉多出来的旧目录。返回交给 open 的选项和用完时调的 release；建不了是 null
   */
  async prepare(identity: string): Promise<{ options: VideoPlaybackResumeCacheOptions; release: () => void } | null> {
    try {
      const name = this.io.sha256(identity);
      const directory = `${this.root}/${name}`;
      if (!(await this.io.exists(directory))) await this.io.createDirectory(directory);
      this.using.set(name, (this.using.get(name) ?? 0) + 1);
      const { record, evict } = touchRecord(this.io.load(), name, this.io.now(), RESUME_CACHE_KEEP, new Set(this.using.keys()));
      this.io.save(record);
      for (const old of evict) await this.io.remove(`${this.root}/${old}`).catch(() => undefined);
      let released = false;
      return {
        options: { directory, maxBytes: RESUME_CACHE_BYTES },
        release: () => {
          if (released) return;
          released = true;
          const n = (this.using.get(name) ?? 1) - 1;
          if (n > 0) this.using.set(name, n);
          else this.using.delete(name);
        },
      };
    } catch {
      return null;
    }
  }

  /** 占了多少：几部、多少字节（读不出来的按 0） */
  async usage(): Promise<{ count: number; bytes: number }> {
    const dirs = await this.directories();
    let bytes = 0;
    for (const dir of dirs) {
      const files = await this.io.list(dir, true).catch(() => [] as string[]);
      for (const f of files) bytes += await this.io.fileSize(f.startsWith("/") ? f : `${dir}/${f}`).catch(() => 0);
    }
    return { count: dirs.length, bytes };
  }

  /** 清空（正在用的留着）；返回删了几部 */
  async clear(): Promise<number> {
    const dirs = await this.directories();
    let removed = 0;
    const record: Record<string, number> = {};
    const kept = this.io.load();
    for (const dir of dirs) {
      const name = dir.slice(dir.lastIndexOf("/") + 1);
      if (this.using.has(name)) {
        const at = kept[name];
        record[name] = typeof at === "number" ? at : this.io.now();
        continue;
      }
      try {
        await this.io.remove(dir);
        removed++;
      } catch {
        /* 删不掉的下次再说 */
      }
    }
    this.io.save(record);
    return removed;
  }

  /** 根目录下的每个版本目录（完整路径） */
  private async directories(): Promise<string[]> {
    if (!(await this.io.exists(this.root).catch(() => false))) return [];
    const items = await this.io.list(this.root, false).catch(() => [] as string[]);
    return items.map((n) => (n.startsWith("/") ? n : `${this.root}/${n}`));
  }
}
