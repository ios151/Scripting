// 首页的部件（2026-11-19 重做，用户：「首页太丑、太普通」；真机看过几版后定成「弧形轮播」）：
//   最上面只突出一张：几部推荐沿一条往下弯的弧线排开，正中间那张最大最高，两边的小一点、低一点、往外斜；
//   左右滑时卡片跟着手指沿弧线走（一上一下），松手弹到最近的一张；点正中间进详情，点两边的转到中间。
//   整页背景是正中间那部的海报虚化（压暗），停下来才淡入淡出地换。
//   继续观看 / 下一集是字压在图里的宽卡，最新 / 收藏是圆角海报，我的媒体库是带图标的小卡；卡片都有一圈很细的亮边。
// 尺寸都按数字定死（不用 GeometryReader：放在滚动页里会塌高，2026-11-18 截图）。
// 跟手：拖动时只有轮播这一块重画、每张卡只改位移 / 缩放 / 角度 / 透明度；松手后的弹回交给系统的 spring 动画。

import {
  Capsule,
  DragGesture,
  HStack,
  Image,
  LazyHStack,
  NavigationLink,
  ProgressView,
  Rectangle,
  RoundedRectangle,
  ScrollView,
  Spacer,
  Text,
  VStack,
  ZStack,
  useEffect,
  useRef,
  useState,
  type Color,
  type LazyHStackProps,
  type VirtualNode,
} from "scripting";

import { ARC_COUNT, arcCardSize, arcPose, arcRel, arcSettle, continueLine, dragIntent, heroLine, libraryIcon } from "../core/home";
import { backdropUrl, cardTitle, posterUrl, thumbUrl } from "../core/library";
import { playedFraction } from "../core/resume";
import type { Signal } from "../core/signal";
import type { BaseItem } from "../core/types";
import { CardImage } from "./components";
import { destinationFor } from "./nav";
import { runtime } from "./runtime";
import { BlurredArt, INK, SIDE } from "./theme";

/** 首页的底色（纯色） */
export const HOME_BG = "#0B0C10";

/** 卡片的圆角和那圈细边 */
const R_ARC = 22;
const R_WIDE = 14;
const R_POSTER = 12;
const R_TILE = 16;
const EDGE: Color = "rgba(255,255,255,0.10)";

/** 左右滑的事件断了多久算结束（系统取消了手势、onEnded 没来）：弹回最近的一张、解锁页面（照播放页进度条的做法） */
const ARC_WATCHDOG_MS = 4000;

function image() {
  const client = runtime().client;
  return (id: string, type: Parameters<typeof client.imageUrl>[1], options?: Parameters<typeof client.imageUrl>[2]) => client.imageUrl(id, type, options);
}

function edge(radius: number, color: Color = EDGE, lineWidth = 1): VirtualNode {
  // 线宽至少 1：描边和圆角裁剪的先后不确定，被裁掉一半也还看得见
  return <RoundedRectangle cornerRadius={radius} stroke={{ shapeStyle: color, strokeStyle: { lineWidth } }} />;
}

/** 有图的才进轮播（海报，没有海报的用剧照） */
export function hasKeyArt(item: BaseItem): boolean {
  return !!item.ImageTags?.Primary || !!item.SeriesPrimaryImageTag || (item.BackdropImageTags?.length ?? 0) > 0 || (item.ParentBackdropImageTags?.length ?? 0) > 0;
}

/** 卡片的高清海报（没有用剧照） */
function keyArtUrl(item: BaseItem): string {
  return posterUrl(item, image(), 1080) || backdropUrl(item, image(), 1280);
}

/** 整页背景用的图：反正要虚化，几百像素就够 */
function blurArtUrl(item: BaseItem): string {
  return posterUrl(item, image(), 480) || backdropUrl(item, image(), 640);
}

/** 轮播放哪几部：最近加入的前几部 */
export function arcItemsOf(featured: readonly BaseItem[]): BaseItem[] {
  return featured.filter(hasKeyArt).slice(0, ARC_COUNT);
}

function screenWidth(): number {
  return Device.sceneBounds?.width || Device.screen.width;
}

/**
 * 整页背景：这几部的海报虚化（BlurredArt：真的高斯模糊，不是小图直接放大）叠在一起铺满，只有 focus 那部不透明；
 * 换的时候 withAnimation 改透明度 → 淡入淡出；压暗保证字看得清。只有这个组件订阅 focus：换背景不重画首页。
 * 2026-11-19 用户：清晰的背景「有些丑，还是虚化」
 */
