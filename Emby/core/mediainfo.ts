// 媒体信息：详情页的「媒体信息」卡片、播放页「播放信息」里的视频 / 音频 / 字幕 / 来源。
// 2026-11-18 用户要求：视频、音频、来源、「那个服」都要展示，不要显示线路——所以「来源」只写服务器名（Emby 的
// ServerName）、版本名、文件名（本地文件才写，只取最后一段）、格式 / 大小 / 码率，不写任何地址、域名、路径。
// 这里是服务器说的（MediaSource / MediaStream）；实际放出来是什么见 output.ts。纯逻辑，离线自测见 _selftest/emby-ui.test.ts。

import { audioLabel, dolbyVisionLabel, hdrLabel, resolutionLabel, spatialFormatOf, streamsOf, videoCodecName, videoFactsOf } from "./dolby";
import { languageName } from "./lang";
import { subtitleChoices } from "./tracks";
import type { MediaSource, MediaStream } from "./types";

export interface InfoRow {
  label: string;
  value: string;
  /** 杜比视界 / 全景声：用金色强调 */
  highlight?: boolean;
}

export interface InfoSection {
  title: string;
  rows: InfoRow[];
}

export interface MediaInfoOptions {
  /** 服务器名：用户说的「那个服」 */
  serverName: string;
  /** 正在用的音轨；不给就写默认的那条 */
  audioIndex?: number | null;
  /** 正在显示的字幕（-1 = 关）；不给就不写「当前」 */
  subtitleIndex?: number | null;
}

export function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !(bytes > 0)) return "";
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(gb >= 100 ? 0 : 1)} GB`;
  const mb = bytes / 1024 ** 2;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

export function formatBitrate(bps: number | undefined): string {
  if (typeof bps !== "number" || !(bps > 0)) return "";
  return bps >= 1_000_000 ? `${(bps / 1_000_000).toFixed(1)} Mbps` : `${Math.round(bps / 1000)} kbps`;
}

export function formatFrameRate(fps: number | undefined): string {
  if (typeof fps !== "number" || !(fps > 0)) return "";
  return `${Number(fps.toFixed(3))} fps`;
}

/** 文件名：只取路径最后一段；网络地址（strm 指向的直链、网盘）不写——那就是线路 */
export function fileNameOf(source: MediaSource): string {
  const path = (source.Path ?? "").trim();
  if (!path || /^[a-z][a-z0-9+.-]*:/i.test(path.replace(/^[a-z]:[\\/]/i, "")) || (source.Protocol && source.Protocol !== "File")) return "";
  return path.split(/[\\/]/).pop() ?? "";
}

function row(label: string, value: string, highlight = false): InfoRow | null {
  const v = value.trim();
  return v ? { label, value: v, ...(highlight ? { highlight } : {}) } : null;
}

function section(title: string, rows: (InfoRow | null)[]): InfoSection | null {
  const kept = rows.filter((r): r is InfoRow => r !== null);
  return kept.length > 0 ? { title, rows: kept } : null;
}

function join(parts: (string | undefined)[], sep = " · "): string {
  return parts.map((p) => (p ?? "").trim()).filter(Boolean).join(sep);
}

function videoSection(stream: MediaStream | undefined): InfoSection | null {
  const facts = videoFactsOf(stream);
  if (!stream || !facts) return null;
  const size = facts.width > 0 && facts.height > 0 ? `${facts.width}×${facts.height}` : "";
  const base = facts.dv && facts.baseLayer ? `兼容 ${hdrLabel(facts.baseLayer)}` : "";
  return section("视频", [
    row("分辨率", join([size, resolutionLabel(facts.width, facts.height)])),
    row("编码", join([facts.codec ? videoCodecName(facts.codec) : "", stream.Profile, facts.bitDepth > 0 ? `${facts.bitDepth}bit` : ""])),
    row("动态范围", facts.dv ? join([dolbyVisionLabel(facts.dv), base]) : hdrLabel(facts.hdr), facts.dv !== null),
    row("帧率", formatFrameRate(stream.RealFrameRate ?? stream.AverageFrameRate)),
    row("码率", formatBitrate(stream.BitRate)),
  ]);
}

function audioSection(source: MediaSource, audioIndex: number | null | undefined): InfoSection | null {
  const audios = streamsOf(source, "Audio");
  if (audios.length === 0) return null;
  const wanted = audioIndex ?? source.DefaultAudioStreamIndex;
  const a = audios.find((s) => s.Index === wanted) ?? audios.find((s) => s.IsDefault) ?? audios[0];
  const rate = typeof a.SampleRate === "number" && a.SampleRate > 0 ? `${Number((a.SampleRate / 1000).toFixed(1))} kHz` : "";
  return section("音频", [
    row("音轨", join([languageName(a), a.Title, audioLabel(a)]), spatialFormatOf(a) !== null),
    row("采样", join([rate, typeof a.BitDepth === "number" && a.BitDepth > 0 ? `${a.BitDepth}bit` : ""])),
    row("码率", formatBitrate(a.BitRate)),
    audios.length > 1 ? row("数量", `共 ${audios.length} 条`) : null,
  ]);
}

function subtitleSection(source: MediaSource, subtitleIndex: number | null | undefined): InfoSection | null {
  const choices = subtitleChoices(source);
  if (choices.length === 0) return null;
  const languages = [...new Set(choices.map((c) => c.language).filter(Boolean))];
  const bitmap = choices.filter((c) => !c.text).length;
  const current = typeof subtitleIndex === "number" ? (subtitleIndex < 0 ? "关闭" : choices.find((c) => c.index === subtitleIndex)?.label ?? "关闭") : "";
  return section("字幕", [
    row("当前", current),
    row("数量", `共 ${choices.length} 条${bitmap > 0 ? `（图形字幕 ${bitmap} 条）` : ""}`),
    row("语言", languages.slice(0, 6).join("、") + (languages.length > 6 ? " 等" : "")),
  ]);
}

function sourceSection(source: MediaSource, serverName: string): InfoSection | null {
  const file = fileNameOf(source);
  const name = (source.Name ?? "").trim();
  // 版本名常常就是去掉扩展名的文件名：重复了就不写；像地址的也不写
  const version = name && !/:\/\//.test(name) && !(file && file.startsWith(name)) ? name : "";
  const container = (source.Container ?? "").split(",")[0].trim().toUpperCase();
  const bitrate = formatBitrate(source.Bitrate);
  return section("来源", [
    row("服务器", serverName),
    row("版本", version),
    row("文件", file),
    row("格式", join([container, formatBytes(source.Size), bitrate ? `总码率 ${bitrate}` : ""])),
  ]);
}

/** 视频 / 音频 / 字幕 / 来源（没有内容的段落不出现） */
export function mediaInfoSections(source: MediaSource | null | undefined, options: MediaInfoOptions): InfoSection[] {
  if (!source) return [];
  return [
    videoSection(streamsOf(source, "Video")[0]),
    audioSection(source, options.audioIndex),
    subtitleSection(source, options.subtitleIndex),
    sourceSection(source, options.serverName),
  ].filter((s): s is InfoSection => s !== null);
}
