import { $inputRule, $nodeSchema, $remark } from "@milkdown/utils";
import { Fragment } from "@milkdown/prose/model";
import { expectDomTypeError } from "@milkdown/exception";
import { nodeRule } from "@milkdown/prose";
import remarkMath from "remark-math";

/** remark-math 负责 Markdown 数学语法，具体渲染由 MathJax NodeView 接管。 */
export const remarkMathPlugin = $remark<"remarkMath", undefined>(
  "remarkMath",
  () => remarkMath
);

/**
 * 行内公式守卫：把 remark-math 判定与 Typora / KaTeX 不一致的 inlineMath
 * 还原成普通文本。
 *
 * remark-math（micromark）的判定比 Typora 宽松，以下三种都会被它判成公式：
 * - 跨软换行：`$a⏎b$`（Typora/KaTeX 不支持跨行行内公式）；
 * - 闭口 `$` 前带空白：`$BASH 』与『 echo $`（Typora 两侧都不接受空白）；
 * - 全角空格：micromark 只把 ASCII 空白视为“空白”，`$　x　$` 也能配对。
 * 实际影响：shell 教程里成对的提示符 `$` 会被误判成公式交给 MathJax
 * 排版整段中文（既渲染错误，也会在首次打开时触发代价高昂的公式初始化）。
 * 这里在 mdast 阶段统一还原，只有两侧都不带空白、且不跨行的单行公式才进入
 * 编辑器——与 Typora 的观感一致。
 */
interface MdastNode {
  type?: string;
  value?: unknown;
  children?: unknown[];
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
}

function demoteInvalidInlineMath(node: MdastNode, source: string): void {
  if (!Array.isArray(node.children)) return;
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index] as MdastNode;
    if (child.type === "inlineMath" && typeof child.value === "string") {
      // 必须从原文切片取分隔符之间的原始内容：micromark 会把紧贴 `$` 的
      // ASCII 空白从 value 里裁掉（`$ x $` → value 为 "x"），只看 value
      // 检测不到「两侧带空白」的形态。切片同时保证还原成文本时字节不变。
      const start = child.position?.start?.offset;
      const end = child.position?.end?.offset;
      const inner =
        typeof start === "number" && typeof end === "number"
          ? source.slice(start + 1, end - 1)
          : child.value;
      if (/[\r\n]/.test(inner) || /^\s/.test(inner) || /\s$/.test(inner)) {
        node.children[index] = { type: "text", value: `$${inner}$` };
        continue;
      }
    }
    demoteInvalidInlineMath(child, source);
  }
}

export const remarkInlineMathGuard = $remark(
  "notemarkInlineMathGuard",
  () => () => (tree: unknown, file: { value?: unknown }) => {
    const source = typeof file?.value === "string" ? file.value : "";
    demoteInvalidInlineMath(tree as MdastNode, source);
  }
);

const MATH_INLINE_ID = "math_inline";

export const mathInlineSchema = $nodeSchema(MATH_INLINE_ID, () => ({
  group: "inline",
  content: "text*",
  inline: true,
  atom: true,
  parseDOM: [
    {
      tag: `span[data-type="${MATH_INLINE_ID}"]`,
      getContent: (dom, schema) => {
        if (!(dom instanceof HTMLElement)) throw expectDomTypeError(dom);
        return Fragment.from(schema.text(dom.dataset.value ?? ""));
      },
    },
  ],
  // schema 只提供可序列化的数据容器，公式渲染由 mathInlineView 异步完成。
  toDOM: (node) => [
    "span",
    {
      "data-type": MATH_INLINE_ID,
      "data-value": node.textContent,
    },
  ],
  parseMarkdown: {
    match: (node) => node.type === "inlineMath",
    runner: (state, node, type) => {
      state
        .openNode(type)
        .addText(node.value as string)
        .closeNode();
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === MATH_INLINE_ID,
    runner: (state, node) => {
      state.addNode("inlineMath", undefined, node.textContent);
    },
  },
}));

export const mathInlineInputRule = $inputRule((ctx) =>
  nodeRule(/(?:\$)([^$]+)(?:\$)$/, mathInlineSchema.type(ctx), {
    beforeDispatch: ({ tr, match, start }) => {
      tr.insertText(match[1] ?? "", start + 1);
    },
  })
);
