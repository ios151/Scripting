// 视觉语言照 JavBus 的 pages/theme.tsx（用户认可的那套）：深色沉浸，白色系的字，半透明白的胶囊和卡片，
// 选中的那一项白底黑字；有图的页面把图糊成背景。字色一律用明确的白色系，不用 label / secondaryLabel（跟系统明暗走）。

import { Button, HStack, Image, Rectangle, Text, VStack, ZStack, type Color, type CommonViewProps, type Shape } from "scripting";

import { glassAvailable } from "./runtime";

export const INK: Record<"strong" | "body" | "icon" | "soft" | "faint", Color> = {
  strong: "white",
  body: "rgba(255,255,255,0.82)",
  icon: "rgba(255,255,255,0.88)",
  soft: "rgba(255,255,255,0.62)",
  faint: "rgba(255,255,255,0.45)",
};

/** 小胶囊的底（半透明白） */
export const GLASS: Color = "rgba(255,255,255,0.16)";
/** 卡片的底 */
export const CARD: Color = "rgba(255,255,255,0.10)";
/** Emby 的绿：强调色 */
export const ACCENT: Color = "#52b54b";
export const LINK: Color = "#7fb8ff";
export const DANGER: Color = "#ff8a8a";
/** 杜比徽章的金色 */
export const DOLBY: Color = "#f5c451";

export const SIDE = 16;
export const COLUMN_MAX = 640;
export const CAPSULE_H = 52;

/**
 * 玻璃底：iOS 26 起用系统的液态玻璃（和系统菜单、系统播放器一个质感）；旧系统用磨砂材质代替。
 * tint：叠一层颜色（字多的面板压一点暗色，亮画面上也看得清）；interactive：按下去有玻璃的回弹。
 * 用法：<VStack {...glass({ type: "rect", cornerRadius: 22 })}>…</VStack>
 */
export function glass(shape: Shape, options: { tint?: Color; interactive?: boolean } = {}): Pick<CommonViewProps, "glassEffect" | "background"> {
  if (glassAvailable()) {
    let material = UIGlass.regular();
    if (options.tint) material = material.tint(options.tint);
    if (options.interactive) material = material.interactive();
    return { glassEffect: { glass: material, shape } };
  }
  return { background: { style: options.tint ? "thinMaterial" : "ultraThinMaterial", shape } };
}

/** 圆形玻璃图标（播放页的按钮、菜单的标签） */
export function GlassIcon({ icon, size = 44, font = 17, tint }: { icon: string; size?: number; font?: number; tint?: Color }) {
  return <Image systemName={icon} font={font} fontWeight="semibold" foregroundStyle={tint ?? "white"} frame={{ width: size, height: size }} contentShape="circle" {...glass("circle", { interactive: true })} />;
}

/** 胶囊形玻璃文字（倍速「1.5×」、「选集」这类） */
export function GlassText({ text, height = 44, font = 15, tint }: { text: string; height?: number; font?: number; tint?: Color }) {
  return (
    <Text font={font} fontWeight="semibold" foregroundStyle={tint ?? "white"} lineLimit={1} padding={{ horizontal: 14 }} frame={{ minWidth: height, minHeight: height }} contentShape="capsule" {...glass("capsule", { interactive: true })}>
      {text}
    </Text>
  );
}

/** 内容列宽（去掉两侧留白）：要定宽的胶囊按它算死（Button 的 label 里写弹性宽度在真机上不撑开） */
export function columnWidth(): number {
  return Math.min(Device.screen.width, COLUMN_MAX) - SIDE * 2;
}

/** 没有图可糊的页面：深色竖向渐变 + 顶端一抹绿光（只用渐变不用 blur，转场不掉帧） */
export function PageBackdrop() {
  return (
    <ZStack frame={{ maxWidth: "infinity", maxHeight: "infinity" }} ignoresSafeArea>
      <Rectangle fill={{ colors: ["#0C0E13", "#11141B", "#08090C"], startPoint: "top", endPoint: "bottom" }} />
      <Rectangle fill={{ colors: ["rgba(82,181,75,0.20)", "rgba(0,0,0,0)"], startPoint: "top", endPoint: "center" }} />
    </ZStack>
  );
}

