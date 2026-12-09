import {
  blockquoteAttr,
  blockquoteSchema,
} from "@milkdown/kit/preset/commonmark";
import { $remark } from "@milkdown/kit/utils";

interface MarkdownPosition {
  start?: { line?: number };
  end?: { line?: number };
}

interface MarkdownNode {
  type?: string;
  data?: Record<string, unknown>;
  children?: MarkdownNode[];
  position?: MarkdownPosition;
}

const QUOTE_GAP_DATA_KEY = "notemarkQuoteGap";

function markNestedQuoteGaps(node: MarkdownNode): void {
  const children = node.children;
  if (!Array.isArray(children)) return;

  for (let index = 1; index < children.length; index += 1) {
    const child = children[index];
    if (child.type !== "blockquote") continue;
    const previousEnd = children[index - 1].position?.end?.line;
    const currentStart = child.position?.start?.line;
    if (previousEnd == null || currentStart == null) continue;
    if (currentStart - previousEnd > 1) {
      child.data = { ...child.data, [QUOTE_GAP_DATA_KEY]: true };
    }
  }

  for (const child of children) markNestedQuoteGaps(child);
}

export const blockquoteGapRemark = $remark(
  "notemarkBlockquoteGap",
  () => () => (tree: unknown) => {
    markNestedQuoteGaps(tree as MarkdownNode);
  }
);

function hasQuoteGap(node: unknown): boolean {
  return Boolean((node as MarkdownNode | null)?.data?.[QUOTE_GAP_DATA_KEY]);
}

export const blockquoteGapSchema = blockquoteSchema.extendSchema(
  (previous) => (ctx) => {
    const base = previous(ctx);
    return {
      ...base,
      attrs: {
        ...(base.attrs ?? {}),
        quoteGap: { default: false },
      },
      parseDOM: [
        {
          tag: "blockquote",
          getAttrs: (dom: HTMLElement) => ({
            quoteGap: dom.dataset.quoteGap === "true",
          }),
        },
      ],
      toDOM: (node) => [
        "blockquote",
        {
          ...ctx.get(blockquoteAttr.key)(node),
          ...(node.attrs.quoteGap ? { "data-quote-gap": "true" } : {}),
        },
        0,
      ],
      parseMarkdown: {
        ...base.parseMarkdown,
        runner: (state, node, type) => {
          state
            .openNode(type, { quoteGap: hasQuoteGap(node) })
            .next(node.children)
            .closeNode();
        },
      },
    };
  }
);
