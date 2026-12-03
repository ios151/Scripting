// 设置（根页）：媒体库账号 + 各分类入口。新的设置项加在对应分类的子页里，新分类在这里加一行。

import { Button, HStack, Image, LabeledContent, Navigation, NavigationStack, Script, Text } from "scripting";

import { accountName, type AccountEntry } from "../../core/account";
import type { Session } from "../../core/client";
import { BITRATE_OPTIONS, cacheLimitLabel, type Settings } from "../../core/settings";
import { openAccountEditor, openAddLibrary } from "../AddLibraryPage";
import { cacheAvailable, cacheBlockSignal, removeAccount, switchAccount, useAccounts, useSignal } from "../runtime";
import { INK } from "../theme";
import { AudioSettings } from "./AudioSettings";
import { DeviceSettings } from "./DeviceSettings";
import { ExternalSettings } from "./ExternalSettings";
import { NetworkSettings } from "./NetworkSettings";
import { ActionRow, RowLabel, SettingsLink, SettingsList, SettingsSection, useSettings } from "./parts";
import { PlaybackSettings } from "./PlaybackSettings";
import { QualitySettings } from "./QualitySettings";
import { StorageSettings } from "./StorageSettings";

function audioSummary(s: Settings): string {
  return s.spatialAudio ? "7.1.4" : s.multichannel ? "多声道" : "立体声";
}

function storageSummary(s: Settings, blocked: boolean): string {
  if (!cacheAvailable()) return "";
  if (!s.cacheEnabled) return "关闭";
  return blocked ? "不可用" : cacheLimitLabel(s.cacheLimitMB);
}

/** 一个账号：点了换成用它（登录失效的点了重新登录）；长按：编辑（地址、线路、账号密码、名字、图标）、退出登录 */
function AccountItem({ entry, onRemove }: { entry: AccountEntry; onRemove: () => void }) {
  const open = () => (entry.signedIn ? switchAccount(entry.key) : void openAccountEditor(entry.key, { activate: true }));
  return (
    <Button
      buttonStyle="plain"
      action={open}
      contextMenu={{
        menuItems: (
          <>
            <Button title="编辑" systemImage="pencil" action={() => void openAccountEditor(entry.key)} />
            <Button title="退出登录" systemImage="rectangle.portrait.and.arrow.right" role="destructive" action={onRemove} />
          </>
        ),
      }}
    >
      <LabeledContent label={<RowLabel icon="server.rack" title={accountName(entry)} />} contentShape="rect">
        <HStack spacing={6}>
          <Text foregroundStyle="secondaryLabel" lineLimit={1}>
            {entry.userName}
          </Text>
          {!entry.signedIn ? (
            <Text foregroundStyle="systemOrange">需重新登录</Text>
          ) : entry.active ? (
            <Image systemName="checkmark" fontWeight="semibold" foregroundStyle={INK.body} />
          ) : null}
        </HStack>
      </LabeledContent>
    </Button>
  );
}

export function SettingsPage(_props: { session: Session | null }) {
  const dismiss = Navigation.useDismiss(); // Tab 根页：关闭 = 退出脚本
  const accounts = useAccounts();
  const [s] = useSettings();
  const blocked = useSignal(cacheBlockSignal()) !== null;

  const remove = async (a: AccountEntry) => {
    const ok = await Dialog.confirm({ title: `退出「${accountName(a)}」`, message: "从本机移除该媒体库，再次使用需重新登录", confirmLabel: "退出", cancelLabel: "取消" });
    if (ok) removeAccount(a.key);
  };

  return (
    <NavigationStack>
      <SettingsList title="设置" large onClose={() => dismiss()}>
        <SettingsSection title="媒体库">
          {accounts.map((a) => (
            <AccountItem key={a.key} entry={a} onRemove={() => void remove(a)} />
          ))}
          <ActionRow icon="plus" title="添加媒体库" action={() => openAddLibrary()} />
        </SettingsSection>

        <SettingsSection title="播放器">
          <SettingsLink icon="play.circle" title="播放" destination={<PlaybackSettings />} />
          <SettingsLink icon="film" title="画质与解码" value={BITRATE_OPTIONS.find((o) => o.value === s.maxBitrate)?.label} destination={<QualitySettings />} />
          <SettingsLink icon="speaker.wave.2" title="音频" value={audioSummary(s)} destination={<AudioSettings />} />
        </SettingsSection>

        <SettingsSection title="网络与存储">
          <SettingsLink icon="internaldrive" title="缓冲与缓存" value={storageSummary(s, blocked)} destination={<StorageSettings />} />
          <SettingsLink icon="network" title="网络" value={s.playerUA === "senplayer" ? "SenPlayer" : "系统默认"} destination={<NetworkSettings />} />
          <SettingsLink icon="arrow.up.forward.app" title="外部播放器" destination={<ExternalSettings />} />
        </SettingsSection>

        <SettingsSection title="关于">
          <SettingsLink icon="cpu" title="设备能力" destination={<DeviceSettings />} />
          <LabeledContent label={<RowLabel icon="info.circle" title="版本" />} value={Script.metadata?.version ?? ""} />
        </SettingsSection>
      </SettingsList>
    </NavigationStack>
  );
}
