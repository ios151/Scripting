// 自定义首页：每一栏一个开关（显示 / 藏起来），点「编辑」后拖右边的把手调顺序；改了马上存、首页跟着变。
// 拖动排序用系统的 List + ForEach（data 是 Observable、editActions="move"，见文档 views/for_each），存法见 core/home.ts。
// 从首页右上角「自定义」弹出来（Navigation.present），这页自己关自己。外观和设置页同一套（透明的行、单色图标），不写说明文字。

import { Button, EditButton, ForEach, Navigation, NavigationStack, Toggle, useEffect, useObservable } from "scripting";

import { homeSections, sameOrder, withOrder, withVisible, type SectionKind } from "../core/home";
import type { BaseItem } from "../core/types";
import { runtime } from "./runtime";
import { RowLabel, SettingsList, SettingsSection } from "./settings/parts";

interface Row {
  id: string;
  kind: SectionKind;
  title: string;
  visible: boolean;
}

const ICONS: Record<SectionKind, string> = {
  hero: "rectangle.stack",
  resume: "play.circle",
  nextUp: "forward.end.circle",
  libraries: "square.grid.2x2",
  latest: "clock",
  favorites: "heart",
  random: "shuffle",
};

export function HomeCustomizePage({ views }: { views: BaseItem[] }) {
  const rt = runtime();
  const dismiss = Navigation.useDismiss();
  const rowsOf = () => homeSections(rt.home.value, views).map((s): Row => ({ id: s.id, kind: s.kind, title: s.title, visible: s.visible }));
  const rows = useObservable<Row[]>(rowsOf);

  // 拖完顺序：存下新的顺序（开关、恢复默认也会改这个列表，顺序没变就不存，见 core/home.ts 的 sameOrder）
  useEffect(() => {
    const onChange = (list: Row[]) => {
      const ids = list.map((r) => r.id);
      if (!sameOrder(rt.home.value, views, ids)) rt.home.set(withOrder(rt.home.value, ids));
    };
    rows.subscribe(onChange);
    return () => rows.unsubscribe(onChange);
  }, []);

  const toggle = (id: string, visible: boolean) => {
    rt.home.set(withVisible(rt.home.value, id, visible));
    rows.setValue(rows.value.map((r) => (r.id === id ? { ...r, visible } : r)));
  };

  const reset = () => {
    rt.home.reset();
    rows.setValue(rowsOf());
  };

  return (
    <NavigationStack preferredColorScheme="dark">
      <SettingsList
        title="自定义首页"
        leadingItems={[<Button key="reset" title="恢复默认" action={reset} />]}
        trailingItems={[<EditButton key="edit" />, <Button key="done" title="完成" action={() => dismiss()} />]}
      >
        <SettingsSection>
          <ForEach
            data={rows}
            editActions="move"
            builder={(row) => (
              <Toggle key={row.id} value={row.visible} onChanged={(v: boolean) => toggle(row.id, v)}>
                <RowLabel icon={ICONS[row.kind]} title={row.title} />
              </Toggle>
            )}
          />
        </SettingsSection>
      </SettingsList>
    </NavigationStack>
  );
}
