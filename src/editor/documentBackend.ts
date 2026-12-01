/*
 * documentBackend.ts — 文档会话用到的后端（Tauri）调用封装
 *
 * 职责：
 * - getFileMtime(path)：取文件修改时间，外部修改检测的比对依据
 * - watchDoc / unwatchDoc：让后端监听 / 停止监听当前文档
 * - registerOpenDoc / unregisterOpenDoc：登记本窗口当前显示的文档
 * - subscribeExternalChange(handler)：订阅「当前文档在外部被改动」的通知
 *
 * 设计要点：
 * - Tauri API 均动态 import，与 workspace.ts 一致；
 * - 是否处于 Tauri 环境由调用方（documentSession）判断，这里不重复判断。
 */

import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";

/** 取文件 mtime（毫秒）；文件不存在 / 无权限 / 非 Tauri 时返回 null */
export async function getFileMtime(path: string): Promise<number | null> {
  try {
    const { stat } = await import("@tauri-apps/plugin-fs");
    const info = await stat(path);
    const t = info.mtime;
    if (t instanceof Date) return t.getTime();
    if (typeof t === "number") return t;
    return null;
  } catch {
    return null;
  }
}

/** 让后端监听当前文档（切换文档时重复调用即可，后端会先停掉上一个） */
export async function watchDoc(path: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("watch_doc", { path });
}

/** 停止后端监听（窗口关闭 / 组件卸载时调用） */
export async function unwatchDoc(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("unwatch_doc");
}

/** 把本窗口当前显示的文档登记给后端 */
export async function registerOpenDoc(path: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("register_open_doc", {
    path,
    label: getCurrentWebviewWindow().label,
  });
}

/** 告诉后端：本窗口现在显示的是新建的未保存文档 */
export async function unregisterOpenDoc(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("unregister_open_doc", {
    label: getCurrentWebviewWindow().label,
  });
}

/** 订阅「当前文档在外部被改动」的通知，返回取消订阅的函数 */
export async function subscribeExternalChange(
  handler: () => void
): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  return listen("doc-external-changed", handler);
}
