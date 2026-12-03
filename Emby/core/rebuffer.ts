// 缓冲：交给播放器的缓冲设置（open 的 buffering）、卡了几次的统计、进度条下面和播放信息里的字。
//
// 经过：11-19 用户「播放的时候一直跳暂停，好像没有那种预缓存的效果」，这里写过一套「卡住时替播放器暂停、攒够几秒再放」
// （RebufferHold：5 秒起翻倍、看缓冲涨不涨……）；同晚的新包有了往前缓冲，那套改成默认关。
// 2026-11-28 新包的 open 有了 buffering（文档 video_playback「打开与控制」）：
//   - preferredForwardBufferDuration（默认 3）：开播、断供后恢复要攒够几秒——播放器自己等，替它暂停那套删了；
//     设置「卡顿时预缓冲」改成把它调到 REBUFFER_SECONDS（一下一下的卡顿变成少数几次稍长的等待，ExoPlayer 卡顿后也要攒够 5 秒）
//   - maxBufferDuration（默认 30）：往前最多读几秒，低于一半接着读（设置「预读时长」，原来的 forwardBufferDuration 没了）
//   - fastStart（默认关）：开播和跳转后少攒一点就放，断供后照常按上面的目标（设置「起播更快」）
//   - 原生和转封装在前台手动暂停后也会接着往前读（以前原生一暂停就不读）
// 纯逻辑，离线自测见 _selftest/emby-rebuffer.test.ts。

/** 播放器快照里用得到的几项（state / progress 事件都带） */
export interface BufferSnapshot {
  position?: number;
  /** 当前位置之后连续能放到片子的第几秒 */
  bufferedUntil?: number;
  duration?: number | null;
}

export interface StallStats {
  /** 卡了几次（缓冲见底的那种） */
  count: number;
  /** 一共卡了多久（毫秒；正在卡的这次还没算进来） */
  ms: number;
}

/** 「卡顿时预缓冲」打开时：开播、断供后攒够这么多秒再放（播放器默认 3 秒） */
export const REBUFFER_SECONDS = 10;
/** 缓冲领先不到这么多秒算「见底」 */
export const STARVED_SECONDS = 1;
/** 离片尾这么近（秒）就不算卡住（放完了） */
const END_SLACK_SECONDS = 2;

/** 设置里和缓冲有关的三项 */
export interface BufferingPrefs {
  /** 往前最多读几秒（maxBufferDuration）；0 / 不填 = 播放器默认（30 秒） */
  maxBuffer?: number;
  /** 卡住后多攒一会儿再放（preferredForwardBufferDuration 调到 REBUFFER_SECONDS） */
  rebuffer?: boolean;
  /** 开播和跳转后少攒一点就放（fastStart） */
  quickStart?: boolean;
}

