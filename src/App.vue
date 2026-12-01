<script setup lang="ts">
import {
  onMounted,
  onBeforeUnmount,
  ref,
  computed,
  nextTick,
  watch,
} from "vue";
import "@/editor/theme/index.css";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import Sidebar from "@/components/Sidebar.vue";
import FindBar from "@/components/FindBar.vue";
import AppToolbar from "@/components/AppToolbar.vue";
import {
  createEditor,
  installSurroundFocusGuard,
  getMarkdown,
  docEqualsBaseline,
  setMarkdown,
  wysiwygSelectionToMarkdownOffsets,
  setCaretByMarkdownOffset,
  setSelectionByMarkdownOffsets,
  getCaretViewY,
  getHeadings,
  scrollToPos,
  posAtCoords,
  coordsAtPos,
  focusEditorStart,
  mergeMarkdown,
  cleanMarkdownBr,
} from "@/editor/index";
import type { HeadingItem } from "@/editor/index";
import { editorViewCtx, parserCtx, serializerCtx } from "@milkdown/kit/core";
import { importImagePaths } from "@/editor/image-files";
import {
  grantPathAccess,
  grantRootAccess,
  openAuthorizedPath,
} from "@/editor/fileAccess";
import {
  clearRecoveryDraft,
  loadRecoveryDraft,
  saveRecoveryDraft,
} from "@/editor/recovery";
import { setEditorActionHandler } from "@/editor/editor-actions";
import { openFile, saveFile, newFile } from "@/editor/fileOps";
import {
  clearRecentFiles,
  clearWorkspaceNavigation,
  createTextFile,
  ensureMarkdownExt,
  joinPath,
  listWorkspace,
  loadRecentFiles,
  loadSidebarOpen,
  loadWorkspaceNavigation,
  isWindowsDriveRoot,
  listRootLocations,
  parentDir,
  pathExists,
  pickFolder,
  pushRecentFile,
  readMarkdownFile,
  removeRecentFile,
  renamePath,
  revealInFileManager,
  saveSidebarOpen,
  saveWorkspaceLastDir,
  saveWorkspaceRoot,
  saveWorkspaceView,
  trashPath,
} from "@/editor/workspace";
import type {
  BlankAction,
  DirAction,
  FileAction,
  RecentFile,
  WorkspaceItem,
  WorkspaceListing,
} from "@/editor/workspace";
import { setImageBaseDir } from "@/editor/image-view";
import {
  closeFind as closeEditorFind,
  getFindState,
  openFind as openEditorFind,
  replaceAllMatches,
  replaceCurrent,
  searchText,
  setFindOptions,
  setFindQuery,
  stepMatch,
} from "@/editor/find-replace";
import type { FindMatch } from "@/editor/find-replace";
import {
  applyDarkMode,
  applyInstalledTheme,
  getActiveThemePath,
  importCustomTheme,
  isDarkMode,
  listInstalledThemes,
  loadCustomTheme,
  loadDarkModePreference,
  openThemesDir,
  resetToDefaultTheme,
  saveDarkModePreference,
} from "@/editor/themeManager";
import {
  DEFAULT_EDITOR_FONT_SCALE,
  applyEditorFontScale,
  applySourceFontScale,
  loadEditorFontScale,
  normalizeEditorFontScale,
  saveEditorFontScale,
  stepEditorFontScale,
} from "@/editor/editor-font-scale";
import {
  DEFAULT_EDITOR_CONTENT_WIDTH,
  applyEditorContentWidth,
  loadEditorContentWidth,
  saveEditorContentWidth,
} from "@/editor/editor-content-width";
import type { EditorContentWidthMode } from "@/editor/editor-content-width";
import {
  DEFAULT_CODE_BLOCK_LINE_WRAP,
  applyCodeBlockLineWrap,
  loadCodeBlockLineWrap,
  saveCodeBlockLineWrap,
} from "@/editor/code-block-line-wrap";
import {
  presentContextMenu,
  type ContextMenuHandle,
} from "@/editor/context-menu-controller";
import {
  readClipboardText,
  writeClipboardText,
} from "@/editor/clipboard-text";
import { closeActiveMarkSource } from "@/editor/mark-source";
import { handleSourceKeydown } from "@/editor/source-tab";

// 是否处于 Tauri 环境（纯浏览器 vite dev 下不调用 Tauri API）
const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** 新建文档的默认内容（空文档） */
const INITIAL_CONTENT = "";

// 编辑器挂载容器
const editorHost = ref<HTMLElement | null>(null);
/** 包含可视编辑器和源码编辑器的外层容器，用于字号缩放。 */
const editorWrap = ref<HTMLElement | null>(null);
// 持有 editor 实例，便于卸载时销毁与读写
let editorInstance: ReturnType<typeof createEditor> | null = null;

// 文件状态
const currentPath = ref<string | null>(null);
// 当前文档一变就同步给后端（见 syncOpenDoc）：打开、另存为、重命名、删除、新建、
// 恢复草稿都会落到这里，不必在各入口分别登记而漏掉其中某几条。
watch(currentPath, (path) => {
  void syncOpenDoc(path);
});
const displayName = ref<string>("untitled");
/**
 * 最后一次保存/加载时的内容快照，用于判断是否有未保存修改。
 * 初始值设为 INITIAL_CONTENT：启动时的示例内容不算"未保存修改"，
 * 避免用户未做任何编辑时关闭窗口也被拦截。
 */
const savedContent = ref<string | null>(INITIAL_CONTENT);
/** 是否有未保存的修改（工具栏显示 ● 标记） */
const isDirty = ref(false);
/**
 * 最近一次「加载 / 保存 / 退出源码模式」时的 Markdown 原文。
 * 源码模式优先展示这份原文（而非重新序列化结果）：
 * markdown 的 AST 不保留空行/紧凑排版信息，重新序列化会在
 * 标题后、块级节点间强制补空行，导致「磁盘没有空行，源码却显示有空行」。
 * 记录原文即可让源码模式所见与磁盘一致。
 */
const rawContent = ref<string>(INITIAL_CONTENT);
/**
 * 可视化模式中是否发生过用户编辑。
 * 为 false 时进入源码模式直接展示 rawContent（保留用户排版）；
 * 为 true 时编辑器文档已是新内容，只能用 getMarkdown 序列化结果展示。
 * 打开 / 保存 / 退出源码模式后重置。
 */
let visualEdited = false;
/** 最近打开的文件列表（最近使用的排在最前，持久化在 store 中） */
const recentFiles = ref<RecentFile[]>([]);
/** 每个窗口独立保存恢复草稿，避免多窗口互相覆盖 */
let recoveryScope = "browser";
let recoveryTimer: number | null = null;
let recoveryWrite: Promise<void> = Promise.resolve();
let recoveryArmed = false;

// 源码模式：查看/编辑 Markdown 原文（WYSIWYG ⇄ 源码）
/** 是否处于源码模式 */
const sourceMode = ref(false);
/** 源码模式下 textarea 的当前内容（进入源码模式时的快照 + 用户后续编辑） */
const sourceDraft = ref("");
/** 源码 textarea 元素（进入源码模式时聚焦） */
const sourceTextarea = ref<HTMLTextAreaElement | null>(null);
/** 源码行号槽内部容器 */
const sourceGutterInner = ref<HTMLElement | null>(null);
/** 与 textarea 同字体的隐藏镜像，用于测量自动换行后的逻辑行起点 */
const sourceLineMirror = ref<HTMLElement | null>(null);
const sourceLineMirrorInner = ref<HTMLElement | null>(null);
const sourceLinePositions = ref<number[]>([]);
const EMPTY_SOURCE_LINE = "\u200b";
/** 仅非空逻辑行显示行号；空白行保留自己的高度但不出数字。 */
const sourceLogicalLines = computed(() =>
  sourceDraft.value.split(/\r\n|\r|\n/)
);
const sourceLineNumbers = computed(() =>
  sourceLogicalLines.value.map((_line, index) => String(index + 1))
);
const sourceGutterWidth = computed(() => {
  const digits = Math.max(1, String(sourceLogicalLines.value.length).length);
  return `${Math.max(4.25, 2.25 + digits * 0.52)}em`;
});

let sourceLineResizeObserver: ResizeObserver | null = null;

function syncSourceGutterScroll(): void {
  const textarea = sourceTextarea.value;
  if (!textarea) return;
  const transform = `translateY(-${textarea.scrollTop}px)`;
  if (sourceGutterInner.value) {
    sourceGutterInner.value.style.transform = transform;
  }
  if (sourceLineMirrorInner.value) {
    sourceLineMirrorInner.value.style.transform = transform;
  }
}

async function measureSourceLinePositions(): Promise<void> {
  await nextTick();
  const textarea = sourceTextarea.value;
  const mirror = sourceLineMirror.value;
  const mirrorInner = sourceLineMirrorInner.value;
  if (!textarea || !mirror || !mirrorInner) return;

  const style = getComputedStyle(textarea);
  const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
  const paddingRight = Number.parseFloat(style.paddingRight) || 0;
  const paddingTop = Number.parseFloat(style.paddingTop) || 0;
  mirror.style.left = `${paddingLeft}px`;
  mirror.style.top = `${paddingTop}px`;
  mirror.style.width = `${Math.max(
    0,
    textarea.clientWidth - paddingLeft - paddingRight
  )}px`;
  sourceLinePositions.value = Array.from(
    mirrorInner.querySelectorAll<HTMLElement>(".mt-source-mirror-line"),
    (line) => line.offsetTop
  );
  syncSourceGutterScroll();

  if (!sourceLineResizeObserver && typeof ResizeObserver !== "undefined") {
    sourceLineResizeObserver = new ResizeObserver(() => {
      void measureSourceLinePositions();
    });
    sourceLineResizeObserver.observe(textarea);
  }
}

watch(
  sourceDraft,
  () => {
    void measureSourceLinePositions();
  },
  { flush: "post" }
);

// textarea 坐标 ⇄ 源码原文坐标 换算：
// 浏览器对 <textarea> 的 value / selectionStart / selectionEnd 做 CRLF→LF 归一化，
// 而 sourceDraft / rawContent 保留磁盘原文（可能含 \r，如 CRLF 文件）。
// 因此凡是「用源码坐标设置 textarea 选区」或「读 textarea 选区去映射」的地方，
// 都必须先换算坐标，否则选区会按 \r 数量整体偏移。
/** 统计 raw 文本 [0, to) 区间内的 \r 数量 */
function crCountInRaw(raw: string, to: number): number {
  const hi = Math.min(to, raw.length);
  let n = 0;
  for (let i = 0; i < hi; i++) if (raw.charCodeAt(i) === 13) n++;
  return n;
}
/** 源码原文坐标 → textarea 坐标（去掉前面的 \r） */
function toTextareaOffset(raw: string, offset: number): number {
  return offset - crCountInRaw(raw, offset);
}
/** textarea 坐标 → 源码原文坐标（把 \r 加回） */
function toRawOffset(raw: string, textareaOffset: number): number {
  let vis = 0;
  let i = 0;
  while (vis < textareaOffset && i < raw.length) {
    if (raw.charCodeAt(i) !== 13) vis++;
    i++;
  }
  return i;
}

/**
 * 把 textarea 滚动到选区可见。
 *
 * textarea 无法直接测量文本行位置，借助同尺寸同字体的隐藏镜像 div 排版，
 * 用两个标记元素分别承接「选区内」与「选区后」的内容，其 offsetTop 即
 * 选区首行与末行的位置。
 *
 * 切换模式时 textarea 是新建的（scrollTop 为 0），setSelectionRange 只设置
 * 选区、不会滚动，必须显式滚动，否则选区虽已正确却落在视口外。
 * 选区能整体容纳时居中显示，一眼就能看到选中了什么；超过一屏才退化为
 * 起点对齐（否则居中会让起点跑出视口）。
 */
function createTextareaMirror(el: HTMLTextAreaElement): HTMLDivElement {
  const style = getComputedStyle(el);
  const props = [
    "box-sizing",
    "width",
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "letter-spacing",
    "line-height",
    "text-transform",
    "word-spacing",
    "padding-top",
    "padding-right",
    "padding-bottom",
    "padding-left",
    "border-top-width",
    "border-right-width",
    "border-bottom-width",
    "border-left-width",
    "text-indent",
  ];
  const mirror = document.createElement("div");
  mirror.style.position = "absolute";
  mirror.style.top = "0";
  mirror.style.left = "-9999px";
  mirror.style.visibility = "hidden";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.overflowWrap = "break-word";
  mirror.style.height = "auto";
  mirror.style.overflow = "hidden";
  for (const p of props) mirror.style.setProperty(p, style.getPropertyValue(p));
  return mirror;
}

/**
 * 测量 textarea 中指定字符位置在当前视口中的 y（相对 textarea 顶部）。
 * 切换模式前调用，把结果交给另一侧，即可让光标停在屏幕原处。
 */
function measureTextareaCaretY(el: HTMLTextAreaElement, offset: number): number {
  const mirror = createTextareaMirror(el);
  mirror.textContent = el.value.slice(0, offset);
  const marker = document.createElement("span");
  marker.textContent = el.value.slice(offset) || ".";
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  const top = marker.offsetTop;
  document.body.removeChild(mirror);
  return top - el.scrollTop;
}

function scrollTextareaToOffset(
  el: HTMLTextAreaElement,
  start: number,
  end: number,
  /** 期望选区起点停留的视口位置；非空时优先对齐到该位置（保持光标停在原处） */
  targetY: number | null = null
): void {
  const style = getComputedStyle(el);
  const mirror = createTextareaMirror(el);
  const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5 || 20;
  // 选区之前的内容原样排布；标记一承接选区本身，标记二承接选区之后的内容
  mirror.textContent = el.value.slice(0, start);
  const markStart = document.createElement("span");
  // 选区在文末时标记内容为空会量不到位置，补占位字符
  markStart.textContent = el.value.slice(start, end) || ".";
  const markEnd = document.createElement("span");
  markEnd.textContent = el.value.slice(end) || ".";
  mirror.appendChild(markStart);
  mirror.appendChild(markEnd);
  document.body.appendChild(mirror);
  const top = markStart.offsetTop;
  const bottom = markEnd.offsetTop + (markEnd.offsetHeight || line);
  document.body.removeChild(mirror);

  if (targetY != null) {
    // 对齐到切换前的屏幕位置：视线不动
    el.scrollTop = Math.max(0, top - targetY);
    return;
  }
  const selHeight = Math.max(line, bottom - top);
  const pad = line * 2;
  if (selHeight + pad * 2 <= el.clientHeight) {
    // 放得下：整段居中，一眼看到选中了什么
    el.scrollTop = Math.max(0, top + selHeight / 2 - el.clientHeight / 2);
  } else {
    // 放不下：起点对齐并留余量，保证至少能看到选区开头
    el.scrollTop = Math.max(0, top - pad);
  }
}

// 侧边栏状态（文件列表 + 大纲）
/** 侧边栏是否展开（默认收拢；展开过会由 store 记住） */
const sidebarOpen = ref(false);
/** 当前工作目录（侧边栏「文件」面板浏览的目录） */
const workspaceDir = ref<string | null>(null);
/** 用户明确选择的根目录；文件侧边栏可浏览到其子目录或上级 */
const workspaceRoot = ref<string | null>(null);
/** 侧边栏最后浏览到的真实目录 */
const workspaceLastDir = ref<string | null>(null);
/** 当前目录下的子目录 */
const workspaceDirs = ref<WorkspaceItem[]>([]);
/** 当前目录下的文本文件 */
const workspaceFiles = ref<WorkspaceItem[]>([]);
/** 是否正在浏览虚拟“此电脑”盘符列表 */
const workspaceComputerView = ref(false);
/** Windows 使用“此电脑”，Unix 使用“文件系统”。 */
const rootViewLabel = /Windows/i.test(navigator.userAgent) ? "此电脑" : "文件系统";
let workspaceLastDirTimer: number | null = null;
let pendingWorkspaceLastDir: string | null = null;