export function FocusBackdrop({ items, focus }: { items: BaseItem[]; focus: Signal<string | null> }) {
  const [current, setCurrent] = useState<string | null>(focus.value);
  useEffect(() => {
    setCurrent(focus.value);
    return focus.subscribe((id) => void withAnimation(Animation.easeOut(0.45), () => setCurrent(id)));
  }, [focus]);
  const { width, height } = Device.screen;
  const shown = current ?? items[0]?.Id ?? null;
  return (
    <ZStack frame={{ maxWidth: "infinity", maxHeight: "infinity" }} ignoresSafeArea>
      <Rectangle fill={HOME_BG} />
      {items.map((item) => (
        <ZStack key={item.Id} opacity={item.Id === shown ? 1 : 0}>
          <BlurredArt url={blurArtUrl(item)} width={width} height={height} />
        </ZStack>
      ))}
      <Rectangle
        fill={{
          stops: [
            { color: "rgba(11,12,16,0.30)", location: 0 },
            { color: "rgba(11,12,16,0.58)", location: 0.42 },
            { color: "rgba(11,12,16,0.90)", location: 1 },
          ],
          startPoint: "top",
          endPoint: "bottom",
        }}
      />
    </ZStack>
  );
}

/** 轮播里的一张：高清海报、圆角、细亮边（海报自己有片名，不再压字） */
function ArcCard({ item, width, height }: { item: BaseItem; width: number; height: number }) {
  return (
    <ZStack frame={{ width, height }} clipShape={{ type: "rect", cornerRadius: R_ARC }} overlay={edge(R_ARC, "rgba(255,255,255,0.16)")}>
      <CardImage url={keyArtUrl(item)} width={width} height={height} />
    </ZStack>
  );
}

/** 轮播还没取到：先占住位置（不然取到后整页往下跳） */
export function HeroArcPlaceholder() {
  const { width, height } = arcCardSize(screenWidth());
  return (
    <HStack frame={{ maxWidth: "infinity" }}>
      <ZStack frame={{ width, height: height + ARC_EXTRA + ARC_TITLE }} background={{ style: "rgba(255,255,255,0.05)", shape: { type: "rect", cornerRadius: R_ARC } }}>
        <ProgressView progressViewStyle="circular" tint="white" />
      </ZStack>
    </HStack>
  );
}

/** 两边的卡下沉、斜过去会超出卡片高度：给轮播多留的高度 */
const ARC_EXTRA = 34;
/** 下面片名和那一行信息的高度 */
const ARC_TITLE = 58;

/**
 * 弧形轮播。手势：一个 DragGesture（minDistance 6）和页面滚动同时识别——横着为主（dragIntent = swipe）锁住页面滚动、
 * 卡片跟着手指沿弧线走；竖着为主交给页面滚动。松手 arcSettle 算停在哪张，withAnimation(spring) 弹过去。
 * 点正中间进详情（navigationDestination，不套 NavigationLink，免得拖完松手误跳）；点两边的转到中间。
 * 手势回调里读 live（ref）里的最新值：两次重画之间可能连着来好几个事件
 */
