// 这台设备 / 这版 Scripting 的播放能力：把 VideoPlaybackController.getCapabilities() 收成我们要用的几项。
// 能力字段照 dts（2026-11-18 同步）的 VideoPlaybackCapabilities；可选字段缺了一律按「没有」算（旧版本没这些字段）。
// 纯逻辑，离线自测见 _selftest/emby-core.test.ts。

export interface DeviceCaps {
  /** 原生播放组件可用（能直放 MKV / TrueHD / DTS…） */
  native: boolean;
  /** 原生不可用的原因（宿主给的） */
  nativeReason: string;
  /** 系统播放（AVPlayer）可用 */
  system: boolean;
  /** 能原生重建双层杜比视界（Profile 7 MEL / FEL） */
  dualLayerDolby: boolean;
  /** 能把 TrueHD 全景声渲染成 7.1.4 */
  trueHDAtmosSpatial: boolean;
  /** 能把 DTS:X 标准高度声道渲染成 7.1.4 */
  dtsXSpatial: boolean;
  /** 原生画中画 */
  nativePictureInPicture: boolean;
  /** 原生能切后台只出声 */
  nativeBackgroundAudio: boolean;
}

export const NO_CAPS: DeviceCaps = {
  native: false,
  nativeReason: "",
  system: false,
  dualLayerDolby: false,
  trueHDAtmosSpatial: false,
  dtsXSpatial: false,
  nativePictureInPicture: false,
  nativeBackgroundAudio: false,
};

function listHas(value: unknown, item: string): boolean {
  return Array.isArray(value) && value.includes(item);
}

/** getCapabilities() 的返回 → DeviceCaps；读不到 / 不是对象返回 NO_CAPS */
export function capsFrom(raw: unknown): DeviceCaps {
  if (!raw || typeof raw !== "object") return NO_CAPS;
  const r = raw as Record<string, unknown>;
  const native = (r.native && typeof r.native === "object" ? r.native : {}) as Record<string, unknown>;
  const nativeOk = native.available === true;
  const spatial7_1_4 = listHas(r.nativeSpatialOutputLayouts, "7.1.4");
  return {
    native: nativeOk,
    nativeReason: typeof native.reason === "string" ? native.reason : "",
    system: r.system === true,
    dualLayerDolby: nativeOk && native.dualLayerDolbyAvailable === true,
    trueHDAtmosSpatial: nativeOk && spatial7_1_4 && listHas(r.nativeObjectAudioFormats, "trueHDAtmos"),
    dtsXSpatial: nativeOk && spatial7_1_4 && listHas(r.nativeHeightAudioFormats, "dtsXStandard"),
    nativePictureInPicture: r.nativePictureInPicture === true,
    nativeBackgroundAudio: r.nativeBackgroundAudio === true,
  };
}
