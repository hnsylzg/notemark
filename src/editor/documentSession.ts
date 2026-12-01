/*
 * documentSession.ts — 文档会话
 *
 * 一个窗口里「当前打开的是哪个文档、内容有没有保存」的全部状态与流转：
 * - 打开（对话框 / 最近列表 / 指定路径）、新建、保存与另存为
 * - 外部修改检测：后端监听 → 比对 mtime → 没有未保存修改就静默重载，有则交给用户
 * - 崩溃恢复草稿的调度与清理
 * - 把当前文档登记给后端：在资源管理器里双击 .md 时，后端据此聚焦已有窗口或新开窗口
 *
 * 设计要点：
 * - 不依赖 Vue。界面状态以可写单元格（{ value }，Vue 的 ref 就是这个形状）的形式由
 *   调用方传入；对话框、文件读写、后端调用等外部能力都通过 deps 注入，因此可以用
 *   假实现做单元测试（见 documentSession.test.ts）。
 * - 当前文档的路径只能经 setPath 改变：它会顺带把登记同步给后端，打开、另存为、
 *   重命名、删除、新建、恢复草稿都不必各自记得登记。
 */

import type { Editor } from "@milkdown/kit/core";
import { setImageBaseDir } from "./image-view";
import { focusEditorStart, getMarkdown, setMarkdown } from "./index";
import type { OpenedFile, SaveOptions, SaveResult } from "./fileOps";
import type { RecoveryDraft } from "./recovery";

/** 编辑停顿多久后，把恢复草稿写盘 */
const RECOVERY_IDLE_MS = 800;
/**
 * 写盘 / 重新订阅监听之后，这段时间内到达的外部修改通知
 * 一律当作自己造成的事件忽略。
 */
const WRITE_SETTLE_MS = 2000;
/**
 * 保存落盘后静默得更久一些：扫目录、写最近文件、重新订阅这一串 await 的耗时
 * 可能超过 WRITE_SETTLE_MS，否则自己刚写盘的事件会被当成外部改动。
 */
const SAVE_SETTLE_MS = 3000;

/** 可写单元格；Vue 的 ref 就是这个形状 */
export interface Cell<T> {
  value: T;
}

/** 文档会话持有、并同步给界面的状态 */
export interface DocumentSessionState {
  /** 当前文档的路径；null 表示新建的未保存文档 */
  path: Cell<string | null>;
  /** 工具栏显示的文件名 */
  name: Cell<string>;
  /** 最近一次保存 / 加载时的内容快照，脏检查的基准 */
  savedContent: Cell<string | null>;
  /** 是否有未保存的修改 */
  isDirty: Cell<boolean>;
  /** 最近一次加载 / 保存 / 退出源码模式时的 Markdown 原文（源码模式的基线） */
  rawContent: Cell<string>;
  /** 可视化模式中是否发生过用户编辑 */
  visualEdited: Cell<boolean>;
  /** 当前文件是否已被外部删除 / 移动走 */
  fileMissing: Cell<boolean>;
}

/** 「保存 / 不保存 / 取消」确认框的选择 */
export type SaveAction = "save" | "discard" | "cancel";

/** 文档会话需要的外部能力，全部由调用方注入 */
export interface DocumentSessionDeps {
  /** 是否处于 Tauri 环境（纯浏览器预览下不调用 Tauri API） */
  isTauri: boolean;
  /** 编辑器实例；尚未创建或已销毁时为 null */
  getEditor(): Editor | null;
  /** 当前应当保存的 Markdown（源码模式下取源码草稿） */
  getContent(): string;
  /** 把 Markdown 解析再序列化得到的规范形式，保存后用作脏检查基准 */
  normalize(markdown: string): string;
  /** 打开 / 新建后若处于源码模式，把新内容同步进源码草稿 */
  syncSourceDraft(): void;
  /** 刷新大纲 */
  refreshHeadings(): void;
  /** 同步工具栏文件名与窗口标题 */
  updateTitle(name: string): void;
  /** 等一次界面更新：载入内容触发的变更回调落定后，再重置脏标记 */
  nextTick(): Promise<void>;
  /** 侧边栏同步到该文件所在目录 */
  syncWorkspaceToFile(path: string): Promise<void>;
  /** 新建文档的初始状态（没有路径的 untitled） */
  newFile(): { path: null; name: string };

