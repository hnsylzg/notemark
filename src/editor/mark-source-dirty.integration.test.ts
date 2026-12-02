import { editorViewCtx } from "@milkdown/kit/core";
import type { EditorView } from "@milkdown/kit/prose/view";
import { describe, expect, it } from "vitest";
import { createEditor, getMarkdown, setMarkdown } from "./index";
import {
  closeActiveMarkSource,
  markSourceKey,
  startMarkSourceRange,
} from "./mark-source";

class StubObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): [] {
    return [];
  }
}
const globals = globalThis as unknown as Record<string, unknown>;
if (!globals.IntersectionObserver) globals.IntersectionObserver = StubObserver;
if (!globals.ResizeObserver) globals.ResizeObserver = StubObserver;

/** 等过 changeTracker 的 200ms 防抖 */
function afterDebounce(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 280));
}

/** 走与真实快捷键相同的路径：Ctrl+Z 交给无滚动撤销插件处理 */
function pressUndo(view: EditorView): void {
  view.dom.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "z",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
  );
}

interface Change {
  markdown: string;
  markSourceActive: boolean;
}

interface Harness {
  editor: ReturnType<typeof createEditor>;
  view: EditorView;
  baseline: string;
  changes: Change[];
  strongFrom: number;
}

/** 建编辑器、载入内容并定位粗体，记录所有 onChange 回调 */
async function setup(markdown: string): Promise<Harness> {
  const root = document.createElement("div");
  root.className = "milkdown";
  document.body.appendChild(root);
  const changes: Change[] = [];
  const editor = createEditor(root, "", (text, markSourceActive) => {
    changes.push({ markdown: text, markSourceActive });
  });
  await editor.create();
  setMarkdown(editor, markdown);
  const view = editor.action((ctx) => ctx.get(editorViewCtx)) as EditorView;
  const baseline = getMarkdown(editor);

  let strongFrom = -1;
  view.state.doc.descendants((node, pos) => {
    if (node.isText && node.marks.some((m) => m.type.name === "strong")) {
      strongFrom = pos;
      return false;
    }
    return true;
  });
  expect(strongFrom).toBeGreaterThan(0);
  changes.length = 0;
  return { editor, view, baseline, changes, strongFrom };
}

/** 进入「粗体」源码会话，返回会话在文档里的起点 */
function openSession(h: Harness, offset = 0): number {
  expect(
    startMarkSourceRange(
      h.view,
      "strong",
      h.strongFrom + offset,
      h.strongFrom + offset + 2
    )
  ).toBe(true);
  const session = markSourceKey.getState(h.view.state);
  expect(session).not.toBeNull();
  return session!.from;
}

async function teardown(h: Harness): Promise<void> {
  await h.editor.destroy();
  h.view.dom.closest(".milkdown")?.remove();
}

describe("mark source session and the dirty callback", () => {
  it("reports the effective document while the session is open", async () => {
    const h = await setup("正文 **粗体** 文字\n\n## 标题");
    try {
      const sessionFrom = openSession(h);
      // 会话内输入一个字：上报的 Markdown 已剥离临时分隔符，
      // 可直接与保存基线比较（会话开着也应立即得到 dirty=true）
      h.view.dispatch(h.view.state.tr.insertText("新", sessionFrom + 2));
      await afterDebounce();

      const active = h.changes.filter((c) => c.markSourceActive);
      expect(active.length).toBeGreaterThan(0);
      expect(active.at(-1)!.markdown).toContain("新");
      expect(active.at(-1)!.markdown).not.toBe(h.baseline);
      // 任何上报里都不应出现分隔符叠出来的 `****`
      expect(h.changes.every((c) => !c.markdown.includes("****"))).toBe(true);

      closeActiveMarkSource(h.view);
      await afterDebounce();
      const finalMarkdown = getMarkdown(h.editor);
      const lastPlain = [...h.changes].reverse().find((c) => !c.markSourceActive);
      expect(lastPlain).toBeDefined();
      expect(lastPlain!.markdown).toBe(finalMarkdown);
      expect(finalMarkdown).not.toBe(h.baseline);
    } finally {
      await teardown(h);
    }
  });

  it("clears the dirty state immediately when the edit is undone in-session", async () => {
    const h = await setup("正文 **粗体** 文字");
    try {
      const sessionFrom = openSession(h);
      h.view.dispatch(h.view.state.tr.insertText("新", sessionFrom + 2));
      await afterDebounce();
      expect(h.changes.at(-1)!.markdown).not.toBe(h.baseline);

      // 会话还开着时撤销：有效文档回到基线，下次上报应重新等于基线
      pressUndo(h.view);
      await afterDebounce();
      expect(h.changes.at(-1)!.markSourceActive).toBe(true);
      expect(h.changes.at(-1)!.markdown).toBe(h.baseline);

      closeActiveMarkSource(h.view);
      await afterDebounce();
      expect(getMarkdown(h.editor)).toBe(h.baseline);
    } finally {
      await teardown(h);
    }
  });

  it("reports the unchanged document when a session closes without edits", async () => {
    const h = await setup("正文 **粗体** 文字");
    try {
      openSession(h);
      closeActiveMarkSource(h.view);
      await afterDebounce();

      // 只是打开又关闭、没动内容：任何上报都与基线一致
      expect(h.changes.every((c) => c.markdown === h.baseline)).toBe(true);
      const lastPlain = [...h.changes].reverse().find((c) => !c.markSourceActive);
      expect(lastPlain).toBeDefined();
      expect(lastPlain!.markdown).toBe(h.baseline);
    } finally {
      await teardown(h);
    }
  });

  it("keeps reporting an edit made right before a session opens", async () => {
    const h = await setup("正文 **粗体** 文字");
    try {
      // 真实编辑（计时器已启动），200ms 内立刻进入会话：会话开启事务
      // 同样带 addToHistory:false，修复前会清掉这次待发回调。
      h.view.dispatch(h.view.state.tr.insertText("前", 1));
      openSession(h, 1);
      await afterDebounce();
      closeActiveMarkSource(h.view);
      await afterDebounce();

      const finalMarkdown = getMarkdown(h.editor);
      const lastPlain = [...h.changes].reverse().find((c) => !c.markSourceActive);
      expect(lastPlain).toBeDefined();
      expect(lastPlain!.markdown).toBe(finalMarkdown);
      expect(finalMarkdown).toContain("前");
    } finally {
      await teardown(h);
    }
  });
});
