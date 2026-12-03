// 一个会通知的值：播放页里变得很快的东西（进度条拖动、手势的提示框）只让订阅它的小组件重画，
// 不连累整个播放页（整页重画时画面上的控件会顿一下，拖动不跟手）。纯逻辑。

export class Signal<T> {
  private readonly listeners = new Set<(value: T) => void>();

  constructor(private current: T) {}

  get value(): T {
    return this.current;
  }

  set(value: T): void {
    if (Object.is(value, this.current)) return;
    this.current = value;
    for (const listener of [...this.listeners]) listener(value);
  }

  subscribe(listener: (value: T) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
