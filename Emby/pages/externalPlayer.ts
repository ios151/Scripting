// 用别的播放器打开（拼地址的纯逻辑在 core/external.ts）：播放页「更多」和详情页右上角共用。
// 选「自定义」而地址还没填：就地弹输入框，填好直接用，也存进设置（设置页能改）。

import { EXTERNAL_TEMPLATE_EXAMPLE, hasPlaceholder, launchFailedText, launchUrl, type ExternalPlayerId } from "../core/external";
import { runtime, showToast } from "./runtime";

/** 自定义播放器的输入框：问地址（设置页也用它） */
export async function askExternalTemplate(): Promise<string | null> {
  const rt = runtime();
  const next = await Dialog.prompt({
    title: "自定义播放器的地址",
    message: "用 {url} 代表片子的地址（会编码）\n要原样的地址用 {raw}",
    placeholder: EXTERNAL_TEMPLATE_EXAMPLE,
    defaultValue: rt.settings.value.externalTemplate,
    confirmLabel: "保存",
    cancelLabel: "取消",
    keyboardType: "URL",
  });
  if (next === null) return null;
  if (next.trim() && !hasPlaceholder(next)) {
    showToast("地址里要有 {url} 或 {raw}");
    return null;
  }
  return rt.settings.update({ externalTemplate: next }).externalTemplate;
}

/**
 * 交给这个播放器放。media：片子的地址；subtitle：外挂字幕的地址（只有 SenPlayer 带）。
 * 返回打没打开（没装这个 App、地址格式不对时 Safari.openURL 回 false，这里提示出来）
 */
export async function openInExternal(id: ExternalPlayerId, media: string, options: { title?: string; subtitle?: string } = {}): Promise<boolean> {
  if (!media) {
    showToast("这个片子还没有能交出去的地址");
    return false;
  }
  let template = runtime().settings.value.externalTemplate;
  if (id === "custom" && !hasPlaceholder(template)) {
    const saved = await askExternalTemplate();
    if (saved === null || !hasPlaceholder(saved)) return false;
    template = saved;
  }
  const url = launchUrl(id, media, { template, title: options.title, subtitle: options.subtitle });
  if (!url) {
    showToast(launchFailedText(id));
    return false;
  }
  const ok = await Safari.openURL(url).catch(() => false);
  if (!ok) showToast(launchFailedText(id));
  return ok;
}
