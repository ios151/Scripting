// 播放页的实时网速（估算；2026-11-18 用户：播放时要显示实时网速）。
// Scripting 的播放器不给「下载了多少字节」，只在 progress 事件里给「缓冲到片子的第几秒」（bufferedUntil）。
// 下载的数据量 ≈ 缓冲往前推进的片长 × 码率：稳定播放时缓冲跟着播放走，网速 ≈ 码率；缓冲满了播放器停下不下，网速 ≈ 0；
// 拖进度后缓冲位置会跳，那一段不算（页面在跳转时 reset，这里也防一手：正在跳转、往回跳、一下跳太远都当成断开重算）。
// 不算的：放的是本机的（缓存、文件，读盘快得离谱，不是网速）；整段都缓冲好了（下完了，一直写 0 不像话）。
// 码率按片源的总码率（服务器转码时按转码的码率）。只是估算：码率是平均值，画面复杂的段落实际会高一些。
// 纯逻辑，离线自测见 _selftest/emby-ui.test.ts。

export interface SpeedSample {
  /** 毫秒 */
  at: number;
  /** 缓冲到片子的第几秒 */
  bufferedUntil: number;
}

/** 两次读数之间缓冲最多推进这么多秒，再多就当成跳转（2 分钟片子在一次读数间隔里下完，不像正常下载） */
const MAX_JUMP_SECONDS = 120;
/** 至少看这么长一段才给结果（太短抖得厉害） */
const MIN_SPAN_MS = 1000;
/** 缓冲到离片尾这么近（秒）就算整段下完了 */
const END_SLACK_SECONDS = 1;

/** 这次读数时播放器的情况（都来自 progress 事件的快照和播放流程的状态） */
export interface SpeedContext {
  /** 片长（秒）；不知道是 null */
  duration?: number | null;
  /** 正在跳转：缓冲位置会乱跳 */
  seeking?: boolean;
  /** 放的是本机的（缓存、文件）：不走网络 */
  local?: boolean;
}

export class SpeedMeter {
  private samples: SpeedSample[] = [];

  /** windowMs：按最近这么长的一段算（越长越平滑、越慢跟上变化） */
  constructor(private readonly windowMs = 3000) {}

  /** 跳转、换片源时清掉 */
  reset(): void {
    this.samples = [];
  }

  /** 新的一次读数（bitrate：bit/s）；返回估算的网速（bit/s），还算不出来 / 不该显示是 null */
  push(at: number, bufferedUntil: number, bitrate: number, ctx: SpeedContext = {}): number | null {
    const finished = !!ctx.duration && ctx.duration > 0 && bufferedUntil >= ctx.duration - END_SLACK_SECONDS;
    if (ctx.local || ctx.seeking || finished || !(bufferedUntil > 0) || !isFinite(bufferedUntil)) {
      this.samples = []; // 本机的 / 在跳转 / 下完了 / 播放器没给缓冲位置：不显示，之后从头算
      return null;
    }
    const last = this.samples[this.samples.length - 1];
    if (last && (bufferedUntil < last.bufferedUntil || bufferedUntil - last.bufferedUntil > MAX_JUMP_SECONDS || at <= last.at)) {
      this.samples = []; // 往回跳 / 一下跳太远 / 时钟不对：从这里重新算
    }
    this.samples.push({ at, bufferedUntil });
    while (this.samples.length > 2 && at - this.samples[1].at >= this.windowMs) this.samples.shift();
    const first = this.samples[0];
    const span = at - first.at;
    if (bitrate <= 0 || span < MIN_SPAN_MS) return null;
    return ((bufferedUntil - first.bufferedUntil) / (span / 1000)) * bitrate;
  }
}

/** 网速给人看：「2.3 MB/s」「850 KB/s」（1 KB = 1024 字节）；算不出来是空串 */
export function speedText(bitsPerSecond: number | null): string {
  if (bitsPerSecond === null || !isFinite(bitsPerSecond) || bitsPerSecond < 0) return "";
  const bytes = bitsPerSecond / 8;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB/s`;
  return `${Math.round(bytes / 1024)} KB/s`;
}

/**
 * 按哪个码率算（bit/s）：服务器转码的按转码地址里的 VideoBitrate + AudioBitrate（没有就看 MaxStreamingBitrate），
 * 直连的按片源的总码率；都不知道是 0（算不出网速）
 */
export function streamBitrate(sourceBitrate: number | undefined, transcodingUrl: string | null): number {
  if (transcodingUrl) {
    const q = (name: string) => {
      const m = new RegExp(`[?&]${name}=(\\d+)`, "i").exec(transcodingUrl);
      return m ? Number(m[1]) : 0;
    };
    const parts = q("VideoBitrate") + q("AudioBitrate");
    return parts > 0 ? parts : q("MaxStreamingBitrate");
  }
  return sourceBitrate && sourceBitrate > 0 ? sourceBitrate : 0;
}
