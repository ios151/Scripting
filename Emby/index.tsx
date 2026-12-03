import { Navigation, Script } from "scripting";

import { App } from "./pages/App";

/** 弹出整个 App（全屏），关掉之后退出脚本 */
async function run(): Promise<void> {
  await Navigation.present({ element: <App />, modalPresentationStyle: "fullScreen" });
  Script.exit();
}

void run();
