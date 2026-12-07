/*
 * image-block.ts — 标记「独占一个段落的图片」
 *
 * 目的：让主题能区分两种图片并分别排版
 *   - 单独成行的图片（插图）   → 水平居中
 *   - 与文字同排的图片（行内） → 保持行内、与文字垂直居中
 *
 * 本模块只打标记，不写任何样式 —— 是否居中、居中成什么样由主题决定。
 * 没有这个标记，主题只能「一刀切」：CSS 选择器看不到文本节点，
 * 区分不了「只有图片」和「文字 + 图片」；且 ProseMirror 会往段落里插入
 * <img class="ProseMirror-separator"> 与 <br class="ProseMirror-trailingBreak">
 * 两个辅助元素，导致 :only-child / :only-of-type 全部失效（实测段落内
 * img 数量至少是 2）。
 *
 * 为什么用 Decoration 而不是 NodeView：
 * NodeView 的 update 只在该节点自身变化时触发 —— 在图片前面打几个字
 * （父节点结构变了，但图片本身没变）不会刷新标记；
 * Decoration 则随每次文档变化由 decorations(state) 重算，标记始终与文档一致。
 */
import { $prose } from "@milkdown/utils";
import { Plugin } from "@milkdown/prose/state";
import type { Node as ProseMirrorNode } from "@milkdown/prose/model";
import { Decoration, DecorationSet } from "@milkdown/prose/view";

/** 打在「独占段落的图片」上的标记 class（主题据此写样式） */
export const IMAGE_BLOCK_CLASS = "mt-image-block";

/**
 * 顶层块 → 块内「独占图片」偏移的缓存。
 *
 * decorations(state) 在每次视图更新时都会重算；大文档装载时标题 id 插件会
 * 逐标题发起事务，若每次都全文档 descendants 扫描，耗时会到秒级
 *（性能剖析里 40 秒长任务的第二大来源）。ProseMirror 文档节点不可变，
 * 未变化的上层块在事务中复用同一实例，因此按节点实例缓存块内结果：
 * 每次更新只需对变化的块重新扫描，其余块只是命中缓存。
 */
const blockImageCache = new WeakMap<
  ProseMirrorNode,
  ReadonlyArray<{ from: number; to: number }>
>();

function scanBlockForImages(block: ProseMirrorNode) {
  const marks: Array<{ from: number; to: number }> = [];
  block.descendants((node, pos) => {
    if (node.type.name !== "image") return true;
    // pos 是图片节点前的位置，resolve 后 parent 即所在的文本块（段落/标题）
    const parent = block.resolve(pos).parent;
    const alone =
      parent.childCount === 1 && parent.firstChild?.type.name === "image";
    if (alone) marks.push({ from: pos, to: pos + node.nodeSize });
    return false; // image 是叶子节点，无需下钻
  });
  return marks;
}

export const imageBlockPlugin = $prose(
  () =>
    new Plugin({
      props: {
        decorations(state) {
          const decos: Decoration[] = [];
          let pos = 0;
          state.doc.forEach((block) => {
            let marks = blockImageCache.get(block);
            if (!marks) {
              marks = scanBlockForImages(block);
              blockImageCache.set(block, marks);
            }
            for (const mark of marks) {
              // block.descendants 的偏移相对「块内容起点」，而块的文档位置
              // 还要加上块自身的开放标记（1）；漏掉这个 +1 会让装饰位置
              // 落在两块交界处，ProseMirror 找不到对应节点，class 不生效。
              const base = pos + 1;
              decos.push(
                Decoration.node(base + mark.from, base + mark.to, {
                  class: IMAGE_BLOCK_CLASS,
                })
              );
            }
            pos += block.nodeSize;
          });
          return DecorationSet.create(state.doc, decos);
        },
      },
    })
);
