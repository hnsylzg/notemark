import { editorViewCtx } from "@milkdown/kit/core";
import type { EditorView } from "@milkdown/kit/prose/view";
import { describe, expect, it } from "vitest";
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

async function withDoc(
  markdown: string,
  run: (editor: ReturnType<typeof createEditor>, view: EditorView) => void
): Promise<void> {
  const root = document.createElement("div");
  root.className = "milkdown";
  document.body.appendChild(root);
  const editor = createEditor(root);
  try {
    await editor.create();
    setMarkdown(editor, markdown);
    const view = editor.action((ctx) => ctx.get(editorViewCtx)) as EditorView;
    run(editor, view);
  } finally {
    await editor.destroy();
    root.remove();
  }
}

function countMathInline(view: EditorView): number {
  let count = 0;
  view.state.doc.descendants((node) => {
    if (node.type.name === "math_inline") count += 1;
    return true;
  });
  return count;
}

describe("multi-line inline math guard", () => {
  it("keeps a $-span crossing a line break as literal text", async () => {
    // shell 教程里常见：成对的提示符 $ 跨软换行，Typora/KaTeX 都不把
    // 跨行 $...$ 当公式，编辑器也不应
    await withDoc("前面 $提示\n后面$ 结尾", (editor, view) => {
      expect(countMathInline(view)).toBe(0);
      // 文本原样保留，序列化写回时仍是原来的 $...$（不丢字符）
      // 序列化为文本时 $ 会被转义成 \$（防止写回文件后又被当成公式），
      // 往返后内容不丢字符
      const markdown = getMarkdown(editor);
      expect(markdown).toContain("\\$提示");
      expect(markdown).toContain("后面\\$");
    });
  });

  it("still parses single-line inline math", async () => {
    await withDoc("公式 $x^2$ 示例", (_editor, view) => {
      expect(countMathInline(view)).toBe(1);
    });
  });

  it("rejects $-pairs with whitespace next to the delimiters (Typora rule)", async () => {
    // remark-math 允许闭口 $ 前有空白、且只识别 ASCII 空白为空白；
    // Typora 两侧都不接受空白。以下三种形态都应保持文本：
    await withDoc("提示 $ 两端带空格 $ 结束", (_editor, view) => {
      expect(countMathInline(view)).toBe(0);
    });
    await withDoc(
      "分别使用『 echo $BASH 』与『 echo $shell 』观察输出",
      (_editor, view) => {
        expect(countMathInline(view)).toBe(0);
      }
    );
    // 全角空格也不应配对
    await withDoc("全角 $　x　$ 结束", (_editor, view) => {
      expect(countMathInline(view)).toBe(0);
    });
  });

  it("survives a source-mode round trip (raw text reparsed)", async () => {
    // 源码模式退出时会把原文（rawContent，未转义 $）重新 setMarkdown。
    // 真实的跨行配对形态：$a 开头、b$ 收尾（与日志里那条误判公式一致）。
    const raw = "提示 $a\nb$ 结尾";
    await withDoc(raw, (editor, view) => {
      expect(countMathInline(view)).toBe(0);
      // 模拟「进源码再回来」：拿原文再解析一次
      setMarkdown(editor, raw);
      const roundTrip = editor.action(
        (ctx) => ctx.get(editorViewCtx)
      ) as EditorView;
      expect(countMathInline(roundTrip)).toBe(0);
    });
  });

  it("splits adjacent inline formulas sharing a $$ boundary", async () => {
    // `$a$$b$` 中间的 `$$` 在 Typora 中是「前一个闭合 + 后一个开启」，
    // 应渲染成两个公式，而不是把 `$$` 吞进同一个公式。
    await withDoc("前面 $a$$b$ 后面", (editor, view) => {
      const values: string[] = [];
      view.state.doc.descendants((node) => {
        if (node.type.name === "math_inline") values.push(node.textContent);
        return true;
      });
      expect(values).toEqual(["a", "b"]);
      expect(getMarkdown(editor).trim()).toBe("前面 $a$$b$ 后面");
    });
  });

  it("splits three adjacent inline formulas", async () => {
    await withDoc("$a$$b$$c$", (editor, view) => {
      const values: string[] = [];
      view.state.doc.descendants((node) => {
        if (node.type.name === "math_inline") values.push(node.textContent);
        return true;
      });
      expect(values).toEqual(["a", "b", "c"]);
      expect(getMarkdown(editor).trim()).toBe("$a$$b$$c$");
    });
  });

  it("keeps the reported login-example text literal through a round trip", async () => {
    // 用户报告：这段登录示例「进源码再回来」会变成公式
    const raw = [
      "6. [student@localhost ~]$ _：",
      "   这一行则是正确登录之后才显示的消息， 最左边的 student 显示的是『目前用户的帐号』，",
      "而@之后接的 localhost 则是『主机名称』，至于最右边的『 ~ 』则指的是 『目前所在的目录』，那个 $ 则是『提示字符』",
    ].join("\n");
    await withDoc(raw, (editor, view) => {
      expect(countMathInline(view)).toBe(0);
      setMarkdown(editor, raw);
      const roundTrip = editor.action(
        (ctx) => ctx.get(editorViewCtx)
      ) as EditorView;
      expect(countMathInline(roundTrip)).toBe(0);
    });
  });
});
