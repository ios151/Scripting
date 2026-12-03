// 拖进度时的画面缩略图（2026-11-19 第 4 项「播放器」）：Emby 的 GET /Videos/{Id}/index.bif?Width=（媒体库开了视频缩略图提取才有）。
// BIF 是 Roku 定的格式，一个文件装着整部片的缩略图（JPEG）：
//   0–7    魔数 89 42 49 46 0D 0A 1A 0A
//   8–11   版本（小端 uint32，0）
//   12–15  张数 N
//   16–19  时间戳的单位（毫秒；0 当 1000）
//   20–63  保留
//   64 起  N+1 个索引项（时间戳 uint32、这张图在文件里的偏移 uint32）；最后一项时间戳是 0xFFFFFFFF，偏移 = 最后一张图的结尾
// 这里只读头和索引（纯逻辑，给 Uint8Array），按时间找哪一张；切图、变成 UIImage 在播放页（Data.slice + UIImage.fromData）。
// 离线自测见 _selftest/emby-player.test.ts。

export const BIF_HEADER_BYTES = 64;
const MAGIC = [0x89, 0x42, 0x49, 0x46, 0x0d, 0x0a, 0x1a, 0x0a];
/** 张数上限：两小时的片子每秒一张也才 7200 张；再多当成坏文件 */
const MAX_FRAMES = 100_000;

export interface BifHeader {
  count: number;
  /** 时间戳的单位（毫秒） */
  multiplierMs: number;
}

export interface BifFrame {
  /** 这张图是第几秒的画面 */
  time: number;
  /** 在文件里的位置（字节） */
  offset: number;
  length: number;
}

function u32(bytes: Uint8Array, at: number): number {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

/** 读文件头（前 64 字节）；不是 BIF / 版本不认识 / 张数不对返回 null */
export function readBifHeader(bytes: Uint8Array): BifHeader | null {
  if (bytes.length < BIF_HEADER_BYTES) return null;
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) return null;
  if (u32(bytes, 8) !== 0) return null;
  const count = u32(bytes, 12);
  if (count <= 0 || count > MAX_FRAMES) return null;
  return { count, multiplierMs: u32(bytes, 16) || 1000 };
}

/** 索引一共多少字节（从第 64 字节开始读这么多） */
export function bifIndexBytes(header: BifHeader): number {
  return 8 * (header.count + 1);
}

/**
 * 读索引（从第 64 字节开始的 bifIndexBytes 个字节）；totalLength = 整个文件多大。
 * 位置不对的（指到文件外、长度不是正数）跳过；一张能用的都没有返回 null
 */
export function readBifIndex(indexBytes: Uint8Array, header: BifHeader, totalLength: number): BifFrame[] | null {
  const need = bifIndexBytes(header);
  if (indexBytes.length < need) return null;
  const dataStart = BIF_HEADER_BYTES + need;
  const frames: BifFrame[] = [];
  for (let i = 0; i < header.count; i++) {
    const offset = u32(indexBytes, i * 8 + 4);
    const end = u32(indexBytes, (i + 1) * 8 + 4);
    if (offset < dataStart || end <= offset || end > totalLength) continue;
    frames.push({ time: (u32(indexBytes, i * 8) * header.multiplierMs) / 1000, offset, length: end - offset });
  }
  if (frames.length === 0) return null;
  return frames.sort((a, b) => a.time - b.time);
}

/** 第 seconds 秒该用哪一张：不晚于它的最后一张；比第一张还早就用第一张（二分找到头也落在第一张） */
export function bifFrameAt(frames: readonly BifFrame[], seconds: number): BifFrame | null {
  if (frames.length === 0 || !isFinite(seconds)) return null;
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid].time <= seconds) lo = mid;
    else hi = mid - 1;
  }
  return frames[lo];
}
