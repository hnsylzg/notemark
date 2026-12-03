import { editorViewCtx } from "@milkdown/kit/core";
import type { EditorView } from "@milkdown/kit/prose/view";
import { describe, expect, it } from "vitest";
import { createEditor, setMarkdown, visualContent } from "./index";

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

/**
 * 列表项内缩进的表格文本：相对列表内容（3 空格）多缩进 6 格，
 * Markdown 会把它解析成缩进代码块而不是表格。
 */
const INDENTED_TABLE_IN_LIST = [
  "# 测验",
  "",
  "3. **文件系统的整理：**",
  "",
  "   B.  依据底下的说明创建好所需要的文件系统。",
  "",
  "         | 容量 | 文件系统 | 挂载点       | 挂载额外参数   |",
  "         |------|----------|--------------|----------------|",
  "         | 1GB  | XFS      | /mydata/xfs  | nosuid         |",
  "",
  "   上述四个添加的数据都能够开机后自动的挂载或激活。",
  "",
].join("\n");

describe("visual content", () => {
  it("keeps the raw source after loading, ignoring derived transactions", async () => {
    const root = document.createElement("div");
    root.className = "milkdown";
    document.body.appendChild(root);
    const editor = createEditor(root);

    try {
      await editor.create();
      setMarkdown(editor, INDENTED_TABLE_IN_LIST);
      // 200ms 防抖的变更回调由加载阶段的标题 id 同步触发；等它落定，
      // 确保本用例不是靠「回调还没来」才通过。
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(visualContent(editor, INDENTED_TABLE_IN_LIST)).toBe(
        INDENTED_TABLE_IN_LIST
      );
    } finally {
      await editor.destroy();
      root.remove();
    }
  });

  it("merges real edits back into the raw source", async () => {
    const markdown = "# 标题\n\n第一段。\n\n第二段。\n";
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
      // 在标题文本开头插入两个字，模拟用户在可视化模式中的编辑
      view.dispatch(view.state.tr.insertText("新增", 1));

      const content = visualContent(editor, markdown);
      expect(content).toContain("新增标题");
      expect(content).toContain("第二段。");
    } finally {
      await editor.destroy();
      root.remove();
    }
  });
});