/** 导航类操作防抖保存最后目录；显式选择文件夹不受此延迟影响。 */
function scheduleWorkspaceLastDirPersistence(dir: string): void {
  workspaceLastDir.value = dir;
  pendingWorkspaceLastDir = dir;
  if (workspaceLastDirTimer !== null) clearTimeout(workspaceLastDirTimer);
  workspaceLastDirTimer = window.setTimeout(() => {
    workspaceLastDirTimer = null;
    const target = pendingWorkspaceLastDir;
    pendingWorkspaceLastDir = null;
    if (target) {
      void Promise.all([
        saveWorkspaceLastDir(target),
        saveWorkspaceView("directory"),
      ]);
    }
  }, 300);
}

/** 卸载或切换视图前立即提交尚未写入的最后目录。 */
async function flushWorkspaceLastDirPersistence(): Promise<void> {
  if (workspaceLastDirTimer !== null) {
    clearTimeout(workspaceLastDirTimer);
    workspaceLastDirTimer = null;
  }
  const target = pendingWorkspaceLastDir;
  pendingWorkspaceLastDir = null;
  if (target) {
    await Promise.all([
      saveWorkspaceLastDir(target),
      saveWorkspaceView("directory"),
    ]);
  }
}
/** 当前文档的标题列表（侧边栏「大纲」面板） */
const headings = ref<HeadingItem[]>([]);
/** 大纲刷新节流定时器（避免每次输入都遍历文档） */
let headingTimer: number | null = null;

// 主题菜单状态
/** 主题下拉菜单是否展开 */
const themeMenuOpen = ref(false);
/** 固定主题目录下已安装的主题列表（打开菜单时刷新） */
const installedThemes = ref<{ name: string; filePath: string }[]>([]);
/** 用户设置的正文字号比例；100% 表示完全跟随当前主题。 */
const editorFontScale = ref(DEFAULT_EDITOR_FONT_SCALE);
/** 正文列宽模式；只影响编辑区显示，不修改文档内容。 */
const editorContentWidth = ref<EditorContentWidthMode>(
  DEFAULT_EDITOR_CONTENT_WIDTH
);
const editorCodeBlockLineWrap = ref(DEFAULT_CODE_BLOCK_LINE_WRAP);
const FONT_SCALE_SAVE_DELAY_MS = 180;
const FONT_WHEEL_STEP_THRESHOLD = 24;
const FONT_WHEEL_IDLE_MS = 240;
const WHEEL_LINE_HEIGHT = 16;
const FALLBACK_VIEWPORT_HEIGHT = 800;
let editorFontScaleSaveTimer: number | null = null;
let pendingEditorFontScale = DEFAULT_EDITOR_FONT_SCALE;
let fontWheelDelta = 0;
let fontWheelResetTimer: number | null = null;

/** 刷新固定主题目录下的已安装主题列表 */
async function refreshThemeList() {
  installedThemes.value = await listInstalledThemes();
}

/** 是否为深色模式（同步 <html data-theme> 当前值） */
const isDark = ref<boolean>(isDarkMode());

/** 切换深色模式：应用 + 持久化偏好 */
async function toggleDarkMode() {
  isDark.value = !isDark.value;
  applyDarkMode(isDark.value);
  await saveDarkModePreference(isDark.value);
}

/** 从当前主题读取基准字号，并应用用户字号比例。 */
function applyCurrentEditorFontScale(): void {
  const milkdown =
    editorHost.value?.querySelector<HTMLElement>(".milkdown") ?? null;
  const sizes = applyEditorFontScale(milkdown, editorFontScale.value);
  applySourceFontScale(editorWrap.value, sizes.source);
  if (sourceMode.value) {
    void nextTick(measureSourceLinePositions);
  }
}

function applyCurrentEditorContentWidth(): void {
  const milkdown =
    editorHost.value?.querySelector<HTMLElement>(".milkdown") ?? null;
  applyEditorContentWidth(milkdown, editorContentWidth.value);
}

function setEditorContentWidth(mode: EditorContentWidthMode): void {
  editorContentWidth.value = mode;
  applyCurrentEditorContentWidth();
  void saveEditorContentWidth(mode).catch((error) =>
    console.warn("[NoteMark] save editor content width failed:", error)
  );
}

function setEditorCodeBlockLineWrap(enabled: boolean): void {
  if (enabled === editorCodeBlockLineWrap.value) return;
  editorCodeBlockLineWrap.value = enabled;
  applyCodeBlockLineWrap(enabled);
  void saveCodeBlockLineWrap(enabled).catch((error) =>
    console.warn("[NoteMark] save code block line wrap failed:", error)
  );
}

/** 字号写入做短暂防抖，连续滚轮操作只落一次状态库。 */
function scheduleEditorFontScaleSave(): void {
  pendingEditorFontScale = editorFontScale.value;
  if (editorFontScaleSaveTimer !== null) {
    clearTimeout(editorFontScaleSaveTimer);
  }
  editorFontScaleSaveTimer = window.setTimeout(() => {
    editorFontScaleSaveTimer = null;
    void saveEditorFontScale(pendingEditorFontScale).catch((error) =>
      console.warn("[NoteMark] save editor font scale failed:", error)
    );
  }, FONT_SCALE_SAVE_DELAY_MS);
}

async function flushEditorFontScaleSave(): Promise<void> {
  if (editorFontScaleSaveTimer !== null) {
    clearTimeout(editorFontScaleSaveTimer);
    editorFontScaleSaveTimer = null;
  }
  await saveEditorFontScale(pendingEditorFontScale).catch((error) =>
    console.warn("[NoteMark] save editor font scale failed:", error)
  );
}

function setEditorFontScale(value: number): void {
  const next = normalizeEditorFontScale(value);
  if (next === editorFontScale.value) return;
  editorFontScale.value = next;
  applyCurrentEditorFontScale();
  scheduleEditorFontScaleSave();
}

function decreaseEditorFontScale(): void {
  setEditorFontScale(stepEditorFontScale(editorFontScale.value, -1));
}

function increaseEditorFontScale(): void {
  setEditorFontScale(stepEditorFontScale(editorFontScale.value, 1));
}

function resetEditorFontScale(): void {
  setEditorFontScale(DEFAULT_EDITOR_FONT_SCALE);
}

function clearFontWheelGesture(): void {
  fontWheelDelta = 0;
  if (fontWheelResetTimer !== null) {
    clearTimeout(fontWheelResetTimer);
    fontWheelResetTimer = null;
  }
}

function onEditorFontWheel(event: WheelEvent): void {
  if (!event.ctrlKey && !event.metaKey) {
    if (fontWheelDelta !== 0) clearFontWheelGesture();
    return;
  }
  event.preventDefault();
  const unit =
    event.deltaMode === 1
      ? WHEEL_LINE_HEIGHT
      : event.deltaMode === 2
        ? Math.max(
            1,
            editorWrap.value?.clientHeight ?? FALLBACK_VIEWPORT_HEIGHT
          )
        : 1;
  const delta = -event.deltaY * unit;
  if (delta === 0) return;
  if (fontWheelDelta !== 0 && Math.sign(delta) !== Math.sign(fontWheelDelta)) {
    fontWheelDelta = 0;
  }
  fontWheelDelta += delta;
  if (Math.abs(fontWheelDelta) < FONT_WHEEL_STEP_THRESHOLD) {
    if (fontWheelResetTimer !== null) clearTimeout(fontWheelResetTimer);
    fontWheelResetTimer = window.setTimeout(
      clearFontWheelGesture,
      FONT_WHEEL_IDLE_MS
    );
    return;
  }
  setEditorFontScale(
    stepEditorFontScale(editorFontScale.value, delta > 0 ? 1 : -1)
  );
  clearFontWheelGesture();
}

/**
 * 初次打开时窗口以 `visible: false` 藏起，待主题应用、首帧绘制完成后再显示，
 * 避免 OS 打开动画期间露出窗口底色（白/黑闪）。底色跟随当前明暗，
 * 杜绝深色模式下「整窗白闪再转深」的问题。幂等，确保只显示一次。
 */
let windowRevealed = false;
let startupFocusSettled = false;
let startupUserInteracted = false;

function markStartupInteraction(): void {
  startupUserInteracted = true;
}

function focusEditorStartOnStartup(
  editor: ReturnType<typeof createEditor>
): void {
  if (startupFocusSettled || startupUserInteracted) return;
  startupFocusSettled = true;
  focusEditorStart(editor);
}

async function revealWindow() {
  if (windowRevealed || !isTauri) return;
  windowRevealed = true;
  try {
    const win = getCurrentWebviewWindow();
    if (!(await win.isVisible())) {
      const bg =
        document.documentElement.dataset.theme === "dark"
          ? "#131a16"
          : "#ffffff";
      await win.setBackgroundColor(bg);
      await win.show();
    }
    if (!(await win.isFocused())) {
      await win.setFocus();
    }
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve())
    );
  } catch (e) {
    console.warn("[NoteMark] reveal window failed:", e);
  }
}

type WebviewWindow = Awaited<
  ReturnType<typeof import("@tauri-apps/api/webviewWindow").getCurrentWebviewWindow>
>;
let webview: WebviewWindow | null = null;

/** 同步窗口标题与工具栏文件名 */
function updateTitle(name: string) {
  displayName.value = name; // 文件名只交给底部工具栏显示
  // 标题统一用 Rust 命令设置：前端 webview.setTitle 在本项目不可靠
  // （openDocumentPath 里原作者也特意用 invoke 绕开 webview 初始化时机的坑），故走 invoke。
  if (isTauri) {
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke("set_window_title", { title: "NoteMark" }))
      .catch(() => {});
  }
}

/** 编辑器真实文档变更回调（事务级监听） */
function onEditorChange(markdown: string, markSourceActive = false) {
  if (markSourceActive) {
    // 点击行内组件会临时插入 **、[]()、反引号等源码标记。
    // 这只是编辑会话的视觉状态，等会话关闭后再按最终文档计算脏标记。
    scheduleHeadingRefresh();
    if (findOpen.value && !sourceMode.value) syncFindState();
    return;
  }
  if (!sourceMode.value) {
    // 可视化模式下的真实用户编辑：之后进入源码只能展示序列化结果。
    visualEdited = true;
  }
  isDirty.value = markdown !== savedContent.value;
  if (isDirty.value) {
    scheduleRecoveryDraft();
  } else if (recoveryArmed && savedContent.value !== null) {
    void clearRecoveryDraftState();
  }
  // 标题增删/改名后刷新大纲（内部节流，避免每次按键都遍历文档）
  scheduleHeadingRefresh();
  // 查找栏打开时同步结果数：编辑会改变匹配位置，插件已重算，这里只取结果
  if (findOpen.value && !sourceMode.value) syncFindState();
}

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

/** 编辑停顿 800ms 后持久化恢复草稿，写入串行化以避免与保存清理竞态。 */
function scheduleRecoveryDraft(): void {
  if (!isTauri || !editorInstance) return;
  cancelRecoveryTimer();
  recoveryTimer = window.setTimeout(() => {
    recoveryTimer = null;
    if (!editorInstance || !isDirty.value) return;
    recoveryArmed = true;
    const content = getCurrentContent();
    const draft = {
      path: currentPath.value,
      name: displayName.value,
      content,
      savedAt: Date.now(),
    };
    void queueRecoveryWrite(async () => {
      try {
        await saveRecoveryDraft(recoveryScope, draft);
      } catch (err) {
        console.warn("[NoteMark] save recovery draft failed:", err);
      }
    });
  }, 800);
}

/** 清掉当前窗口的恢复草稿；排队执行以保证晚到的写入不能复活草稿。 */
function clearRecoveryDraftState(): Promise<void> {
  cancelRecoveryTimer();
  recoveryArmed = false;
  if (!isTauri) return Promise.resolve();
  return queueRecoveryWrite(() => clearRecoveryDraft(recoveryScope));
}

function formatRecoveryTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return "未知时间";
  }
}

/**
 * 启动时恢复本窗口上次异常退出前的草稿。
 * 恢复后的基准仍指向磁盘版本；只有保存成功后才会清除恢复草稿。
 */
async function maybeRestoreRecoveryDraft(): Promise<void> {
  if (!isTauri || !editorInstance) return;
  const draft = await loadRecoveryDraft(recoveryScope);
  if (!draft || !draft.content) return;

  const restore = await askConfirm(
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
    await grantPathAccess(draft.path).catch(() => undefined);
  }
  currentPath.value = draft.path;
  setImageBaseDir(draft.path);
  updateTitle(draft.name || "untitled");
  rawContent.value = draft.content;
  visualEdited = false;
  await setMarkdown(editorInstance, draft.content);
  await nextTick();

  fileMissing.value = draft.path ? !(await pathExists(draft.path)) : false;
  if (draft.path && !fileMissing.value) {
    try {
      savedContent.value = normalizeMarkdown(await readMarkdownFile(draft.path));
    } catch {
      savedContent.value = null;
      fileMissing.value = true;
    }
  } else {
    savedContent.value = null;
  }
  isDirty.value = true;
  syncSourceDraft();
  refreshHeadings();
  if (draft.path) await startWatching(draft.path);
  scheduleRecoveryDraft();
}

// ==================== 源码模式 ====================

/** 进入源码模式：以「原文基线」或当前编辑器序列化结果填充草稿。
 * 未在可视化模式改过内容时展示 rawContent（保留加载/保存时的用户排版，
 * 不被序列化强制补空行）；可视化改过则只能展示序列化结果。 */
function enterSourceMode() {
  if (sourceMode.value || !editorInstance) return;
  const editor = editorInstance;
  // Source mode must see the committed document, not temporary inline editing
  // delimiters such as `**text**` or `[text](url)`.
  editor.action((ctx) => {
    closeActiveMarkSource(ctx.get(editorViewCtx));
  });
  // 统一走 mergeMarkdown：未编辑时展示原文基线；编辑过则把改动合并回
  // 原文（只替换变化的行），避免序列化强加空行/重排表格污染源码草稿。
  const source = getVisualContent();
  sourceDraft.value = source;
  sourceMode.value = true;
  // 记录 WYSIWYG 选区对应的源码字符区间（块级锚点：定位到同一块所在行，
  // 有选区时两端各自映射，源码里恢复选中；无选区时退化为单点光标）
  const sel = wysiwygSelectionToMarkdownOffsets(editor, source);
  // 切换前先量出光标在屏幕上的位置（DOM 此刻仍是可视化模式），
  // 切过去后对齐到同一位置，做到视线不动
  const caretY = getCaretViewY(editor);
  nextTick(() => {
    const el = sourceTextarea.value;
    if (el) {
      if (sel != null) {
        // 映射结果是源码原文坐标（CRLF 文件含 \r），
        // textarea 的 value/选区被浏览器归一化为 LF，需换算后再设置
        const start = toTextareaOffset(source, sel.from);
        const end = toTextareaOffset(source, sel.to);
        el.setSelectionRange(start, end);
        // 先聚焦：未聚焦的 textarea 不会显示选区高亮
        el.focus();
        // 让选区停在切换前的屏幕位置（视线不动）；量不到位置时才退化居中
        scrollTextareaToOffset(el, start, end, caretY);
        // textarea 刚从 display:none 显示出来，字体/布局可能在下一帧才最终确定，
        // 再校准一次，避免首帧测量偏早导致没滚到位
        requestAnimationFrame(() => scrollTextareaToOffset(el, start, end, caretY));
      } else {
        el.focus();
      }
      void measureSourceLinePositions();
    }
    // 查找栏开着时按新模式重算（两种模式的位置体系不同，沿用会错位）
    resyncFindOnModeSwitch();
  });
}

