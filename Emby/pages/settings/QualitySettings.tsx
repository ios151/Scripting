// 设置 › 画质与解码：码率上限、转码确认、首选解码、杜比视界与全景声的取舍。

import { Toggle } from "scripting";

import { BITRATE_OPTIONS, type Settings } from "../../core/settings";
import { OptionPicker, SettingsList, SettingsSection, useSettings } from "./parts";

const DECODER_OPTIONS = [
  { value: "native", label: "原生" },
  { value: "system", label: "系统" },
] as const;

const CONFLICT_OPTIONS: { value: Settings["conflict"]; label: string }[] = [
  { value: "video", label: "杜比视界" },
  { value: "audio", label: "全景声" },
];

export function QualitySettings() {
  const [s, set] = useSettings();
  return (
    <SettingsList title="画质与解码">
      <SettingsSection title="画质">
        <OptionPicker title="码率上限" value={s.maxBitrate} options={BITRATE_OPTIONS} onChange={(maxBitrate) => set({ maxBitrate })} />
        <Toggle title="转码前确认" value={s.askBeforeTranscode} onChanged={(askBeforeTranscode: boolean) => set({ askBeforeTranscode })} />
      </SettingsSection>
      <SettingsSection title="解码">
        <OptionPicker title="首选解码" value={s.fastStart ? "native" : "system"} options={DECODER_OPTIONS} onChange={(v) => set({ fastStart: v === "native" })} />
      </SettingsSection>
      <SettingsSection title="杜比视界与全景声">
        <OptionPicker title="无法兼顾时保留" value={s.conflict} options={CONFLICT_OPTIONS} onChange={(conflict) => set({ conflict })} />
      </SettingsSection>
    </SettingsList>
  );
}