export function HeroArc({ items, focus, onLock }: { items: BaseItem[]; focus: Signal<string | null>; onLock: (locked: boolean) => void }) {
  const n = items.length;
  const W = screenWidth();
  const { width, height, step } = arcCardSize(W);
  const [index, setIndex] = useState(0);
  /** 拖动中的横向位移（点）；不拖时 0 */
  const [drag, setDrag] = useState(0);
  const [opened, setOpened] = useState<BaseItem | null>(null);
  const live = useRef<{ index: number; intent: "swipe" | "scroll" | null; locked: boolean }>({ index: 0, intent: null, locked: false });
  const watchdog = useRef<ReturnType<typeof setTimeout> | null>(null);

  const lock = (on: boolean) => {
    if (live.current.locked === on) return;
    live.current.locked = on;
    onLock(on);
  };

  // 换了一批（下拉刷新、看完回来）：背景那部还在就停在它，不在就回到第一张
  useEffect(() => {
    const keep = Math.max(0, items.findIndex((it) => it.Id === focus.value));
    live.current = { ...live.current, index: keep, intent: null };
    setIndex(keep);
    setDrag(0);
    focus.set(items[keep]?.Id ?? null);
  }, [items]);

  // 首页被换掉 / 关掉时别把页面留在锁着的状态
  useEffect(
    () => () => {
      if (watchdog.current) clearTimeout(watchdog.current);
      lock(false);
    },
    [],
  );

  const spring = Animation.spring({ duration: 0.55, bounce: 0.18 });

  /** 转到第 target 张（弹过去），背景跟着换 */
  const settleTo = (target: number) => {
    live.current.index = target;
    void withAnimation(spring, () => {
      setIndex(target);
      setDrag(0);
    });
    focus.set(items[target]?.Id ?? null);
  };

  const stopWatchdog = () => {
    if (watchdog.current) clearTimeout(watchdog.current);
    watchdog.current = null;
  };

  const arm = () => {
    stopWatchdog();
    watchdog.current = setTimeout(() => {
      watchdog.current = null;
      if (live.current.intent === "swipe") settleTo(live.current.index);
      live.current.intent = null;
      lock(false);
    }, ARC_WATCHDOG_MS);
  };

  const gesture = DragGesture({ minDistance: 6 })
    .onChanged((d) => {
      const s = live.current;
      if (s.intent === null) {
        s.intent = dragIntent(d.translation.width, d.translation.height);
        if (s.intent === "swipe") lock(true);
      }
      if (s.intent !== "swipe") return;
      arm();
      setDrag(d.translation.width);
    })
    .onEnded((d) => {
      const s = live.current;
      stopWatchdog();
      if (s.intent === "swipe") settleTo(arcSettle(s.index, n, d.translation.width, d.predictedEndTranslation.width, step));
      s.intent = null;
      lock(false);
    });

  const active = index - drag / step;
  const nearest = (((Math.round(active) % n) + n) % n) || 0;
  const title = items[nearest];

  const tap = (i: number) => {
    if (live.current.intent === "swipe") return;
    if (i === live.current.index) setOpened(items[i]);
    else settleTo(i);
  };

  return (
    <VStack spacing={14}>
      <ZStack
        frame={{ width: W, height: height + ARC_EXTRA, alignment: "top" }}
        contentShape="rect"
        simultaneousGesture={gesture}
        sensoryFeedback={{ trigger: nearest, feedback: "selection" }}
        navigationDestination={{
          content: opened ? destinationFor(opened) : <Spacer />,
          isPresented: opened !== null,
          onChanged: (presented: boolean) => {
            if (!presented) setOpened(null);
          },
        }}
      >
        {items.map((item, i) => {
          const p = arcPose(arcRel(i, active, n), step, n);
          return (
            <ZStack key={item.Id} offset={{ x: p.dx, y: p.dy }} scaleEffect={p.scale} rotationEffect={p.rotation} opacity={p.opacity} zIndex={p.z} onTapGesture={() => tap(i)}>
              <ArcCard item={item} width={width} height={height} />
            </ZStack>
          );
        })}
      </ZStack>
      {title ? (
        <VStack spacing={5} padding={{ horizontal: 32 }} frame={{ height: ARC_TITLE }}>
          <Text key={title.Id} font={20} fontWeight="bold" foregroundStyle="white" lineLimit={1} minScaleFactor={0.8} transition={Transition.opacity()}>
            {cardTitle(title)}
          </Text>
          <Text font="footnote" foregroundStyle={INK.soft} lineLimit={1}>
            {heroLine(title)}
          </Text>
        </VStack>
      ) : null}
    </VStack>
  );
}

/** 一栏：标题（有去处时带「›」，点标题进去）+ 横着滑的一排 */
export function HomeRow({ title, destination, children }: { title: string; destination?: VirtualNode; children?: LazyHStackProps["children"] }) {
  const header = (
    <HStack spacing={4} padding={{ horizontal: SIDE }}>
      <Text font={20} fontWeight="bold" foregroundStyle="white" lineLimit={1}>
        {title}
      </Text>
      {destination ? <Image systemName="chevron.right" font={14} fontWeight="bold" foregroundStyle={INK.faint} /> : null}
    </HStack>
  );
  return (
    <VStack alignment="leading" spacing={12}>
      {destination ? (
        <NavigationLink destination={destination} buttonStyle="plain">
          {header}
        </NavigationLink>
      ) : (
        header
      )}
      <ScrollView axes="horizontal" scrollIndicator="hidden">
        <LazyHStack alignment="top" spacing={12} padding={{ horizontal: SIDE }}>
          {children}
        </LazyHStack>
      </ScrollView>
    </VStack>
  );
}

/** 卡片里看到哪的细条（白色） */
function ProgressBar({ fraction, width }: { fraction: number; width: number }) {
  return (
    <ZStack alignment="leading" frame={{ width, height: 3 }}>
      <Capsule fill="rgba(255,255,255,0.28)" frame={{ width, height: 3 }} />
      <Capsule fill="white" frame={{ width: Math.max(3, Math.round(width * Math.min(1, fraction))), height: 3 }} />
    </ZStack>
  );
}

