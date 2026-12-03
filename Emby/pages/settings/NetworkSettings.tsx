// 设置 › 网络：请求的 User-Agent（登录、浏览、播放、字幕、缓存都用它）。

import { userAgentOf, type Settings } from "../../core/settings";
import { OptionPicker, SettingsList, SettingsSection, useSettings } from "./parts";

const UA_OPTIONS: { value: Settings["playerUA"]; label: string }[] = [
  { value: "senplayer", label: "SenPlayer" },
  { value: "default", label: "系统默认" },
];

export function NetworkSettings() {
  const [s, set] = useSettings();
  return (
    <SettingsList title="网络">
      <SettingsSection title="请求标识" footer={userAgentOf(s.playerUA) || "使用系统默认 User-Agent"}>
        <OptionPicker title="User-Agent" value={s.playerUA} options={UA_OPTIONS} onChange={(playerUA) => set({ playerUA })} />
      </SettingsSection>
    </SettingsList>
  );
}