  /** 有未保存修改时的「保存 / 不保存 / 取消」 */
  askSaveConfirm(message: string): Promise<SaveAction>;
  /** 通用的「确定 / 取消」 */
  askConfirm(
    message: string,
    confirmText?: string,
    danger?: boolean
  ): Promise<boolean>;
  alert(message: string): void;

  // ---- 文件读写 ----
  grantPathAccess(path: string): Promise<void>;
  readMarkdownFile(path: string): Promise<string>;
  pathExists(path: string): Promise<boolean>;
  /** 文件修改时间（毫秒）；文件不存在时为 null */
  getFileMtime(path: string): Promise<number | null>;
  openFile(): Promise<OpenedFile | null>;
  saveFile(
    content: string,
    path: string | null,
    opts: SaveOptions
  ): Promise<SaveResult | null>;
  /** 记入 / 移出「最近打开」 */
  pushRecentFile(path: string, name: string): Promise<void>;
  removeRecentFile(path: string): Promise<void>;

  // ---- 后端：外部修改监听、已打开文档的登记 ----
  watchDoc(path: string): Promise<void>;
  unwatchDoc(): Promise<void>;
  registerOpenDoc(path: string): Promise<void>;
  unregisterOpenDoc(): Promise<void>;
  /** 订阅「当前文档在外部被改动」的通知，返回取消订阅的函数 */
  subscribeExternalChange(handler: () => void): Promise<() => void>;

  // ---- 崩溃恢复草稿（每个窗口一份） ----
  getRecoveryScope(): string;
  loadRecoveryDraft(): Promise<RecoveryDraft | null>;
  saveRecoveryDraft(draft: RecoveryDraft): Promise<void>;
  clearRecoveryDraft(): Promise<void>;
}

/** 一个窗口的文档会话 */
export interface DocumentSession {
  /** 是否需要提醒保存：有未保存修改，或文件已被外部删除 */
  needsSave(): boolean;
  /** 更新未保存标记，并联动恢复草稿 */
  setDirty(dirty: boolean): void;
  /** 把一份已读到内存的内容载入编辑器，成为当前文档 */
  load(
    path: string,
    name: string,
    content: string,
    opts?: { keepCaret?: boolean }
  ): Promise<void>;
  /** 弹出「打开」对话框 */
  open(): Promise<void>;
  /** 打开指定路径（双击关联文件、拖入文档、侧边栏文件列表） */
  openPath(path: string): Promise<void>;
  /** 从「最近打开」里打开 */
  openRecent(path: string): Promise<void>;
  /** 新建空白文档 */
  newDocument(): Promise<void>;
  /** 保存；返回是否真正完成保存（用户取消或失败返回 false） */
  save(opts?: { force?: boolean; saveAs?: boolean }): Promise<boolean>;
  saveAs(): Promise<boolean>;
  /** 有未保存修改时先询问处理方式；返回是否允许继续 */
  confirmDiscardIfDirty(): Promise<boolean>;
  /** 后端通知「当前文档在外部被改动」后的处理 */
  handleExternalChange(): Promise<void>;
  /** 开始订阅外部修改通知 */
  watchExternalChanges(): Promise<void>;
  /** 启动时恢复本窗口上次异常退出前的草稿 */
  restoreRecoveryDraft(): Promise<void>;
  /** 清掉本窗口的恢复草稿 */
  clearRecoveryDraft(): Promise<void>;
  /** 侧边栏里重命名了当前文件：内容不变，只跟着改路径和文件名 */
  onRenamed(path: string, name: string): void;
  /** 侧边栏里删除了当前文件：内容留在编辑器里，但已没有对应文件 */
  forgetFile(name: string): void;
  /** 窗口关闭 / 组件卸载时的收尾 */
  dispose(): void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 从路径里取出文件名 */
function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function formatRecoveryTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return "未知时间";
  }
}