/** 虚化背景先画成几分之一大小再糊、再放大：糊的计算量少（1/16），看起来和整张糊一样 */
const BLUR_DOWNSCALE = 4;

/**
 * 虚化的图（2026-11-19 用户：清晰的背景「有些丑，还是虚化」；之前几十像素的小图直接放大又嫌「不够细致」——放大出来是一块一块的）：
 * 用几百像素的图真的做高斯模糊，过渡是平滑的。图先按 1/4 大小画、在那个大小上糊（strength / 4），外面再放大 4 倍铺满；
 * 糊和放大分在两层，保证是先糊后放大。opaque：边上不往里发黑
 */
export function BlurredArt({ url, width, height, strength = 40 }: { url: string; width: number; height: number; strength?: number }) {
  const w = Math.ceil(width / BLUR_DOWNSCALE);
  const h = Math.ceil(height / BLUR_DOWNSCALE);
  return (
    <ZStack frame={{ width, height }} clipped>
      <ZStack scaleEffect={BLUR_DOWNSCALE}>
        <Image imageUrl={url} resizable scaleToFill frame={{ width: w, height: h }} clipped blur={{ radius: strength / BLUR_DOWNSCALE, opaque: true }} placeholder={<Rectangle fill="#0B0C10" frame={{ width: w, height: h }} />} />
      </ZStack>
    </ZStack>
  );
}

/**
 * 详情页的整页背景：海报虚化铺满、压暗；顶上亮一点，往下越来越暗，正文都落在暗的地方
 */
export function KeyArtBackdrop({ url }: { url: string }) {
  const { width, height } = Device.screen;
  return (
    <ZStack frame={{ maxWidth: "infinity", maxHeight: "infinity" }} ignoresSafeArea>
      <Rectangle fill="#0B0C10" />
      {url ? <BlurredArt url={url} width={width} height={height} /> : null}
      <Rectangle
        fill={{
          stops: [
            { color: "rgba(11,12,16,0.35)", location: 0 },
            { color: "rgba(11,12,16,0.62)", location: 0.4 },
            { color: "rgba(11,12,16,0.90)", location: 1 },
          ],
          startPoint: "top",
          endPoint: "bottom",
        }}
      />
    </ZStack>
  );
}

/**
 * 有图的页面的背景：服务器只给几十像素宽的小图，放大铺满就是糊的（不花 GPU 做 blur），再压一层暗色渐变。
 * 背景图固定成整屏大小：fill 的图会把自己的比例带进布局，没有固定 frame 会把根视图撑歪。
 */
export function CoverBackdrop({ url }: { url: string }) {
  const { width, height } = Device.screen;
  return (
    <ZStack frame={{ maxWidth: "infinity", maxHeight: "infinity" }} ignoresSafeArea>
      <Rectangle fill="black" />
      {url ? (
        <ZStack frame={{ width, height }} scaleEffect={1.4} opacity={0.6}>
          <Image imageUrl={url} resizable scaleToFill interpolation="high" frame={{ width, height }} placeholder={<Rectangle fill="black" />} />
        </ZStack>
      ) : null}
      <Rectangle fill={{ colors: ["rgba(0,0,0,0.3)", "rgba(0,0,0,0.88)"], startPoint: "top", endPoint: "bottom" }} />
    </ZStack>
  );
}

/** 一排小胶囊的外观：图标 + 小字，半透明白底；active 用绿色强调 */
export function PillLabel({ icon, text, active = false, tint }: { icon?: string; text: string; active?: boolean; tint?: Color }) {
  const color: Color = tint ?? (active ? ACCENT : INK.strong);
  return (
    <HStack spacing={4} padding={{ horizontal: 12, vertical: 7 }} background={{ style: active ? "rgba(82,181,75,0.24)" : GLASS, shape: "capsule" }}>
      {icon ? <Image systemName={icon} font={12} foregroundStyle={tint ?? (active ? ACCENT : INK.icon)} /> : null}
      <Text font="caption" foregroundStyle={color} lineLimit={1}>
        {text}
      </Text>
    </HStack>
  );
}