/** 继续观看 / 下一集的宽卡：16:9，片名、「还剩 23 分钟」和进度压在图的下面 */
export function ContinueCard({ item, width }: { item: BaseItem; width: number }) {
  const height = Math.round((width * 9) / 16);
  const fraction = playedFraction(item);
  return (
    <ZStack frame={{ width, height }} alignment="bottomLeading" clipShape={{ type: "rect", cornerRadius: R_WIDE }} overlay={edge(R_WIDE)}>
      <CardImage url={thumbUrl(item, image(), Math.round(width * 2))} width={width} height={height} />
      <Rectangle
        fill={{
          stops: [
            { color: "rgba(0,0,0,0)", location: 0.35 },
            { color: "rgba(0,0,0,0.8)", location: 1 },
          ],
          startPoint: "top",
          endPoint: "bottom",
        }}
        frame={{ width, height }}
      />
      <VStack alignment="leading" spacing={3} padding={{ horizontal: 12, bottom: 11 }} frame={{ width, alignment: "leading" }}>
        <Text font="subheadline" fontWeight="semibold" foregroundStyle="white" lineLimit={1}>
          {cardTitle(item)}
        </Text>
        <Text font="caption" foregroundStyle={INK.body} lineLimit={1}>
          {continueLine(item)}
        </Text>
        {fraction > 0 ? (
          <VStack padding={{ top: 6 }}>
            <ProgressBar fraction={fraction} width={width - 24} />
          </VStack>
        ) : null}
      </VStack>
    </ZStack>
  );
}

/** 海报右上角：看完了一个对勾，剧写还有几集没看（单色的小角标）；没有角标给 null（普通函数，不当组件用） */
function posterBadge(item: BaseItem): VirtualNode | null {
  const unplayed = item.UserData?.UnplayedItemCount ?? 0;
  if (item.UserData?.Played) {
    return <Image systemName="checkmark" font={10} fontWeight="bold" foregroundStyle="white" frame={{ width: 20, height: 20 }} background={{ style: "rgba(0,0,0,0.55)", shape: "circle" }} offset={{ x: -6, y: 6 }} />;
  }
  if (item.Type === "Series" && unplayed > 0) {
    return (
      <Text font={11} fontWeight="bold" monospacedDigit foregroundStyle="white" padding={{ horizontal: 7, vertical: 3 }} background={{ style: "rgba(0,0,0,0.55)", shape: "capsule" }} offset={{ x: -6, y: 6 }}>
        {String(unplayed)}
      </Text>
    );
  }
  return null;
}

/** 圆角海报 + 一行片名 */
export function PosterTile({ item, width }: { item: BaseItem; width: number }) {
  const height = Math.round(width * 1.5);
  const fraction = playedFraction(item);
  return (
    <VStack alignment="leading" spacing={7} frame={{ width }}>
      <ZStack frame={{ width, height }} clipShape={{ type: "rect", cornerRadius: R_POSTER }} overlay={edge(R_POSTER)}>
        <CardImage url={posterUrl(item, image(), Math.round(width * 3))} width={width} height={height} />
        <VStack frame={{ width, height, alignment: "trailing" }} alignment="trailing">
          {posterBadge(item)}
          <Spacer />
          {fraction > 0 ? (
            <HStack padding={{ horizontal: 8, bottom: 8 }}>
              <ProgressBar fraction={fraction} width={width - 16} />
            </HStack>
          ) : null}
        </VStack>
      </ZStack>
      <Text font="caption" fontWeight="medium" foregroundStyle={INK.body} lineLimit={1}>
        {cardTitle(item)}
      </Text>
    </VStack>
  );
}

/** 媒体库小卡：封面 + 左下角单色图标和库名；detail 给了在库名下面再写一行小字（媒体库页写类型） */
export function LibraryTile({ view, width, height, detail }: { view: BaseItem; width: number; height: number; detail?: string }) {
  const client = runtime().client;
  const url = view.ImageTags?.Primary ? client.imageUrl(view.Id, "Primary", { tag: view.ImageTags.Primary, maxWidth: width * 2 }) : "";
  const icon = libraryIcon(view.CollectionType);
  return (
    <ZStack frame={{ width, height }} alignment="bottomLeading" clipShape={{ type: "rect", cornerRadius: R_TILE }} overlay={edge(R_TILE)}>
      <CardImage url={url} width={width} height={height} icon={icon} />
      <Rectangle
        fill={{
          stops: [
            { color: "rgba(0,0,0,0)", location: 0.3 },
            { color: "rgba(0,0,0,0.72)", location: 1 },
          ],
          startPoint: "top",
          endPoint: "bottom",
        }}
        frame={{ width, height }}
      />
      <VStack alignment="leading" spacing={2} padding={{ horizontal: 12, bottom: 10 }}>
        <HStack spacing={6}>
          <Image systemName={icon} font={12} fontWeight="semibold" foregroundStyle={INK.body} />
          <Text font="subheadline" fontWeight="semibold" foregroundStyle="white" lineLimit={1}>
            {view.Name ?? ""}
          </Text>
        </HStack>
        {detail ? (
          <Text font="caption2" foregroundStyle={INK.soft} lineLimit={1}>
            {detail}
          </Text>
        ) : null}
      </VStack>
    </ZStack>
  );
}
