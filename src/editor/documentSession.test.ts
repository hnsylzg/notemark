import type { Editor } from "@milkdown/kit/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMarkdown, setMarkdown } from "./index";
import { setImageBaseDir } from "./image-view";
import {
  createDocumentSession,
  type DocumentSession,
  type DocumentSessionState,
  type SaveAction,
} from "./documentSession";
import type { OpenedFile, SaveResult } from "./fileOps";
import type { RecoveryDraft } from "./recovery";

vi.mock("./index", () => ({
  setMarkdown: vi.fn(),
  getMarkdown: vi.fn(),
  focusEditorStart: vi.fn(),
}));

vi.mock("./image-view", () => ({
  setImageBaseDir: vi.fn(),
}));

const DOC = "E:\\notes\\a.md";
const OTHER = "E:\\notes\\b.md";

interface FakeFile {
  content: string;
  mtime: number;
}

interface Harness {
  session: DocumentSession;
  state: DocumentSessionState;
  /** 依赖被调用的记录，形如 "watch:E:\notes\a.md" */
  calls: string[];
  drafts: RecoveryDraft[];
  files: Map<string, FakeFile>;
  /** 对话框 / 文件选择 / 另存为的预设结果 */
  answers: {
    saveConfirm: SaveAction;
    confirm: boolean;
    openFile: OpenedFile | null;
    saveResult: SaveResult | null;
    recoveryDraft: RecoveryDraft | null;
  };
  flags: { editorReady: boolean };
  /** text.serialized 是编辑器序列化出来的内容，text.content 是当前要保存的内容 */
  text: { serialized: string; content: string };
  external: { handler: (() => void) | null; unsubscribed: boolean };
  /** 取一个比之前都大的 mtime，模拟一次新的写盘 */
  tick(): number;
}

/** 创建一份文档会话，所有外部能力都是假的 */
function createHarness(): Harness {
  const state: DocumentSessionState = {
    path: { value: null },
    name: { value: "untitled" },
    savedContent: { value: "" },
    isDirty: { value: false },
    rawContent: { value: "" },
    visualEdited: { value: false },
    fileMissing: { value: false },
  };
  const calls: string[] = [];
  const drafts: RecoveryDraft[] = [];
  const files = new Map<string, FakeFile>();
  const answers: Harness["answers"] = {
    saveConfirm: "cancel",
    confirm: false,
    openFile: null,
    saveResult: null,
    recoveryDraft: null,
  };
  const flags = { editorReady: true };
  const text = { serialized: "", content: "" };
  const external: Harness["external"] = { handler: null, unsubscribed: false };
  let clock = 1_000_000;
  const tick = (): number => {
    clock += 1;
    return clock;
  };

  vi.mocked(getMarkdown).mockImplementation(() => text.serialized);

  const session = createDocumentSession(state, {
    isTauri: true,
    getEditor: () => (flags.editorReady ? ({} as Editor) : null),
    getContent: () => text.content,
    normalize: (markdown) => `normalized:${markdown}`,
    syncSourceDraft: () => {
      calls.push("syncSourceDraft");
    },
    refreshHeadings: () => {
      calls.push("refreshHeadings");
    },
    updateTitle: (name) => {
      calls.push(`title:${name}`);
      state.name.value = name;
    },
    nextTick: async () => {
      calls.push("nextTick");
    },
    syncWorkspaceToFile: async (path) => {
      calls.push(`workspace:${path}`);
    },
    newFile: () => ({ path: null, name: "untitled" }),
    askSaveConfirm: async (message) => {
      calls.push(`askSaveConfirm:${message}`);
      return answers.saveConfirm;
    },
    askConfirm: async (message) => {
      calls.push(`askConfirm:${message}`);
      return answers.confirm;
    },
    alert: (message) => {
      calls.push(`alert:${message}`);
    },
    grantPathAccess: async (path) => {
      calls.push(`grant:${path}`);
    },
    readMarkdownFile: async (path) => files.get(path)?.content ?? "",
    pathExists: async (path) => files.has(path),
    getFileMtime: async (path) => files.get(path)?.mtime ?? null,
    openFile: async () => answers.openFile,
    saveFile: async (content, path, opts) => {
      calls.push(`saveFile:${path}:${opts.forceDialog}`);
      // 用户确认保存时，内容真的落到假磁盘上，mtime 随之前进
      if (answers.saveResult) {
        files.set(answers.saveResult.path, { content, mtime: tick() });
      }
      return answers.saveResult;
    },
    pushRecentFile: async (path) => {
      calls.push(`recent:${path}`);
    },
    removeRecentFile: async (path) => {
      calls.push(`unrecent:${path}`);
    },
    watchDoc: async (path) => {
      calls.push(`watch:${path}`);
    },
    unwatchDoc: async () => {
      calls.push("unwatch");
    },
    registerOpenDoc: async (path) => {
      calls.push(`register:${path}`);
    },
    unregisterOpenDoc: async () => {
      calls.push("unregister");
    },
    subscribeExternalChange: async (handler) => {
      external.handler = handler;
      return () => {
        external.unsubscribed = true;
      };
    },
    getRecoveryScope: () => "main",
    loadRecoveryDraft: async () => answers.recoveryDraft,
    saveRecoveryDraft: async (draft) => {
      drafts.push(draft);
    },
    clearRecoveryDraft: async () => {
      calls.push("clearRecoveryDraft");
    },
  });

  return {
    session,
    state,
    calls,
    drafts,
    files,
    answers,
    flags,
    text,
    external,
    tick,
  };
}

