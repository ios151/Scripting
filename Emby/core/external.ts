// 用别的播放器打开（2026-11-19 第 4 项「播放器」）：把片子的地址交给 SenPlayer / Infuse / VLC / nPlayer，或者自定义的 URL Scheme。
// 写法照 JavBus 的 core/player.ts（它照的是 One-ipa 的 ExternalPlayer.swift）：Infuse / SenPlayer / VLC 用 `?url=` 带编码后的地址，
// nPlayer 是在原地址前面加 `nplayer-`，自定义模板里 `{url}` 换成编码后的地址、`{raw}` 换成原样地址。
// SenPlayer 多带片名（name）和外挂字幕（sub）：参数名是它公开的 URL Scheme 里的（url / name / ua / sub / saveURL）。
// 交出去的地址：媒体库的片子给服务器的直放地址（带令牌，不带这次播放的 PlaySessionId；跳转到网盘 / CDN 让对方自己跟），
// 直接放的链接给原链接，本机文件给不了（别的 App 读不到这个脚本的文件）。
// 别的播放器用它自己的 User-Agent：按 UA 拦播放器的服务器，可能只有 SenPlayer 放得了。进度也同步不回 Emby。
// 纯逻辑，真正打开在 PlayerPage / DetailPage（Safari.openURL）。离线自测见 _selftest/emby-player.test.ts。

export type ExternalPlayerId = "senplayer" | "infuse" | "vlc" | "nplayer" | "custom";

export const EXTERNAL_PLAYERS: { id: ExternalPlayerId; title: string }[] = [
  { id: "senplayer", title: "SenPlayer" },
  { id: "infuse", title: "Infuse" },
  { id: "vlc", title: "VLC" },
  { id: "nplayer", title: "nPlayer" },
  { id: "custom", title: "自定义" },
];

/** 自定义地址输入框里的灰色例子（也是界面上唯一的例子）：演示 `{url}` 放哪 */
export const EXTERNAL_TEMPLATE_EXAMPLE = "senplayer://x-callback-url/play?url={url}";

/** 模板里有没有 `{url}` 或 `{raw}`：一个都没有就没地方放片子的地址（写死一个地址的话每部片打开的都是同一个） */
export function hasPlaceholder(template: string): boolean {
  return /\{(?:url|raw)\}/.test(template);
}

/** 当查询参数的值：除了字母数字和 `-._~` 全部百分号编码（encodeURIComponent 放过的 `! ' ( ) *` 也编码） */
export function encodeQueryValue(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export interface LaunchOptions {
  /** 自定义播放器的模板（设置里填的） */
  template?: string;
  /** 外挂字幕的地址（只有 SenPlayer 带） */
  subtitle?: string;
  /** 片名（只有 SenPlayer 带） */
  title?: string;
}

/** 这个播放器的启动地址；自定义的模板没有占位符（或者没填）返回 null */
export function launchUrl(player: ExternalPlayerId, media: string, options: LaunchOptions = {}): string | null {
  const encoded = encodeQueryValue(media);
  switch (player) {
    case "senplayer": {
      const name = options.title?.trim() ? `&name=${encodeQueryValue(options.title.trim())}` : "";
      const sub = options.subtitle ? `&sub=${encodeQueryValue(options.subtitle)}` : "";
      return `senplayer://x-callback-url/play?url=${encoded}${name}${sub}`;
    }
    case "infuse":
      return `infuse://x-callback-url/play?url=${encoded}`;
    case "vlc":
      return `vlc-x-callback://x-callback-url/stream?url=${encoded}`;
    case "nplayer":
      return `nplayer-${media}`;
    case "custom": {
      const text = (options.template ?? "").trim();
      if (!hasPlaceholder(text)) return null;
      // 用函数替换：地址里的 `$&` 之类不会被当成替换模式
      return text.replace(/\{(url|raw)\}/g, (_whole, key: string) => (key === "url" ? encoded : media));
    }
  }
}

/** 打不开时的提示：「没装 Infuse，或者它打不开这个地址」 */
export function launchFailedText(player: ExternalPlayerId): string {
  const name = EXTERNAL_PLAYERS.find((p) => p.id === player)?.title ?? "这个播放器";
  return player === "custom" ? "自定义的播放器没打开：看看地址填对了没有" : `没打开 ${name}：可能没装`;
}
