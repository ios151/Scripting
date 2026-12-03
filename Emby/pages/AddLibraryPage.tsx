// 添加 / 编辑媒体库账号（2026-11-18 起打开不用先登录：首页、媒体库页、设置里点「添加媒体库」弹出这一页）。
// 2026-11-28 用户：「账号管理起码支持编辑账号密码；一键粘贴 emby 账号信息解析；每个 emby 也支持多线路；也要支持显示 emby 的图标」：
//   - 名字（不填用服务器名）、线路（第一条先试；能加几条备用：CDN、直连、别的域名）、用户名、密码、图标地址（不填用网页端的）
//   - 右上角「粘贴」：从粘贴板认出地址、线路、用户名、密码、名字、图标（core/accountparse.ts），填进来还能改
//   - 登录：按线路顺序试（地址没写协议的局域网先 http、别的先 https），哪条先通用哪条；别的线路顺便核对是不是同一台服务器
//     （core/accountflow.ts），不是的不加
//   - 编辑：只改名字、图标、线路名的不用登录；改了线路地址（账号密码没动）只核对线路；改了用户名、密码或者登录失效了，重新登录
//   - 密码和令牌都存在钥匙串（编辑时直接显示存着的密码——2026-11-28 用户：「编辑账号密码的时候可以显示之前输入的密码」；
//     这一版之前添加的账号没存过密码，框里提示输一次）
// 弹出页关掉之后才换会话（applyAccountEdit）：换会话会重建首页，弹出页的父页面不能先没了。

import {
  Button,
  HStack,
  Image,
  Menu,
  Navigation,
  NavigationStack,
  ProgressView,
  ScrollView,
  SecureField,
  Spacer,
  Text,
  TextField,
  VStack,
  ZStack,
  useEffect,
  useRef,
  useState,
} from "scripting";

import { accountKey, cleanLines, lineLabel, linesOf, sameUrl, type AccountEntry, type ServerLine } from "../core/account";
import { checkLines, connectAccount } from "../core/accountflow";
import { parseAccountText } from "../core/accountparse";
import { EmbyError, describe } from "../core/http";
import { serverCandidates } from "../core/server";
import { accountByKey, applyAccountEdit, loginClient, probeClient, removeAccount, runtime, type AccountEditResult } from "./runtime";
import { ServerIcon, forgetServerIcon } from "./serverIcon";
import { ACCENT, CAPSULE_H, DANGER, GLASS, INK, PageBackdrop, SIDE, columnWidth } from "./theme";

/** 弹出「添加媒体库」 */
export async function openAddLibrary(): Promise<void> {
  const result = await Navigation.present<AccountEditResult | undefined>({ element: <AccountPage editKey={null} activate={false} /> });
  if (result) applyAccountEdit(result);
}

/** 弹出这个账号的编辑页（登录失效的也在这里重新登录）；activate：重新登录后顺手换成用它 */
export async function openAccountEditor(key: string, options: { activate?: boolean } = {}): Promise<void> {
  const result = await Navigation.present<AccountEditResult | undefined>({ element: <AccountPage editKey={key} activate={options.activate === true} /> });
  if (result) applyAccountEdit(result);
}

function Field({ label, trailing, children }: { label: string; trailing?: JSX.Element; children: JSX.Element }) {
  return (
    <VStack alignment="leading" spacing={6}>
      <HStack spacing={8}>
        <Text font="footnote" foregroundStyle={INK.soft}>
          {label}
        </Text>
        <Spacer />
        {trailing ?? <Spacer frame={{ width: 0 }} />}
      </HStack>
      <HStack padding={{ horizontal: 14, vertical: 12 }} background={{ style: GLASS, shape: { type: "rect", cornerRadius: 14 } }}>
        {children}
      </HStack>
    </VStack>
  );
}

/** 出错时的提示：一句一行 */
function errorLines(error: unknown): string[] {
  if (error instanceof EmbyError) {
    if (error.kind === "certificate") return ["服务器的证书不受信任", "自签证书要先在 iPhone 上安装并信任", "设置 → 通用 → 关于本机 → 证书信任设置"];
    if (error.kind === "auth") return ["用户名或密码不对"];
    if (error.kind === "timeout") return ["连接超时", "看看地址和端口对不对、服务器开着没有"];
    if (error.kind === "network") return [error.message, "看看地址和端口对不对、服务器开着没有"];
    return [error.message];
  }
  return [describe(error) || "登录失败"];
}

