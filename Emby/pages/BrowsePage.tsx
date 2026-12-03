// 同一类的片子（2026-11-19 第 3 项「搜索、详情和人物」）：详情页点类型、出品方、标签进来，列所有媒体库里的，新的在前。
// 查什么由 core/detail.ts 的 genreBrowse / studioBrowse / tagBrowse 给（Genres / StudioIds / Studios / Tags，OpenAPI 核过）。

import { ScrollView, Text, VStack, ZStack, useState } from "scripting";

import type { BrowseSpec } from "../core/detail";
import type { BaseItem } from "../core/types";
import { EmptyHint, ItemGrid, LoadFooter } from "./components";
import { destinationFor } from "./nav";
import { runtime } from "./runtime";
import { INK, PageBackdrop, SIDE } from "./theme";
import { usePaged } from "./usePaged";

const PAGE = 60;

export function BrowsePage({ spec }: { spec: BrowseSpec }) {
  const client = runtime().client;
  const [total, setTotal] = useState<number | null>(null);
  const paged = usePaged<BaseItem>(
    JSON.stringify(spec.query),
    async (page) => {
      const start = (page - 1) * PAGE;
      const r = await client.items({ ...spec.query, recursive: true, sortBy: "PremiereDate,ProductionYear,SortName", sortOrder: "Descending", startIndex: start, limit: PAGE });
      setTotal(r.TotalRecordCount);
      return { items: r.Items, done: start + r.Items.length >= r.TotalRecordCount };
    },
    (item) => item.Id,
  );

  return (
    <ZStack>
      <PageBackdrop />
      <ScrollView navigationTitle={spec.title} navigationBarTitleDisplayMode="inline" refreshable={async () => paged.reload()}>
        <VStack spacing={14} padding={{ top: 8, bottom: 30 }}>
          <Text font="caption" foregroundStyle={INK.faint} padding={{ horizontal: SIDE }} frame={{ maxWidth: "infinity", alignment: "leading" }}>
            {[spec.subtitle, total !== null ? `共 ${total} 部` : "", "新的在前"].filter(Boolean).join(" · ")}
          </Text>
          {paged.items.length === 0 && !paged.loading && !paged.error ? (
            <EmptyHint icon="film" lines={["媒体库里没有"]} />
          ) : (
            <ItemGrid items={paged.items} destinationFor={destinationFor} onNearEnd={paged.loadMore} />
          )}
          <LoadFooter loading={paged.loading} error={paged.error} onRetry={paged.retry} />
        </VStack>
      </ScrollView>
    </ZStack>
  );
}
