// 设置 › 外部播放器：自定义播放器的 URL 模板（SenPlayer / Infuse / VLC / nPlayer 内置，不用设置）。

import { Button, HStack, Spacer, Text } from "scripting";

import { askExternalTemplate } from "../externalPlayer";
import { SettingsList, SettingsSection, useSettings } from "./parts";

export function ExternalSettings() {
  const [s, set] = useSettings();
  return (
    <SettingsList title="外部播放器">
      <SettingsSection title="内置">
        {["SenPlayer", "Infuse", "VLC", "nPlayer"].map((name) => (
          <Text key={name}>{name}</Text>
        ))}
      </SettingsSection>
      <SettingsSection title="自定义" footer={"{url} 为编码后的视频地址，{raw} 为原始地址"}>
        <Button buttonStyle="plain" action={() => void askExternalTemplate()}>
          <HStack frame={{ maxWidth: "infinity" }} contentShape="rect">
            <Text foregroundStyle="label">URL 模板</Text>
            <Spacer />
            <Text foregroundStyle="secondaryLabel" lineLimit={1} truncationMode="middle">
              {s.externalTemplate || "未设置"}
            </Text>
          </HStack>
        </Button>
        {s.externalTemplate ? <Button title="清除" role="destructive" action={() => set({ externalTemplate: "" })} /> : null}
      </SettingsSection>
    </SettingsList>
  );
}
