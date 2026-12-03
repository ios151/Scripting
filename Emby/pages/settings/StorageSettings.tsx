// 设置 › 缓冲与缓存：缓冲（预读时长、起播更快、卡顿时预缓冲：交给播放器 open 的 buffering）、磁盘缓存（容量、预加载下一集）、
// 存储（占用、文件、清空）、续播缓存（占用、清空，见 core/resumecache.ts）。
// 存储按 VideoPlaybackCache 的文档读：getStatus()（已用 / 下载中 / 占用 / 上限）+ getEntries()（每个文件），
// remove(key) 删单个（播放器占着的删不掉），clear() 清空（占着的保留）。读不出来时显示原因。
// 缓存只给已保存的脚本：从调试页运行时开不了，「存储」只显示不可用和一句说明。
// 缓存按容量上限分开存：改上限要清空现有缓存，有内容或正在下载时先确认。

import { Button, LabeledContent, ProgressView, Text, Toggle, VStack, useEffect, useState } from "scripting";

import { formatBytes } from "../../core/mediainfo";
import { CACHE_UNSAVED, entryDetail, jobStatesKey, usageFraction, usageText, type StorageReport } from "../../core/precache";
import { resumeUsageText } from "../../core/resumecache";
import { CACHE_LIMITS_MB, FORWARD_BUFFER_OPTIONS, PRELOAD_AT_OPTIONS, cacheLimitLabel } from "../../core/settings";
import { cacheAvailable, cacheBlockSignal, precache, resumeCache, showToast, useSignal } from "../runtime";
import { INK } from "../theme";
import { OptionPicker, SettingsList, SettingsSection, useSettings } from "./parts";

const LIMIT_OPTIONS = CACHE_LIMITS_MB.map((mb) => ({ value: mb, label: cacheLimitLabel(mb) }));