/** 退出源码模式：把草稿应用回编辑器（重新解析渲染）。setMarkdown 会触发
 *  markdownUpdated → onEditorChange，脏标记随之按新内容重新计算。 */
function exitSourceMode() {
  if (!sourceMode.value || !editorInstance) return;
  const editor = editorInstance;
  const el = sourceTextarea.value;
  // 记录 textarea 选区（有选中时两端都要还原；无选区时两点重合退化为光标）。
  // textarea 选区是 CRLF→LF 归一化坐标，映射前换算回源码原文坐标
  const from = el && el.value.length > 0 ? toRawOffset(sourceDraft.value, el.selectionStart) : null;
  const to = el && el.value.length > 0 ? toRawOffset(sourceDraft.value, el.selectionEnd) : null;
  // 切换前先量出光标在屏幕上的位置（textarea 此刻仍可见），
  // 返回可视化后对齐到同一位置，做到视线不动
  const caretY = el && el.value.length > 0 ? measureTextareaCaretY(el, el.selectionStart) : null;
  // 用户编辑后的草稿成为新的原文基线（保留排版）。
  rawContent.value = sourceDraft.value;
  visualEdited = false;
  setMarkdown(editor, sourceDraft.value);
  sourceMode.value = false;
  nextTick(() => {
    isDirty.value = getMarkdown(editor) !== savedContent.value;
    if (isDirty.value) {
      scheduleRecoveryDraft();
    } else if (recoveryArmed && savedContent.value !== null) {
      void clearRecoveryDraftState();
    }
    if (from != null && sourceDraft.value) {
      if (to != null && to !== from) {
        setSelectionByMarkdownOffsets(editor, sourceDraft.value, from, to, caretY);
      } else {
        setCaretByMarkdownOffset(editor, sourceDraft.value, from, caretY);
      }
    } else {
      document.querySelector<HTMLElement>(".milkdown .editor")?.focus();
    }
    // 光标复位后再重建查找状态：WYSIWYG 以光标为锚点定位当前匹配
    resyncFindOnModeSwitch();
  });
}

/** 切换源码模式 */
function toggleSourceMode() {
  if (sourceMode.value) exitSourceMode();
  else enterSourceMode();
}

/** 源码 textarea 输入：更新草稿与脏标记 */
function onSourceInput(e: Event) {
  sourceDraft.value = (e.target as HTMLTextAreaElement).value;
  isDirty.value = sourceDraft.value !== savedContent.value;
  if (isDirty.value) scheduleRecoveryDraft();
  else if (recoveryArmed && savedContent.value !== null) void clearRecoveryDraftState();
  // 查找栏打开时重算匹配：以光标为锚点，边输入边跟随结果
  if (findOpen.value) syncSourceFind();
  void nextTick(syncSourceGutterScroll);
}

/** 主窗口源码编辑：Tab 缩进当前行/选区，Shift+Tab 反缩进。 */
function onSourceKeydown(e: KeyboardEvent) {
  handleSourceKeydown(
    e,
    e.currentTarget as HTMLTextAreaElement
  );
}

let sourceContextMenu: ContextMenuHandle | null = null;

function closeSourceContextMenu(): void {
  sourceContextMenu?.close();
  sourceContextMenu = null;
}

function applySourceTextareaChange(
  textarea: HTMLTextAreaElement,
  start: number,
  end: number,
  text: string
): void {
  textarea.setRangeText(text, start, end, "end");
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus();
}

function openSourceContextMenu(event: MouseEvent): void {
  const textarea = sourceTextarea.value;
  if (!textarea) return;
  closeSourceContextMenu();
  textarea.focus();
  const hasSelection = textarea.selectionStart !== textarea.selectionEnd;
  const menu = document.createElement("div");
  menu.className =
    "mt-context-menu mt-context-menu--compact mt-context-menu--borderless";
  menu.setAttribute("role", "menu");

  const addItem = (
    label: string,
    shortcut: string,
    run: () => void | Promise<void>,
    disabled = false
  ): void => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mt-context-menu__item";
    button.setAttribute("role", "menuitem");
    button.disabled = disabled;
    const labelElement = document.createElement("span");
    labelElement.className = "mt-context-menu__label";
    labelElement.textContent = label;
    const shortcutElement = document.createElement("span");
    shortcutElement.className = "mt-context-menu__shortcut";
    shortcutElement.textContent = shortcut;
    button.append(labelElement, shortcutElement);
    button.addEventListener("mousedown", (mouseEvent) => {
      mouseEvent.preventDefault();
    });
    button.addEventListener("click", () => {
      closeSourceContextMenu();
      void Promise.resolve(run()).catch((error) => {
        alert(
          `剪贴板操作失败：${error instanceof Error ? error.message : String(error)}`
        );
        textarea.focus();
      });
    });
    menu.appendChild(button);
  };

  addItem(
    "剪切",
    "Ctrl+X",
    async () => {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      if (start === end) return;
      await writeClipboardText(textarea.value.slice(start, end));
      applySourceTextareaChange(textarea, start, end, "");
    },
    !hasSelection
  );
  addItem(
    "复制",
    "Ctrl+C",
    async () => {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      if (start === end) return;
      await writeClipboardText(textarea.value.slice(start, end));
      textarea.focus();
    },
    !hasSelection
  );
  addItem("粘贴", "Ctrl+V", async () => {
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const text = await readClipboardText();
    applySourceTextareaChange(textarea, start, end, text);
  });

  sourceContextMenu = presentContextMenu({
    menu,
    clientX: event.clientX,
    clientY: event.clientY,
    onClose: () => {
      sourceContextMenu = null;
    },
  });
}

/** 获取当前内容（用于保存到磁盘）：
 * - 源码模式下返回草稿原样（用户编辑的文本，排版原样保留）；
 * - 可视化模式下，若未发生用户编辑则返回原文基线 rawContent——
 *   保存的是磁盘原文，避免序列化在标题后等处强制补空行、改变文件格式；
 * - 可视化模式下编辑过则做「最小化修改保存」：把序列化结果与磁盘原文做
 *   行级合并，未变化的行保留原文（列表符号/分割线/空行/缩进原样不动），
 *   只有发生变化的行用序列化结果替换（模仿 Typora，而非 milkdown 的全量
 *   重写）。 */
/**
 * 可视化模式下的当前内容：
 * - 未编辑：直接用原文基线，用户排版一字不动；
 * - 已编辑：用 mergeMarkdown 把序列化改动合并回原文，只替换变化的行。
 * 源码模式填充草稿、保存都必须走这里。若直接用 getMarkdown（全量序列化），
 * 序列化强加的空行、被清掉的行尾空白、按内容重排的表格都会被写进文件，
 * 破坏用户未改动区域的排版。
 */
function getVisualContent(): string {
  if (!editorInstance) return "";
  // visualEdited 由 200ms 防抖的 markdownUpdated 回调置位（@milkdown/plugin-listener
  // 内部 debounce），打字后立即切源码 / 打开文件后立即输入时可能尚未置位，会漏掉
  // 刚输入的内容。docEqualsBaseline 是同步判据（当前文档是否偏离 rawContent 基线），
  // 与 visualEdited 取或：任何时刻切换源码模式都能拿到最新编辑，不会丢字。
  const edited = visualEdited || !docEqualsBaseline(editorInstance, rawContent.value);
  if (edited) {
    return mergeMarkdown(rawContent.value, getMarkdown(editorInstance));
  }
  return rawContent.value;
}

function getCurrentContent(): string {
  if (!editorInstance) return "";
  if (sourceMode.value) return sourceDraft.value;
  return getVisualContent();
}

/**
 * 把 Markdown 文本解析再序列化，得到规范形式。
 * 脏检查基准必须用规范形式：markdownUpdated 回调给的是序列化结果，
 * 若基准存的是源码草稿（保留用户紧凑排版），
 * 退出源码模式后序列化结果与之比较会误报「未保存修改」。
 */
function normalizeMarkdown(md: string): string {
  if (!editorInstance) return md;
  return editorInstance.action((ctx) => {
    const parser = ctx.get(parserCtx);
    const serializer = ctx.get(serializerCtx);
    try {
      // 与 getMarkdown 走同一清理：脏检查基准必须和 markdownUpdated 回调一致，
      // 否则表格空单元格的 <br /> 占位差异会让打开的文件被误报“未保存修改”。
      return cleanMarkdownBr(serializer(parser(md)));
    } catch {
      return md;
    }
  });
}

/** 打开/新建后若处于源码模式，把新内容同步进草稿（优先用原文基线） */
function syncSourceDraft() {
  if (sourceMode.value && editorInstance) {
    sourceDraft.value = getVisualContent();
  }
}

type SaveAction = "save" | "discard" | "cancel";

/**
 * "未保存修改"确认框状态。
 * 为 null 时隐藏；显示时持有提示消息与 resolve 回调。
 * 采用前端自绘对话框而非 Tauri ask()，避免依赖 dialog 插件权限，
 * 保证浏览器与桌面端行为一致。
 */
const confirmState = ref<{
  message: string;
  resolve: (action: SaveAction) => void;
} | null>(null);

/** 弹出确认框，等待用户在"保存 / 不保存 / 取消"中作出选择 */
function askSaveConfirm(message: string): Promise<SaveAction> {
  return new Promise((resolve) => {
    confirmState.value = { message, resolve };
  });
}

/** 用户点击确认框按钮后触发，把选择交还给等待中的流程 */
function resolveConfirm(action: SaveAction) {
  confirmState.value?.resolve(action);
  confirmState.value = null;
}

/** 通用确认对话框状态（两按钮：取消 / 确定） */
const confirmDialog = ref<{
  message: string;
  confirmText: string;
  /** true 时确定按钮使用危险色（删除等不可撤销操作） */
  danger: boolean;
  resolve: (ok: boolean) => void;
} | null>(null);

/** 弹出通用确认对话框，等待用户选择「确定 / 取消」 */
function askConfirm(
  message: string,
  confirmText = "确定",
  danger = false
): Promise<boolean> {
  return new Promise((resolve) => {
    confirmDialog.value = { message, confirmText, danger, resolve };
  });
}

/** 通用确认对话框的按钮回调 */
function resolveConfirmDialog(ok: boolean) {
  confirmDialog.value?.resolve(ok);
  confirmDialog.value = null;
}

/** 输入对话框状态（重命名 / 新建文件） */
const promptState = ref<{
  title: string;
  value: string;
  confirmText: string;
  /** 输入框初始选中的字符范围；重命名时用于预选文件名主体 */
  selection: [number, number] | null;
  resolve: (value: string | null) => void;
} | null>(null);
const promptInput = ref<HTMLInputElement | null>(null);

/**
 * 弹出输入对话框，等待用户输入文本。
 * 与确认框一致采用前端自绘，避免依赖 Tauri 原生 dialog（浏览器端行为统一）。
 */
function askPrompt(
  title: string,
  defaultValue = "",
  confirmText = "确定",
  selection: [number, number] | null = null
): Promise<string | null> {
  return new Promise((resolve) => {
    promptState.value = { title, value: defaultValue, confirmText, selection, resolve };
    nextTick(() => {
      const el = promptInput.value;
      if (!el) return;
      el.focus();
      if (selection) el.setSelectionRange(selection[0], selection[1]);
      else el.select();
    });
  });
}

/** 输入对话框的按钮回调；value 为 null 表示取消 */
function resolvePrompt(value: string | null) {
  promptState.value?.resolve(value);
  promptState.value = null;
}

/** 计算文件名主体（不含扩展名）的选中范围，重命名时直接改写主体而非整名 */
function stemRange(name: string): [number, number] {
  const match = name.match(/^(.*?)(\.(md|markdown|txt))?$/i);
  return [0, (match?.[1] ?? name).length];
}

/**
 * 有未保存修改时先询问处理方式。
 * @returns 是否允许继续后续操作；用户取消或保存失败时返回 false
 */
async function confirmDiscardIfDirty(): Promise<boolean> {
  if (!needsSave.value) return true;
  const action = await askSaveConfirm("当前文档有未保存的修改，是否先保存？");
  if (action === "cancel") return false;
  if (action === "save") return await handleSave();
  return true;
}

// ==================== 外部修改检测 ====================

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
 * 由 handleSave 在写盘前设置。
 */
let suppressExternalUntil = 0;
/** 取消后端事件监听的句柄（onBeforeUnmount 中调用） */
let unlistenExternal: (() => void) | null = null;
/**
 * 当前文件是否已被外部删除 / 移动走（stat 不到即视为此状态）。
 *
 * 按 Typora 的处理：不在标题栏做删除线，而是把它当成"内容只存在于内存"，
 * 于是显示未保存圆点、关闭 / 切换文档时照常提示保存；
 * 保存时弹出预填原名的「另存为」对话框，由用户确认写到哪里。
 */
const fileMissing = ref(false);
/**
 * 是否需要提醒保存：有未保存修改，或文件已被外部删除
 *（后者内容只存在于内存，关掉就没了，因此同样要提示）。
 */
const needsSave = computed(() => isDirty.value || fileMissing.value);

/** 取文件 mtime（毫秒）；文件不存在 / 无权限 / 非 Tauri 时返回 null */
async function getFileMtime(path: string): Promise<number | null> {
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

/** 重新从磁盘读取当前文件并载入编辑器（即放弃编辑器内的改动） */
async function reloadFromDisk(path: string) {
  const content = await readMarkdownFile(path);
  const name = path.split(/[\\/]/).pop() || path;
  // 静默重载（外部改动 / 保存后回灌）不该把用户正在写的位置弄丢：保留光标
  await loadFileIntoEditor(path, name, content, { keepCaret: true });
}

/** 让后端监听当前文档（切换文档时重复调用即可，后端会先停掉上一个） */
async function startWatching(path: string) {
  if (!isTauri) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("watch_doc", { path });
    // 订阅完成后后端可能补发一次初始事件（自身写盘 / 重订阅都会触发）。
    // 在写盘后一连串 await（扫描目录、写最近文件、取 mtime）之后才到这里，
    // 之前设置的静默期很可能已过期——这里再静默一小段，否则「保存完光标
    // 跳到文末脚注」这类自家事件会被当成外部改动触发重载。
    suppressExternalUntil = Math.max(suppressExternalUntil, Date.now() + 2000);
  } catch (e) {
    console.warn("[NoteMark] watch_doc failed:", e);
  }
}