export function createDocumentSession(
  state: DocumentSessionState,
  deps: DocumentSessionDeps
): DocumentSession {
  /**
   * 上次与磁盘同步（打开 / 保存 / 重新加载）时的文件 mtime（毫秒）。
   *
   * 后端的 watch_doc 只负责通知「这个文件有动静了」——它监听的是目录，
   * 同目录其它文件、权限变更、读取访问都会产生事件。是否真的变了，
   * 由这里比对 mtime 最终确认。
   */
  let lastSyncedMtime: number | null = null;
  /** 事件处理的重入保护（后端已去抖，这里是双保险） */
  let externalHandling = false;
  /**
   * 我们自己的保存同样会触发监听，这个时刻之前的通知一律忽略。
   * 由 save 在写盘前设置。
   */
  let suppressExternalUntil = 0;
  /** 取消后端事件监听的函数（dispose 中调用） */
  let unlistenExternal: (() => void) | null = null;
  /** 恢复草稿的写入定时器 */
  let recoveryTimer: number | null = null;
  /** 恢复草稿的写入串行化，避免与保存时的清理竞态 */
  let recoveryWrite: Promise<void> = Promise.resolve();
  /** 是否已经为本窗口写过恢复草稿（决定回到已保存状态时要不要清理） */
  let recoveryArmed = false;

  /** 是否需要提醒保存：有未保存修改，或文件已被外部删除（内容只存在于内存） */
  function needsSave(): boolean {
    return state.isDirty.value || state.fileMissing.value;
  }

  /**
   * 把本窗口当前显示的文档登记给后端；null 表示当前是新建的未保存文档。
   *
   * 后端（lib.rs 的 OpenDocs）据此决定：在资源管理器里双击某个 .md 时，是聚焦
   * 已经开着它的窗口，还是新开一个窗口。每个窗口只保留一条记录，所以切换文档后
   * 再次登记会顶掉原来的路径。
   */
  async function syncOpenDoc(path: string | null): Promise<void> {
    if (!deps.isTauri) return;
    try {
      if (path) await deps.registerOpenDoc(path);
      else await deps.unregisterOpenDoc();
    } catch (e) {
      console.warn("[NoteMark] sync open doc failed:", e);
    }
  }

  /**
   * 改变当前文档的路径。所有会改变当前文档的入口都必须走这里：
   * 它同时把登记同步给后端。
   */
  function setPath(path: string | null): void {
    state.path.value = path;
    void syncOpenDoc(path);
  }

  // ==================== 恢复草稿 ====================

  function queueRecoveryWrite(task: () => Promise<void>): Promise<void> {
    recoveryWrite = recoveryWrite.catch(() => undefined).then(task);
    return recoveryWrite;
  }

  function cancelRecoveryTimer(): void {
    if (recoveryTimer !== null) {
      window.clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
  }

  /** 编辑停顿 RECOVERY_IDLE_MS 后持久化恢复草稿，写入串行化以避免与保存清理竞态。 */
  function scheduleRecoveryDraft(): void {
    if (!deps.isTauri || !deps.getEditor()) return;
    cancelRecoveryTimer();
    recoveryTimer = window.setTimeout(() => {
      recoveryTimer = null;
      if (!deps.getEditor() || !state.isDirty.value) return;
      recoveryArmed = true;
      const draft = {
        path: state.path.value,
        name: state.name.value,
        content: deps.getContent(),
        savedAt: Date.now(),
      };
      void queueRecoveryWrite(async () => {
        try {
          await deps.saveRecoveryDraft(draft);
        } catch (err) {
          console.warn("[NoteMark] save recovery draft failed:", err);
        }
      });
    }, RECOVERY_IDLE_MS);
  }

  /** 清掉当前窗口的恢复草稿；排队执行以保证晚到的写入不能复活草稿。 */
  function clearRecoveryDraftState(): Promise<void> {
    cancelRecoveryTimer();
    recoveryArmed = false;
    if (!deps.isTauri) return Promise.resolve();
    return queueRecoveryWrite(() => deps.clearRecoveryDraft());
  }

  /**
   * 更新未保存标记，并联动恢复草稿：变脏则安排一次草稿写入；回到已保存状态且
   * 之前写过草稿，则清掉它（恢复草稿只为未保存的修改而存在）。
   */
  function setDirty(dirty: boolean): void {
    state.isDirty.value = dirty;
    if (dirty) {
      scheduleRecoveryDraft();
    } else if (recoveryArmed && state.savedContent.value !== null) {
      void clearRecoveryDraftState();
    }
  }

  /** 启动时恢复本窗口上次异常退出前的草稿。
   * 恢复后的基准仍指向磁盘版本；只有保存成功后才会清除恢复草稿。 */
  async function restoreRecoveryDraft(): Promise<void> {
    const editor = deps.getEditor();
    if (!deps.isTauri || !editor) return;
    const draft = await deps.loadRecoveryDraft();
    if (!draft || !draft.content) return;

    const restore = await deps.askConfirm(
      `检测到 ${formatRecoveryTime(draft.savedAt)} 自动保存的「${draft.name}」草稿。是否恢复？`,
      "恢复草稿"
    );
    if (!restore) {
      await clearRecoveryDraftState();
      return;
    }

    if (draft.path) {
      // 上次会话的路径在重启后不再默认受信任；草稿正文仍可恢复，
      // 原路径若无法授权，则按“文件已移动”处理并在保存时重新选择位置。
      await deps.grantPathAccess(draft.path).catch(() => undefined);
    }
    setPath(draft.path);
    setImageBaseDir(draft.path);
    deps.updateTitle(draft.name || "untitled");
    state.rawContent.value = draft.content;
    state.visualEdited.value = false;
    setMarkdown(editor, draft.content);
    await deps.nextTick();

    state.fileMissing.value = draft.path
      ? !(await deps.pathExists(draft.path))
      : false;
    if (draft.path && !state.fileMissing.value) {
      try {
        state.savedContent.value = deps.normalize(
          await deps.readMarkdownFile(draft.path)
        );
      } catch {
        state.savedContent.value = null;
        state.fileMissing.value = true;
      }
    } else {
      state.savedContent.value = null;
    }
    state.isDirty.value = true;
    deps.syncSourceDraft();
    deps.refreshHeadings();
    if (draft.path) await startWatching(draft.path);
    scheduleRecoveryDraft();
  }

  // ==================== 外部修改检测 ====================

  /** 让后端监听当前文档（切换文档时重复调用即可，后端会先停掉上一个） */
  async function startWatching(path: string): Promise<void> {
    if (!deps.isTauri) return;
    try {
      await deps.watchDoc(path);
      // 订阅完成后后端可能补发一次初始事件（自身写盘 / 重订阅都会触发）。
      // 在写盘后一连串 await（扫描目录、写最近文件、取 mtime）之后才到这里，
      // 之前设置的静默期很可能已过期——这里再静默一小段，否则「保存完光标
      // 跳到文末脚注」这类自家事件会被当成外部改动触发重载。
      suppressExternalUntil = Math.max(
        suppressExternalUntil,
        Date.now() + WRITE_SETTLE_MS
      );
    } catch (e) {
      console.warn("[NoteMark] watch_doc failed:", e);
    }
  }

  /** 停止后端监听（窗口关闭 / 组件卸载时调用） */
  async function stopWatching(): Promise<void> {
    if (!deps.isTauri) return;
    try {
      await deps.unwatchDoc();
    } catch (e) {
      console.warn("[NoteMark] unwatch_doc failed:", e);
    }
  }

  /** 开始订阅后端的「当前文档在外部被改动」通知（见 handleExternalChange） */
  async function watchExternalChanges(): Promise<void> {
    if (!deps.isTauri) return;
    try {
      unlistenExternal = await deps.subscribeExternalChange(() => {
        void handleExternalChange();
      });
    } catch (e) {
      console.warn("[NoteMark] listen doc-external-changed failed:", e);
    }
  }

  /** 重新从磁盘读取当前文件并载入编辑器（即放弃编辑器内的改动） */
  async function reloadFromDisk(path: string): Promise<void> {
    const content = await deps.readMarkdownFile(path);
    // 静默重载（外部改动）不该把用户正在写的位置弄丢：保留光标
    await load(path, fileNameOf(path), content, { keepCaret: true });
  }

  /**
   * 后端通知「当前文档在外部被改动」后的处理。
   *
   * 与 VSCode / Typora / Obsidian 保持一致：
   * - 自己【没有】未保存的编辑 → 直接静默重新加载，一个窗都不弹；
   * - 自己【有】未保存的编辑 → 才提示，否则重新加载等于把正在写的内容扔掉。
   *
   * 静默跳过的几种情况：
   * - 没有打开具体文件（新建未保存）→ 无从比对；
   * - 处于自己保存后的静默期 → 那是自己的写盘造成的事件；
   * - stat 失败（文件被删 / 无权限）或 mtime 没变大 → 不是内容改动。
   */
  async function handleExternalChange(): Promise<void> {
    if (!deps.isTauri || externalHandling) return;
    const path = state.path.value;
    if (!path || lastSyncedMtime === null) return;
    if (Date.now() < suppressExternalUntil) return;

    externalHandling = true;
    try {
      const mtime = await deps.getFileMtime(path);
      // 文件被外部删除 / 移动走：只做标记，保存时弹出"另存为"让用户确认位置（同 Typora）
      if (mtime === null) {
        state.fileMissing.value = true;
        return;
      }
      state.fileMissing.value = false; // 文件又出现了（被恢复 / 撤销删除）
      if (mtime <= lastSyncedMtime) return;

      // 没有未保存编辑：直接重载（主流编辑器的做法，不打扰）
      if (!state.isDirty.value) {
        await reloadFromDisk(path);
        return;
      }

      // 有未保存编辑：冲突，交给用户决定
      const action = await deps.askSaveConfirm(
        `文件「${fileNameOf(path)}」已在外部被修改，当前文档也有未保存的修改：保存会覆盖外部改动，不保存则放弃你的修改并重新加载。`
      );
      if (action === "save") {
        await save({ force: true }); // 已在冲突里确认过，不再二次询问
        return;
      }
      if (action === "discard") {
        await reloadFromDisk(path);
        return;
      }
      lastSyncedMtime = mtime; // 取消：维持现状，本次不再重复提示
    } catch (err) {
      console.warn("[NoteMark] external change handling failed:", err);
    } finally {
      externalHandling = false;
    }
  }

  // ==================== 载入 / 打开 / 新建 ====================

  /**
   * 把文件内容载入编辑器，并同步标题、脏标记、侧边栏与最近文件列表。
   * 各个打开入口共用这段逻辑，避免行为分叉。
   */
  async function load(
    path: string,
    name: string,
    content: string,
    opts?: { keepCaret?: boolean }
  ): Promise<void> {
    const editor = deps.getEditor();
    if (!editor) return;
    await deps.grantPathAccess(path);
    setPath(path);
    state.fileMissing.value = false;
    // 必须先设置图片基准目录，再渲染文档，
    // 否则首次渲染时相对路径图片会按 WebView 页面 URL 解析导致裂图。
    setImageBaseDir(path);
    // 记录磁盘原文作为源码模式基线（保留用户的紧凑/宽松排版），
    // 避免序列化在标题后等处强制补空行。
    state.rawContent.value = content;
    state.visualEdited.value = false;
    // 静默重载传 keepCaret，保留用户光标位置；
    // 打开文件等首次载入不传，由调用方决定光标（如 focusEditorStart）。
    setMarkdown(editor, content, { keepCaret: opts?.keepCaret });
    deps.updateTitle(name);
    // 快照必须用"编辑器序列化结果"而非文件原文：
    // setMarkdown 会触发 markdownUpdated，其回调拿到的文本是序列化结果，
    // 若文件带 CRLF 换行等差异，与原文比较会产生误报。
    // 等渲染完成后（且 setMarkdown 已触发 markdownUpdated 后）再重置标记。
    await deps.nextTick();
    state.visualEdited.value = false;
    if (deps.getEditor()) {
      state.savedContent.value = getMarkdown(editor);
      state.isDirty.value = false;
      deps.syncSourceDraft();
      deps.refreshHeadings();
    }
    await clearRecoveryDraftState();
    // 侧边栏同步到该文件所在目录，文件列表即展示同级文件（同时记住该目录）
    await deps.syncWorkspaceToFile(path);
    // 记入「最近打开」（写入失败仅告警，不影响已打开的文档）
    await deps.pushRecentFile(path, name);
    // 记录磁盘 mtime，作为「文件是否被外部改动」的比对基准
    lastSyncedMtime = await deps.getFileMtime(path);
    // 交给后端监听该文档的外部改动（切换文档时后端会先停掉上一个）
    await startWatching(path);
  }

  /**
   * 有未保存修改时先询问处理方式。
   * @returns 是否允许继续后续操作；用户取消或保存失败时返回 false
   */
  async function confirmDiscardIfDirty(): Promise<boolean> {
    if (!needsSave()) return true;
    const action = await deps.askSaveConfirm("当前文档有未保存的修改，是否先保存？");
    if (action === "cancel") return false;
    if (action === "save") return await save();
    return true;
  }

  async function open(): Promise<void> {
    if (!deps.isTauri || !deps.getEditor()) return;
    if (!(await confirmDiscardIfDirty())) return;
    try {
      const file = await deps.openFile();
      if (!file) return; // 用户取消
      await load(file.path, file.name, file.content);
    } catch (err) {
      console.error("[NoteMark] open failed:", err);
      deps.alert(`打开失败：${errorText(err)}`);
    }
  }

  /**
   * 按路径打开 Markdown 文档。
   *
   * 双击关联的 .md 文件（冷启动参数 / 单实例转发的新窗口）、拖入文档与
   * 侧边栏文件列表共用这条路径，都要先过未保存检查，再读文件、载入编辑器。
   */
  async function openPath(path: string): Promise<void> {
    if (!deps.getEditor()) return;
    if (!(await confirmDiscardIfDirty())) return;
    try {
      await deps.grantPathAccess(path);
      const content = await deps.readMarkdownFile(path);
      await load(path, fileNameOf(path), content);
    } catch (err) {
      console.error("[NoteMark] open file failed:", err);
      deps.alert(`打开失败：${errorText(err)}`);
    }
  }

  async function openRecent(path: string): Promise<void> {
    if (!deps.isTauri || !deps.getEditor()) return;
    if (path === state.path.value) return; // 已在编辑该文件，无需重复加载
    if (!(await confirmDiscardIfDirty())) return;
    try {
      if (!(await deps.pathExists(path))) {
        // 文件已失效（被删除 / 移动）：提示并从列表移除，避免留下打不开的死条目
        deps.alert("该文件已不存在或已被移动，已从最近打开列表中移除。");
        await deps.removeRecentFile(path);
        return;
      }
      await load(path, fileNameOf(path), await deps.readMarkdownFile(path));
    } catch (err) {
      console.error("[NoteMark] open recent file failed:", err);
      deps.alert(`打开失败：${errorText(err)}`);
    }
  }

  async function newDocument(): Promise<void> {
    const editor = deps.getEditor();
    if (!editor) return;
    if (!(await confirmDiscardIfDirty())) return;
    setMarkdown(editor, "");
    const fresh = deps.newFile();
    setPath(fresh.path);
    setImageBaseDir(fresh.path);
    deps.updateTitle(fresh.name);
    // 新文档的原文基线为空，渲染完成后重建序列化基线。
    state.rawContent.value = "";
    state.visualEdited.value = false;
    // 与打开文件一致：等渲染完成后用序列化结果作为脏检查基准
    await deps.nextTick();
    state.visualEdited.value = false;
    if (deps.getEditor()) {
      state.savedContent.value = getMarkdown(editor);
      state.isDirty.value = false;
      deps.syncSourceDraft();
      deps.refreshHeadings();
      // 焦点还停在工具栏按钮上，交给编辑区，用户可以直接开始输入
      focusEditorStart(editor);
    }
    await clearRecoveryDraftState();
  }

  // ==================== 保存 ====================

  /**
   * 保存文件。返回是否真正完成保存（用户取消或失败返回 false）。
   *
   * @param opts.force 跳过"文件已被外部修改"的兜底确认。由冲突对话框里
   *   用户已明确选择「保存」的路径传入，避免同一件事问两遍。
   * @param opts.saveAs 强制弹「另存为」对话框，把当前内容写为一份新文件
   *   （复制）。目标路径由用户在对话框中显式选定——即使落回原路径也视为
   *   用户主动覆盖，因此跳过下方针对原路径的外部修改兜底检查。
   */
  async function save(opts?: { force?: boolean; saveAs?: boolean }): Promise<boolean> {
    if (!deps.isTauri || !deps.getEditor()) return false;
    try {
      const content = deps.getContent();
      const path = state.path.value;
      // 兜底：后端监听可能失效（网络盘 / 部分文件系统 / 事件丢失），而"保存"
      // 是唯一会造成破坏的时刻，因此这里再查一次 mtime。另存为跳过该检查：
      // 目标是新路径时与原文件外部状态无关，落回原路径时用户在对话框中
      // 已显式确认过目标文件。
      if (!opts?.force && !opts?.saveAs && path && lastSyncedMtime !== null) {
        const mtime = await deps.getFileMtime(path);
        if (mtime !== null && mtime > lastSyncedMtime) {
          const ok = await deps.askConfirm(
            `文件「${fileNameOf(path)}」已在外部被修改，保存将覆盖外部改动，是否继续？`,
            "覆盖保存",
            true
          );
          if (!ok) return false;
        }
      }
      // 自己的写盘同样会触发监听，静默一小段，避免刚保存完就弹"外部已修改"
      suppressExternalUntil = Date.now() + WRITE_SETTLE_MS;
      // 文件已被外部删除时按 Typora 的做法：弹出预填原名的保存框，由用户
      // 确认写到哪里，而不是悄悄在原路径重建。
      const result = await deps.saveFile(content, path, {
        forceDialog: !!opts?.saveAs || state.fileMissing.value,
        defaultPath: path ?? undefined,
      });
      if (!result) return false; // 用户取消
      await deps.grantPathAccess(result.path);
      setPath(result.path);
      setImageBaseDir(result.path);
      deps.updateTitle(result.name);
      // 脏检查基准用规范形式（markdownUpdated 回调给的是序列化结果），
      // 否则源码模式保存紧凑排版后，退出源码会被误报为未保存修改。
      state.savedContent.value = deps.normalize(content);
      state.isDirty.value = false;
      state.fileMissing.value = false; // 内容已落盘（可能写到了新的路径）
      // 保存的内容成为新的原文基线（源码模式下即用户草稿，排版原样保留）
      state.rawContent.value = content;
      state.visualEdited.value = false;
      await clearRecoveryDraftState();
      // 保存已落盘：立刻刷新 mtime 基准并延长静默期，覆盖后续一连串 await
      // （扫目录 / 写最近文件 / 重新订阅）。否则这些操作耗时一旦超过 saveFile
      // 前设的静默期，自家写盘事件会被当成「外部改动」触发静默重载，
      // 整树替换把光标冲到文末脚注（见 setMarkdown 的 keepCaret）。
      // 先刷新基准：即便事件姗姗来迟（超过静默期），mtime 已等于新值 → 直接 return。
      lastSyncedMtime = await deps.getFileMtime(result.path);
      suppressExternalUntil = Date.now() + SAVE_SETTLE_MS;
      // 另存为/首次保存：侧边栏同步到新文件所在目录，使新文件出现在列表中
      await deps.syncWorkspaceToFile(result.path);
      // 首次保存 / 另存为产生的新路径也应进入「最近打开」
      await deps.pushRecentFile(result.path, result.name);
      // 路径可能已变（首次保存 / 另存为 / 文件被删后存到别处）：重新监听新路径
      await startWatching(result.path);
      return true;
    } catch (err) {
      console.error("[NoteMark] save failed:", err);
      deps.alert(`保存失败：${errorText(err)}`);
      return false;
    }
  }

  /** 另存为：强制弹「另存为」对话框，把当前内容保存为一份新文件（复制）。
   * 落盘后的标题 / 脏标记 / 侧边栏 / 最近打开 / 文件监听等同步全部由
   * save 完成，因此这里只是带 saveAs 标志转发。 */
  function saveAs(): Promise<boolean> {
    return save({ saveAs: true });
  }

  // ==================== 侧边栏里对当前文件的操作 ====================

  function onRenamed(path: string, name: string): void {
    setPath(path);
    setImageBaseDir(path);
    deps.updateTitle(name);
  }

  function forgetFile(name: string): void {
    // 内容仍在编辑器里，但已没有对应文件：退回未保存状态，提醒用户另存
    setPath(null);
    setImageBaseDir(null);
    deps.updateTitle(name);
    state.isDirty.value = true;
  }

  /** 停掉恢复草稿定时器，取消外部修改监听，并让后端停止监听文档。 */
  function dispose(): void {
    cancelRecoveryTimer();
    unlistenExternal?.();
    unlistenExternal = null;
    void stopWatching();
  }

  return {
    needsSave,
    setDirty,
    load,
    open,
    openPath,
    openRecent,
    newDocument,
    save,
    saveAs,
    confirmDiscardIfDirty,
    handleExternalChange,
    watchExternalChanges,
    restoreRecoveryDraft,
    clearRecoveryDraft: clearRecoveryDraftState,
    onRenamed,
    forgetFile,
    dispose,
  };
}