/** 交给 open 的 buffering；三项都照默认时是 undefined（不传这一项） */
export function bufferingOf(prefs: BufferingPrefs): VideoPlaybackBufferingOptions | undefined {
  const max = typeof prefs.maxBuffer === "number" && isFinite(prefs.maxBuffer) && prefs.maxBuffer > 0 ? prefs.maxBuffer : 0;
  const out: { preferredForwardBufferDuration?: number; maxBufferDuration?: number; fastStart?: boolean } = {};
  if (max > 0) out.maxBufferDuration = max;
  // 文档：首选时长不能大于上水位。上水位设得比目标还小（10 秒那档）时按上水位
  if (prefs.rebuffer) out.preferredForwardBufferDuration = max > 0 ? Math.min(REBUFFER_SECONDS, max) : REBUFFER_SECONDS;
  if (prefs.quickStart) out.fastStart = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 缓冲比播放位置领先几秒；快照里没有 / 不对是 null */
export function aheadOf(snap: BufferSnapshot): number | null {
  const b = snap.bufferedUntil;
  const p = snap.position;
  if (typeof b !== "number" || typeof p !== "number" || !isFinite(b) || !isFinite(p) || !(b > 0)) return null;
  return Math.max(0, b - p);
}

/** 秒数给人看：10 秒以下带一位小数 */
function secondsText(s: number): string {
  return s < 10 ? s.toFixed(1) : String(Math.floor(s));
}

/** 一段时长给人看：一分钟以下「3.2 秒」「28 秒」，一分钟以上「2 分 5 秒」、整分「2 分钟」 */
export function leadText(seconds: number): string {
  if (seconds < 60) return `${secondsText(seconds)} 秒`;
  const total = Math.floor(seconds);
  const rest = total % 60;
  return rest > 0 ? `${Math.floor(total / 60)} 分 ${rest} 秒` : `${total / 60} 分钟`;
}

/** 播放中卡住时转圈下面那行：「已缓冲 3.2 秒」；不知道是空串 */
export function bufferText(ahead: number | null): string {
  return ahead === null || !isFinite(ahead) ? "" : `已缓冲 ${leadText(ahead)}`;
}

/** 播放信息里「缓冲」那一行：「领先 12 秒」（播放器往前读了多少看这里）；不知道是空串 */
export function aheadText(ahead: number | null): string {
  return ahead === null || !isFinite(ahead) ? "" : `领先 ${leadText(ahead)}`;
}

/** 整个文件就在本机：本机缓存（预加载 / 缓存后播放下好的）、本机文件；在线放是 null */
export type LocalKind = "cache" | "file" | null;

/**
 * 进度条下面左边那行小字（2026-11-19 用户：进度条要看得出缓存了多少，「这样我才知道预缓存到底有没有用」）：
 *   放的是本机缓存 →「本机缓存」（进度条整条画成已缓冲）；本机文件不写；
 *   在线放 → 缓冲比播放位置领先多少「已缓冲 28 秒」，读到片尾了「已缓冲到片尾」；
 *   播放器没报、正在跳转（报的还是跳之前的缓冲）→ 空串
 */
export function bufferCaption(snap: BufferSnapshot & { state?: string }, local: LocalKind): string {
  if (local === "cache") return "本机缓存";
  if (local === "file" || snap.state === "seeking") return "";
  const ahead = aheadOf(snap);
  if (ahead === null) return "";
  const duration = snap.duration;
  if (typeof duration === "number" && duration > 0 && (snap.bufferedUntil as number) >= duration - END_SLACK_SECONDS) return "已缓冲到片尾";
  return `已缓冲 ${leadText(ahead)}`;
}

/** 播放信息里「卡顿」那一行：「3 次 · 共 12 秒」；没卡过是空串 */
export function stallText(stats: StallStats): string {
  return stats.count > 0 ? `${stats.count} 次 · 共 ${Math.round(stats.ms / 1000)} 秒` : "";
}

/**
 * 卡了几次、一共多久：放着放着（playing）掉进缓冲、缓冲见底（领先不到 1 秒）的才算——缓冲还有却卡了不是网速的事；
 * 跳转、暂停后的缓冲不算；快放完的不算。离开缓冲（放起来、暂停、跳转、出错……）这次就算完
 */
export class StallCounter {
  private prev = "";
  /** 最近一次快照的缓冲领先（秒）；不知道是 NaN */
  private ahead = NaN;
  private count = 0;
  private ms = 0;
  /** 这次卡顿开始的时刻；null = 没在卡 */
  private since: number | null = null;

  constructor(private readonly now: () => number) {}

  get stats(): StallStats {
    return { count: this.count, ms: this.ms };
  }

  /** 换了片源（重新打开）：从头算 */
  reset(): void {
    this.prev = "";
    this.ahead = NaN;
    this.count = 0;
    this.ms = 0;
    this.since = null;
  }

  /** 定期的进度（progress 事件）：记下缓冲领先多少 */
  onProgress(snap: BufferSnapshot): void {
    this.see(snap);
  }

  /** 播放器状态变了（state 事件，带快照）；返回统计变没变（变了才写进状态） */
  onState(state: string, snap?: BufferSnapshot): boolean {
    const before = this.prev;
    this.prev = state;
    if (snap) this.see(snap);
    if (this.since !== null) {
      if (state === "buffering") return false;
      this.ms += Math.max(0, this.now() - this.since);
      this.since = null;
      return true;
    }
    if (before !== "playing" || state !== "buffering" || !this.starved(snap)) return false;
    this.count++;
    this.since = this.now();
    return true;
  }

  private see(snap: BufferSnapshot): void {
    const ahead = aheadOf(snap);
    if (ahead !== null) this.ahead = ahead; // 这次快照没带缓冲位置：用上一次的
  }

  /** 缓冲见底了（快放完的不算；不知道缓冲位置的不算） */
  private starved(snap?: BufferSnapshot): boolean {
    if (!isFinite(this.ahead)) return false;
    const d = snap?.duration;
    const p = snap?.position;
    if (typeof d === "number" && d > 0 && typeof p === "number" && p >= d - END_SLACK_SECONDS) return false;
    return this.ahead < STARVED_SECONDS;
  }
}
