// 出声设备（AVAudioSession 当前路由的输出口，SharedAudioSession.currentRoute）只有两个声道时，原生解码不出多声道 / 7.1.4。
// 2026-11-20 真机：杜比视界 + TrueHD 全景声，原生解码「多声道」从 iPhone 扬声器出声，卡顿、爆音——
// 多声道 PCM（最多 8 声道；7.1.4 是 12 声道）送进只有两个声道的设备，交给系统缩混；原生自己的立体声输出是在解码时就缩好的。
// 只认确定是双声道、也不会把多声道做成空间音频的那几种：本机扬声器、听筒、有线耳机、蓝牙通话、车载；
// AirPlay / HDMI / USB / 线路输出（可能接功放）、蓝牙耳机（AirPods 的空间音频）、认不出的，都照设置。
// 纯逻辑，离线自测见 _selftest/emby-route.test.ts。

/** 输出口（AudioSessionPort）里用得到的几项 */
export interface OutputPort {
  portType: string;
  portName?: string;
  /** 这个口有几个声道（系统给了才有） */
  channels?: number;
}

/** 出声设备的结论：只能出双声道吗、给人看的名字（「本机扬声器」） */
export interface AudioRouteInfo {
  stereoOnly: boolean;
  label: string;
}

/** 只有两个声道的输出口 → 中文名 */
const PLAIN_STEREO = new Map<string, string>([
  ["builtInSpeaker", "本机扬声器"],
  ["builtInReceiver", "听筒"],
  ["headphones", "有线耳机"],
  ["bluetoothHFP", "蓝牙通话耳机"],
  ["carAudio", "车载音响"],
]);

/** 输出口都是只有两个声道的那几种（而且没有一个报超过 2 个声道）；读不到输出口不算 */
export function stereoOnlyRoute(outputs: readonly OutputPort[] | null | undefined): boolean {
  if (!outputs || outputs.length === 0) return false;
  return outputs.every((o) => PLAIN_STEREO.has(o.portType) && !((o.channels ?? 0) > 2));
}

/** 出声设备给人看：认得的用中文名，认不出的用系统给的名字，多个用「、」连起来 */
export function outputLabel(outputs: readonly OutputPort[] | null | undefined): string {
  return (outputs ?? [])
    .map((o) => PLAIN_STEREO.get(o.portType) ?? (o.portName || o.portType))
    .filter(Boolean)
    .join("、");
}

export function audioRouteInfo(outputs: readonly OutputPort[] | null | undefined): AudioRouteInfo {
  return { stereoOnly: stereoOnlyRoute(outputs), label: outputLabel(outputs) };
}
