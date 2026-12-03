// 拖进度时的画面缩略图：下载 Emby 的 BIF 文件、按时间切出那一张 JPEG 变成 UIImage（读头和索引的纯逻辑在 core/bif.ts）。
//   - 第一次拖进度（拖进度条或横滑）时才下载，不跟正在放的片子抢网速；下载中、没有（404）、坏文件都只是不显示
//   - 换集、关页时还没下完的停掉（第六次审查）
//   - 整个文件留在内存里（两小时的片子几 MB），切过的图记最近 12 张

// fetch 和 AbortController 都从 "scripting" 拿：全局的 fetch 认的是另一份 AbortSignal 类型（IPA-Tool 也是这么用的）
import { AbortController, fetch } from "scripting";

import { BIF_HEADER_BYTES, bifFrameAt, bifIndexBytes, readBifHeader, readBifIndex, type BifFrame } from "../core/bif";

/** 请求的缩略图宽度（Emby 默认生成 320 宽的） */
export const BIF_WIDTH = 320;
const CACHE_SIZE = 12;
const TIMEOUT_SECONDS = 60;

export class ThumbStrip {
  private state: "idle" | "loading" | "ready" | "none" = "idle";
  private data: Data | null = null;
  private frames: BifFrame[] = [];
  private readonly cache = new Map<number, UIImage>();
  private readonly abort = new AbortController();
  private disposed = false;

  /** url：带令牌的 BIF 地址；userAgent：请求带的 UA（空串 = 不改） */
  constructor(
    private readonly url: string,
    private readonly userAgent: string,
  ) {}

  /** 第一次拖进度时调：下载、读索引（只下一次） */
  load(): void {
    if (this.state !== "idle" || this.disposed) return;
    this.state = "loading";
    void this.fetchStrip().then(
      (ok) => {
        if (!this.disposed) this.state = ok ? "ready" : "none";
      },
      () => {
        if (!this.disposed) this.state = "none";
      },
    );
  }

  /** 第 seconds 秒的缩略图；还没下好 / 没有是 null */
  imageAt(seconds: number): UIImage | null {
    const data = this.data;
    if (this.state !== "ready" || !data) return null;
    const frame = bifFrameAt(this.frames, seconds);
    if (!frame) return null;
    const hit = this.cache.get(frame.offset);
    if (hit) return hit;
    const image = UIImage.fromData(data.slice(frame.offset, frame.offset + frame.length));
    if (!image) return null;
    this.cache.set(frame.offset, image);
    if (this.cache.size > CACHE_SIZE) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    return image;
  }

  dispose(): void {
    this.disposed = true;
    if (this.state === "loading") this.abort.abort(); // 还在下：停掉，别接着占网速
    this.data = null;
    this.frames = [];
    this.cache.clear();
  }

  private async fetchStrip(): Promise<boolean> {
    const response = await fetch(this.url, { headers: this.userAgent ? { "User-Agent": this.userAgent } : {}, timeout: TIMEOUT_SECONDS, signal: this.abort.signal });
    if (!response.ok || this.disposed) return false;
    const data = await response.data();
    if (this.disposed) return false;
    const head = data.slice(0, BIF_HEADER_BYTES).toUint8Array();
    const header = head ? readBifHeader(head) : null;
    if (!header) return false;
    const index = data.slice(BIF_HEADER_BYTES, BIF_HEADER_BYTES + bifIndexBytes(header)).toUint8Array();
    const frames = index ? readBifIndex(index, header, data.size) : null;
    if (!frames) return false;
    this.data = data;
    this.frames = frames;
    return true;
  }
}