export function StorageSettings() {
  const [s, set] = useSettings();
  const [report, setReport] = useState<StorageReport | null>(null);
  /** 改上限被取消时换 key 重挂选择器，让它回到原值 */
  const [limitEpoch, setLimitEpoch] = useState(0);
  /** 续播缓存占了多少；还没读出来是 null */
  const [resume, setResume] = useState<{ count: number; bytes: number } | null>(null);
  const available = cacheAvailable();
  const blocked = useSignal(cacheBlockSignal()) !== null;

  const read = () => {
    if (available) void precache().readStorage().then(setReport);
  };
  const readResume = () => void resumeCache().usage().then(setResume, () => setResume({ count: 0, bytes: 0 }));
  useEffect(() => {
    read();
    readResume();
  }, []);
  // 下载开始 / 完成 / 取消时重读（进度变化不读）
  useEffect(() => {
    if (!available) return;
    let last = jobStatesKey(precache().list);
    return precache().subscribe((jobs) => {
      const key = jobStatesKey(jobs);
      if (key === last) return;
      last = key;
      read();
    });
  }, []);

  const toggleCache = (on: boolean) => {
    if (!on) precache().cancel(); // 停掉下载，已缓存的文件保留
    set({ cacheEnabled: on });
  };

  const changeLimit = async (mb: number) => {
    const status = report?.status ?? null;
    const downloading = precache().list.some((j) => j.state === "waiting" || j.state === "downloading");
    if (status === null || status.entries > 0 || downloading) {
      const ok = await Dialog.confirm({ title: `容量上限改为 ${cacheLimitLabel(mb)}`, message: "已缓存的视频将被清空，正在进行的下载会停止", confirmLabel: "更改", cancelLabel: "取消" });
      if (!ok) {
        setLimitEpoch((n) => n + 1);
        return;
      }
    }
    await precache()
      .clear()
      .catch(() => 0);
    set({ cacheLimitMB: mb });
    read();
  };

  const removeOne = async (key: string) => {
    const ok = await precache()
      .remove(key)
      .catch(() => false);
    showToast(ok ? "已删除" : "正在使用，无法删除");
    read();
  };

  const clearAll = async () => {
    const ok = await Dialog.confirm({ title: "清空缓存", message: "删除所有已缓存的视频，并停止正在进行的下载", confirmLabel: "清空", cancelLabel: "取消" });
    if (!ok) return;
    try {
      const n = await precache().clear();
      const kept = (await precache().readStorage()).files.length;
      showToast(kept > 0 ? `已删除 ${n} 个文件，${kept} 个正在使用` : n > 0 ? `已删除 ${n} 个文件` : "缓存为空");
    } catch {
      showToast("清空失败");
    }
    read();
  };

  const clearResume = async () => {
    const ok = await Dialog.confirm({ title: "清空续播缓存", message: "删除为续播留下的片段，正在播放的保留", confirmLabel: "清空", cancelLabel: "取消" });
    if (!ok) return;
    const n = await resumeCache()
      .clear()
      .catch(() => 0);
    showToast(n > 0 ? `已删除 ${n} 部` : "没有可删除的");
    readResume();
  };

  const status = report?.status ?? null;
  const files = report?.files ?? [];

  return (
    <SettingsList title="缓冲与缓存">
      <SettingsSection title="缓冲" footer="卡顿时预缓冲：卡住后攒够 10 秒再放">
        <OptionPicker title="预读时长" value={s.forwardBuffer} options={FORWARD_BUFFER_OPTIONS} onChange={(forwardBuffer) => set({ forwardBuffer })} />
        <Toggle title="起播更快" value={s.quickStart} onChanged={(quickStart: boolean) => set({ quickStart })} />
        <Toggle title="卡顿时预缓冲" value={s.rebuffer} onChanged={(rebuffer: boolean) => set({ rebuffer })} />
      </SettingsSection>
      {available
        ? [
            <SettingsSection key="cache" title="磁盘缓存">
              <Toggle title="磁盘缓存" value={s.cacheEnabled} onChanged={toggleCache} />
              {/* 开不了缓存时清不掉旧的，换上限会把旧文件永远留在磁盘上：先锁住 */}
              {s.cacheEnabled ? <OptionPicker key={`limit-${limitEpoch}`} title="容量上限" value={s.cacheLimitMB} options={LIMIT_OPTIONS} onChange={(mb) => void changeLimit(mb)} locked={blocked} /> : null}
            </SettingsSection>,
            s.cacheEnabled ? (
              <SettingsSection key="preload" title="预加载下一集">
                <Toggle title="Wi-Fi" value={s.preloadWifi} onChanged={(preloadWifi: boolean) => set({ preloadWifi })} />
                <Toggle title="蜂窝网络" value={s.preloadCellular} onChanged={(preloadCellular: boolean) => set({ preloadCellular })} />
                {s.preloadWifi || s.preloadCellular ? <OptionPicker title="开始时机" value={s.preloadAt} options={PRELOAD_AT_OPTIONS} onChange={(preloadAt) => set({ preloadAt })} /> : null}
              </SettingsSection>
            ) : null,
            // 这次运行开不了缓存（从调试页运行）：只说一句怎么办，下面的文件和清空都不显示
            blocked ? (
              <SettingsSection key="usage" title="存储" footer={CACHE_UNSAVED}>
                <LabeledContent title="状态" value="不可用" />
              </SettingsSection>
            ) : (
              <SettingsSection key="usage" title="存储" footer={report?.error ? <Text foregroundStyle="systemRed">{`读取失败：${report.error}`}</Text> : undefined}>
                <VStack alignment="leading" spacing={8}>
                  <LabeledContent title="已用" value={status ? usageText(status) : report ? "—" : "读取中"} />
                  {status ? <ProgressView value={usageFraction(status)} tint={INK.body} /> : null}
                </VStack>
                <LabeledContent title="文件" value={status ? `${status.entries} 个` : "—"} />
                {status && (status.preparing ?? 0) > 0 ? <LabeledContent title="正在下载" value={`${status.preparing} 个 · ${formatBytes(status.pendingBytes) || "0 MB"}`} /> : null}
                {status && (status.activeLeases ?? 0) > 0 ? <LabeledContent title="使用中" value={`${status.activeLeases} 个`} /> : null}
              </SettingsSection>
            ),
            !blocked && files.length > 0 ? (
              <SettingsSection key="files" title="已缓存">
                {files.map((f) => (
                  <VStack
                    key={f.key}
                    alignment="leading"
                    spacing={2}
                    frame={{ maxWidth: "infinity", alignment: "leading" }}
                    // 左滑删除：不用 role="destructive"（SwiftUI 会把行内容推歪），红色用 tint
                    trailingSwipeActions={{ allowsFullSwipe: false, actions: [<Button key="remove" title="删除" tint="systemRed" action={() => void removeOne(f.key)} />] }}
                  >
                    <Text lineLimit={1}>{f.name}</Text>
                    <Text font="caption" foregroundStyle="secondaryLabel">
                      {entryDetail(f)}
                    </Text>
                  </VStack>
                ))}
              </SettingsSection>
            ) : null,
            blocked ? null : (
              <SettingsSection key="clear">
                <Button title="清空缓存" role="destructive" action={() => void clearAll()} />
              </SettingsSection>
            ),
          ]
        : null}
      {s.cacheEnabled ? (
        <SettingsSection title="续播缓存" footer="每部最多 256 MB，最多留 8 部">
          <LabeledContent title="已用" value={resume ? resumeUsageText(resume) : "读取中"} />
          {resume && resume.count > 0 ? <Button title="清空续播缓存" role="destructive" action={() => void clearResume()} /> : null}
        </SettingsSection>
      ) : null}
    </SettingsList>
  );
}
