// 根视图：四个 Tab（首页 / 媒体库 / 搜索 / 设置），打开就是完整界面，不用先登录（2026-11-18 用户：
// 「不登录也可以看到整体 UI，这才是播放器该有的；后续会继续支持其他媒体库添加」）。
// 媒体库是「添加」进来的（AddLibraryPage），能存多个、能切换；正在用的那个换了，首页、搜索按它重建（各自的 key）。
// 媒体库、设置两个 Tab 不跟着重建（2026-11-28：媒体库页是先选账号、再推进它的页面——换账号时整个 Tab 重建的话，推进去的页面就没了）。
// 任何请求回 401（令牌被服务器作废）→ 那个媒体库标成「要重新登录」，弹一句提示，不再整个踢回登录页。

import { Tab, TabView, useEffect, useObservable } from "scripting";

import { accountKey } from "../core/account";
import { HomePage } from "./HomePage";
import { LibrariesPage } from "./LibrariesPage";
import { probeCache, runtime, sessionExpired, sessionSignal, useSignal, useToastHost } from "./runtime";
import { SearchPage } from "./SearchPage";
import { SettingsPage } from "./settings/SettingsPage";

export function App() {
  const rt = runtime();
  const session = useSignal(sessionSignal());
  // 选中的 Tab 用 Observable：受控 + useState 时根视图一重渲染就会把 TabView 拉回去（JavBus / 网易云音乐真机踩过）
  const selection = useObservable<number>(0);
  const toast = useToastHost();
  /** 首页、搜索按正在用的账号重建 */
  const pageKey = session ? accountKey(session) : "none";

  useEffect(() => {
    rt.client.onUnauthorized = sessionExpired;
    probeCache();
    return () => {
      rt.client.onUnauthorized = null;
    };
  }, []);

  return (
    // 整个脚本是深色设计：根视图锁深色，导航栏、Tab 栏、菜单、系统弹窗都跟着
    <TabView selection={selection} toast={toast} preferredColorScheme="dark">
      <Tab title="首页" systemImage="house.fill" value={0}>
        <HomePage key={pageKey} session={session} />
      </Tab>
      <Tab title="媒体库" systemImage="square.grid.2x2.fill" value={1}>
        <LibrariesPage />
      </Tab>
      {/* role="search"：iOS 26 上是 Tab 栏右边单独的搜索键，点了搜索框在底部（搜索页用系统的 searchable） */}
      <Tab title="搜索" systemImage="magnifyingglass" value={2} role="search">
        <SearchPage key={pageKey} session={session} />
      </Tab>
      <Tab title="设置" systemImage="gearshape.fill" value={3}>
        <SettingsPage session={session} />
      </Tab>
    </TabView>
  );
}
