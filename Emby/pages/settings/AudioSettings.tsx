// 设置 › 音频：输出声道。出声设备只有两个声道（本机扬声器、有线耳机……）时原生解码按立体声出，这两项不生效（见 core/audioroute.ts）。

import { Toggle } from "scripting";

import { SettingsList, SettingsSection, useSettings } from "./parts";

export function AudioSettings() {
  const [s, set] = useSettings();
  return (
    <SettingsList title="音频">
      <SettingsSection title="输出" footer="本机扬声器和有线耳机按立体声输出">
        <Toggle title="空间音频（7.1.4）" value={s.spatialAudio} onChanged={(spatialAudio: boolean) => set({ spatialAudio })} />
        <Toggle title="多声道输出" value={s.multichannel} onChanged={(multichannel: boolean) => set({ multichannel })} />
      </SettingsSection>
    </SettingsList>
  );
}
