// 点开一个条目去哪：合集 / 文件夹 → 列表页；人物 → 人物页；电影 / 剧 / 单集 / 视频 → 详情页。
// 页面之间互相引用（详情页里也有条目可点）：只在渲染时用，模块加载顺序不影响（JavBus 的详情页 ↔ 演员页也是这样，真机跑过）。

import type { VirtualNode } from "scripting";

import { isFolderLike } from "../core/library";
import type { BaseItem } from "../core/types";
import { DetailPage } from "./DetailPage";
import { ItemsPage } from "./ItemsPage";
import { PersonPage } from "./PersonPage";

export function destinationFor(item: BaseItem): VirtualNode {
  if (item.Type === "Person") return <PersonPage key={item.Id} seed={item} />;
  if (isFolderLike(item)) return <ItemsPage parent={item} />;
  return <DetailPage key={item.Id} seed={item} />;
}
