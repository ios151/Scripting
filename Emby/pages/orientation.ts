// 屏幕方向（照抄 One 的 core/orientation.ts）：横向画面的播放页转成横屏，关掉时转回竖屏。
//
// 写法照 JavBus 的 kit/orientation.ts（2026-10-22 真机实测过）：强制 `Device.supportedInterfaceOrientations = ["landscape"]`
// 能把界面转过去（手机还是竖着拿，屏幕尺寸照样变成横的）；光放开成 ["all"] 没转成。
// 所以全屏靠强制，退出时先只许竖屏，等界面转回来，再还原成用户自己配的方向（`Device.userConfiguredInterfaceOrientations`）。

/** 退出横屏后等多久再还原成用户配置：要等界面先转回竖屏 */
const RESTORE_DELAY_MS = 800;

let restoreTimer: ReturnType<typeof setTimeout> | undefined;

function setOrientations(value: typeof Device.supportedInterfaceOrientations): void {
  try {
    Device.supportedInterfaceOrientations = value;
  } catch {
    /* iPad 等不支持的设备（类型定义写明只有 iPhone 有效）：转不了就算了，全屏照样能看 */
  }
}

function cancelRestore(): void {
  if (restoreTimer !== undefined) {
    clearTimeout(restoreTimer);
    restoreTimer = undefined;
  }
}

/** 转成横屏：只许左右横屏 */
export function enterLandscape(): void {
  cancelRestore();
  setOrientations(["landscape"]);
}

/** 转回竖屏：先只许竖屏，等界面转回来再还原成用户配置。delayMs 给自测用 */
export function exitLandscape(delayMs: number = RESTORE_DELAY_MS): void {
  cancelRestore();
  setOrientations(["portrait"]);
  restoreTimer = setTimeout(() => {
    restoreTimer = undefined;
    setOrientations(Device.userConfiguredInterfaceOrientations);
  }, delayMs);
}
