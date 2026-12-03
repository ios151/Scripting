// 设置 › 播放：播放行为与控件。

import { Toggle } from "scripting";

import { SKIP_OPTIONS, SPEEDS, TRANSPORT_OPTIONS, type Settings } from "../../core/settings";
import { officialPlayerAvailable } from "../runtime";
import { OptionPicker, SettingsList, SettingsSection, useSettings } from "./parts";

const SPEED_OPTIONS = SPEEDS.map((r) => ({ value: r, label: `${r}×` }));
const SKIP_CHOICES = SKIP_OPTIONS.map((n) => ({ value: n, label: `${n} 秒` }));
const PLAYER_UI_OPTIONS: { value: Settings["playerUI"]; label: string }[] = [
  { value: "custom", label: "自定义" },
  { value: "official", label: "Scripting 内置" },
];

export function PlaybackSettings() {
  const [s, set] = useSettings();
  return (
    <SettingsList title="播放">
      <SettingsSection title="常规" footer="跳过片头需服务器开启片头检测">
        <OptionPicker title="默认倍速" value={s.speed} options={SPEED_OPTIONS} onChange={(speed) => set({ speed })} />
        <Toggle title="自动播放下一集" value={s.autoNext} onChanged={(autoNext: boolean) => set({ autoNext })} />
        <Toggle title="自动跳过片头" value={s.autoSkipIntro} onChanged={(autoSkipIntro: boolean) => set({ autoSkipIntro })} />
        <Toggle title="后台播放音频" value={s.backgroundAudio} onChanged={(backgroundAudio: boolean) => set({ backgroundAudio })} />
      </SettingsSection>
      <SettingsSection title="控制">
        <OptionPicker title="快进 / 快退" value={s.skipSeconds} options={SKIP_CHOICES} onChange={(skipSeconds) => set({ skipSeconds })} />
        <OptionPicker title="控件位置" value={s.transport} options={TRANSPORT_OPTIONS} onChange={(transport) => set({ transport })} />
        {officialPlayerAvailable() ? <OptionPicker title="播放界面" value={s.playerUI} options={PLAYER_UI_OPTIONS} onChange={(playerUI) => set({ playerUI })} /> : null}
      </SettingsSection>
    </SettingsList>
  );
}
