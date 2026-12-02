import { editorViewCtx } from "@milkdown/kit/core";
import { TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { beforeEach, describe, expect, it } from "vitest";
import { createEditor, getMarkdown, setMarkdown } from "./index";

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
  return new Promise((resolve) => setTimeout(resolve, 260));
}

interface Harness {
  editor: ReturnType<typeof createEditor>;
  view: EditorView;
  baseline: string;
  changes: Array<{ markdown: string; markSourceActive: boolean }>;
}

/** 创建编辑器、载入内容并记录 onChange 回调（模拟 App 的脏标记输入） */
async function withEditor(markdown: string): Promise<Harness> {
  const root = document.createElement("div");
  root.className = "milkdown";
  document.body.appendChild(root);
  const changes: Harness["changes"] = [];
  const editor = createEditor(root, "", (text, markSourceActive) => {
    changes.push({ markdown: text, markSourceActive });
  });
  await editor.create();
  setMarkdown(editor, markdown);
  const view = editor.action((ctx) => ctx.get(editorViewCtx)) as EditorView;
  // 基线必须与 App 一致：用序列化结果，而不是原始文件文本
  const baseline = getMarkdown(editor);
  changes.length = 0;
  return { editor, view, baseline, changes };
}

async function destroy(h: Harness): Promise<void> {
  await h.editor.destroy();
  h.view.dom.closest(".milkdown")?.remove();
}

describe("deleting a heading mark reaches the dirty check", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("reports H2 → H1 (backspace at heading start) as a change", async () => {
    const h = await withEditor("## 标题\n\n正文");
    try {
      // 与 Milkdown downgradeHeadingCommand 相同的事务
      h.view.dispatch(
        h.view.state.tr.setNodeMarkup(0, undefined, {
          ...h.view.state.doc.firstChild!.attrs,
          level: 1,
        })
      );
      await afterDebounce();
      expect(h.changes).toHaveLength(1);
      expect(h.changes[0].markSourceActive).toBe(false);
      expect(h.changes[0].markdown).not.toBe(h.baseline);
      expect(h.changes[0].markdown).toContain("# 标题");
    } finally {
      await destroy(h);
    }
  });

  it("reports H1 → paragraph (last # deleted) as a change", async () => {
    const h = await withEditor("# 标题\n\n正文");
    try {
      const paragraph = h.view.state.schema.nodes.paragraph;
      h.view.dispatch(h.view.state.tr.setBlockType(0, 4, paragraph));
      await afterDebounce();
      expect(h.changes).toHaveLength(1);
      expect(h.changes[0].markdown).not.toBe(h.baseline);
    } finally {
      await destroy(h);
    }
  });

  it("reports deleting a literal # inside a no-space hash text", async () => {
    // 文件里若写的是 "##标题"（# 后无空格），CommonMark 按段落解析，
    // 用户看到的和删除的都是字面字符
    const h = await withEditor("##标题\n\n正文");
    try {
      h.view.dispatch(
        h.view.state.tr.setSelection(TextSelection.near(h.view.state.doc.resolve(1)))
      );
      h.view.dispatch(h.view.state.tr.delete(1, 2));
      await afterDebounce();
      expect(h.changes).toHaveLength(1);
      expect(h.changes[0].markdown).not.toBe(h.baseline);
    } finally {
      await destroy(h);
    }
  });
});
