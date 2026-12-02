import { editorViewCtx } from "@milkdown/kit/core";
import { TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { describe, expect, it, vi } from "vitest";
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

function afterDebounce(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 280));
}

function pressBackspace(view: EditorView): void {
  view.dom.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true })
  );
}

/** 复现用户那份教案文档的标题形态：整段标题文字都在加粗标记里 */
const TITLE_MARKDOWN = "### **第1周教案：Python概述与环境搭建**\n\n正文";

interface Change {
  markdown: string;
  markSourceActive: boolean;
}

interface Harness {
  editor: ReturnType<typeof createEditor>;
  view: EditorView;
  baseline: string;
  changes: Change[];
}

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
  changes.length = 0;
  return { editor, view, baseline, changes };
}

async function teardown(h: Harness): Promise<void> {
  await h.editor.destroy();
  h.view.dom.closest(".milkdown")?.remove();
}

describe("bold-wrapped heading title", () => {
  it("downgrades and reports dirty when Backspace lands at line start without a session", async () => {
    const h = await setup(TITLE_MARKDOWN);
    try {
      h.view.dispatch(
        h.view.state.tr.setSelection(TextSelection.create(h.view.state.doc, 1))
      );
      // 零宽选区移到整段加粗的标题上会自动打开源码会话（appendTransaction），
      // 真实用户点标题即如此——这正是「有时不触发」的来源
      expect(markSourceKey.getState(h.view.state)).not.toBeNull();
      pressBackspace(h.view);
      expect(h.view.state.doc.firstChild?.attrs.level).toBe(2);
      await afterDebounce();

      // 会话开着时删除 # 也必须得到「有效 Markdown」并立即标脏
      const lastActive = [...h.changes].reverse().find((c) => c.markSourceActive);
      expect(lastActive).toBeDefined();
      expect(lastActive!.markdown).not.toBe(h.baseline);
      expect(h.changes.every((c) => !c.markdown.includes("****"))).toBe(true);

      // 模拟点击别处让会话关闭（blur 路径）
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

  it("opening a session by tail click does not report dirty by itself", async () => {
    const h = await setup(TITLE_MARKDOWN);
    try {
      const headingEl = h.view.dom.querySelector("h3")!;
      const headingEnd = h.view.state.doc.firstChild!.nodeSize - 1; // 标题文字末尾
      vi.spyOn(h.view, "posAtCoords").mockReturnValue({
        pos: headingEnd,
        inside: -1,
      });
      headingEl.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 10,
          clientY: 10,
        })
      );
      expect(markSourceKey.getState(h.view.state)?.markName).toBe("strong");
      await afterDebounce();
      // 仅展开查看源码、没有编辑：上报的有效 Markdown 与基线一致，
      // 调用方据此保持干净（标题 id 插件只改派生属性，不影响序列化）。
      expect(h.changes.every((c) => c.markdown === h.baseline)).toBe(true);

      // 关闭会话（点击别处）：内容应与打开前完全一致
      closeActiveMarkSource(h.view);
      await afterDebounce();
      expect(getMarkdown(h.editor)).toBe(h.baseline);
    } finally {
      await teardown(h);
    }
  });

  it("downgrades and reports dirty when the whole title was opened as a source session", async () => {
    const h = await setup(TITLE_MARKDOWN);
    try {
      // 点击整段加粗的标题 → 打开源码会话（真实入口是 mousedown）
      const heading = h.view.state.doc.firstChild!;
      const from = 1;
      const to = from + heading.content.size;
      expect(startMarkSourceRange(h.view, "strong", from, to)).toBe(true);
      expect(markSourceKey.getState(h.view.state)).not.toBeNull();

      // 光标移到行首（会话的第一个字符之前），按退格删除一个 #
      h.view.dispatch(
        h.view.state.tr.setSelection(TextSelection.create(h.view.state.doc, 1))
      );
      pressBackspace(h.view);
      expect(h.view.state.doc.firstChild?.attrs.level).toBe(2);
      await afterDebounce();
      const lastActive = [...h.changes].reverse().find((c) => c.markSourceActive);
      expect(lastActive).toBeDefined();
      expect(lastActive!.markdown).not.toBe(h.baseline);

      // 点击别处关闭会话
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
});
