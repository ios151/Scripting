// 媒体库账号和「直接播放」的几块界面（首页、媒体库页、设置页共用）：
//   账号行（正在用的打勾、登录失效的写「要重新登录」，点了切换 / 重新登录）、添加媒体库、
//   没添加媒体库时首页那一块欢迎页。

import { Button, HStack, Image, NavigationLink, Spacer, Text, VStack, type Color, type VirtualNode } from "scripting";

import { accountName, type AccountEntry } from "../core/account";
import { openAccountEditor, openAddLibrary } from "./AddLibraryPage";
import { DirectPage, pickAndPlayFile } from "./DirectPage";
import { switchAccount } from "./runtime";
import { ServerIcon } from "./serverIcon";
import { ACCENT, CAPSULE_H, GLASS, INK, SIDE, columnWidth, glass } from "./theme";

/**
 * 一行可以点的（玻璃底、单色图标）。参数别叫 tint（通用属性，会被自动加到外层），图标颜色用 iconColor；
 * subtitleColor：副标题要提醒时（要重新登录）换颜色
 */
function RowShell({ icon, leading, title, subtitle, iconColor, subtitleColor, trailing }: { icon: string; leading?: VirtualNode; title: string; subtitle?: string; iconColor?: Color; subtitleColor?: Color; trailing?: VirtualNode }) {
  return (
    <HStack spacing={12} padding={{ horizontal: 14, vertical: 12 }} frame={{ maxWidth: "infinity", alignment: "leading" }} background={{ style: GLASS, shape: { type: "rect", cornerRadius: 14 } }} contentShape="rect">
      {leading ?? <Image systemName={icon} font={16} foregroundStyle={iconColor ?? INK.icon} frame={{ width: 22 }} />}
      <VStack alignment="leading" spacing={2}>
        <Text font="subheadline" fontWeight="semibold" foregroundStyle={INK.strong} lineLimit={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text font="caption" foregroundStyle={subtitleColor ?? INK.faint} lineLimit={1}>
            {subtitle}
          </Text>
        ) : null}
      </VStack>
      <Spacer />
      {trailing ?? <Image systemName="chevron.right" font={12} foregroundStyle={INK.faint} />}
    </HStack>
  );
}

export function ActionRow({ icon, title, subtitle, onTap }: { icon: string; title: string; subtitle?: string; onTap: () => void }) {
  return (
    <Button buttonStyle="plain" action={onTap}>
      <RowShell icon={icon} title={title} subtitle={subtitle} />
    </Button>
  );
}

/** 一个媒体库账号：点了换成用它；登录失效的点了重新登录（副标题写用户名，失效的写「要重新登录」）；图标是服务器的，取不到用单色的 */
export function AccountRow({ entry }: { entry: AccountEntry }) {
  const tap = () => (entry.signedIn ? switchAccount(entry.key) : void openAccountEditor(entry.key, { activate: true }));
  return (
    <Button buttonStyle="plain" action={tap}>
      <RowShell
        icon="server.rack"
        leading={<ServerIcon account={entry} size={30} placeholder={<Image systemName="server.rack" font={16} foregroundStyle={INK.icon} frame={{ width: 30 }} />} />}
        title={accountName(entry)}
        subtitle={entry.signedIn ? entry.userName : `${entry.userName} · 要重新登录`}
        subtitleColor={entry.signedIn ? undefined : "systemOrange"}
        trailing={entry.active && entry.signedIn ? <Image systemName="checkmark" font={14} fontWeight="semibold" foregroundStyle={INK.body} /> : undefined}
      />
    </Button>
  );
}

/** 小标题 */
export function GroupTitle({ text }: { text: string }) {
  return (
    <Text font="headline" foregroundStyle={INK.strong} padding={{ top: 6 }}>
      {text}
    </Text>
  );
}

/** 首页：还没添加媒体库（或者正在用的登录失效了）时的欢迎页 */
export function Welcome({ accounts }: { accounts: AccountEntry[] }) {
  const width = columnWidth();
  const relogin = accounts.filter((a) => !a.signedIn);
  const others = accounts.filter((a) => a.signedIn);
  return (
    <VStack alignment="leading" spacing={14} padding={{ horizontal: SIDE, top: 18, bottom: 30 }} frame={{ maxWidth: 640 }}>
      <HStack spacing={12}>
        <Image systemName="play.tv.fill" font={34} foregroundStyle={ACCENT} />
        <VStack alignment="leading" spacing={2}>
          <Text font="title2" fontWeight="bold" foregroundStyle={INK.strong}>
            {accounts.length > 0 ? "选一个媒体库" : "欢迎"}
          </Text>
          <Text font="footnote" foregroundStyle={INK.soft}>
            杜比视界、全景声直连播放，不让服务器转码
          </Text>
        </VStack>
      </HStack>

      {relogin.length > 0 ? <GroupTitle text="登录失效了" /> : null}
      {relogin.map((a) => (
        <AccountRow key={a.key} entry={a} />
      ))}
      {others.length > 0 ? <GroupTitle text="已经添加的媒体库" /> : null}
      {others.map((a) => (
        <AccountRow key={a.key} entry={a} />
      ))}

      <Button buttonStyle="plain" action={() => openAddLibrary()}>
        <HStack spacing={8} frame={{ width, height: CAPSULE_H }} background={{ style: "white", shape: "capsule" }}>
          <Image systemName="plus.circle.fill" font="title3" foregroundStyle="black" />
          <Text font="headline" foregroundStyle="black">
            添加媒体库
          </Text>
        </HStack>
      </Button>
      <NavigationLink destination={<DirectPage />} buttonStyle="plain">
        <HStack spacing={8} frame={{ width, height: CAPSULE_H }} {...glass("capsule", { interactive: true })}>
          <Image systemName="link" font={16} foregroundStyle="white" />
          <Text font="headline" foregroundStyle="white">
            播放链接或文件
          </Text>
        </HStack>
      </NavigationLink>
      <Button buttonStyle="plain" action={() => void pickAndPlayFile()}>
        <HStack spacing={8} frame={{ width, height: CAPSULE_H }} {...glass("capsule", { interactive: true })}>
          <Image systemName="folder.fill" font={16} foregroundStyle="white" />
          <Text font="headline" foregroundStyle="white">
            打开本机视频文件
          </Text>
        </HStack>
      </Button>

      <VStack alignment="leading" spacing={2}>
        {["媒体库现在支持 Emby，别的类型以后加", "不添加媒体库也能直接放链接和本机文件"].map((line) => (
          <Text key={line} font="caption" foregroundStyle={INK.faint}>
            {line}
          </Text>
        ))}
      </VStack>
    </VStack>
  );
}
