// 存储抽象：普通设置放 Storage（按脚本隔离），令牌放钥匙串 Keychain（按脚本隔离、系统加密）。
// 自测里换成内存里的假实现；App 里用 scriptingStore() / scriptingSecrets()。

export interface KeyValueStore {
  get<T>(key: string): T | null;
  set<T>(key: string, value: T): void;
  remove(key: string): void;
}

export interface SecretStore {
  get(key: string): string | null;
  set(key: string, value: string): boolean;
  remove(key: string): void;
}

export function scriptingStore(): KeyValueStore {
  return {
    get<T>(key: string): T | null {
      try {
        return Storage.get<T>(key);
      } catch {
        return null;
      }
    },
    set<T>(key: string, value: T): void {
      Storage.set(key, value);
    },
    remove(key: string): void {
      Storage.remove(key);
    },
  };
}

/** 令牌只存本机（不跟 iCloud 同步）、开机解锁过一次就能读 */
export function scriptingSecrets(): SecretStore {
  return {
    get(key: string): string | null {
      try {
        return Keychain.get(key);
      } catch {
        return null;
      }
    },
    set(key: string, value: string): boolean {
      return Keychain.set(key, value, { accessibility: "first_unlock_this_device" });
    },
    remove(key: string): void {
      Keychain.remove(key);
    },
  };
}

export function memoryStore(): KeyValueStore & { dump(): Record<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    get<T>(key: string): T | null {
      return data.has(key) ? (JSON.parse(JSON.stringify(data.get(key))) as T) : null;
    },
    set<T>(key: string, value: T): void {
      data.set(key, JSON.parse(JSON.stringify(value)));
    },
    remove(key: string): void {
      data.delete(key);
    },
    dump(): Record<string, unknown> {
      return Object.fromEntries(data);
    },
  };
}

export function memorySecrets(): SecretStore & { dump(): Record<string, string> } {
  const data = new Map<string, string>();
  return {
    get: (key) => data.get(key) ?? null,
    set: (key, value) => {
      data.set(key, value);
      return true;
    },
    remove: (key) => {
      data.delete(key);
    },
    dump: () => Object.fromEntries(data),
  };
}