/** 停止后端监听（组件卸载 / 关闭文档） */
async function stopWatching() {
  if (!isTauri) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("unwatch_doc");
  } catch (e) {
    console.warn("[NoteMark] unwatch_doc failed:", e);
  }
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
async function onExternalFileChanged() {
  if (!isTauri || externalHandling) return;
  const path = currentPath.value;
  if (!path || lastSyncedMtime === null) return;
  if (Date.now() < suppressExternalUntil) return;

  externalHandling = true;
  try {
    const mtime = await getFileMtime(path);
    // 文件被外部删除 / 移动走：只做标记，保存时弹出"另存为"让用户确认位置（同 Typora）
    if (mtime === null) {
      fileMissing.value = true;
      return;
    }
    fileMissing.value = false; // 文件又出现了（被恢复 / 撤销删除）
    if (mtime <= lastSyncedMtime) return;

    // 没有未保存编辑：直接重载（主流编辑器的做法，不打扰）
    if (!isDirty.value) {
      await reloadFromDisk(path);
      return;
    }

    // 有未保存编辑：冲突，交给用户决定
    const name = path.split(/[\\/]/).pop() || path;
    const action = await askSaveConfirm(
      `文件「${name}」已在外部被修改，当前文档也有未保存的修改：保存会覆盖外部改动，不保存则放弃你的修改并重新加载。`
    );
    if (action === "save") {
      await handleSave({ force: true }); // 已在冲突里确认过，不再二次询问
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

/**
 * 把文件内容载入编辑器，并同步标题、脏标记、侧边栏与最近文件列表。
 * 「打开对话框」与「最近打开」两个入口共用这段逻辑，避免行为分叉。
 */
async function loadFileIntoEditor(
  path: string,
  name: string,
  content: string,
  opts?: { keepCaret?: boolean }
) {
  if (!editorInstance) return;
  await grantPathAccess(path);
  currentPath.value = path;
  fileMissing.value = false;
  // 必须先设置图片基准目录，再渲染文档，
  // 否则首次渲染时相对路径图片会按 WebView 页面 URL 解析导致裂图。
  setImageBaseDir(path);
  // 记录磁盘原文作为源码模式基线（保留用户的紧凑/宽松排版），
  // 避免序列化在标题后等处强制补空行。
  rawContent.value = content;
  visualEdited = false;
  // 静默重载（外部改动 / 保存后回灌）传 keepCaret，保留用户光标位置；
  // 打开文件等首次载入不传，由调用方决定光标（如 focusEditorStart）。
  await setMarkdown(editorInstance, content, { keepCaret: opts?.keepCaret });
  updateTitle(name);
  // 快照必须用"编辑器序列化结果"而非文件原文：
  // setMarkdown 会触发 markdownUpdated，其回调拿到的文本是序列化结果，
  // 若文件带 CRLF 换行等差异，与原文比较会产生误报。
  // 等渲染完成后（且 setMarkdown 已触发 markdownUpdated 后）再重置标记。
  await nextTick();
  visualEdited = false;
  if (editorInstance) {
    savedContent.value = getMarkdown(editorInstance);
    isDirty.value = false;
    syncSourceDraft();
    refreshHeadings();
  }
  await clearRecoveryDraftState();
  // 侧边栏同步到该文件所在目录，文件列表即展示同级文件（同时记住该目录）
  await syncWorkspaceToFile(path);
  // 记入「最近打开」（写入失败仅告警，不影响已打开的文档）
  recentFiles.value = await pushRecentFile({ path, name });
  // 记录磁盘 mtime，作为「文件是否被外部改动」的比对基准
  lastSyncedMtime = await getFileMtime(path);
  // 交给后端监听该文档的外部改动（切换文档时后端会先停掉上一个）
  await startWatching(path);
}

/**
 * 把本窗口当前显示的文档登记给后端；null 表示当前是新建的未保存文档。
 *
 * 后端（lib.rs 的 OpenDocs）据此决定：在资源管理器里双击某个 .md 时，是聚焦
 * 已经开着它的窗口，还是新开一个窗口。每个窗口只保留一条记录，所以切换文档后
 * 再次登记会顶掉原来的路径。
 */
async function syncOpenDoc(path: string | null): Promise<void> {
  if (!isTauri) return;
  const label = getCurrentWebviewWindow().label;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    if (path) await invoke("register_open_doc", { path, label });
    else await invoke("unregister_open_doc", { label });
  } catch (e) {
    console.warn("[NoteMark] sync open doc failed:", e);
  }
}

async function handleOpen() {
  if (!isTauri || !editorInstance) return;
  if (!(await confirmDiscardIfDirty())) return;
  try {
    const file = await openFile();
    if (!file) return; // 用户取消
    await loadFileIntoEditor(file.path, file.name, file.content);
  } catch (err) {
    console.error("[NoteMark] open failed:", err);
    alert(`打开失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 保存文件。返回是否真正完成保存（用户取消或失败返回 false）。
 *
 * @param opts.force 跳过"文件已被外部修改"的兜底确认。由冲突对话框里
 *   用户已明确选择「保存」的路径传入，避免同一件事问两遍。
 * @param opts.saveAs 强制弹「另存为」对话框，把当前内容写为一份新文件
 *   （复制）。目标路径由用户在对话框中显式选定——即使落回原路径也视为
 *   用户主动覆盖，因此跳过下方针对原路径的外部修改兜底检查。
 */
async function handleSave(opts?: { force?: boolean; saveAs?: boolean }): Promise<boolean> {
  if (!isTauri || !editorInstance) return false;
  try {
    const content = getCurrentContent();
    const path = currentPath.value;
    // 兜底：后端监听可能失效（网络盘 / 部分文件系统 / 事件丢失），而"保存"
    // 是唯一会造成破坏的时刻，因此这里再查一次 mtime。另存为跳过该检查：
    // 目标是新路径时与原文件外部状态无关，落回原路径时用户在对话框中
    // 已显式确认过目标文件。
    if (!opts?.force && !opts?.saveAs && path && lastSyncedMtime !== null) {
      const mtime = await getFileMtime(path);
      if (mtime !== null && mtime > lastSyncedMtime) {
        const name = path.split(/[\\/]/).pop() || path;
        const ok = await askConfirm(
          `文件「${name}」已在外部被修改，保存将覆盖外部改动，是否继续？`,
          "覆盖保存",
          true
        );
        if (!ok) return false;
      }
    }
    // 自己的写盘同样会触发监听，静默一小段，避免刚保存完就弹"外部已修改"
    suppressExternalUntil = Date.now() + 2000;
    // 文件已被外部删除时按 Typora 的做法：弹出预填原名的保存框，由用户
    // 确认写到哪里，而不是悄悄在原路径重建。
    const result = await saveFile(content, path, {
      forceDialog: !!opts?.saveAs || fileMissing.value,
      defaultPath: path ?? undefined,
    });
    if (!result) return false; // 用户取消
    await grantPathAccess(result.path);
    currentPath.value = result.path;
    setImageBaseDir(result.path);
    updateTitle(result.name);
    // 脏检查基准用规范形式（markdownUpdated 回调给的是序列化结果），
    // 否则源码模式保存紧凑排版后，退出源码会被误报为未保存修改。
    savedContent.value = normalizeMarkdown(content);
    isDirty.value = false;
    fileMissing.value = false; // 内容已落盘（可能写到了新的路径）
    // 保存的内容成为新的原文基线（源码模式下即用户草稿，排版原样保留）
    rawContent.value = content;
    visualEdited = false;
    await clearRecoveryDraftState();
    // 保存已落盘：立刻刷新 mtime 基准并延长静默期，覆盖后续一连串 await
    // （扫目录 / 写最近文件 / 重新订阅）。否则这些操作耗时一旦超过 saveFile
    // 前设的 2 秒静默期，自家写盘事件会被当成「外部改动」触发静默重载，
    // 整树替换把光标冲到文末脚注（见 setMarkdown 的 keepCaret）。
    // 先刷新基准：即便事件姗姗来迟（超过静默期），mtime 已等于新值 → 直接 return。
    lastSyncedMtime = await getFileMtime(result.path);
    suppressExternalUntil = Date.now() + 3000;
    // 另存为/首次保存：侧边栏同步到新文件所在目录，使新文件出现在列表中
    await syncWorkspaceToFile(result.path);
    // 首次保存 / 另存为产生的新路径也应进入「最近打开」
    recentFiles.value = await pushRecentFile({
      path: result.path,
      name: result.name,
    });
    // 路径可能已变（首次保存 / 另存为 / 文件被删后存到别处）：重新监听新路径
    await startWatching(result.path);
    return true;
  } catch (err) {
    console.error("[NoteMark] save failed:", err);
    alert(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** 另存为：强制弹「另存为」对话框，把当前内容保存为一份新文件（复制）。
 * 落盘后的标题 / 脏标记 / 侧边栏 / 最近打开 / 文件监听等同步全部由
 * handleSave 完成，因此这里只是带 saveAs 标志转发。 */
async function handleSaveAs(): Promise<boolean> {
  return handleSave({ saveAs: true });
}

// ==================== 原生拖放（图片插入 / 文档打开） ====================

/** 拖放认为是图片的扩展名 */
const DROP_IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
/** 拖放认为是可编辑文本的扩展名（与「打开」对话框的过滤器保持一致） */
const DROP_TEXT_EXT = /\.(md|markdown|txt)$/i;

/**
 * 处理从系统拖进来的文件。
 *
 * 走 Tauri 原生 DragDrop 事件而不是前端 HTML5 拖放：
 * HTML5 的 File 对象出于安全限制拿不到磁盘上的真实路径，
 * 拖进来的 .md 就无法「打开后再存回原处」；原生事件给的是完整路径。
 *
 * 分流规则：含文本文件就打开第一个（拖文档是明确的替换意图），
 * 否则把图片插到鼠标落点。
 */
/**
 * 按路径打开 Markdown 文档。
 *
 * 双击关联的 .md 文件（冷启动参数 / 单实例转发的新窗口）与拖入文档共用这条路径，
 * 三者都要先过未保存检查，再读文件、载入编辑器。
 */
async function openDocumentPath(path: string): Promise<void> {
  if (!editorInstance) return;
  if (!(await confirmDiscardIfDirty())) return;
  const name = path.split(/[\\/]/).pop() || path;
  try {
    await grantPathAccess(path);
    const content = await readMarkdownFile(path);
    await loadFileIntoEditor(path, name, content);
    if (isTauri) {
      const { invoke } = await import("@tauri-apps/api/core");
      // 窗口标题只显示软件名（Rust 已默认设为 NoteMark，这里保持一致；
      // 文件名由底部工具栏展示，避免标题栏重复）。
      invoke("set_window_title", { title: "NoteMark" }).catch(() => {});
    }
  } catch (err) {
    console.error("[NoteMark] open file failed:", err);
    alert(`打开失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function handleFileDrop(payload: {
  paths: string[];
  x: number;
  y: number;
}): Promise<void> {
  if (!editorInstance) return;
  const paths = payload.paths ?? [];
  if (paths.length === 0) return;

  const doc = paths.find((p) => DROP_TEXT_EXT.test(p));
  if (doc) {
    await openDocumentPath(doc);
    return;
  }

  const images = paths.filter((p) => DROP_IMAGE_EXT.test(p));
  if (images.length === 0) return;
  importImagePaths(
    editorInstance,
    images,
    posAtCoords(editorInstance, payload.x, payload.y)
  );
}

// ==================== 拖放视觉反馈（落点指示线 / 全窗提示） ====================
//
// dragDropEnabled=true 时 Windows 的 OLE 劫持了 HTML5 dragover/drop，
// 前端拖动过程中收不到任何事件，看不到「图片会插到哪」。
// Rust 侧把原生 DragDropEvent::Over 的实时坐标转发过来（file-drag-over），
// 这里在鼠标位置对应的文档位置画一条竖线；drop / leave 时清掉反馈。

/** 插入位置指示线（跟随拖拽中的鼠标实时移动） */
let dropIndicator: HTMLElement | null = null;
/** 拖入 .md 文档时的全窗提示遮罩 */
let dropOverlay: HTMLElement | null = null;
/** Enter 时记录拖的是什么文件（Over 事件只带坐标不带路径） */
let lastDragPaths: string[] = [];

/** 在鼠标位置对应的文档位置显示插入指示线（仅图片拖入时） */
function showDropIndicator(x: number, y: number): void {
  const editor = editorInstance;
  const host = editorHost.value;
  if (!editor || !host || sourceMode.value) return;
  const pos = posAtCoords(editor, x, y);
  const coords = coordsAtPos(editor, pos);
  const hostRect = host.getBoundingClientRect();
  if (!dropIndicator) {
    dropIndicator = document.createElement("div");
    dropIndicator.style.cssText =
      "position:absolute;width:2px;border-radius:1px;background:var(--mt-color-fg,currentColor);" +
      "pointer-events:none;z-index:100;display:none;";
    host.appendChild(dropIndicator);
  }
  dropIndicator.style.display = "block";
  dropIndicator.style.left = `${coords.left - hostRect.left}px`;
  dropIndicator.style.top = `${coords.top - hostRect.top + host.scrollTop}px`;
  dropIndicator.style.height = `${Math.max(2, coords.bottom - coords.top)}px`;
}

function hideDropIndicator(): void {
  if (dropIndicator) dropIndicator.style.display = "none";
}

/** 拖入文档时显示「释放以打开」全窗提示 */
function showDropOverlay(text: string): void {
  if (!dropOverlay) {
    dropOverlay = document.createElement("div");
    dropOverlay.style.cssText =
      "position:fixed;inset:0;display:none;align-items:center;justify-content:center;" +
      "z-index:200;background:rgba(0,0,0,.22);pointer-events:none;";
    const label = document.createElement("div");
    label.style.cssText =
      "padding:10px 22px;border-radius:8px;background:rgba(0,0,0,.55);" +
      "color:#fff;font-size:15px;box-shadow:0 4px 16px rgba(0,0,0,.25);";
    dropOverlay.appendChild(label);
    document.body.appendChild(dropOverlay);
  }
  (dropOverlay.firstElementChild as HTMLElement).textContent = text;
  dropOverlay.style.display = "flex";
}

function hideDropOverlay(): void {
  if (dropOverlay) dropOverlay.style.display = "none";
}

/** 清空所有拖放反馈（drop / leave 时调用） */
function hideDropFeedback(): void {
  lastDragPaths = [];
  hideDropIndicator();
  hideDropOverlay();
}

/** 拖拽悬停中：按文件类型切换反馈形态 */
function handleFileDragOver(payload: { paths: string[]; x: number; y: number }): void {
  if (payload.paths && payload.paths.length > 0) lastDragPaths = payload.paths;
  if (lastDragPaths.length === 0) return;
  if (lastDragPaths.some((p) => DROP_IMAGE_EXT.test(p))) {
    hideDropOverlay();
    showDropIndicator(payload.x, payload.y);
  } else if (lastDragPaths.some((p) => DROP_TEXT_EXT.test(p))) {
    hideDropIndicator();
    showDropOverlay("释放以打开文档");
  }
}

async function handleNew() {
  if (!editorInstance) return;
  if (!(await confirmDiscardIfDirty())) return;
  setMarkdown(editorInstance, "");
  const fresh = newFile();
  currentPath.value = fresh.path;
  setImageBaseDir(fresh.path);
  updateTitle(fresh.name);
  // 新文档的原文基线为空，渲染完成后重建序列化基线。
  rawContent.value = "";
  visualEdited = false;
  // 与打开文件一致：等渲染完成后用序列化结果作为脏检查基准
  await nextTick();
  visualEdited = false;
  if (editorInstance) {
    savedContent.value = getMarkdown(editorInstance);
    isDirty.value = false;
    syncSourceDraft();
    refreshHeadings();
    // 焦点还停在工具栏按钮上，交给编辑区，用户可以直接开始输入
    focusEditorStart(editorInstance);
  }
  await clearRecoveryDraftState();
}

// ==================== 侧边栏（文件列表 + 大纲） ====================

/** 取文件所在目录；无法确定（如只有文件名）时返回 null */
function dirOfPath(path: string): string | null {
  const idx = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return idx > 0 ? path.slice(0, idx) : null;
}

/** 展开 / 收拢侧边栏（状态持久化到 store） */
function toggleSidebar() {
  sidebarOpen.value = !sidebarOpen.value;
  saveSidebarOpen(sidebarOpen.value).catch((e) =>
    console.warn("[NoteMark] save sidebar state failed:", e)
  );
}

/**
 * 扫描指定目录，更新侧边栏的子目录与文件列表。
 * 目录不可读（已被删除/移动/无权限）时清空面板，避免停留在无效目录上。
 */
async function refreshWorkspace(dir: string | null): Promise<boolean> {
  workspaceComputerView.value = false;
  if (!dir) {
    workspaceDir.value = null;
    workspaceDirs.value = [];
    workspaceFiles.value = [];
    return false;
  }
  let listing: WorkspaceListing | null = null;
  try {
    await grantPathAccess(dir);
    listing = await listWorkspace(dir);
  } catch (err) {
    console.warn("[NoteMark] refresh workspace failed:", err);
  }
  if (!listing) {
    workspaceDir.value = null;
    workspaceDirs.value = [];
    workspaceFiles.value = [];
    return false;
  }
  workspaceDir.value = dir;
  workspaceLastDir.value = dir;
  workspaceDirs.value = listing.dirs;
  workspaceFiles.value = listing.files;
  return true;
}

/** 选择要浏览的文件夹（侧边栏「打开文件夹」按钮） */
async function handlePickFolder() {
  try {
    const dir = await pickFolder();
    if (!dir) return; // 用户取消
    if (!(await refreshWorkspace(dir))) return;
    workspaceRoot.value = dir;
    workspaceLastDir.value = dir;
    await Promise.all([
      saveWorkspaceRoot(dir),
      saveWorkspaceLastDir(dir),
      saveWorkspaceView("directory"),
    ]);
  } catch (err) {
    console.error("[NoteMark] pick folder failed:", err);
    alert(`打开文件夹失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 打开虚拟“此电脑”盘符列表。 */
async function showWorkspaceComputer(persist = true): Promise<boolean> {
  try {
    await flushWorkspaceLastDirPersistence();
    const roots = await listRootLocations();
    if (roots.length === 0) return false;
    workspaceComputerView.value = true;
    workspaceDir.value = null;
    workspaceDirs.value = roots;
    workspaceFiles.value = [];
    if (persist) await saveWorkspaceView("computer");
    return true;
  } catch (err) {
    console.warn("[NoteMark] list root locations failed:", err);
    return false;
  }
}

/** 进入某个子目录 */
async function handleEnterDir(path: string) {
  if (workspaceComputerView.value) {
    try {
      await grantRootAccess(path);
    } catch (err) {
      alert(`打开盘符失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
  }
  if (await refreshWorkspace(path)) {
    scheduleWorkspaceLastDirPersistence(path);
  }
}

/** 返回上级目录 */
async function handleGoParent() {
  if (!workspaceDir.value) return;
  if (isWindowsDriveRoot(workspaceDir.value)) {
    await showWorkspaceComputer();
    return;
  }
  const parent = parentDir(workspaceDir.value);
  if (parent && (await refreshWorkspace(parent))) {
    scheduleWorkspaceLastDirPersistence(parent);
  }
}

/** 从侧边栏打开文件（有未保存修改时先询问，与「打开」保持一致） */
async function handleSidebarOpenFile(path: string) {
  if (!isTauri || !editorInstance) return;
  if (!(await confirmDiscardIfDirty())) return;
  try {
    await grantPathAccess(path);
    const content = await readMarkdownFile(path);
    const name = path.split(/[\\/]/).pop() || path;
    await loadFileIntoEditor(path, name, content);
  } catch (err) {
    console.error("[NoteMark] sidebar open file failed:", err);
    alert(`打开失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 立即重新收集大纲数据 */
function refreshHeadings() {
  if (!editorInstance) return;
  try {
    headings.value = getHeadings(editorInstance);
  } catch (err) {
    console.warn("[NoteMark] collect headings failed:", err);
  }
}

/** 节流刷新大纲：编辑过程中 250ms 内的多次变更合并为一次 */
function scheduleHeadingRefresh() {
  if (headingTimer !== null) clearTimeout(headingTimer);
  headingTimer = window.setTimeout(refreshHeadings, 250);
}

/** 点击大纲项：跳转并滚动到对应标题 */
function handleGotoHeading(pos: number) {
  if (!editorInstance) return;
  const editor = editorInstance;
  // 源码模式下编辑器被隐藏，需先切回 WYSIWYG；
  // 且必须等 DOM 更新（编辑器重新可见）后再滚动，否则 scrollIntoView 无效。
  if (sourceMode.value) {
    exitSourceMode();
    nextTick(() => scrollToPos(editor, pos));
    return;
  }
  scrollToPos(editor, pos);
}

/**
 * 把侧边栏工作区同步到指定文件所在目录，并持久化。
 * 打开 / 另存为之后调用，使文件列表始终展示「当前文件所在目录」，
 * 下次启动也恢复到该目录（目录未变化时不重复写 store）。
 */
async function syncWorkspaceToFile(path: string) {
  const dir = dirOfPath(path);
  if (!dir) return;
  const changed = dir !== workspaceDir.value;
  if (!(await refreshWorkspace(dir))) return;
  if (!workspaceRoot.value) {
    workspaceRoot.value = dir;
    await saveWorkspaceRoot(dir);
  }
  if (changed) scheduleWorkspaceLastDirPersistence(dir);
}

// ==================== 侧边栏右键菜单（文件处理） ====================

/** Windows / Unix 通用的文件名非法字符 */
const INVALID_NAME_CHARS = /[\\/:*?"<>|]/;

/** 复制文本到剪贴板 */
async function copyText(text: string) {
  try {
    if (isTauri) {
      const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
      await writeText(text);
    } else {
      await navigator.clipboard.writeText(text);
    }
  } catch (err) {
    console.warn("[NoteMark] clipboard failed:", err);
    alert("复制失败，请手动记录路径。");
  }
}

/** 在系统文件管理器中定位并选中该路径 */
async function revealPath(path: string) {
  if (!isTauri) return;
  try {
    await revealInFileManager(path);
  } catch (err) {
    console.error("[NoteMark] reveal failed:", err);
    alert(`无法打开文件管理器：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 重命名文件：弹输入框 → 校验 → 重命名 → 同步当前文件路径与标题 */
async function renameFileItem(item: WorkspaceItem) {
  if (!isTauri) return;
  const input = await askPrompt(
    `重命名「${item.name}」`,
    item.name,
    "重命名",
    stemRange(item.name)
  );
  if (input === null) return;
  const newName = input.trim();
  if (!newName || newName === item.name) return;
  if (INVALID_NAME_CHARS.test(newName)) {
    alert('文件名不能包含 \\ / : * ? " < > | 等字符。');
    return;
  }
  const dir = dirOfPath(item.path);
  if (!dir) return;
  const target = await joinPath(dir, newName);
  if (await pathExists(target)) {
    alert(`「${newName}」已存在，请换一个名称。`);
    return;
  }
  try {
    await renamePath(item.path, target);
    // 重命名的是当前打开的文件：同步路径与标题（内容不变，脏标记不受影响）
    if (currentPath.value === item.path) {
      currentPath.value = target;
      setImageBaseDir(target);
      updateTitle(newName);
    }
    await refreshWorkspace(workspaceDir.value);
  } catch (err) {
    console.error("[NoteMark] rename failed:", err);
    alert(`重命名失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 移入回收站：二次确认 → 调用后端 trash 命令 →
 * 若移除的是当前文件则退回「未保存的新文档」状态。
 * 走系统回收站，用户可在回收站中还原。
 */
async function deleteFileItem(item: WorkspaceItem) {
  if (!isTauri) return;
  const ok = await askConfirm(
    `确定要把「${item.name}」移入回收站吗？\n移入后可在系统回收站中还原。`,
    "移入回收站",
    true
  );
  if (!ok) return;
  try {
    await trashPath(item.path);
    if (currentPath.value === item.path) {
      // 内容仍在编辑器里，但已没有对应文件：退回未保存状态，提醒用户另存
      currentPath.value = null;
      setImageBaseDir(null);
      updateTitle("untitled");
      isDirty.value = true;
    }
    await refreshWorkspace(workspaceDir.value);
  } catch (err) {
    console.error("[NoteMark] delete failed:", err);
    alert(`删除失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 在当前目录下新建 Markdown 文件，并立即打开 */
async function createNewFile() {
  if (!isTauri || !workspaceDir.value) return;
  const defaultName = "untitled.md";
  const input = await askPrompt(
    "新建 Markdown 文件",
    defaultName,
    "创建",
    stemRange(defaultName)
  );
  if (input === null) return;
  const rawName = input.trim();
  if (!rawName) return;
  if (INVALID_NAME_CHARS.test(rawName)) {
    alert('文件名不能包含 \\ / : * ? " < > | 等字符。');
    return;
  }
  const name = ensureMarkdownExt(rawName);
  const target = await joinPath(workspaceDir.value, name);
  if (await pathExists(target)) {
    alert(`「${name}」已存在，请换一个名称。`);
    return;
  }
  try {
    await createTextFile(target, "");
    await refreshWorkspace(workspaceDir.value);
    // 新建后直接打开，符合「新建即可编辑」的直觉
    await handleSidebarOpenFile(target);
    // 同上：新建的空文档把焦点交给编辑区，打开即可输入
    if (editorInstance) focusEditorStart(editorInstance);
  } catch (err) {
    console.error("[NoteMark] create file failed:", err);
    alert(`创建失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 文件项右键菜单动作分发 */
async function handleFileAction(action: FileAction, item: WorkspaceItem) {
  switch (action) {
    case "open":
      await handleSidebarOpenFile(item.path);
      break;
    case "copyPath":
      await copyText(item.path);
      break;
    case "reveal":
      await revealPath(item.path);
      break;
    case "rename":
      await renameFileItem(item);
      break;
    case "delete":
      await deleteFileItem(item);
      break;
  }
}

/** 目录项右键菜单动作分发 */
async function handleDirAction(action: DirAction, item: WorkspaceItem) {
  if (action === "reveal") await revealPath(item.path);
}

/** 文件面板空白处右键菜单动作分发 */
async function handleBlankAction(action: BlankAction) {
  if (action === "newFile") await createNewFile();
  else if (action === "refresh") await refreshWorkspace(workspaceDir.value);
}

// ==================== 查找 / 替换 ====================

/** 查找栏是否展开 */
const findOpen = ref(false);
/** 是否展开替换行（Ctrl+H 直接展开） */
const findReplaceMode = ref(false);
const findQuery = ref("");
const findReplacement = ref("");
const findCaseSensitive = ref(false);
const findWholeWord = ref(false);
/** 匹配总数（WYSIWYG 与源码模式共用） */
const findCount = ref(0);
/** 当前匹配下标，0 起；-1 表示无匹配 */
const findIndex = ref(-1);
/** 查找栏组件（源码模式下需要它把焦点从 textarea 收回来） */
const findBarRef = ref<InstanceType<typeof FindBar> | null>(null);

/** 源码模式下的匹配位置（纯文本偏移，不是 ProseMirror 位置） */
const srcMatches = ref<FindMatch[]>([]);
/** 源码模式下当前匹配下标；-1 表示无匹配 */
const srcIndex = ref(-1);

/** WYSIWYG：把插件状态同步进 UI */
function syncFindState() {
  if (!editorInstance) return;
  const st = getFindState(editorInstance);
  if (!st) return;
  findCount.value = st.matches.length;
  findIndex.value = st.index;
}

/**
 * 源码模式：按当前查询词重算匹配。
 * @param keepIndex true 时尽量保持当前下标（替换后重算用），否则以光标为锚点定位
 */
function syncSourceFind(keepIndex = false) {
  srcMatches.value = findQuery.value
    ? searchText(sourceDraft.value, findQuery.value, {
        caseSensitive: findCaseSensitive.value,
        wholeWord: findWholeWord.value,
      })
    : [];
  if (srcMatches.value.length === 0) {
    srcIndex.value = -1;
  } else if (keepIndex && srcIndex.value >= 0) {
    srcIndex.value = Math.min(srcIndex.value, srcMatches.value.length - 1);
  } else {
    // 定位到光标之后的第一个匹配（找不到就回到第一个）。
    // 匹配坐标基于源码原文（可能含 \r），textarea 光标是归一化坐标，需先换算
    const anchor = toRawOffset(
      sourceDraft.value,
      sourceTextarea.value?.selectionStart ?? 0
    );
    const found = srcMatches.value.findIndex((m) => m.from >= anchor);
    srcIndex.value = found >= 0 ? found : 0;
  }
  findCount.value = srcMatches.value.length;
  findIndex.value = srcIndex.value;
}

/**
 * 源码模式：把 textarea 的选区移到当前匹配并滚动到可见区域。
 * textarea 没有「滚动到选区」的 API，这里借「聚焦一次」让浏览器自行滚动，
 * 再把焦点还给查找框（滚动位置会保留），保证连按 Enter 仍然有效。
 */
function srcReveal() {
  const el = sourceTextarea.value;
  const m = srcMatches.value[srcIndex.value];
  if (!el || !m) return;
  el.focus();
  // 匹配坐标是源码原文坐标，textarea 需要归一化坐标
  el.setSelectionRange(
    toTextareaOffset(sourceDraft.value, m.from),
    toTextareaOffset(sourceDraft.value, m.to)
  );
  findBarRef.value?.focusInput();
}

/** 源码模式：上一个（-1）/ 下一个（+1） */
function srcStep(delta: number) {
  const len = srcMatches.value.length;
  if (len === 0) return;
  const base = srcIndex.value < 0 ? (delta > 0 ? -1 : 0) : srcIndex.value;
  srcIndex.value = (base + delta + len) % len;
  findIndex.value = srcIndex.value;
  srcReveal();
}

/** 源码模式：替换当前匹配，并把光标停在替换文本之后继续向后查找 */
async function srcReplaceOne() {
  const el = sourceTextarea.value;
  const m = srcMatches.value[srcIndex.value];
  if (!el || !m) return;
  const draft = sourceDraft.value;
  const next = draft.slice(0, m.from) + findReplacement.value + draft.slice(m.to);
  sourceDraft.value = next;
  isDirty.value = next !== savedContent.value;
  if (isDirty.value) scheduleRecoveryDraft();
  else if (recoveryArmed && savedContent.value !== null) void clearRecoveryDraftState();
  const caret = m.from + findReplacement.value.length;
  // 等 textarea 的 value 随 draft 更新后再设置选区，否则会被重置。
  // caret 是源码原文坐标，textarea 需要归一化坐标
  await nextTick();
  el.focus();
  el.setSelectionRange(
    toTextareaOffset(sourceDraft.value, caret),
    toTextareaOffset(sourceDraft.value, caret)
  );
  syncSourceFind();
  findBarRef.value?.focusInput();
}

/** 源码模式：替换全部匹配（整体替换成一个新字符串，天然不会位置错乱） */
async function srcReplaceAll() {
  const list = srcMatches.value;
  if (list.length === 0) return;
  const draft = sourceDraft.value;
  let out = "";
  let cursor = 0;
  for (const m of list) {
    out += draft.slice(cursor, m.from) + findReplacement.value;
    cursor = m.to;
  }
  out += draft.slice(cursor);
  sourceDraft.value = out;
  isDirty.value = out !== savedContent.value;
  if (isDirty.value) scheduleRecoveryDraft();
  else if (recoveryArmed && savedContent.value !== null) void clearRecoveryDraftState();
  await nextTick();
  syncSourceFind();
}

/** 打开查找栏；replaceMode=true 时同时展开替换行 */
async function openFindBar(replaceMode = false) {
  if (!editorInstance) return;
  findOpen.value = true;
  // 展开过替换行后再按 Ctrl+F 不应把它收起来
  if (replaceMode) findReplaceMode.value = true;
  if (sourceMode.value) {
    // 等组件挂载后再定位，否则 focusInput() 拿不到组件实例，焦点会留在 textarea
    await nextTick();
    syncSourceFind();
    srcReveal();
    return;
  }
  applyEditorFind();
}

/** 用当前查询词与选项重建 WYSIWYG 查找状态（打开 / 改选项 / 切模式共用） */
function applyEditorFind() {
  if (!editorInstance) return;
  openEditorFind(editorInstance, findQuery.value, {
    caseSensitive: findCaseSensitive.value,
    wholeWord: findWholeWord.value,
  });
  syncFindState();
}

/** 关闭查找栏：清除高亮并把焦点还给编辑器 */
function closeFindBar() {
  findOpen.value = false;
  findReplaceMode.value = false;
  findCount.value = 0;
  findIndex.value = -1;
  srcMatches.value = [];
  srcIndex.value = -1;
  if (editorInstance && !sourceMode.value) closeEditorFind(editorInstance);
  if (!sourceMode.value) {
    document.querySelector<HTMLElement>(".milkdown .editor")?.focus();
  }
}

function onFindQuery(value: string) {
  findQuery.value = value;
  if (!editorInstance) return;
  if (sourceMode.value) {
    syncSourceFind();
    srcReveal();
    return;
  }
  setFindQuery(editorInstance, value);
  syncFindState();
}

/** 区分大小写 / 全字匹配开关变化后重算匹配 */
function onFindOptionChange() {
  if (!editorInstance) return;
  if (sourceMode.value) {
    syncSourceFind();
    srcReveal();
    return;
  }
  setFindOptions(editorInstance, {
    caseSensitive: findCaseSensitive.value,
    wholeWord: findWholeWord.value,
  });
  syncFindState();
}

function handleFindStep(delta: number) {
  if (!editorInstance) return;
  if (sourceMode.value) {
    srcStep(delta);
    return;
  }
  stepMatch(editorInstance, delta);
  syncFindState();
}

function handleReplaceOne() {
  if (!editorInstance) return;
  if (sourceMode.value) {
    void srcReplaceOne();
    return;
  }
  replaceCurrent(editorInstance, findReplacement.value);
  syncFindState();
}

function handleReplaceAll() {
  if (!editorInstance) return;
  if (sourceMode.value) {
    void srcReplaceAll();
    return;
  }
  replaceAllMatches(editorInstance, findReplacement.value);
  syncFindState();
}

function toggleCaseSensitive() {
  findCaseSensitive.value = !findCaseSensitive.value;
  onFindOptionChange();
}

function toggleWholeWord() {
  findWholeWord.value = !findWholeWord.value;
  onFindOptionChange();
}

/**
 * 模式切换后重建查找状态。
 * WYSIWYG 用 ProseMirror 位置、源码模式用纯文本偏移，两者互不相通，
 * 直接沿用会让计数与跳转全部错位，必须按新模式重算。
 */
function resyncFindOnModeSwitch() {
  if (!findOpen.value) return;
  if (sourceMode.value) syncSourceFind();
  else applyEditorFind();
}

// ==================== 导出（HTML / PDF / TXT / DOCX） ====================

/** 导出下拉菜单是否展开 */
const exportMenuOpen = ref(false);
/** 展开 / 收起导出菜单 */
function toggleExportMenu() {
  exportMenuOpen.value = !exportMenuOpen.value;
}

/** 最近打开菜单是否展开 */
const recentMenuOpen = ref(false);

/** 展开 / 收起「最近打开」菜单 */
function toggleRecentMenu() {
  recentMenuOpen.value = !recentMenuOpen.value;
}

/** 保存拆分按钮的「另存为」下拉菜单是否展开 */
const saveMenuOpen = ref(false);

/** 展开 / 收起「另存为」下拉菜单 */
function toggleSaveMenu() {
  saveMenuOpen.value = !saveMenuOpen.value;
}

/** 执行另存为并收起下拉菜单 */
async function runSaveAs() {
  saveMenuOpen.value = false;
  await handleSaveAs();
}

/**
 * 打开最近列表中的某个文件。
 * 文件已失效（被删除/移动）时提示并从列表移除，避免留下打不开的死条目。
 */
async function openRecentFile(path: string) {
  recentMenuOpen.value = false;
  if (!isTauri || !editorInstance) return;
  if (path === currentPath.value) return; // 已在编辑该文件，无需重复加载
  if (!(await confirmDiscardIfDirty())) return;
  try {
    if (!(await pathExists(path))) {
      alert("该文件已不存在或已被移动，已从最近打开列表中移除。");
      recentFiles.value = await removeRecentFile(path);
      return;
    }
    // 走与侧边栏一致的读取路径（UTF-8 优先，GBK 回退）
    const content = await readMarkdownFile(path);
    const name = path.split(/[\\/]/).pop() || path;
    await loadFileIntoEditor(path, name, content);
  } catch (err) {
    console.error("[NoteMark] open recent file failed:", err);
    alert(`打开失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 清空最近打开列表 */
async function clearRecent() {
  recentMenuOpen.value = false;
  await clearRecentFiles();
  recentFiles.value = [];
}

/** 导出用的文档标题（去掉 md 扩展名） */
function exportTitle(): string {
  const name = displayName.value || "untitled";
  return name.replace(/\.(md|markdown|txt)$/i, "") || "untitled";
}

/**
 * 尚未结束的导出个数（任意格式）。
 *
 * 导出结束前不让窗口关闭：关掉最后一个窗口进程就退出了，还在生成的文件会丢
 * （PDF 的后半段是 Rust 启动浏览器打印，要等好几秒）。所以导出期间点关闭时
 * 只记在 closeAfterExports 里，等导出全部结束再替用户关一次，见 onCloseRequested。
 */
let runningExports = 0;
let closeAfterExports = false;

/**
 * 导出实现按需加载，避免 docx / Mermaid / 导出专用依赖进入首屏主包。
 */
async function runExport(format: "html" | "txt" | "docx" | "pdf") {
  exportMenuOpen.value = false;
  if (!editorInstance) return;
  runningExports += 1;
  try {
    const { exportDocument } = await import("@/editor/exportActions");
    await exportDocument(format, {
      editor: editorInstance,
      title: exportTitle(),
      dark: isDark.value,
    });
  } catch (err) {
    console.error(`[NoteMark] export ${format} failed:`, err);
    alert(err instanceof Error ? err.message : String(err));
  } finally {
    runningExports -= 1;
    if (runningExports === 0 && closeAfterExports) {
      closeAfterExports = false;
      // 重新发起关闭：会再次进入 onCloseRequested，照常做未保存检查
      webview?.close().catch((e) =>
        console.warn("[NoteMark] close after export failed:", e)
      );
    }
  }
}

// ==================== 主题菜单 ====================

/** 展开 / 收起主题下拉菜单（展开时刷新已安装主题列表） */
function toggleThemeMenu() {
  themeMenuOpen.value = !themeMenuOpen.value;
  if (themeMenuOpen.value) {
    refreshThemeList().catch((e) =>
      console.warn("[NoteMark] refresh theme list failed:", e)
    );
  }
}

/** 切换回内置主题（默认）：移除自定义主题 <style> 标签，并清除持久化路径 */
async function useDefaultTheme() {
  themeMenuOpen.value = false;
  await resetToDefaultTheme();
  applyCurrentEditorFontScale();
}

/** 切换到固定主题目录中的某个已安装主题 */
async function switchTheme(theme: { name: string; filePath: string }) {
  themeMenuOpen.value = false;
  try {
    await applyInstalledTheme(theme.filePath);
    applyCurrentEditorFontScale();
  } catch (err) {
    console.error("[NoteMark] apply theme failed:", err);
    alert(`切换主题失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 在系统文件管理器中打开主题文件夹（Typora 风格，可手动放 CSS 进去） */
async function openThemeFolder() {
  themeMenuOpen.value = false;
  const dir = await openThemesDir();
  if (!dir) alert("无法打开主题文件夹");
}

/** 导入自定义主题：文件对话框（支持多选）→ 校验 → 复制到固定目录 → 应用 */
async function importTheme() {
  themeMenuOpen.value = false;
  try {
    const count = await importCustomTheme();
    if (count > 0) {
      applyCurrentEditorFontScale();
      // 刷新列表，让新导入的主题立刻出现在菜单里（带 ✓ 标记）
      await refreshThemeList().catch((e) =>
        console.warn("[NoteMark] refresh theme list failed:", e)
      );
      alert(
        count === 1
          ? "自定义主题已应用。"
          : `已导入 ${count} 个主题，最后一个已应用，可在主题菜单中切换。`
      );
    }
    // count === 0 表示用户取消了选择，无需反馈
  } catch (err) {
    console.error("[NoteMark] import theme failed:", err);
    alert(`导入主题失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 点击主题菜单外部区域时收起菜单 */
function onDocumentClick(e: MouseEvent) {
  // 编辑器内普通点击进入链接编辑；Ctrl/Cmd + 点击才交给系统打开。
  const target = e.target as Element | null;
  if (!target?.closest?.(".mt-toolbar")) {
    exportMenuOpen.value = false;
    themeMenuOpen.value = false;
    recentMenuOpen.value = false;
    saveMenuOpen.value = false;
  }
  const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
  if (!anchor || !(e.ctrlKey || e.metaKey)) return;
  const href = anchor.getAttribute("href") ?? "";
  // 锚点链接（#xxx）在编辑器内没有跳转目标，忽略
  if (!href || href.startsWith("#")) return;
  e.preventDefault();
  openExternalLink(href).catch((err) =>
    console.error("[NoteMark] open link failed:", err)
  );
}

/** 用系统默认程序打开本地文件路径（Tauri）；出错时弹出提示 */
async function openLocalFile(absPath: string, rawHref: string): Promise<void> {
  try {
    await openAuthorizedPath(absPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[NoteMark] open local link failed:", err);
    alert(`无法打开 ${rawHref}：${msg}`);
  }
}

/** 用系统默认程序打开链接；支持 http(s)/mailto 与本地路径（相对 ./xxx.md 或绝对 C:\xxx、/xxx，均可不带 file:// 协议） */
async function openExternalLink(href: string): Promise<void> {
  if (!href || href.startsWith("#")) return;
  // Windows 绝对路径（C:\xxx、C:/xxx）：直接按本地文件打开
  if (/^[a-zA-Z]:[\\/]/.test(href)) {
    if (isTauri) await openLocalFile(href, href);
    return;
  }
  // 带协议的链接：仅支持 http(s)/mailto，其余协议（file:/tel:/javascript:/data: 等）忽略
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    if (!/^(https?:|mailto:)/i.test(href)) return;
    try {
      if (isTauri) {
        const { openUrl } = await import("@tauri-apps/plugin-opener");
        await openUrl(href);
      } else {
        windowOpenNewTab(href);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[NoteMark] open link failed:", err);
      alert(`无法打开链接：${msg}`);
    }
    return;
  }
  // 无协议的本地路径：相对路径基于当前文档所在目录解析后打开
  if (isTauri) {
    const baseDir = currentPath.value
      ? currentPath.value.replace(/[\\/][^\\/]*$/, "")
      : null;
    if (!baseDir) {
      console.warn("[NoteMark] 当前文档未保存，无法解析相对链接:", href);
      return;
    }
    // Unix/macOS 绝对路径（/xxx）：不参与相对拼接，直接打开
    if (href.startsWith("/") && !/^[a-zA-Z]:/.test(baseDir)) {
      await openLocalFile(href, href);
      return;
    }
    await openLocalFile(resolveLocalPath(baseDir, href), href);
  } else {
    // 浏览器环境（vite dev）：交给浏览器按相对地址打开
    windowOpenNewTab(href);
  }
}

/** 在新标签页打开 URL；弹窗被拦截时兜底用临时 <a> 模拟点击（同一用户手势内有效） */
function windowOpenNewTab(url: string) {
  const win = window.open(url, "_blank", "noopener,noreferrer");
  if (!win) {
    const a = document.createElement("a");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener,noreferrer";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
}

/** 将相对路径解析为基于 baseDir 的绝对路径（处理 .、.. 与重复分隔符） */
function resolveLocalPath(baseDir: string, rel: string): string {
  const stack = baseDir.split(/[\\/]+/).filter(Boolean);
  const hasDrive = /^[a-zA-Z]:/.test(baseDir);
  for (const seg of rel.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      // 不允许跳出盘符根目录
      if (stack.length > (hasDrive ? 1 : 0)) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  const drive = hasDrive ? `${stack.shift()}\\` : "";
  return `${drive}${stack.join("\\")}`;
}

// 全局快捷键：Ctrl/Cmd + O / S / N / F / H / Shift+T（主题菜单）
function onKeydown(e: KeyboardEvent) {
  // Esc：关闭查找栏。三个自绘对话框的 Esc 由各自输入框 stop 掉，不会走到这里。
  if (e.key === "Escape") {
    if (
      findOpen.value &&
      !confirmState.value &&
      !confirmDialog.value &&
      !promptState.value
    ) {
      e.preventDefault();
      closeFindBar();
    }
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return;
  const key = e.key.toLowerCase();
  if (
    key === "=" ||
    key === "+" ||
    e.code === "NumpadAdd"
  ) {
    e.preventDefault();
    increaseEditorFontScale();
  } else if (key === "-" || e.code === "NumpadSubtract") {
    e.preventDefault();
    decreaseEditorFontScale();
  } else if (key === "0" || e.code === "Numpad0") {
    e.preventDefault();
    resetEditorFontScale();
  } else if (mod && e.shiftKey && key === "t") {
    // 打开主题菜单（浏览器默认的"恢复已关闭标签页"会被覆盖）
    e.preventDefault();
    toggleThemeMenu();
  } else if (key === "o") {
    e.preventDefault();
    handleOpen();
  } else if (key === "s" && !e.shiftKey) {
    e.preventDefault();
    handleSave();
  } else if (key === "s" && e.shiftKey) {
    // 另存为（浏览器默认无此组合，不影响）
    e.preventDefault();
    handleSaveAs();
  } else if (key === "n") {
    e.preventDefault();
    handleNew();
  } else if (key === "f") {
    // 查找（浏览器默认的 Ctrl+F 页面查找会被覆盖）
    e.preventDefault();
    // 已经展开替换行时保持展开，不要按一下 Ctrl+F 就收起来
    void openFindBar(findReplaceMode.value);
  } else if (key === "h") {
    // 查找并替换（浏览器默认是「历史记录」，必须拦截）
    e.preventDefault();
    void openFindBar(true);
  } else if (key === "/") {
    // 源码模式快捷键（Typora 风格 Ctrl+/）。
    // 焦点在 milkdown 编辑器内时交给 CodeMirror（代码块注释），不拦截。
    const inMilkdown = (e.target as HTMLElement).closest?.(".milkdown");
    if (!inMilkdown) {
      e.preventDefault();
      toggleSourceMode();
    }
  } else if (key === "b") {
    // 侧边栏开关（Ctrl/Cmd + B）。
    // 焦点在编辑器内时不拦截：Ctrl+B 是 ProseMirror 的加粗快捷键，优先级更高。
    const inMilkdown = (e.target as HTMLElement).closest?.(".milkdown");
    if (inMilkdown) return;
    e.preventDefault();
    toggleSidebar();
  }
}

/** 非 Tauri（浏览器）环境的关闭前确认：有未保存修改时触发原生提示 */
function onBeforeUnload(e: BeforeUnloadEvent) {
  if (needsSave.value) {
    e.preventDefault();
    e.returnValue = "";
  }
}

onMounted(() => {
  // Startup focus is a convenience, not a command to override user input.
  // Capture any interaction that happens before the delayed focus frame.
  window.addEventListener("pointerdown", markStartupInteraction, true);
  window.addEventListener("keydown", markStartupInteraction, true);
  window.addEventListener("contextmenu", markStartupInteraction, true);
  editorWrap.value?.addEventListener("wheel", onEditorFontWheel, {
    passive: false,
  });
  try {
    recoveryScope = isTauri ? getCurrentWebviewWindow().label : "browser";
    if (!editorHost.value) return;

    // 主题/深色模式必须先于编辑器渲染内容落地：
    // 内置主题在 app 启动时已以 @layer mt-theme 进入 <head>（App.vue 顶部
    // import "@/editor/theme/index.css"），而自定义 <style> 是“非分层”样式，
    // 层叠优先级天然高于内置层——故自定义主题无论何时注入都能覆盖内置，
    // 不依赖追加顺序。所以先 await 注入自定义主题，再创建编辑器，
    // 让文档首绘即带最终样式（真正的“主题先于文档”），而非先渲染再藏窗等主题
    // （那种做法只会延迟露窗、并未修正顺序，正是上一版被否的原因）。
    const startEditor = () => {
      try {
        if (!editorHost.value) return;

        editorInstance = createEditor(editorHost.value, INITIAL_CONTENT, onEditorChange);
        // 点编辑区周围留白时保持输入焦点（对齐 Typora），不改变编辑区大小
        installSurroundFocusGuard();

        // 斜杠菜单的「图片」命令：插件不直接调 Tauri，由这里开系统文件对话框，
        // 选完路径后交回 importImagePaths 落盘并插入文档。
        setEditorActionHandler(async (action, _view, pos) => {
          if (!editorInstance) return;
          if (action !== "image") return;
          const { open } = await import("@tauri-apps/plugin-dialog");
          const selected = await open({
            multiple: true,
            filters: [
              { name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"] },
            ],
          });
          if (!selected) return; // 用户取消
          const paths = (Array.isArray(selected) ? selected : [selected]).filter((p) =>
            DROP_IMAGE_EXT.test(p)
          );
          if (paths.length === 0) return;
          // 右键插图：插完把光标放到图片之后，并把焦点还给编辑器
          // （拖放走另一条路 handleFileDrop，那里刻意不移动光标）
          importImagePaths(editorInstance, paths, pos, true);
        });

        // 真正创建编辑器（视图在这里挂载）
        editorInstance.create().then(async () => {
          // .milkdown 根节点在 create() 完成后才存在；提前应用会静默找不到节点。
          applyCurrentEditorFontScale();
          applyCurrentEditorContentWidth();
          // 初始内容不算"未保存修改"：create 完成后建立内容快照
          if (editorInstance) {
            savedContent.value = getMarkdown(editorInstance);
            isDirty.value = false;
            // 原文基线对齐初始内容（为空文档，无序列化差异问题）
            rawContent.value = INITIAL_CONTENT;
            visualEdited = false;
            // 初始文档也可能含标题（示例内容/上次加载），补一次大纲收集
            refreshHeadings();
          }
          // 首帧已带最终主题样式（主题已在 createEditor 前注入），露窗。
          // 仅设置匹配深/浅的底色，避免 OS 打开动画期间的背景闪——这是独立的
          // 底色处理，并非用来遮“主题晚到”的闪烁。
          requestAnimationFrame(revealWindow);

          // 显式双击打开的文件优先；否则再尝试恢复本窗口上次异常退出时的草稿。
          if (isTauri) {
            try {
              const { invoke } = await import("@tauri-apps/api/core");
              const path = await invoke<string | null>("take_window_file", {
                label: getCurrentWebviewWindow().label,
              });
              if (path) {
                await openDocumentPath(path);
              } else {
                await maybeRestoreRecoveryDraft();
              }
            } catch (e) {
              console.warn("[NoteMark] startup document restore failed:", e);
            }
          }

          // 启动后把光标放进编辑区：否则打开应用还得先点一下才能打字。
          requestAnimationFrame(() => {
            if (editorInstance) focusEditorStartOnStartup(editorInstance);
          });
        });
      } catch (err) {
        console.error("[NoteMark] editor init failed:", err);
      }
    };

    if (isTauri) {
      // 先加载深色模式与自定义主题，再创建编辑器渲染内容
      (async () => {
        try {
          const [fontScale, contentWidth, codeBlockLineWrap] = await Promise.all([
            loadEditorFontScale(),
            loadEditorContentWidth(),
            loadCodeBlockLineWrap(),
          ]);
          editorFontScale.value = fontScale;
          pendingEditorFontScale = editorFontScale.value;
          editorContentWidth.value = contentWidth;
          editorCodeBlockLineWrap.value = codeBlockLineWrap;
          applyCodeBlockLineWrap(codeBlockLineWrap);
          const dark = await loadDarkModePreference();
          if (dark !== null) {
            isDark.value = dark;
            applyDarkMode(dark);
          }
          await loadCustomTheme();
        } catch (e) {
          console.warn("[NoteMark] preload theme failed:", e);
        } finally {
          startEditor();
        }
      })();
    } else {
      void Promise.all([
        loadEditorFontScale(),
        loadEditorContentWidth(),
        loadCodeBlockLineWrap(),
      ])
        .then(([fontScale, contentWidth, codeBlockLineWrap]) => {
          editorFontScale.value = fontScale;
          pendingEditorFontScale = fontScale;
          editorContentWidth.value = contentWidth;
          editorCodeBlockLineWrap.value = codeBlockLineWrap;
          applyCodeBlockLineWrap(codeBlockLineWrap);
        })
        .finally(startEditor);
    }
  } catch (err) {
    console.error("[NoteMark] editor init failed:", err);
  }

  // 监听系统拖放（Rust 侧把「真实路径 + 落点坐标」转发成 file-drop 事件）。
  // 不走前端 HTML5 拖放：File 对象拿不到磁盘真实路径，拖入的 .md 无法打开。
  // 额外的 file-drag-over / file-drag-leave 用于画落点指示线：
  // dragDropEnabled=true 下前端收不到 HTML5 dragover，拖动过程中没有任何反馈，
  // 要靠原生 Over 的实时坐标来定位。
  if (isTauri) {
    import("@tauri-apps/api/event")
      .then(({ listen }) => {
        listen<{ paths: string[]; x: number; y: number }>("file-drag-over", (e) => {
          handleFileDragOver(e.payload);
        });
        listen<{ paths: string[]; x: number; y: number }>("file-drop", (e) => {
          hideDropFeedback();
          void handleFileDrop(e.payload);
        });
        listen("file-drag-leave", () => hideDropFeedback());
      })
      .catch((e) => console.warn("[NoteMark] listen file-drop failed:", e));
  }

  // 在 Tauri 环境下获取 webview 句柄：设置窗口标题 + 拦截关闭
  if (isTauri) {
    import("@tauri-apps/api/webviewWindow")
      .then(({ getCurrentWebviewWindow }) => {
        webview = getCurrentWebviewWindow();
        // 标题已由 Rust 默认设为 NoteMark（见 lib.rs），无需再用不可靠的 webview.setTitle
        // 关闭窗口前：导出未结束先等导出；有未保存修改时先询问是否保存，而不是直接关掉。
        // 注意：未调用 preventDefault 时，@tauri-apps/api 会自动调用 destroy() 关闭窗口；
        // 调用 preventDefault 后窗口保持打开，之后要由我们显式关闭：保存流程走完后
        // destroy()，导出期间则等导出结束再重新 close()。
        webview.onCloseRequested(async (event) => {
          // 导出还没结束：先拦下这次关闭，等导出结束再关（见 runningExports 的说明）。
          // 拦下后窗口保持打开、照常可用，只是这次不关。
          if (runningExports > 0) {
            event.preventDefault();
            closeAfterExports = true;
            return;
          }
          if (!needsSave.value) return; // 无未保存修改，不拦截，交由 Tauri 正常关闭
          event.preventDefault(); // 先拦截本次关闭
          try {
            const action = await askSaveConfirm("文档有未保存的修改，是否保存？");
            if (action === "cancel") return; // 取消关闭，留在当前窗口
            if (action === "save") {
              const saved = await handleSave();
              if (!saved) return; // 保存被取消/失败，留在当前窗口
            }
            if (action === "discard") {
              await clearRecoveryDraftState();
            }
            webview?.destroy(); // 保存成功或选择不保存：真正关闭窗口
          } catch (err) {
            console.error("[NoteMark] close confirm failed:", err);
            alert("关闭前确认失败，窗口已保持打开，请重试保存。");
          }
        });

        // 后端文件监听：外部程序改动当前文档时收到通知（见 onExternalFileChanged）
        import("@tauri-apps/api/event")
          .then(({ listen }) =>
            listen("doc-external-changed", () => {
              void onExternalFileChanged();
            })
          )
          .then((fn) => {
            unlistenExternal = fn;
          })
          .catch((e) =>
            console.warn("[NoteMark] listen doc-external-changed failed:", e)
          );
      })
      .catch((e) => console.error("[NoteMark] webview init failed:", e));
  } else {
    // 浏览器环境兜底：beforeunload 原生提示
    window.addEventListener("beforeunload", onBeforeUnload);
  }

  window.addEventListener("keydown", onKeydown);
  document.addEventListener("click", onDocumentClick);
  // 应用启动时恢复最近打开的文件列表（供工具栏「打开」下拉使用）
  loadRecentFiles()
    .then((list) => (recentFiles.value = list))
    .catch((e) => console.warn("[NoteMark] load recent files failed:", e));
  // 刷新固定主题目录下的已安装主题列表（供菜单展示）
  refreshThemeList().catch((e) =>
    console.warn("[NoteMark] refresh theme list failed:", e)
  );

  // 恢复侧边栏展开状态与上次浏览的工作目录（无记录则保持默认收拢、目录为空）
  loadSidebarOpen()
    .then((open) => {
      if (open !== null) sidebarOpen.value = open;
    })
    .catch((e) => console.warn("[NoteMark] load sidebar state failed:", e));
  loadWorkspaceNavigation()
    .then(async (state) => {
      workspaceRoot.value = state.root;
      workspaceLastDir.value = state.lastDir;

      if (state.view === "computer" && (await showWorkspaceComputer(false))) {
        return;
      }

      const candidates = [...new Set([state.lastDir, state.root])].filter(
        (dir): dir is string => !!dir
      );
      for (const dir of candidates) {
        if (await refreshWorkspace(dir)) {
          if (state.view !== "directory" || dir !== state.lastDir) {
            await Promise.all([
              saveWorkspaceLastDir(dir),
              saveWorkspaceView("directory"),
            ]);
          }
          return;
        }
      }

      // 根目录和最后目录都已失效：清掉全部导航记录。
      await clearWorkspaceNavigation();
      workspaceRoot.value = null;
      workspaceLastDir.value = null;
    })
    .catch((e) => console.warn("[NoteMark] load workspace navigation failed:", e));

  // 兜底：无论主题加载是否成功/卡住，最多 1.2s 后强制显示窗口，避免窗口永久隐藏
  setTimeout(revealWindow, 1200);
});


onBeforeUnmount(() => {
  void flushWorkspaceLastDirPersistence();
  void flushEditorFontScaleSave();
  sourceLineResizeObserver?.disconnect();
  sourceLineResizeObserver = null;
  editorWrap.value?.removeEventListener("wheel", onEditorFontWheel);
  clearFontWheelGesture();
  window.removeEventListener("pointerdown", markStartupInteraction, true);
  window.removeEventListener("keydown", markStartupInteraction, true);
  window.removeEventListener("contextmenu", markStartupInteraction, true);
  cancelRecoveryTimer();
  window.removeEventListener("keydown", onKeydown);
  document.removeEventListener("click", onDocumentClick);
  window.removeEventListener("beforeunload", onBeforeUnload);
  // 停止外部修改检测：取消事件监听 + 让后端停掉文件监听
  unlistenExternal?.();
  unlistenExternal = null;
  void stopWatching();
  // 清理大纲刷新节流定时器，避免卸载后仍触发回调
  if (headingTimer !== null) {
    clearTimeout(headingTimer);
    headingTimer = null;
  }
  editorInstance?.destroy();
  editorInstance = null;
});
</script>

<template>
  <!-- 满屏无干扰布局：模拟 Typora 沉浸式写作 -->
  <div class="notemark-app">
    <!-- 固定顶部极简工具栏（不随编辑区滚动） -->
    <AppToolbar
      :sidebar-open="sidebarOpen"
      :needs-save="needsSave"
      :display-name="displayName"
      :recent-files="recentFiles"
      :installed-themes="installedThemes"
      :active-theme-path="getActiveThemePath()"
      :is-dark="isDark"
      :is-tauri="isTauri"
      :source-mode="sourceMode"
      :recent-menu-open="recentMenuOpen"
      :save-menu-open="saveMenuOpen"
      :export-menu-open="exportMenuOpen"
      :theme-menu-open="themeMenuOpen"
      :font-scale="editorFontScale"
      :content-width="editorContentWidth"
      :code-block-line-wrap="editorCodeBlockLineWrap"
      @toggle-sidebar="toggleSidebar"
      @new-file="handleNew"
      @open-file="handleOpen"
      @toggle-recent-menu="toggleRecentMenu"
      @open-recent="openRecentFile"
      @clear-recent="clearRecent"
      @save="handleSave()"
      @toggle-save-menu="toggleSaveMenu"
      @save-as="runSaveAs"
      @toggle-export-menu="toggleExportMenu"
      @export="runExport"
      @toggle-theme-menu="toggleThemeMenu"
      @decrease-font-scale="decreaseEditorFontScale"
      @increase-font-scale="increaseEditorFontScale"
      @reset-font-scale="resetEditorFontScale"
      @set-content-width="setEditorContentWidth"
      @set-code-block-line-wrap="setEditorCodeBlockLineWrap"
      @toggle-dark-mode="toggleDarkMode"
      @use-default-theme="useDefaultTheme"
      @switch-theme="switchTheme"
      @import-theme="importTheme"
      @open-theme-folder="openThemeFolder"
      @toggle-source-mode="toggleSourceMode"
    />

    <!-- 查找 / 替换浮层（绝对定位在工具栏下方右侧，不占布局高度） -->
    <FindBar
      ref="findBarRef"
      :open="findOpen"
      :replace-mode="findReplaceMode"
      :query="findQuery"
      :replacement="findReplacement"
      :case-sensitive="findCaseSensitive"
      :whole-word="findWholeWord"
      :match-count="findCount"
      :match-index="findIndex"
      @update:query="onFindQuery"
      @update:replacement="findReplacement = $event"
      @toggle-case="toggleCaseSensitive"
      @toggle-word="toggleWholeWord"
      @prev="handleFindStep(-1)"
      @next="handleFindStep(1)"
      @replace="handleReplaceOne"
      @replace-all="handleReplaceAll"
      @close="closeFindBar"
    />

    <!-- 主体：侧边栏 + 编辑区（侧边栏收起时编辑区自动占满） -->
    <div class="mt-body">
      <Sidebar
        :open="sidebarOpen"
        :dir="workspaceDir"
        :dirs="workspaceDirs"
        :files="workspaceFiles"
        :computer-view="workspaceComputerView"
        :root-view-label="rootViewLabel"
        :current-path="currentPath"
        :headings="headings"
        :is-tauri="isTauri"
        @close="toggleSidebar"
        @pick-folder="handlePickFolder"
        @enter-dir="handleEnterDir"
        @go-parent="handleGoParent"
        @open-file="handleSidebarOpenFile"
        @goto-heading="handleGotoHeading"
        @file-action="handleFileAction"
        @dir-action="handleDirAction"
        @blank-action="handleBlankAction"
      />

      <!-- 编辑区：占据工具栏下方全部剩余高度 -->
      <main ref="editorWrap" class="mt-editor-wrap">
        <div
          ref="editorHost"
          class="mt-editor"
          :class="{ 'mt-editor--hidden': sourceMode }"
        ></div>
        <!-- 源码模式：用 textarea 查看/编辑 Markdown 原文。
             v-show 而非 v-if，保证 editorHost 不被销毁、milkdown 视图常驻。 -->
        <div v-show="sourceMode" class="mt-source-shell">
          <div
            class="mt-source-lines"
            aria-hidden="true"
            :style="{ '--mt-source-gutter-width': sourceGutterWidth }"
          >
            <div ref="sourceGutterInner" class="mt-source-lines__inner">
              <template
                v-for="(number, index) in sourceLineNumbers"
                :key="index"
              >
                <span
                  v-if="number && sourceLinePositions[index] !== undefined"
                  class="mt-source-line"
                  :style="{ top: `${sourceLinePositions[index]}px` }"
                >{{ number }}</span>
              </template>
            </div>
          </div>
          <div class="mt-source-editor-column">
            <textarea
              ref="sourceTextarea"
              class="mt-source"
              :value="sourceDraft"
              spellcheck="false"
              wrap="soft"
              @input="onSourceInput"
              @keydown="onSourceKeydown"
              @scroll="syncSourceGutterScroll"
              @contextmenu.prevent="openSourceContextMenu"
            ></textarea>
            <div
              ref="sourceLineMirror"
              class="mt-source-mirror"
              aria-hidden="true"
            >
              <div
                ref="sourceLineMirrorInner"
                class="mt-source-mirror__inner"
              >
                <span
                  v-for="(line, index) in sourceLogicalLines"
                  :key="index"
                  class="mt-source-mirror-line"
                >{{ line || EMPTY_SOURCE_LINE }}</span>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>

    <!-- 未保存修改确认对话框（保存 / 不保存 / 取消） -->
    <div v-if="confirmState" class="mt-modal-mask" @click.self="resolveConfirm('cancel')">
      <div class="mt-modal" role="dialog" aria-modal="true" aria-label="未保存的修改">
        <p class="mt-modal__message">{{ confirmState.message }}</p>
        <div class="mt-modal__actions">
          <button class="mt-btn mt-btn--danger" @click="resolveConfirm('discard')">不保存</button>
          <button class="mt-btn" @click="resolveConfirm('cancel')">取消</button>
          <button class="mt-btn mt-btn--primary" @click="resolveConfirm('save')">保存</button>
        </div>
      </div>
    </div>

    <!-- 通用确认对话框（删除文件等不可撤销操作） -->
    <div v-if="confirmDialog" class="mt-modal-mask" @click.self="resolveConfirmDialog(false)">
      <div class="mt-modal" role="dialog" aria-modal="true" :aria-label="confirmDialog.message">
        <p class="mt-modal__message">{{ confirmDialog.message }}</p>
        <div class="mt-modal__actions">
          <button class="mt-btn" @click="resolveConfirmDialog(false)">取消</button>
          <button
            class="mt-btn"
            :class="confirmDialog.danger ? 'mt-btn--danger-solid' : 'mt-btn--primary'"
            @click="resolveConfirmDialog(true)"
          >{{ confirmDialog.confirmText }}</button>
        </div>
      </div>
    </div>

    <!-- 输入对话框（重命名 / 新建文件） -->
    <div v-if="promptState" class="mt-modal-mask" @click.self="resolvePrompt(null)">
      <div class="mt-modal" role="dialog" aria-modal="true" :aria-label="promptState.title">
        <p class="mt-modal__message">{{ promptState.title }}</p>
        <input
          ref="promptInput"
          v-model="promptState.value"
          class="mt-input"
          type="text"
          spellcheck="false"
          @keydown.enter="resolvePrompt(promptState.value)"
          @keydown.esc.stop="resolvePrompt(null)"
        />
        <div class="mt-modal__actions">
          <button class="mt-btn" @click="resolvePrompt(null)">取消</button>
          <button class="mt-btn mt-btn--primary" @click="resolvePrompt(promptState.value)">
            {{ promptState.confirmText }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.notemark-app {
  position: fixed;
  inset: 0;
  margin: 0;
  padding: 0;
  border: none;
  outline: none;
  box-shadow: none;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background: var(--mt-bg, #ffffff);
}

/* 固定顶部工具栏：Typora 风格极简 */
.mt-toolbar {
  position: relative;
  flex: 0 0 auto;
  height: 40px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 14px;
  border-bottom: 1px solid var(--mt-border, #eaeaea);
  background: var(--mt-toolbar-bg, #fafafa);
  font-size: 13px;
  color: var(--mt-fg, #333);
  user-select: none;
}

.mt-toolbar__left,
.mt-toolbar__right {
  display: flex;
  align-items: center;
  gap: 8px;
  /* 按钮组不参与收缩、不换行：宁可让文件名省略，也不让按钮竖起来 */
  flex-shrink: 0;
  white-space: nowrap;
}

/* 文件名绝对居中于窗口：脱离 flex 流，不参与空间竞争。
   若采用「左右按内容定宽 + 中间占满剩余」，文件名只能在两侧按钮之间的空档里居中，
   而右侧按钮组（约 208px）远宽于左侧（约 28px），实测会偏左约 90px。
   --mt-side-safe 是单侧避让宽度，需覆盖「右半边所有占位」：
   右侧按钮组 230px（新建/保存/导出/源码/主题各 28 + 打开拆分 45
   + 5 处按钮间距 40 + 1 条分组分隔线 5px）
   + 工具栏右内边距 14px + 与按钮之间的呼吸间隙 8px ≈ 252px，
   向上取整 260px 留一点余量。
   按钮分组：文件操作（新建/打开/保存/导出）| 视图外观（源码/主题）。
   注意百分比基准是工具栏的 padding box（含左右 14px 内边距），不是内容区，
   漏算内边距会让长标题在窄窗口下压到按钮上。
   增减工具栏按钮时需同步调整该值。 */
.mt-toolbar__center {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  --mt-side-safe: 260px;
  max-width: calc(100% - 2 * var(--mt-side-safe));
  text-align: center;
  overflow: hidden;
}

.mt-file-name {
  color: var(--mt-muted, #888);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* 宽度由中间列（可收缩的 flex 项）决定，而不是固定的 40vw，
     否则长文件名会挤占按钮空间 */
  max-width: 100%;
  display: inline-block;
  vertical-align: middle;
}

/* 未保存修改的圆点标记 */
.mt-dirty-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--mt-dirty, #e74c3c);
  margin-right: 6px;
}

.mt-btn {
  background: transparent;
  border: 1px solid var(--mt-border, #e0e0e0);
  border-radius: 4px;
  padding: 3px 10px;
  font-size: 13px;
  color: var(--mt-fg, #333);
  cursor: pointer;
  line-height: 1.4;
  /* 按钮文字始终单行、按钮自身不被压缩 */
  white-space: nowrap;
  flex-shrink: 0;
}

.mt-btn:hover {
  background: var(--mt-hover, #f0f0f0);
}

.mt-btn:active {
  background: var(--mt-active, #e6e6e6);
}

/* 图标按钮（工具栏全部按钮）：图标居中、固定宽高，含义由 title 悬停提示给出 */
.mt-btn--icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 24px;
  padding: 0;
}

/* 常驻开关的统一激活态（侧边栏展开 / 源码模式开启）：浅灰底 + 常规图标色。
   不用主题色实底：这两个都是「随时可切回」的常驻开关，长时间停留在这种状态，
   实底主色会在极简工具栏里过于抢眼；且两者性质相同，激活反馈必须一致。
   （主色实底留给对话框里的「确定 / 保存」这类一次性的主要动作。） */
.mt-btn--icon-on {
  background: var(--mt-active, #e6e6e6);
  border-color: var(--mt-border, #e0e0e0);
  color: var(--mt-fg, #333);
}

/* 与 .mt-btn:hover 同特异性，靠定义顺序取胜：展开态悬停时略变浅 */
.mt-btn--icon-on:hover {
  background: var(--mt-hover, #f0f0f0);
  border-color: var(--mt-border, #e0e0e0);
  color: var(--mt-fg, #333);
}

/* 「打开」拆分按钮：左半是主操作（弹文件对话框），右半是最近打开列表。
   两个按钮各自可点，用 -1px 负边距共用中间那条边框，避免中间出现双线。 */
.mt-split {
  position: relative;
  display: inline-flex;
  flex-shrink: 0;
}

.mt-split__main {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.mt-split__arrow {
  width: 18px;
  margin-left: -1px;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}

/* 工具栏分组分隔线：隔开「文件操作 / 视图 / 输出」三组。
   左右各 2px 边距与 flex gap 叠加后，组间约 21px、组内 8px，分组关系一眼可辨。 */
.mt-toolbar__sep {
  width: 1px;
  height: 16px;
  margin: 0 2px;
  background: var(--mt-border, #e0e0e0);
  flex-shrink: 0;
}

/* 最近打开菜单：比主题菜单更宽，给完整路径留出空间 */
.mt-theme-menu--recent {
  min-width: 220px;
  max-width: 320px;
}

/* 列表项两行：文件名 + 所在目录，过长各自省略 */
.mt-recent__item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  max-width: 100%;
}

.mt-recent__name,
.mt-recent__dir {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mt-recent__dir {
  font-size: 11px;
  color: var(--mt-muted, #888);
}

/* 次要动作（清空列表）：弱化存在感，不与文件项抢视线 */
.mt-theme-menu__item--muted {
  color: var(--mt-muted, #888);
}

.mt-btn--primary {
  background: var(--mt-accent, #2563eb);
  border-color: var(--mt-accent, #2563eb);
  color: #fff;
}

.mt-btn--primary:hover {
  background: var(--mt-accent-hover, #1d4ed8);
  border-color: var(--mt-accent-hover, #1d4ed8);
}

.mt-btn--danger {
  color: var(--mt-danger, #d33);
}

/* 主题下拉菜单 */
.mt-theme-wrap {
  position: relative;
}

.mt-theme-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 100;
  min-width: 180px;
  max-width: 260px;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  background: var(--mt-bg, #ffffff);
  border: 1px solid var(--mt-border, #e0e0e0);
  border-radius: 6px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
}

.mt-theme-menu__status {
  padding: 6px 10px;
  font-size: 12px;
  line-height: 1.4;
  color: var(--mt-muted, #888);
  border-bottom: 1px solid var(--mt-border, #e0e0e0);
  margin-bottom: 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 220px;
}

.mt-theme-menu__item {
  text-align: left;
  background: transparent;
  border: none;
  border-radius: 4px;
  padding: 6px 10px;
  font-size: 13px;
  line-height: 1.4;
  color: var(--mt-fg, #333);
  cursor: pointer;
  white-space: nowrap;
}

.mt-theme-menu__item:hover {
  background: var(--mt-hover, #f0f0f0);
}

/* 当前生效主题高亮 */
.mt-theme-menu__item--active {
  color: var(--mt-accent, #2563eb);
  font-weight: 600;
}

.mt-theme-menu__item--active::before {
  content: "✓ ";
}

/* 菜单分组分隔线 */
.mt-theme-menu__sep {
  height: 1px;
  margin: 4px 8px;
  background: var(--mt-border, #e0e0e0);
}

/* 无已安装主题时的提示 */
.mt-theme-menu__empty {
  padding: 6px 10px;
  font-size: 12px;
  color: var(--mt-muted, #888);
}

/* 未保存修改确认对话框 */
.mt-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 1000;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
}

.mt-modal {
  min-width: 300px;
  max-width: 420px;
  background: var(--mt-bg, #ffffff);
  border-radius: 8px;
  padding: 18px 20px;
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.18);
}

.mt-modal__message {
  margin: 0 0 16px;
  font-size: 14px;
  line-height: 1.6;
  color: var(--mt-fg, #333);
  white-space: pre-wrap;
}

.mt-modal__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

/* 危险操作的实底按钮（删除确认），与 mt-btn--danger（仅文字变红）区分 */
.mt-btn--danger-solid {
  background: var(--mt-danger, #d33);
  border-color: var(--mt-danger, #d33);
  color: #fff;
}

.mt-btn--danger-solid:hover {
  background: var(--mt-danger-hover, #b52a2a);
  border-color: var(--mt-danger-hover, #b52a2a);
}

/* 输入对话框的输入框（重命名 / 新建文件） */
.mt-input {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 10px;
  margin-bottom: 16px;
  font-family: inherit;
  font-size: 13px;
  color: var(--mt-fg, #333);
  background: var(--mt-bg, #ffffff);
  border: 1px solid var(--mt-border, #e0e0e0);
  border-radius: 4px;
  outline: none;
}

.mt-input:focus {
  border-color: var(--mt-accent, #2563eb);
}

/* 主体区：侧边栏 + 编辑区横向排列，占据工具栏下方全部剩余高度 */
.mt-body {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

/* 编辑区容器：占据剩余高度并允许内部滚动 */
.mt-editor-wrap {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

/* editorHost：实际可滚动区域，撑满可用高度。
   Milkdown 会在此容器内新建唯一的 .milkdown 根节点，
   主题样式由 theme/index.css 在该 .milkdown 上生效。 */
.mt-editor {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 100%;
  overflow: hidden;
  border: none;
  outline: none;
  box-shadow: none;
}

/* 源码模式下隐藏编辑器（display:none 而非销毁 DOM，保证 milkdown 视图常驻） */
.mt-editor--hidden {
  display: none;
}

.mt-source-shell {
  --mt-source-padding-block: 1.5rem;
  --mt-source-padding-inline: 2rem;
  --mt-source-gutter-width: 4.25em;
  --mt-source-gutter-padding-start: 0.5em;
  --mt-source-gutter-padding-end: 1.45em;
  --mt-source-gutter-text-gap: 0.4em;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  width: 100%;
  height: 100%;
  font-family: var(
    --mt-font-mono,
    "SFMono-Regular",
    "JetBrains Mono",
    Consolas,
    "Liberation Mono",
    Menlo,
    Courier,
    monospace
  );
  font-size: var(--mt-source-font-size, 14px);
  line-height: 1.7;
  tab-size: var(--mt-tab-size);
}

.mt-source-lines {
  width: var(--mt-source-gutter-width);
  min-width: var(--mt-source-gutter-width);
  box-sizing: border-box;
  overflow: hidden;
  padding: 0 var(--mt-source-gutter-padding-end) 0
    var(--mt-source-gutter-padding-start);
  color: var(--mt-muted, #888);
  opacity: 0.65;
  text-align: right;
  user-select: none;
}

.mt-source-lines__inner {
  position: relative;
  top: var(--mt-source-padding-block);
  will-change: transform;
}

.mt-source-line {
  position: absolute;
  right: 0;
  font-size: 0.85em;
  line-height: 2;
}

.mt-source-editor-column {
  position: relative;
  min-width: 0;
  height: 100%;
  overflow: hidden;
}

/* 隐藏镜像与 textarea 使用相同排版，用于得到软换行后的逻辑行位置。 */
.mt-source-mirror {
  position: absolute;
  visibility: hidden;
  pointer-events: none;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.mt-source-mirror__inner {
  will-change: transform;
}

.mt-source-mirror-line {
  display: block;
  min-height: 1.7em;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}

/* 源码模式 textarea：等宽字体、跟随主题深浅色、保留软换行 */
.mt-source {
  width: 100%;
  height: 100%;
  display: block;
  box-sizing: border-box;
  padding: var(--mt-source-padding-block) var(--mt-source-padding-inline)
    var(--mt-source-padding-block) var(--mt-source-gutter-text-gap);
  border: none;
  outline: none;
  resize: none;
  background: var(--mt-bg, #ffffff);
  color: var(--mt-fg, #333);
  font: inherit;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}

</style>