/** 小胶囊按钮 */
export function Pill({ icon, text, active, tint, onPress, disabled }: { icon?: string; text: string; active?: boolean; tint?: Color; onPress: () => void; disabled?: boolean }) {
  return (
    <Button buttonStyle="plain" disabled={disabled} action={onPress}>
      <PillLabel icon={icon} text={text} active={active} tint={tint} />
    </Button>
  );
}

/** 杜比 / HDR 这类小徽章：金字 + 淡金底 */
export function FormatBadge({ text, dim = false }: { text: string; dim?: boolean }) {
  return (
    <Text
      font={11}
      fontWeight="semibold"
      foregroundStyle={dim ? INK.soft : DOLBY}
      padding={{ horizontal: 7, vertical: 3 }}
      background={{ style: dim ? "rgba(255,255,255,0.10)" : "rgba(245,196,81,0.16)", shape: { type: "rect", cornerRadius: 5 } }}
    >
      {text}
    </Text>
  );
}

/** 白色大「播放」胶囊（照 JavBus 详情页） */
export function PlayCapsule({ title, subline, width, onPress }: { title: string; subline: string; width: number; onPress: () => void }) {
  return (
    <Button buttonStyle="plain" action={onPress}>
      <HStack spacing={10} frame={{ width, height: CAPSULE_H }} background={{ style: "white", shape: "capsule" }}>
        <Image systemName="play.fill" font="title3" foregroundStyle="black" />
        <VStack alignment="leading" spacing={1}>
          <Text font="headline" foregroundStyle="black">
            {title}
          </Text>
          {subline ? (
            <Text font="caption" foregroundStyle="rgba(0,0,0,0.55)" lineLimit={1} minScaleFactor={0.8}>
              {subline}
            </Text>
          ) : null}
        </VStack>
      </HStack>
    </Button>
  );
}

/** 半透明白的方形小胶囊（播放胶囊右边的「从头」「已看」「收藏」） */
export function SquareCapsule({ icon, label, active, onPress }: { icon: string; label: string; active?: boolean; onPress: () => void }) {
  return (
    <Button buttonStyle="plain" action={onPress}>
      <VStack spacing={2} frame={{ width: CAPSULE_H + 8, height: CAPSULE_H }} background={{ style: GLASS, shape: { type: "rect", cornerRadius: 16 } }}>
        <Image systemName={icon} font="body" foregroundStyle={active ? ACCENT : INK.strong} />
        <Text font={10} foregroundStyle={INK.soft}>
          {label}
        </Text>
      </VStack>
    </Button>
  );
}

/** 分段选择：半透明白的胶囊，选中的那一段白底黑字。只在选中项变了才回调；每段宽度按总宽算死 */
export function Segmented<K extends string>({ items, selected, onSelect, width = columnWidth() }: { items: { key: K; label: string }[]; selected: K; onSelect: (key: K) => void; width?: number }) {
  const inset = 3;
  const gap = 2;
  const segment = Math.floor((width - inset * 2 - gap * (items.length - 1)) / Math.max(1, items.length));
  return (
    <HStack spacing={gap} padding={inset} frame={{ width }} background={{ style: GLASS, shape: "capsule" }}>
      {items.map((item) => {
        const on = item.key === selected;
        return (
          <Button key={item.key} buttonStyle="plain" action={() => (on ? undefined : onSelect(item.key))}>
            <Text
              font="subheadline"
              fontWeight={on ? "semibold" : "regular"}
              foregroundStyle={on ? "black" : INK.body}
              lineLimit={1}
              minScaleFactor={0.7}
              frame={{ width: segment, height: 32 }}
              contentShape="rect"
              background={on ? { style: "white", shape: "capsule" } : undefined}
            >
              {item.label}
            </Text>
          </Button>
        );
      })}
    </HStack>
  );
}
