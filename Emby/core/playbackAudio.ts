// 播放用的音频会话：播放页和画中画里接着放的控制器共用一个。
//   - 配好再放（playback + moviePlayback + 激活）：播放流程的 waitForAudio 等它；读出声设备前也等它（配好之前读到的不一定是播放用的路由）
//   - 谁都不用了才停用（带 notifyOthersOnDeactivation，被打断的音乐能接着放）：页面关了、画中画还在放就先不停；
//     控制器释放完再停（原来释放和停用同时发）
//   - 一件一件做（设类别、激活、停用不并发）
//   - 配不上不拦着放（只影响后台 / 画中画），不报错
// 纯逻辑（音频会话注入），离线自测见 _selftest/emby-player.test.ts。

/** 用得到的那几个（App 里传 SharedAudioSession） */
export interface AudioSessionLike {
  setCategory(category: "playback", options: never[]): Promise<void>;
  setMode(mode: "moviePlayback"): Promise<void>;
  setActive(active: boolean, options?: "notifyOthersOnDeactivation"[]): Promise<void>;
}

export interface PlaybackAudioClaim {
  /** 配好了（配不上也算完，不拦着放） */
  ready: Promise<void>;
  /** 用完了：先释放控制器（dispose），再看还有没有别人在用，没人用就停用会话 */
  close(dispose: () => Promise<void>): Promise<void>;
}

export class PlaybackAudio {
  private operations: Promise<void> = Promise.resolve();
  private users = 0;
  private active = false;

  constructor(private readonly session: () => AudioSessionLike) {}

  /** 现在有几个在用（自测看） */
  get claims(): number {
    return this.users;
  }

  claim(): PlaybackAudioClaim {
    this.users += 1;
    let closed = false;
    const ready = this.serialize(async () => {
      if (closed || this.active) return;
      const s = this.session();
      await s.setCategory("playback", []);
      await s.setMode("moviePlayback").catch(() => undefined); // 设不了模式不要紧
      if (closed) return;
      await s.setActive(true);
      this.active = true;
    }).catch(() => undefined);
    return {
      ready,
      close: async (dispose) => {
        if (closed) return;
        closed = true;
        try {
          await dispose();
        } catch {
          /* 控制器已经释放过了 */
        } finally {
          this.users -= 1;
        }
        await this.serialize(async () => {
          if (this.users > 0 || !this.active) return;
          this.active = false;
          await this.session().setActive(false, ["notifyOthersOnDeactivation"]);
        }).catch(() => undefined);
      },
    };
  }

  /** 排在前一件后面做；前一件失败了也照样做 */
  private serialize(operation: () => Promise<void>): Promise<void> {
    const result = this.operations.then(operation);
    this.operations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
