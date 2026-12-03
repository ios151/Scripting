// 音轨 / 字幕的语言名：认得的三字母 / 两字母代码换成中文，服务器给了显示名就用显示名。离线自测见 _selftest/emby-core.test.ts。

import type { MediaStream } from "./types";

const LANG_NAMES: Record<string, string> = {
  chi: "中文",
  zho: "中文",
  zh: "中文",
  chs: "简体中文",
  cht: "繁体中文",
  eng: "英语",
  en: "英语",
  jpn: "日语",
  ja: "日语",
  kor: "韩语",
  ko: "韩语",
  fre: "法语",
  fra: "法语",
  ger: "德语",
  deu: "德语",
  spa: "西班牙语",
  ita: "意大利语",
  rus: "俄语",
  por: "葡萄牙语",
  tha: "泰语",
  und: "",
};

export function languageName(stream: Pick<MediaStream, "Language" | "DisplayLanguage"> | null | undefined): string {
  const code = (stream?.Language ?? "").trim().toLowerCase();
  if (code && code in LANG_NAMES) return LANG_NAMES[code];
  return (stream?.DisplayLanguage ?? stream?.Language ?? "").trim();
}