/** 线路的地址变没变（只看地址和先后，名字不算） */
function sameUrls(a: readonly ServerLine[], b: readonly ServerLine[]): boolean {
  return a.length === b.length && a.every((l, i) => sameUrl(l.url, b[i].url));
}

function AccountPage({ editKey, activate }: { editKey: string | null; activate: boolean }) {
  const rt = runtime();
  const dismiss = Navigation.useDismiss(); // 弹出来的这一页
  // 编辑哪个账号（打开时取一次）；添加的是 null
  const [original] = useState<AccountEntry | null>(() => (editKey ? accountByKey(editKey) : null));
  // 存着的密码：没密码是空串；这一版之前添加的不知道，是 null
  const [storedPassword] = useState<string | null>(() => (editKey ? rt.accounts.password(editKey) : null));
  const [name, setName] = useState(original?.displayName ?? "");
  const [lines, setLines] = useState<ServerLine[]>(() => (original ? linesOf(original) : [{ name: "", url: rt.accounts.lastServer() }]));
  const [username, setUsername] = useState(original?.userName ?? "");
  const [password, setPassword] = useState(storedPassword ?? "");
  // 编辑时存着密码就直接显示出来；添加时先遮着
  const [showPassword, setShowPassword] = useState(!!storedPassword);
  const [icon, setIcon] = useState(original?.icon ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const width = columnWidth();
  /** 这页还开着：登录要好几秒，中途关掉的话回来的结果不能再存 */
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const setLine = (i: number, patch: Partial<ServerLine>) => setLines((list) => list.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const renameLine = async (i: number) => {
    const next = await Dialog.prompt({ title: "线路名字", defaultValue: lines[i]?.name ?? "", placeholder: lineLabel(lines, i), confirmLabel: "好", cancelLabel: "取消" });
    if (next !== null) setLine(i, { name: next.trim() });
  };

  /** 从粘贴板认出账号信息填进来（core/accountparse.ts） */
  const paste = async () => {
    const text = await Pasteboard.getString().catch(() => null);
    const parsed = text ? parseAccountText(text) : null;
    if (!parsed) {
      setNotice("");
      setError(["粘贴板里没认出 Emby 的地址"]);
      return;
    }
    setLines(parsed.lines);
    if (parsed.username) setUsername(parsed.username);
    if (parsed.hasPassword) setPassword(parsed.password);
    if (parsed.name) setName(parsed.name);
    if (parsed.icon) setIcon(parsed.icon);
    setError([]);
    const parts = [`${parsed.lines.length} 条线路`, ...(parsed.username ? ["用户名"] : []), ...(parsed.hasPassword ? ["密码"] : [])];
    setNotice(`已填入：${parts.join("、")}`);
  };

  const close = (result?: AccountEditResult) => {
    // 改了图标地址：新地址马上去取（之前没取到的记录清掉）
    if (original && icon.trim() !== (original.icon ?? "")) forgetServerIcon({ ...original, icon: icon.trim() });
    dismiss(result);
  };

  const save = async () => {
    if (busy) return;
    const list = cleanLines(lines.map((l) => ({ name: l.name, url: l.url.trim() })));
    if (list.length === 0 || list.every((l) => serverCandidates(l.url).length === 0)) {
      setError(["服务器地址不对", "例子：192.168.1.5:8096", "或者：https://emby.example.test"]);
      return;
    }
    const user = username.trim();
    if (!user) {
      setError(["请填用户名"]);
      return;
    }
    const extra = { displayName: name.trim(), icon: icon.trim() };
    // 编辑：账号密码没动、还登录着，就不用重新登录
    if (original && original.signedIn && user === original.userName && password === (storedPassword ?? "")) {
      if (sameUrls(list, linesOf(original))) {
        rt.accounts.update(original.key, { ...extra, lines: list });
        close({ kind: "updated", key: original.key });
        return;
      }
      setBusy(true);
      setError([]);
      const checked = await checkLines(list, original.serverId, probeClient(), serverCandidates);
      if (!alive.current) return;
      setBusy(false);
      if (checked.lines.length === 0) {
        setError(["这些线路都不是这台服务器"]);
        return;
      }
      const server = checked.lines.find((l) => sameUrl(l.url, original.server))?.url ?? checked.lines[0].url;
      rt.accounts.update(original.key, { ...extra, lines: checked.lines, server });
      close({ kind: "updated", key: original.key, ...(checked.dropped.length > 0 ? { note: `${checked.dropped.join("、")}不是这台服务器，没加` } : {}) });
      return;
    }
    setBusy(true);
    setError([]);
    try {
      // 不带会话的临时客户端：密码错的 401 不会连累正在用的媒体库；登录成功也不动正在用的，关掉这页后才换
      const client = loginClient(list.flatMap((l) => serverCandidates(l.url)), user);
      const result = await connectAccount(list, user, password, { publicInfo: (url) => client.publicInfo(url), login: (url, u, p, n) => client.login(url, u, p, n) }, serverCandidates);
      if (!alive.current) return; // 转圈时点了取消 / 下滑关掉了：结果丢掉，什么都不改
      const saved = { ...extra, password, lines: result.lines };
      const note = result.dropped.length > 0 ? `${result.dropped.join("、")}不是这台服务器，没加` : undefined;
      // 存不进钥匙串会抛错，在这页上提示
      if (original) {
        const key = rt.accounts.replace(original.key, result.session, saved);
        close({ kind: "relogged", key, session: result.session, activate, ...(note ? { note } : {}) });
      } else {
        rt.accounts.save(result.session, saved);
        close({ kind: "added", key: accountKey(result.session), session: result.session, ...(note ? { note } : {}) });
      }
    } catch (e) {
      if (!alive.current) return;
      setBusy(false);
      setError(errorLines(e));
    }
  };

  const remove = async () => {
    if (!original) return;
    const ok = await Dialog.confirm({ title: "删除这个媒体库", message: "从本机移除，再用要重新添加", confirmLabel: "删除", cancelLabel: "取消" });
    if (!ok || !alive.current) return;
    removeAccount(original.key);
    dismiss();
  };

  const title = original ? (original.signedIn ? "编辑媒体库" : "重新登录") : "添加媒体库";
  // 这一版之前添加的账号没存过密码：提示输一次（输了会重新登录一次、记住）
  const passwordPrompt = original && storedPassword === null ? "没存过密码，输一次会记住" : "没有密码就留空";
  const glyph = <Image systemName="server.rack" font={24} foregroundStyle={INK.icon} frame={{ width: 44, height: 44 }} />;
  const activeIndex = original ? lines.findIndex((l) => sameUrl(l.url, original.server)) : -1;

  return (
    // 弹出页不在 TabView 里，要自己锁深色（照 JavBus 的 GatePage），不然浅色模式下标题和占位字是黑的
    <NavigationStack preferredColorScheme="dark">
      <ZStack environments={{ colorScheme: "dark" }}>
        <PageBackdrop />
        <ScrollView
          navigationTitle={title}
          navigationBarTitleDisplayMode="inline"
          toolbar={{
            topBarLeading: [<Button key="cancel" title="取消" action={() => dismiss()} />],
            topBarTrailing: [<Button key="paste" title="粘贴" systemImage="doc.on.clipboard" action={() => void paste()} />],
          }}
          scrollDismissesKeyboard="interactively"
        >
          <VStack alignment="leading" spacing={18} padding={{ horizontal: SIDE, top: 24, bottom: 40 }} frame={{ maxWidth: 640 }}>
            <HStack spacing={12}>
              {original ? <ServerIcon account={original} size={44} placeholder={glyph} /> : glyph}
              <VStack alignment="leading" spacing={2}>
                <Text font="title2" fontWeight="bold" foregroundStyle={INK.strong}>
                  {original ? name.trim() || original.serverName || "Emby" : "Emby"}
                </Text>
                <Text font="footnote" foregroundStyle={INK.soft}>
                  {original ? `${original.userName}${original.signedIn ? "" : " · 要重新登录"}` : "杜比片源直连播放，不让服务器转码"}
                </Text>
              </VStack>
            </HStack>

            {notice ? (
              <Text font="footnote" foregroundStyle={ACCENT}>
                {notice}
              </Text>
            ) : null}

            {lines.map((line, i) => (
              <Field
                key={`line-${i}`}
                label={lines.length > 1 || line.name ? `${lineLabel(lines, i)}${i === activeIndex ? " · 正在用" : ""}` : "服务器地址"}
                trailing={
                  <Menu label={<Image systemName="ellipsis.circle" font={16} foregroundStyle={INK.soft} />}>
                    <Button title="起名字" systemImage="pencil" action={() => void renameLine(i)} />
                    {lines.length > 1 ? <Button title="删除这条线路" systemImage="trash" role="destructive" action={() => setLines((list) => list.filter((_, j) => j !== i))} /> : null}
                  </Menu>
                }
              >
                <TextField
                  title=""
                  value={line.url}
                  onChanged={(url: string) => setLine(i, { url })}
                  prompt={i === 0 ? "192.168.1.5:8096" : "备用地址"}
                  keyboardType="URL"
                  autocorrectionDisabled
                  textInputAutocapitalization="never"
                  foregroundStyle={INK.strong}
                  tint="white"
                  frame={{ maxWidth: "infinity" }}
                />
              </Field>
            ))}
            <Button buttonStyle="plain" action={() => setLines((list) => [...list, { name: "", url: "" }])}>
              <HStack spacing={6}>
                <Image systemName="plus.circle" font={15} foregroundStyle={INK.body} />
                <Text font="subheadline" foregroundStyle={INK.body}>
                  添加线路
                </Text>
              </HStack>
            </Button>

            <Field label="用户名">
              <TextField
                title=""
                value={username}
                onChanged={setUsername}
                prompt="用户名"
                autocorrectionDisabled
                textInputAutocapitalization="never"
                textContentType="username"
                foregroundStyle={INK.strong}
                tint="white"
                frame={{ maxWidth: "infinity" }}
              />
            </Field>
            <Field
              label="密码"
              trailing={
                <Button buttonStyle="plain" action={() => setShowPassword((v) => !v)}>
                  <Image systemName={showPassword ? "eye.slash" : "eye"} font={15} foregroundStyle={INK.soft} />
                </Button>
              }
            >
              {showPassword ? (
                <TextField title="" value={password} onChanged={setPassword} prompt={passwordPrompt} autocorrectionDisabled textInputAutocapitalization="never" foregroundStyle={INK.strong} tint="white" frame={{ maxWidth: "infinity" }} />
              ) : (
                <SecureField title="" value={password} onChanged={setPassword} prompt={passwordPrompt} textContentType="password" onSubmit={() => void save()} foregroundStyle={INK.strong} tint="white" frame={{ maxWidth: "infinity" }} />
              )}
            </Field>
            <Field label="名字">
              <TextField title="" value={name} onChanged={setName} prompt="不填用服务器的名字" foregroundStyle={INK.strong} tint="white" frame={{ maxWidth: "infinity" }} />
            </Field>
            <Field label="图标地址">
              <TextField title="" value={icon} onChanged={setIcon} prompt="不填用服务器网页端的图标" keyboardType="URL" autocorrectionDisabled textInputAutocapitalization="never" foregroundStyle={INK.strong} tint="white" frame={{ maxWidth: "infinity" }} />
            </Field>

            <Button buttonStyle="plain" disabled={busy} action={() => void save()}>
              <HStack spacing={8} frame={{ width, height: CAPSULE_H }} background={{ style: "white", shape: "capsule" }}>
                {busy ? <ProgressView progressViewStyle="circular" tint="black" /> : <Image systemName={original && original.signedIn ? "checkmark.circle.fill" : "arrow.right.circle.fill"} font="title3" foregroundStyle="black" />}
                <Text font="headline" foregroundStyle="black">
                  {busy ? "正在连接…" : original && original.signedIn ? "保存" : "登录"}
                </Text>
              </HStack>
            </Button>

            {error.length > 0 ? (
              <VStack alignment="leading" spacing={4}>
                {error.map((line, i) => (
                  <Text key={String(i)} font="footnote" foregroundStyle={i === 0 ? DANGER : INK.soft}>
                    {line}
                  </Text>
                ))}
              </VStack>
            ) : null}

            {original ? (
              <Button buttonStyle="plain" action={() => void remove()}>
                <Text font="subheadline" foregroundStyle={DANGER}>
                  删除这个媒体库
                </Text>
              </Button>
            ) : null}

            <Spacer />
            <VStack alignment="leading" spacing={2}>
              <Text font="caption" foregroundStyle={INK.faint}>
                密码和登录凭证存在这台手机的钥匙串里
              </Text>
              <Text font="caption" foregroundStyle={INK.faint}>
                现在支持 Emby，别的媒体库以后加
              </Text>
            </VStack>
          </VStack>
        </ScrollView>
      </ZStack>
    </NavigationStack>
  );
}
