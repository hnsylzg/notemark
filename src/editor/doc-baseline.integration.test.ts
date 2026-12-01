import { editorViewCtx } from "@milkdown/kit/core";
import { TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { describe, expect, it } from "vitest";
import { createEditor, docEqualsBaseline, setMarkdown } from "./index";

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

describe("document baseline", () => {
  it("ignores generated heading IDs but detects content edits", async () => {
    const markdown = "# 标题\n\n正文";
    const root = document.createElement("div");
    root.className = "milkdown";
    document.body.appendChild(root);
    const editor = createEditor(root);

    try {
      await editor.create();
      setMarkdown(editor, markdown);
      const view = editor.action((ctx) =>
        ctx.get(editorViewCtx)
      ) as EditorView;

      expect(view.state.doc.firstChild?.attrs.id).toBe("标题");
      expect(docEqualsBaseline(editor, markdown)).toBe(true);

      view.dispatch(view.state.tr.insertText("改", 1));
      expect(docEqualsBaseline(editor, markdown)).toBe(false);
    } finally {
      await editor.destroy();
      root.remove();
    }
  });

  it("keeps the caret inside its block when reloading with keepCaret", async () => {
    const markdown = "第一段。\n\n第二段。";
    const root = document.createElement("div");
    root.className = "milkdown";
    document.body.appendChild(root);
    const editor = createEditor(root);

    try {
      await editor.create();
      setMarkdown(editor, markdown);
      const view = editor.action((ctx) =>
        ctx.get(editorViewCtx)
      ) as EditorView;

      // 把光标点进第二个段落内部（$from.depth > 0），模拟用户阅读中的位置
      const second = view.state.doc.child(1);
      const inner = view.state.doc.content.size - second.nodeSize + 2;
      view.dispatch(
        view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(inner)))
      );
      expect(view.state.selection.$from.depth).toBeGreaterThan(0);

      // 外部修改后的静默重载：整树替换 + keepCaret。此前选区基于解析产物构建，
      // 与事务文档不同引用，setSelection 会抛 RangeError 导致静默重载失效。
      expect(() =>
        setMarkdown(editor, "第一段。\n\n第二段（已更新）。", { keepCaret: true })
      ).not.toThrow();

      expect(view.state.doc.textContent).toContain("已更新");
      // 光标仍落在第二个段落里，而不是被抛回文档末尾的脚注区
      expect(view.state.selection.$from.depth).toBeGreaterThan(0);
    } finally {
      await editor.destroy();
      root.remove();
    }
  });
});
