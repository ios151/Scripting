// 设置 › 设备能力：Scripting 报告的播放能力（不代表显示器、耳机、功放都支持）。

import { Text, useMemo } from "scripting";

import { playbackAvailable, readCaps } from "../runtime";
import { SettingsList, SettingsSection, StatusRow } from "./parts";

export function DeviceSettings() {
  const caps = useMemo(() => (playbackAvailable() ? readCaps() : null), []);
  return (
    <SettingsList title="设备能力">
      {caps ? (
        [
          <SettingsSection key="video" title="视频" footer={caps.native || !caps.nativeReason ? undefined : <Text>{caps.nativeReason}</Text>}>
            <StatusRow title="原生解码" ok={caps.native} />
            <StatusRow title="双层杜比视界（P7）" ok={caps.dualLayerDolby} />
            <StatusRow title="画中画" ok={caps.nativePictureInPicture} />
          </SettingsSection>,
          <SettingsSection key="audio" title="音频">
            <StatusRow title="TrueHD 全景声（7.1.4）" ok={caps.trueHDAtmosSpatial} />
            <StatusRow title="DTS:X（7.1.4）" ok={caps.dtsXSpatial} />
          </SettingsSection>,
        ]
      ) : (
        <SettingsSection>
          <Text foregroundStyle="secondaryLabel">当前 Scripting 版本不支持新播放器</Text>
        </SettingsSection>
      )}
    </SettingsList>
  );
}