/** 打开一份没有未保存修改的文档 */
async function openCleanDocument(): Promise<Harness> {
  const h = createHarness();
  h.files.set(DOC, { content: "v1", mtime: h.tick() });
  await h.session.load(DOC, "a.md", "v1");
  return h;
}

const saveConfirmPrompts = (h: Harness): number =>
  h.calls.filter((call) => call.startsWith("askSaveConfirm:")).length;
const confirmPrompts = (h: Harness): number =>
  h.calls.filter((call) => call.startsWith("askConfirm:")).length;

describe("document session", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads a file as the current document and resets the unsaved baseline", async () => {
    const h = createHarness();
    h.state.isDirty.value = true;
    h.files.set(DOC, { content: "# Title\r\n\r\nbody", mtime: h.tick() });
    h.text.serialized = "# Title\n\nbody";

    await h.session.load(DOC, "a.md", h.files.get(DOC)?.content ?? "");

    expect(h.state.path.value).toBe(DOC);
    expect(h.state.name.value).toBe("a.md");
    // 源码模式的基线保留磁盘原文；脏检查基准用编辑器序列化的结果
    expect(h.state.rawContent.value).toBe("# Title\r\n\r\nbody");
    expect(h.state.savedContent.value).toBe(h.text.serialized);
    expect(h.state.isDirty.value).toBe(false);
    expect(setImageBaseDir).toHaveBeenCalledWith(DOC);
    expect(h.calls).toContain("register:" + DOC);
    expect(h.calls).toContain("watch:" + DOC);
    expect(h.calls).toContain("recent:" + DOC);
    expect(h.calls).toContain("workspace:" + DOC);
    expect(h.calls).toContain("clearRecoveryDraft");
  });

  it("keeps the backend registry in step with the document the window shows", async () => {
    const h = createHarness();
    h.files.set(DOC, { content: "a", mtime: h.tick() });
    h.text.content = "saved copy";
    h.answers.saveResult = { path: OTHER, name: "b.md" };

    await h.session.load(DOC, "a.md", "a");
    expect(h.calls).toContain("register:" + DOC);

    await h.session.save();
    expect(h.calls).toContain("register:" + OTHER);

    await h.session.newDocument();
    expect(h.calls).toContain("unregister");
  });

  it("saves, then treats the saved text as the new baseline", async () => {
    const h = await openCleanDocument();
    h.state.isDirty.value = true;
    h.text.content = "edited";

    h.answers.saveResult = { path: DOC, name: "a.md" };
    await expect(h.session.save()).resolves.toBe(true);

    expect(h.calls).toContain(`saveFile:${DOC}:false`);
    expect(h.state.savedContent.value).toBe("normalized:edited");
    expect(h.state.rawContent.value).toBe("edited");
    expect(h.state.isDirty.value).toBe(false);
    expect(h.calls).toContain("clearRecoveryDraft");
    expect(h.calls).toContain("watch:" + DOC);
  });

  it("asks before overwriting changes made elsewhere", async () => {
    const h = await openCleanDocument();
    h.text.content = "mine";
    h.files.get(DOC)!.mtime = h.tick(); // 别人在此期间保存过
    h.answers.confirm = false;

    await expect(h.session.save()).resolves.toBe(false);
    expect(confirmPrompts(h)).toBe(1);
    expect(h.calls).not.toContain(`saveFile:${DOC}:false`);

    // 冲突对话框里已经确认过要保存：强制保存不再二次询问
    h.answers.confirm = true;
    h.answers.saveResult = { path: DOC, name: "a.md" };
    await expect(h.session.save({ force: true })).resolves.toBe(true);
    expect(confirmPrompts(h)).toBe(1);

    // 另存为由用户在对话框里选定目标，同样不做这项检查
    h.files.get(DOC)!.mtime = h.tick();
    await expect(h.session.saveAs()).resolves.toBe(true);
    expect(confirmPrompts(h)).toBe(1);
  });

  it("asks where to save when the file is gone or the user chose save as", async () => {
    const h = await openCleanDocument();
    h.state.fileMissing.value = true;

    await expect(h.session.save()).resolves.toBe(false);
    expect(h.calls).toContain(`saveFile:${DOC}:true`);

    h.state.fileMissing.value = false;
    await h.session.saveAs();
    expect(h.calls).toContain(`saveFile:${DOC}:true`);
  });

  it("leaves the document untouched when the save dialog is cancelled", async () => {
    const h = await openCleanDocument();
    h.state.isDirty.value = true;
    h.state.fileMissing.value = true;

    // 打开文件时已经清过一次草稿；断言取消保存不再额外清理
    const before = h.calls.length;
    await expect(h.session.save()).resolves.toBe(false);

    expect(h.state.isDirty.value).toBe(true);
    expect(h.state.fileMissing.value).toBe(true);
    expect(h.calls.slice(before)).not.toContain("clearRecoveryDraft");
  });

  it("lets a clean document continue without asking", async () => {
    const h = createHarness();

    await expect(h.session.confirmDiscardIfDirty()).resolves.toBe(true);
    expect(saveConfirmPrompts(h)).toBe(0);
  });

  it("follows the choice made in the unsaved-changes prompt", async () => {
    const h = createHarness();
    h.state.isDirty.value = true;

    h.answers.saveConfirm = "cancel";
    await expect(h.session.confirmDiscardIfDirty()).resolves.toBe(false);

    h.answers.saveConfirm = "discard";
    await expect(h.session.confirmDiscardIfDirty()).resolves.toBe(true);
    expect(h.state.isDirty.value).toBe(true);

    h.answers.saveConfirm = "save";
    await expect(h.session.confirmDiscardIfDirty()).resolves.toBe(false); // 保存被取消
    h.answers.saveResult = { path: DOC, name: "a.md" };
    await expect(h.session.confirmDiscardIfDirty()).resolves.toBe(true);
    expect(h.state.isDirty.value).toBe(false);
    expect(h.calls).toContain(`saveFile:null:false`);
  });

  it("still asks about a deleted file whose content only exists in memory", async () => {
    const h = createHarness();
    h.state.fileMissing.value = true;

    expect(h.session.needsSave()).toBe(true);
    await expect(h.session.confirmDiscardIfDirty()).resolves.toBe(false);
    expect(saveConfirmPrompts(h)).toBe(1);
  });

  it("starts a new document only after the unsaved-changes prompt", async () => {
    const h = await openCleanDocument();
    h.state.isDirty.value = true;
    h.answers.saveConfirm = "cancel";

    await h.session.newDocument();
    expect(h.state.path.value).toBe(DOC);

    h.answers.saveConfirm = "discard";
    await h.session.newDocument();
    expect(setMarkdown).toHaveBeenLastCalledWith(expect.anything(), "");
    expect(h.state.path.value).toBeNull();
    expect(h.state.name.value).toBe("untitled");
    expect(h.state.savedContent.value).toBe(h.text.serialized);
    expect(h.state.isDirty.value).toBe(false);
    expect(h.calls).toContain("unregister");
    expect(h.calls).toContain("clearRecoveryDraft");
  });

  it("loads whatever the open dialog returns, and nothing when it is cancelled", async () => {
    const h = createHarness();

    await h.session.open();
    expect(setMarkdown).not.toHaveBeenCalled();

    h.files.set(DOC, { content: "# From dialog", mtime: h.tick() });
    h.answers.openFile = { path: DOC, name: "a.md", content: "# From dialog" };
    await h.session.open();
    expect(vi.mocked(setMarkdown).mock.lastCall?.[1]).toBe("# From dialog");
    expect(h.state.path.value).toBe(DOC);
  });

  it("drops a recent file that no longer exists", async () => {
    const h = createHarness();

    await h.session.openRecent(DOC);

    expect(h.calls).toContain("alert:该文件已不存在或已被移动，已从最近打开列表中移除。");
    expect(h.calls).toContain("unrecent:" + DOC);
    expect(setMarkdown).not.toHaveBeenCalled();
  });

  it("reloads silently when the file changed on disk and nothing is unsaved", async () => {
    const h = await openCleanDocument();
    await vi.advanceTimersByTimeAsync(5000); // 让自己打开文件后的静默期过去
    h.files.set(DOC, { content: "v2", mtime: h.tick() });

    await h.session.handleExternalChange();

    expect(setMarkdown).toHaveBeenLastCalledWith(
      expect.anything(),
      "v2",
      { keepCaret: true }
    );
    expect(saveConfirmPrompts(h)).toBe(0);
  });

  it("ignores notifications caused by its own save", async () => {
    const h = await openCleanDocument();
    await vi.advanceTimersByTimeAsync(5000);
    h.text.content = "mine";
    h.answers.saveResult = { path: DOC, name: "a.md" };
    await h.session.save();

    // 静默期内的通知一律忽略，哪怕磁盘上又有了新内容
    h.files.set(DOC, { content: "v3", mtime: h.tick() });
    await h.session.handleExternalChange();
    expect(setMarkdown).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3001);
    await h.session.handleExternalChange();
    expect(setMarkdown).toHaveBeenLastCalledWith(
      expect.anything(),
      "v3",
      { keepCaret: true }
    );
  });

  it("marks the file as missing when it was deleted elsewhere", async () => {
    const h = await openCleanDocument();
    await vi.advanceTimersByTimeAsync(5000);

    h.files.delete(DOC);
    await h.session.handleExternalChange();

    expect(h.state.fileMissing.value).toBe(true);
    expect(h.session.needsSave()).toBe(true);
  });

  it("ignores notifications for an untitled document", async () => {
    const h = createHarness();

    await h.session.handleExternalChange();

    expect(setMarkdown).not.toHaveBeenCalled();
  });

  it("leaves a conflict with unsaved edits to the user", async () => {
    const h = await openCleanDocument();
    await vi.advanceTimersByTimeAsync(5000);
    h.text.content = "mine";
    h.session.setDirty(true);
    const file = h.files.get(DOC)!;
    file.content = "theirs";
    file.mtime = h.tick();

    // 取消：什么都不动
    h.answers.saveConfirm = "cancel";
    await h.session.handleExternalChange();
    expect(setMarkdown).toHaveBeenCalledTimes(1);
    // 同一个改动不会反复弹窗
    await h.session.handleExternalChange();
    expect(saveConfirmPrompts(h)).toBe(1);

    // 不保存：放弃自己的修改，重新加载
    h.answers.saveConfirm = "discard";
    file.mtime = h.tick();
    await h.session.handleExternalChange();
    expect(setMarkdown).toHaveBeenLastCalledWith(
      expect.anything(),
      "theirs",
      { keepCaret: true }
    );

    // 保存：以强制模式保存，不再二次确认
    await vi.advanceTimersByTimeAsync(3000);
    h.session.setDirty(true);
    file.mtime = h.tick();
    h.answers.saveConfirm = "save";
    h.answers.saveResult = { path: DOC, name: "a.md" };
    await h.session.handleExternalChange();
    expect(h.calls).toContain(`saveFile:${DOC}:false`);
    expect(confirmPrompts(h)).toBe(0);

    h.session.dispose();
  });

  it("writes a recovery draft once editing pauses, and clears it when saved", async () => {
    const h = createHarness();
    h.state.path.value = DOC;
    h.state.name.value = "a.md";
    h.text.content = "work in progress";

    h.session.setDirty(true);
    await vi.advanceTimersByTimeAsync(799);
    expect(h.drafts).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(h.drafts).toEqual([
      {
        path: DOC,
        name: "a.md",
        content: "work in progress",
        savedAt: expect.any(Number),
      },
    ]);

    h.session.setDirty(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.calls).toContain("clearRecoveryDraft");
  });

  it("writes no recovery draft once the document is clean again", async () => {
    const h = createHarness();
    h.text.content = "typing";

    h.session.setDirty(true);
    h.session.setDirty(false);
    await vi.advanceTimersByTimeAsync(1000);

    expect(h.drafts).toHaveLength(0);
    // 没写过草稿，也就不需要清理
    expect(h.calls).not.toContain("clearRecoveryDraft");
  });

  it("restores a recovery draft as unsaved edits on top of the file on disk", async () => {
    const h = createHarness();
    h.files.set(DOC, { content: "on disk", mtime: h.tick() });
    h.answers.confirm = true;
    h.answers.recoveryDraft = {
      path: DOC,
      name: "a.md",
      content: "unsaved edits",
      savedAt: 123,
    };

    await h.session.restoreRecoveryDraft();

    expect(setMarkdown).toHaveBeenCalledWith(expect.anything(), "unsaved edits");
    expect(h.state.path.value).toBe(DOC);
    expect(h.state.rawContent.value).toBe("unsaved edits");
    // 基准仍是磁盘上的版本，所以恢复的内容算作未保存修改
    expect(h.state.savedContent.value).toBe("normalized:on disk");
    expect(h.state.isDirty.value).toBe(true);
    expect(h.calls).toContain("register:" + DOC);
    expect(h.calls).toContain("watch:" + DOC);

    h.session.dispose();
  });

  it("clears the recovery draft when the user declines restoring it", async () => {
    const h = createHarness();
    h.answers.recoveryDraft = {
      path: DOC,
      name: "a.md",
      content: "unsaved edits",
      savedAt: 123,
    };

    await h.session.restoreRecoveryDraft();

    expect(setMarkdown).not.toHaveBeenCalled();
    expect(h.state.path.value).toBeNull();
    expect(h.calls).toContain("clearRecoveryDraft");
  });

  it("follows rename and delete of the current file in the sidebar", () => {
    const h = createHarness();
    const renamed = "E:\\notes\\renamed.md";

    h.session.onRenamed(renamed, "renamed.md");
    expect(h.state.path.value).toBe(renamed);
    expect(h.state.name.value).toBe("renamed.md");
    expect(setImageBaseDir).toHaveBeenCalledWith(renamed);
    expect(h.calls).toContain("register:" + renamed);

    h.session.forgetFile("untitled");
    expect(h.state.path.value).toBeNull();
    expect(h.state.isDirty.value).toBe(true);
    expect(h.calls).toContain("unregister");
  });

  it("stops watching and drops pending drafts when disposed", async () => {
    const h = await openCleanDocument();
    await h.session.watchExternalChanges();
    h.text.content = "unfinished";
    h.session.setDirty(true);

    h.session.dispose();
    await vi.advanceTimersByTimeAsync(1000);

    expect(h.drafts).toHaveLength(0);
    expect(h.external.unsubscribed).toBe(true);
    expect(h.calls).toContain("unwatch");
  });

  it("does nothing while the editor is unavailable", async () => {
    const h = createHarness();
    h.flags.editorReady = false;
    h.files.set(DOC, { content: "a", mtime: h.tick() });

    await h.session.load(DOC, "a.md", "a");
    await h.session.openPath(DOC);
    await h.session.openRecent(DOC);
    await h.session.newDocument();
    await h.session.restoreRecoveryDraft();
    await expect(h.session.save()).resolves.toBe(false);

    expect(setMarkdown).not.toHaveBeenCalled();
    expect(h.state.path.value).toBeNull();
  });
});
