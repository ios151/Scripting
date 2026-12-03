// 登录身份：Emby 的授权请求头。格式照官方 wiki「User Authentication」与 OpenAPI 里的说明：
//   Authorization / X-Emby-Authorization: Emby UserId="…", Client="…", Device="…", DeviceId="…", Version="…"
// 登录之后令牌放 X-Emby-Token 头（图片、播放地址带不了头，用查询参数 api_key）。
// 纯逻辑，不碰宿主对象；离线自测见 _selftest/emby-core.test.ts。

export const CLIENT_NAME = "Scripting Emby";
export const CLIENT_VERSION = "1.0.0";

export interface ClientIdentity {
  /** 设备名，显示在服务器的「设备」列表里 */
  device: string;
  /** 每台设备固定的一串标识（第一次运行时生成，存起来一直用） */
  deviceId: string;
  client?: string;
  version?: string;
}

/** 值里不能有引号和逗号（会把头拆坏），请求头也只能放可打印的 ASCII：都换成空格；空了用「-」占位 */
function clean(value: string): string {
  const v = value.replace(/[^ -~]/g, " ").replace(/["\\,]/g, " ").replace(/\s+/g, " ").trim();
  return v || "-";
}

/** 授权头的值；userId 登录后再带 */
export function authorizationValue(identity: ClientIdentity, userId?: string): string {
  const parts: string[] = [];
  if (userId) parts.push(`UserId="${clean(userId)}"`);
  parts.push(`Client="${clean(identity.client ?? CLIENT_NAME)}"`);
  parts.push(`Device="${clean(identity.device)}"`);
  parts.push(`DeviceId="${clean(identity.deviceId)}"`);
  parts.push(`Version="${clean(identity.version ?? CLIENT_VERSION)}"`);
  return `Emby ${parts.join(", ")}`;
}

/** 每个请求都带的头：授权头 + 登录后的令牌 */
export function authHeaders(identity: ClientIdentity, session?: { userId: string; token: string } | null): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Emby-Authorization": authorizationValue(identity, session?.userId),
    Accept: "application/json",
  };
  if (session?.token) headers["X-Emby-Token"] = session.token;
  return headers;
}

/** 设备名：「iPhone iOS 27.1」这种（只用 ASCII，要放进请求头）；读不到用「iPhone」 */
export function deviceLabel(model: string | undefined, systemVersion: string | undefined): string {
  const m = (model ?? "").trim() || "iPhone";
  const v = (systemVersion ?? "").trim();
  return v ? `${m} iOS ${v}` : m;
}
