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
 * 行内公式守卫：把 remark-math 判定与 Typora / KaTeX 不一致的节点还原/拆分。
 *
 * remark-math（micromark）的判定比 Typora 宽松，以下三种都会被它判成公式：
 * - 跨软换行：`$a⏎b$`（Typora/KaTeX 不支持跨行行内公式）；
 * - 闭口 `$` 前带空白：`$BASH 』与『 echo $`（Typora 两侧都不接受空白）；
 * - 全角空格：micromark 只把 ASCII 空白视为“空白”，`$　x　$` 也能配对。
 * 实际影响：shell 教程里成对的提示符 `$` 会被误判成公式交给 MathJax
 * 排版整段中文（既渲染错误，也会在首次打开时触发代价高昂的公式初始化）。
 * 这里在 mdast 阶段统一还原，只有两侧都不带空白、且不跨行的单行公式才进入
 * 编辑器——与 Typora 的观感一致。
 *
 * 另外，相邻公式 `$a$$b$` 会被 micromark 合并成一个公式（中间的 `$$`
 * 不允许作为闭口），与 Typora「前一个 `$` 闭合、后一个开启」不一致；
 * 因此对中间含未转义 `$$` 的 inlineMath 做拆分。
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

/**
 * 拆分 `$a$$b$` 这类共享 `$$` 边界的相邻公式。
 *
 * mdast 会把整串解析成一个 inlineMath（值为 `a$$b`）；Typora 则把中间
 * 的 `$$` 视为「前一个闭合 + 后一个开启」，渲染成两个公式。这里按未转义
 * 的 `$$` 切开，每个分段都需满足行内公式两侧无空白的规则，否则保持原样
 *（避免把真正含 `$$` 的公式或空白形态拆坏）。
 */
function splitAdjacentInlineMath(
  child: MdastNode,
  source: string
): MdastNode[] | null {
  const start = child.position?.start?.offset;
  const end = child.position?.end?.offset;
  if (typeof start !== "number" || typeof end !== "number") return null;
  const inner = source.slice(start + 1, end - 1);
  if (!inner.includes("$$")) return null;

  const segments: string[] = [];
  let segmentStart = 0;
  for (let index = 0; index + 1 < inner.length; index += 1) {
    if (inner[index] !== "$" || inner[index + 1] !== "$") continue;
    // 跳过被反斜杠转义的 `$`（奇数个连续反斜杠）
    let backslashes = 0;
    for (let back = index - 1; back >= 0 && inner[back] === "\\"; back -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 1) continue;
    segments.push(inner.slice(segmentStart, index));
    segmentStart = index + 2;
    index += 1;
  }
  if (segments.length === 0) return null;
  segments.push(inner.slice(segmentStart));

  const valid = segments.every(
    (segment) =>
      segment !== "" &&
      !/[\r\n]/.test(segment) &&
      !/^\s/.test(segment) &&
      !/\s$/.test(segment)
  );
  if (!valid) return null;

  return segments.map((segment) => ({ type: "inlineMath", value: segment }));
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
      // `$a$$b$`：中间的 `$$` 是「前一个闭合 + 后一个开启」，
      // 拆成相邻的两个行内公式（与 Typora 一致）。
      const split = splitAdjacentInlineMath(child, source);
      if (split) {
        node.children.splice(index, 1, ...split);
        index += split.length - 1;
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
