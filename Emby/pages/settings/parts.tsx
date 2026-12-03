// 设置页的通用件：外壳（深色背景 + 透明列表）、分组（半透明的行）、单色图标的行、单选、状态行。
// 质感（2026-11-19 用户：「简约透明的那种质感」）：App 的深色背景从行后面透出来，行只是一层很淡的白；
// 图标单色、值灰色，不用彩色图标和蓝色强调。系统 Label 的图标跟强调色走，所以图标和标题自己拼。

import { Button, HStack, Image, LabeledContent, List, NavigationLink, Picker, Rectangle, Section, Text, ZStack, useEffect, useState, type SectionProps, type VirtualNode } from "scripting";

import type { Settings } from "../../core/settings";
import { runtime } from "../runtime";
import { INK, PageBackdrop } from "../theme";

/** 行的底：很淡的白，背景透出来 */
const ROW_FILL = "rgba(255,255,255,0.06)";
const SEPARATOR = "rgba(255,255,255,0.08)";

type Rows = SectionProps["children"];

/** 当前设置与写入；播放页里改动（倍速、控件位置）会同步过来 */
export function useSettings(): [Settings, (patch: Partial<Settings>) => void] {
  const rt = runtime();
  const [value, setValue] = useState<Settings>(rt.settings.value);
  useEffect(() => rt.settings.subscribe(setValue), []);
  return [value, (patch) => setValue(rt.settings.update(patch))];
}

/**
 * 设置页外壳：深色背景 + 去掉系统底色的列表；onClose 给了就在左上角放「关闭」，leadingItems / trailingItems 是两边别的按钮。
 * 参数别用通用属性的名字（toolbar、disabled、tint、tag…）：Scripting 会把它们自动加到组件最外层，
 * 再转给里面就成了两份（11-19 左上角出现两个「关闭」就是 toolbar 这样重复的）。
 */
export function SettingsList({
  title,
  large = false,
  onClose,
  leadingItems = [],
  trailingItems = [],
  children,
}: {
  title: string;
  large?: boolean;
  onClose?: () => void;
  leadingItems?: VirtualNode[];
  trailingItems?: VirtualNode[];
  children?: Rows;
}) {
  const leading = onClose ? [<Button key="close" title="关闭" action={onClose} />, ...leadingItems] : leadingItems;
  return (
    <ZStack>
      <PageBackdrop />
      <List
        navigationTitle={title}
        navigationBarTitleDisplayMode={large ? "large" : "inline"}
        toolbar={leading.length > 0 || trailingItems.length > 0 ? { topBarLeading: leading, topBarTrailing: trailingItems } : undefined}
        scrollContentBackground="hidden"
      >
        {children}
      </List>
    </ZStack>
  );
}

/** 一组：标题 + 页脚（最多一句）；行底和分隔线写在组上，组里每一行都用 */
export function SettingsSection({ title, footer, children }: { title?: string; footer?: string | VirtualNode; children?: Rows }) {
  return (
    <Section
      header={title ? <Text>{title}</Text> : undefined}
      footer={typeof footer === "string" ? <Text>{footer}</Text> : footer}
      listRowBackground={<Rectangle fill={ROW_FILL} />}
      listRowSeparatorTint={SEPARATOR}
    >
      {children}
    </Section>
  );
}

/** 单色图标 + 标题 */
export function RowLabel({ icon, title }: { icon: string; title: string }) {
  return (
    <HStack spacing={12}>
      <Image systemName={icon} font={16} foregroundStyle={INK.icon} frame={{ width: 24 }} />
      <Text foregroundStyle={INK.strong}>{title}</Text>
    </HStack>
  );
}

/** 图标 + 标题 + 右边的当前值，进入下一级 */
export function SettingsLink({ icon, title, value, destination }: { icon: string; title: string; value?: string; destination: VirtualNode }) {
  return (
    <NavigationLink destination={destination}>
      <LabeledContent label={<RowLabel icon={icon} title={title} />} value={value ?? ""} />
    </NavigationLink>
  );
}

/** 点了执行的行（添加媒体库这类）：和导航行一样的单色图标，不用蓝字 */
export function ActionRow({ icon, title, action }: { icon: string; title: string; action: () => void }) {
  return (
    <Button action={action}>
      <RowLabel icon={icon} title={title} />
    </Button>
  );
}

export interface Option<T extends string | number> {
  value: T;
  label: string;
}

/** 单选（系统菜单）；当前值用灰色，不用蓝色；locked 时只显示不能改 */
export function OptionPicker<T extends string | number>({ title, value, options, onChange, locked = false }: { title: string; value: T; options: readonly Option<T>[]; onChange: (value: T) => void; locked?: boolean }) {
  const pick = (raw: string) => {
    const hit = options.find((o) => String(o.value) === raw);
    if (hit && hit.value !== value) onChange(hit.value);
  };
  return (
    <Picker title={title} value={String(value)} onChanged={pick} pickerStyle="menu" tint={INK.soft} disabled={locked}>
      {options.map((o) => (
        <Text key={String(o.value)} tag={String(o.value)}>
          {o.label}
        </Text>
      ))}
    </Picker>
  );
}

/** 支持 / 不支持（单色：对勾亮、叉号淡） */
export function StatusRow({ title, ok }: { title: string; ok: boolean }) {
  return (
    <LabeledContent title={title}>
      <Image systemName={ok ? "checkmark" : "xmark"} fontWeight="semibold" foregroundStyle={ok ? INK.body : INK.faint} />
    </LabeledContent>
  );
}
