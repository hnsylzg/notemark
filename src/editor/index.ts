/*
 * index.ts — Milkdown 编辑器入口（配置层，不在此调用 create()）
 *
 * 职责：
 * - 引入 prosemirror 基础样式（@milkdown/kit 自带）
 * - 提供 createEditor() 工厂：配置 root 节点、默认值（dark/light 由外层控制）
 * - 注册 plugins.ts 中的插件集合
 * - 由 App.vue 在 onMounted 中调用并自行 .create()
 */
import { Editor } from "@milkdown/kit/core";
// defaultValueCtx 由 @milkdown/core 内部插件注册（随 @milkdown/kit/core 导出），
// 用于设置编辑器初始内容，不能用字符串 "defaultValue" 直接 set。
import { defaultValueCtx } from "@milkdown/kit/core";
// rootAttrsCtx：注入到 Milkdown 自动创建的 .milkdown 根节点的 HTML 属性，
// 用于承载 data-theme，使 tokens.css 的 [data-theme] 变量切换生效。
import { rootAttrsCtx } from "@milkdown/kit/core";
// codeBlockConfig：代码块组件（@milkdown/components/code-block）的配置 slice。
// 默认 languages 为空数组，导致语言选择器搜不到任何语言、也无法确定，
// 因此必须注入 @codemirror/language-data 提供的常见语言列表。
import { codeBlockConfig } from "@milkdown/kit/component/code-block";
// listItemBlockConfig：列表项 NodeView（list-item-block）的配置 slice。
// renderLabel 决定列表项"图标区"渲染什么：普通无序列表用圆点 SVG、
// 有序列表用数字文本、任务列表用勾选/未勾选 SVG 方块（list-item.ts）。
import { listItemBlockConfig } from "@milkdown/kit/component/list-item-block";
import { renderListItemLabel } from "./list-item";
import { languages } from "@codemirror/language-data";
// CM6 语法高亮：
// 关键①：@milkdown/components/code-block 默认不启用 syntaxHighlighting，
// 代码块一直以纯色（--mt-code-fg）渲染，tokens.css 的 --mt-token-* 变量
// 从未被消费——这就是"导入主题后代码颜色不变"的根因，必须先启用。
// 关键②：不能依赖 style-mod 自动生成的混淆类名（.ͼb 等）来承载主题色，
// 否则动态样式一旦未收集/被覆盖，所有 token 会一起回退为正文色。这里用
// HighlightStyle.define 的 class 字段输出稳定的 .tok-* 类，由未分层的
// code-tokens.css 消费 --mt-token-* 变量。
// 注意：tags 由 @lezer/highlight 提供，@codemirror/language 不重新导出。
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

const mtHighlightStyle = HighlightStyle.define([
  { tag: t.keyword, class: "tok-keyword" },
  { tag: [t.string, t.special(t.string)], class: "tok-string" },
  { tag: [t.number, t.bool, t.atom], class: "tok-number" },
  // GitHub 官方观感：注释不上斜体
  { tag: [t.comment, t.meta], class: "tok-comment" },
  {
    tag: [t.function(t.variableName), t.definition(t.variableName)],
    class: "tok-function",
  },
  // GitHub 官方观感：运算符不上色（继承 --mt-code-fg）
  { tag: [t.variableName], class: "tok-variable" },
  { tag: [t.typeName, t.className, t.namespace], class: "tok-type" },
  // GitHub 官方观感：属性名蓝色、HTML 标签绿色，两者分开
  { tag: [t.propertyName], class: "tok-property" },
  { tag: [t.tagName], class: "tok-tag" },
  { tag: [t.attributeName], class: "tok-attribute" },
  { tag: [t.annotation], class: "tok-annotation" },
]);

// remark-stringify 的默认转义表（mdast-util-to-markdown 的 unsafe 规则）会把文本
// 中的 [、] 转义成 \[、\]（因它们可能是链接/图片/引用语法前缀），导致 [toc]、
// > [!NOTE]（Obsidian Callout）等被序列化成 \[toc]、\[!NOTE]，外部编辑器无法识别。
// 同理，文本中的 * 也会被转义成 \*：CommonMark 的强调规则要求闭合分隔符前不能是
// 标点（全角括号（ ）属于 Unicode 标点），因此「**映射（Mapping）**类型」这类写法
// 中 ** 无法配对成 strong，整段退化为普通文本节点；序列化时 remark-stringify 为了
// round-trip 再把文本里的 ** 转义成 \*\*，把未编辑的原样内容污染掉。
// 注意：mdast-util-to-markdown 对 options.unsafe 是"追加"而非替换，无法通过选项
// 清掉默认表，因此这里改为在 text handler 内调用 state.safe 前临时过滤 [ ] * 规则。
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore mdast-util-to-markdown 导出的 Handle 类型
const customTextHandler: Handle = (node, _, state, info) => {
  const value = (node as { value?: string }).value ?? "";
  if (!value) return value;
  // mdast-util-to-markdown 会把段落边界处紧邻换行的空格编码为
  // `&#x20;`。块级 HTML 被提升为独立节点、iframe 作为行内原子节点后，
  // 正文两侧的普通空格会因此被写成实体。这里只撤销 text handler 自己
  // 生成的空格实体；原文里手写的实体已被 safe 转义为 `\&#x20;`。
  const safeText = () =>
    state
      .safe(value, { ...info, encode: [] })
      .replace(/(?<!\\)&#x20;/g, " ");
  // 短路：文本里没有需要保护的字符时，过滤 unsafe 表与否结果完全相同，
  // 直接走默认 safe。避免对文档里每个文本节点都 filter 一遍整张 unsafe 表
  // （长文档上这是纯浪费，且反复改 state.unsafe 这种共享状态风险很高）。
  if (!/[\[\]*]/.test(value)) {
    return safeText();
  }
  const original = state.unsafe;
  state.unsafe = original.filter(
    (u) => !(u.character === "[" || u.character === "]" || u.character === "*")
  );
  try {
    return safeText();
  } finally {
    state.unsafe = original;
  }
};

// mdast-util-to-markdown 的默认 list handler 有个「相邻列表换 bullet」机制：
// 同一容器下两个紧邻的 list 节点若使用相同 bullet，第二个会被替换成
// bulletOther（默认 *）——避免 `- -`、`- ---` 这类结构在解析时产生歧义。
// 但可视化编辑器里，用户在既有列表（如含代码块的列表）后新增列表项时，
// 新列表与旧列表恰好构成「相邻 list」，于是用户输入的 `-` 保存后被改写成
// `*`（实测：`- abc` 变成 `* abc`）。
// 这里包装默认 handler：处理完每个 list 后清空 bulletLastUsed，使所有列表
// 始终使用配置的 bullet（跟随文件探测风格），与 Typora 行为一致。
// 注：bulletOther 与 bullet 不允许相同（check-bullet-other 强制校验），
// 因此无法用「设置 bulletOther」的方式解决，只能从 handler 层抑制。
const customListHandler: Handle = (node, parent, state, info) => {
  const result = defaultHandlers.list(node, parent, state, info);
  state.bulletLastUsed = undefined;
  return result;
};

// mdast-util-to-markdown 的 attention（strong/emphasis）序列化器在
// 「内容首/尾字符是标点、外侧紧跟字母」时，会把外侧字符转义成 HTML 实体
// （如 `）**类型` 中 strong 之后的「类」→ `&#x7C7B;`），以保证 round-trip
// 解析一致。但含括号的加粗（`**映射（Mapping）**`）本就无法被 CommonMark
// 解析（见 strong-parens.ts），该转义既救不回 round-trip（解析端仍失败），
// 又会把 `&#x7C7B;` 这类实体写进用户文件。
// 解析端已由 strong-parens 插件修复，因此序列化时清除该标志、原样输出。
const customStrongHandler: Handle = (node, parent, state, info) => {
  const result = defaultHandlers.strong(node, parent, state, info);
  state.attentionEncodeSurroundingInfo = undefined;
  return result;
};

const customEmphasisHandler: Handle = (node, parent, state, info) => {
  const result = defaultHandlers.emphasis(node, parent, state, info);
  state.attentionEncodeSurroundingInfo = undefined;
  return result;
};
// Milkdown v7 的 Markdown 读写通过两个内部上下文实现：
// - serializerCtx: 把 ProseMirror Node 序列化为 Markdown 字符串
// - parserCtx:     把 Markdown 字符串解析为 ProseMirror Node
// - editorViewCtx: 拿 ProseMirror 视图，用于派发文档替换事务
// 注意：editorViewCtx 在 @milkdown/kit/core 的运行时 JS 中确实导出（见 core 源码
// ctx.set(editorViewCtx, view)），但本安装版本的 .d.ts 遗漏了该声明，
// 因此用 @ts-ignore 抑制类型检查，运行时完全可用。
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore editorViewCtx 在运行时由 @milkdown/kit/core 导出（d.ts 遗漏声明）
import { serializerCtx, parserCtx, editorViewCtx, remarkCtx } from "@milkdown/kit/core";
// remarkStringifyOptionsCtx：Milkdown 序列化 Markdown 时传给 remark-stringify 的
// 选项 slice，可在 config 阶段改写（init 在 ConfigReady 后才读取它创建 remark 实例）。
import { remarkStringifyOptionsCtx } from "@milkdown/kit/core";
// 重建序列化器：milkdown 的 serializerCtx 默认是 SerializerState.create(schema, remark)，
// 其中 remark 就是 unified().use(remarkParse).use(remarkStringify, options)。
// 打开老文件时需按文件风格重建（bullet/rule 跟随原文），依赖这三个包在顶层
// node_modules 可直接解析（同为 @milkdown/core 的直接依赖）。
import { unified } from "unified";
import remarkParse from "remark-parse";
// 重建序列化器必须带上与 milkdown 默认 remark 一致的「全部 stringify 扩展」：
// 1. remark-gfm：gfm 预设（删除线/脚注/表格对齐/任务列表）的 stringify 扩展
//    挂在 remark 处理器上。若重建时不加，凡探测出的 bullet/rule 风格与默认值
//    不同（如 + 列表文件）就会触发重建，序列化时遇到 ~~删除线~~ 产生的
//    delete 节点即抛 "Cannot handle unknown node `delete`"。
// 2. remark-frontmatter：yaml 元数据节点的 toMarkdown 输出 mdast yaml 节点，
//    需要它的 stringify 扩展才能写回 --- 块；漏掉则序列化含 frontmatter 的
//    文档抛 "Cannot handle unknown node `yaml`"（曾漏加，见 delete 同源事故）。
// 3. remark-math：行内/块级公式（inlineMath / math）的 stringify 扩展。
// 其余项目内 $remark（alert/toc/highlight/html-merge/strong-parens）
// 只做「解析期 mdast 变换」，序列化端由各自 schema 的 toMarkdown runner 输出
// 标准节点（blockquote/paragraph/html/code），无需在重建链里追加。
import remarkGfm from "remark-gfm";
import remarkFrontmatter from "remark-frontmatter";
import remarkMath from "remark-math";
import remarkStringify, { type Options as RemarkStringifyOptions } from "remark-stringify";
import { FRONTMATTER_OPTIONS } from "./frontmatter";
import { SerializerState } from "@milkdown/kit/transformer";
// defaultHandlers：序列化时包装 mdast-util-to-markdown 的默认 list handler，
// 抑制「相邻列表自动换 bullet」的行为（详见 customListHandler 注释）。
import { defaultHandlers } from "mdast-util-to-markdown";
// 仅用于类型标注（type-only，不参与打包）
import type { Handle } from "mdast-util-to-markdown";
import type { Node as PMNode, Schema } from "@milkdown/kit/prose/model";
import { Fragment, Slice } from "@milkdown/kit/prose/model";
import type { EditorView } from "@milkdown/kit/prose/view";
/** editor.action 回调注入的上下文类型（由 Editor API 推导，不依赖具体导出名） */
type EditorCtx = Parameters<Parameters<Editor["action"]>[0]>[0];
import {
  Plugin,
  TextSelection,
  type EditorState,
} from "@milkdown/kit/prose/state";
import { $prose } from "@milkdown/utils";
import "@milkdown/kit/prose/view/style/prosemirror.css";

import { getEditorPlugins } from "./plugins";
import { documentWithoutMarkSource, markSourceKey } from "./mark-source";

/** 当前编辑器文档导出为 Markdown 文本 */
export function getMarkdown(editor: Editor): string {
  return editor.action((ctx) => {
    const serializer = ctx.get(serializerCtx);
    const view = ctx.get(editorViewCtx);
    // milkdown 用 <br /> 占位序列化空段落：表格空单元格会被误填（GFM 空单元格
    // 本就是合法语法），空脚注定义会变成 `[^1]: <br />`。两类占位统一清掉，
    // 避免写进用户文件（导出 / 保存 / 脏检查三条路同一口径）。
    return cleanMarkdownBr(serializer(view.state.doc));
  });
}

/**
 * remark-frontmatter（marker: '-'）的已知缺陷防护。
 *
 * micromark-extension-frontmatter@2 的 tokenizer 只要文档开头第 1 行第 1 列是
 * `---` 就进入 frontmatter，把后续所有行当作 value 贪婪消费；直到 EOF 都找不到
 * 闭合 `---` 才 nok 回滚，但换行已被消费，回滚不彻底——于是「文档开头的分割线
 * `---` 后面接列表」时，`- a\n- b\n- c` 会被并成一个段落（保存→重开即复现：
 * 列表渲染成一行、复制出 `\- a`）。而 `---` 在文档中部（前面有内容）不受影响，
 * 因为 frontmatter 只在第 1 行触发。
 *
 * 防护：若开头的 `---` 不是闭合完整的 frontmatter 块（后面不存在 `---` 闭合行），
 * 就把开头 3 个字符临时换成 `***` 再交给解析器。`***` 与 `---` 同为合法
 * thematicBreak、长度相同（mdast position offset 不变），且不会触发 frontmatter
 * 开界。这仅影响解析输入；源文件文本不变，保存时仍按 rule: '-' 输出 `---`。
 * 真正的 frontmatter（`---\n...\n---\n`）不命中，行为不变。
 */
function guardUnclosedFrontmatter(md: string): string {
  // 只有「开头一行就是 ---（可带尾随空格）」才是 frontmatter 的触发形态；
  // `----`（4+ 个 -）不是 frontmatter 围栏，也不属于此场景。
  if (!/^---[ \t]*\r?\n/.test(md)) return md;
  const rest = md.slice(md.indexOf("\n") + 1);
  // 第一行之后存在闭合围栏行（行首 ---、可带尾随空格，后接换行或结尾）→ 真 frontmatter
  if (/^---[ \t]*(\r?\n|$)/m.test(rest)) return md;
  return "***" + md.slice(3);
}

// ==================== 最小化修改保存（模仿 Typora） ====================
// milkdown 的 serializerCtx 只有「整棵文档树 → markdown 字符串」一个入口，
// 序列化时按全局配置（bullet/rule 等）重排全文——老文件只要在可视化模式
// 编辑过一次，保存就会把列表符号、分割线写法、空行等排版整体改写。
// 这里模仿 Typora 的「最小化修改」保存，两步配合：
// 1. 打开文件时探测原文的列表/分割线风格并重建序列化器，使序列化输出
//    与原文风格一致（被改的行重写后风格不跑调，diff 时才不会把未改动的
//    行也判定为「修改」而全量重写）；
// 2. 保存时把序列化结果与磁盘原文做行级 diff（mergeMarkdown），未变化的
//    行全部保留原文（符号/空行/缩进/排版一字不动），只有发生变化的行
//    用序列化结果替换。

export type BulletChar = "-" | "*" | "+";
export type RuleChar = "-" | "*" | "_";

export interface MarkdownStyle {
  /** 无序列表符号；未检测到时为 null（回退默认 "-"） */
  bullet: BulletChar | null;
  /** 分割线符号；未检测到时为 null（回退默认 "-"） */
  rule: RuleChar | null;
}

/**
 * frontmatter 块的行区间 [首行, 闭合行]；非 frontmatter 返回 null。
 * 与 remark-frontmatter 的判定一致：文档开头第一行是 `---` 即进入 frontmatter。
 * 未闭合的开头 `---` 也会触发该插件的贪婪消费，同样视为 frontmatter 跳过，
 * 避免它被误计为「分割线风格是 -」。
 */
function frontmatterLineRange(lines: string[]): [number, number] | null {
  if (lines.length < 2 || !/^---[ \t]*$/.test(lines[0])) return null;
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*$/.test(lines[i])) return [0, i];
  }
  return [0, 0];
}

/** 从计数表取出现次数最多的符号；全部为 0 返回 null */
function pickMost<K extends string>(counts: Record<K, number>): K | null {
  let best: K | null = null;
  for (const key in counts) {
    if (counts[key] > 0 && (best == null || counts[key] > counts[best])) {
      best = key;
    }
  }
  return best;
}

/**
 * 探测 markdown 文本使用的无序列表符号与分割线符号。
 * 只统计「行首 0-3 空格 + 符号」的列表 marker 与「整行同一符号」的分割线；
 * 引用块（`> `）内的符号不参与统计，避免被块内内容干扰。
 */
export function detectMarkdownStyle(markdown: string): MarkdownStyle {
  const bulletCounts: Record<BulletChar, number> = { "-": 0, "*": 0, "+": 0 };
  const ruleCounts: Record<RuleChar, number> = { "-": 0, "*": 0, "_": 0 };
  const lines = markdown.split(/\r?\n/);
  const fm = frontmatterLineRange(lines);
  for (let i = 0; i < lines.length; i++) {
    if (fm && i >= fm[0] && i <= fm[1]) continue;
    const line = lines[i];
    // 分割线：整行由同一符号（可夹空格/tab）构成，至少 3 个。
    // 注意 `- - -`、`***`、`___` 都符合；`----` 也是合法分割线。
    const ruleMatch = line.match(/^ {0,3}([-_*])(?:[ \t]*\1){2,}[ \t]*$/);
    if (ruleMatch) {
      ruleCounts[ruleMatch[1] as RuleChar]++;
      continue;
    }
    // 列表 marker：符号后必须跟空白（否则是 `*foo` 之类普通文本）。
    // 表格分隔行（`|---|---|`）行首是 `|`，不会命中。
    const bulletMatch = line.match(/^ {0,3}([-*+])(?=[ \t])/);
    if (bulletMatch) bulletCounts[bulletMatch[1] as BulletChar]++;
  }
  return { bullet: pickMost(bulletCounts), rule: pickMost(ruleCounts) };
}

/** 当前已应用的序列化风格（初始与 config 默认一致，避免无谓重建） */
let appliedStyle: { bullet: BulletChar; rule: RuleChar } = { bullet: "-", rule: "-" };

/**
 * 按探测到的风格重建序列化器。
 * milkdown 默认 serializer 就是 `SerializerState.create(schema, remark)`，其中
 * remark = unified().use(remarkParse).use(remarkStringify, remarkStringifyOptionsCtx)。
 * 这里构造等价实例、仅改写 bullet/rule，其余选项（handlers 等）原样保留，
 * 保证序列化输出与原文风格一致。风格未变化时跳过，避免每次 setMarkdown 重建。
 */
function applySerializationStyle(
  ctx: EditorCtx,
  view: EditorView,
  style: MarkdownStyle
): void {
  const bullet = style.bullet ?? "-";
  const rule = style.rule ?? "-";
  if (bullet === appliedStyle.bullet && rule === appliedStyle.rule) return;
  const remark = unified()
    .use(remarkParse)
    // 与编辑器解析链保持一致的 strict 删除线（~ 让给下标，删除线只认 ~~）
    .use(remarkGfm, { singleTilde: false })
    .use(remarkFrontmatter, FRONTMATTER_OPTIONS)
    .use(remarkMath)
    .use(remarkStringify, {
      ...ctx.get(remarkStringifyOptionsCtx),
      bullet,
      rule,
    });
  ctx.set(serializerCtx, SerializerState.create(view.state.schema, remark));
  appliedStyle = { bullet, rule };
}


import { mergeMarkdown, cleanMarkdownBr } from "./md-merge";
export { mergeMarkdown, cleanMarkdownBr };


/**
 * 用新的 Markdown 文本整体替换编辑器内容。
 * @param opts.keepCaret 重载（外部改动 / 保存后回灌）时尽量保留原光标位置。
 *   整树替换会清空选区，PM 通常把光标映射回文档末尾——而脚注定义在最末，
 *   于是「保存完光标跳到脚注上」。用「顶层块序号 + 块内偏移」做近似锚点还原，
 *   重载前后内容几乎一致，足以精确定位回原位。打开文件等首次载入不传，
 *   由调用方控制光标（如 focusEditorStart）。
 */
export function setMarkdown(
  editor: Editor,
  markdown: string,
  opts?: { keepCaret?: boolean }
): void {
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const parser = ctx.get(parserCtx);
    // 探测原文风格并重建序列化器：使保存时序列化输出与原文风格一致，
    // 这是 mergeMarkdown 行级合并「未改动行能被原样保留」的前提。
    applySerializationStyle(ctx, view, detectMarkdownStyle(markdown));
    // 统一行尾为 LF：CRLF 源码解析后代码块等内容会保留 \r，而 CodeMirror
    // 内部把 \r\n 规范化为 \n，两侧长度不一致会导致选区转发给 CM 时
    // 越界抛 RangeError（CRLF 文件专有，LF 下不暴露）。
    // 源码模式展示的仍是原始 CRLF 文本（rawContent），映射层负责两侧换算。
    const source = markdown.replace(/\r\n?/g, "\n");
    // 解析后给空脚注定义补空段落，保证其可编辑、光标能落进定义内
    // （见 ensureFootnoteParagraphs 注释）。后续光标映射/keepCaret 均基于补空后的文档。
    const parsedRaw = parser(guardUnclosedFrontmatter(source));
    const patched = normalizeParsedDoc(parsedRaw, view.state.schema);
    const tr = view.state.tr.replaceWith(
      0,
      view.state.doc.content.size,
      patched.content
    );
    if (opts?.keepCaret) {
      const { $from } = view.state.selection;
      if ($from.depth > 0) {
        // 记录原光标所在的顶层块序号与块内偏移，替换后在新文档还原
        const blockStart = $from.before(1);
        const index = Math.min($from.index(0), patched.childCount - 1);
        let pos = 0;
        for (let i = 0; i < index; i++) pos += patched.child(i).nodeSize;
        const child = patched.child(index);
        const max = child.isTextblock ? child.content.size : 0;
        const offset = Math.max(0, $from.pos - blockStart - 1);
        // 选区必须基于事务自己的新文档（tr.doc）：setSelection 用对象同一性
        // （$from.doc != this.doc）校验，基于解析产物 patched 构建的选区即使
        // 位置完全正确也会抛 "must point at the current document"。
        // 两者内容相同，位置数值一致，只有文档归属不同。
        tr.setSelection(
          TextSelection.near(tr.doc.resolve(pos + 1 + Math.min(offset, max)))
        );
      }
    }
    // Loading a document is not a user edit, and the change tracker must not
    // report it as a change: loading replaces the whole document while the
    // caller (load()) is still establishing the new baseline. The dedicated
    // marker below distinguishes this from other non-history transactions
    // (mark-source delimiters, reference-definition cleanup), which DO need
    // to reach the change tracker so the dirty state follows the real doc.
    tr.setMeta("addToHistory", false);
    tr.setMeta(DOC_LOAD_META, true);
    view.dispatch(tr);
  });
}

/** setMarkdown 的文档加载标记（见 setMarkdown 与 changeTracker 的注释） */
const DOC_LOAD_META = "notemark:loadDocument";

/**
 * 给「空脚注定义」补一个空段落。
 *
 * milkdown 解析 `[^1]:`（无内容）得到的 footnote_definition 节点，其 content 是
 * `block+`，但当解析路径没有自动补默认子节点时，可能得到一个 content 为空的节点。
 * 这种节点没有任何可编辑位置：光标会被推到定义【之前】（上一个块末尾），于是
 * 「在脚注前输入」的内容经源码往返后丢失，光标映射也会退化到「上一个块」。
 * insertFootnote 里同样显式补了空段落（见 footnote.ts:144），这里在每次解析时
 * 统一兜底，保证空定义始终可编辑、光标能稳定落进定义内。
 * 仅在 content 确为空时插入，已含段落的定义不受影响。
 */
function ensureFootnoteParagraphs(doc: PMNode, schema: Schema): PMNode {
  const defType = schema.nodes.footnote_definition;
  const paraType = schema.nodes.paragraph;
  if (!defType || !paraType) return doc;
  const inserts: number[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === defType.name && node.content.size === 0) {
      inserts.push(pos + 1);
    }
  });
  if (inserts.length === 0) return doc;
  let patched = doc;
  // 从后往前插入，避免前面的插入改变后面节点的 pos
  for (const p of inserts.reverse()) {
    patched = patched.replace(p, p, new Slice(Fragment.from(paraType.create()), 0, 0));
  }
  return patched;
}

/**
 * 去掉「htmlBlock（块级 html：<center>/<div>/<table>…）之后紧跟、且其后还有内容
 * 的空段落」。
 *
 * 背景：源码里 `<center>文字</center>` 后面若留了空行（块间书写习惯），会被
 * Markdown 正常解析成一个空段落，于是渲染时 center 下方多出一行空段——这与
 * Typora 不符（Typora 不留）。把块级 html 归位到项目的 htmlBlock 节点（见
 * html-block.ts 的 priority 改动）只解决「被行内 html 抢走」那部分，空段仍来自
 * 源码里的空行，需要在这里解析后清掉。
 *
 * 只删「htmlBlock 后、且空段后方还有内容」的空段：文档末尾的空段保留（保证文末
 * 可编辑）；其它块（hr / 公式 / 普通段落）后的空段不受影响。
 */
function trimHtmlBlockTrailingEmptyParas(doc: PMNode, schema: Schema): PMNode {
  const paraType = schema.nodes.paragraph;
  const htmlBlockType = schema.nodes.htmlBlock;
  if (!paraType || !htmlBlockType) return doc;
  const kids: PMNode[] = [];
  doc.forEach((n) => kids.push(n));
  const toDelete = new Set<number>();
  for (let i = 0; i < kids.length - 1; i++) {
    const node = kids[i];
    const next = kids[i + 1];
    if (node.type === htmlBlockType && next.type === paraType && next.textContent.trim() === "") {
      toDelete.add(i + 1);
    }
  }
  if (toDelete.size === 0) return doc;
  const kept = kids.filter((_, i) => !toDelete.has(i));
  return doc.copy(Fragment.from(kept));
}

/**
 * 解析后文档归一化：补空脚注定义的可编辑段 + 清掉 htmlBlock 后自动产生的空段。
 * setMarkdown 与 docEqualsBaseline 共用，保证「加载后的文档」与「基线」口径一致，
 * 否则清掉空段会让脏检查误判「已编辑」。
 */
function normalizeParsedDoc(doc: PMNode, schema: Schema): PMNode {
  return trimHtmlBlockTrailingEmptyParas(
    ensureFootnoteParagraphs(doc, schema),
    schema
  );
}

/**
 * 当前编辑器文档是否仍等于「markdown 基线」解析出的文档（同步判断，无防抖）。
 *
 * 背景：编辑器文档变更监听采用 200ms 防抖。用户刚打完字就切源码时，
 * 脏标记回调可能尚未执行；getVisualContent() 必须先同步判断当前文档是否
 * 已经偏离基线，否则刚输入的文字会在源码草稿中凭空消失。
 *
 * 这里以「当前文档是否偏离 rawContent 基线」为同步判据，与 setMarkdown 走
 * 同一解析管线（LF 归一化 + guardUnclosedFrontmatter + ensureFootnoteParagraphs），
 * 保证「刚应用过基线、用户未编辑」时必然返回 true；任何用户编辑都会让文档
 * 结构偏离基线，从而被准确捕获。
 */
export function docEqualsBaseline(editor: Editor, markdown: string): boolean {
  return editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const parser = ctx.get(parserCtx);
    const serializer = ctx.get(serializerCtx);
    try {
      const source = markdown.replace(/\r\n?/g, "\n");
      const baseline = normalizeParsedDoc(
        parser(guardUnclosedFrontmatter(source)),
        view.state.schema,
      );
      // Heading IDs are derived render attributes updated by Milkdown's
      // non-history plugin after loading. Comparing ProseMirror nodes directly
      // would treat that generated ID as a user edit and force source mode to
      // reserialize the whole document. Markdown output is the semantic source
      // of truth: derived attributes are ignored, while any real content or
      // structure change still produces a different string.
      return (
        cleanMarkdownBr(serializer(baseline)) ===
        cleanMarkdownBr(serializer(view.state.doc))
      );
    } catch {
      // 解析异常时保守视为「已偏离基线」，走 mergeMarkdown 路径，
      // 至少不会丢掉用户刚输入的内容。
      return false;
    }
  });
}

/**
 * 可视化编辑器当前应保存 / 展示的 Markdown。
 *
 * 是否编辑过只以 docEqualsBaseline 为准：它同步比较当前文档与 rawContent
 * 基线，既覆盖「打字后 200ms 防抖回调尚未执行就切源码」的情况，也不会被
 * 加载阶段的派生事务（如标题 id 同步）误判为用户编辑。未偏离基线时原样
 * 返回原文，避免序列化把未改动的块（如缩进代码块）重写成围栏形式。
 */
export function visualContent(editor: Editor, raw: string): string {
  if (docEqualsBaseline(editor, raw)) return raw;
  return mergeMarkdown(raw, getMarkdown(editor));
}

// ==================== WYSIWYG ⇄ 源码 光标块级锚点映射 ====================
// 原理：Markdown 与解析后的文档存在语法损耗（**加粗**、![](图)、列表符号等），
// 逐字符精确映射不可行。但「叶子块」（段落/标题/代码块/表格单元格等不含子块的
// 块级节点）在两侧按文档顺序一一对应，且块内文本（纯文本）两侧一致。
// 因此以「光标所在叶子块的序号 + 块内文本偏移比例」为锚点双向映射，
// 切到源码后光标落在同一块对应行的文本处（块级精准、块内近似）。

/** mdast 节点（本项目用到的最小结构） */
interface MdNode {
  type: string;
  value?: string;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
  children?: MdNode[];
}

/** mdast 叶子块（与 ProseMirror 叶子块对称的结构信息） */
interface MdLeafBlock {
  /** 块内聚合纯文本（去除全部 markdown 语法后的文本） */
  text: string;
  /** 块起始字符 offset（含语法标记，如 **bold** 的 *） */
  start: number;
  /** 块结束字符 offset（不含） */
  end: number;
  /** 块内首个纯文本的字符 offset（用于块内光标定位） */
  textStart: number;
  /** 原始 mdast 节点（行内级映射需要读其子节点 position） */
  node: MdNode;
}

/** ProseMirror 叶子块（含文档位置信息） */
interface DocLeafBlock {
  text: string;
  /** 节点起始 pos */
  pos: number;
  /** 节点整体大小（nodeSize），用于判断光标是否落在块内 */
  size: number;
  node: PMNode;
}

/**
 * mdast 中会渲染成 ProseMirror 叶子块的节点类型（两侧结构对称）。
 * 注意是「候选集」+ isMdLeafBlock 的「不含块级子节点」二次判定：
 * - 空脚注定义 [^1]: 解析后内部无 paragraph 子节点 → 当作叶子块，
 *   让光标偏移能落在它身上（否则 offset 落空会退化到「上一个块」，
 *   表现为切回 WYSIWYG 时光标跑到脚注定义上一行）。
 * - 非空脚注定义含 paragraph → 不算叶子，下钻收集内部段落，与普通段落对称。
 */
const MD_LEAF_BLOCK_TYPES = new Set([
  "paragraph",
  "heading",
  "code",
  "math",
  "tableCell",
  "footnoteDefinition",
]);

/** 判断 mdast 节点是否为叶子块：是块级类型且不含块级子节点 */
function isMdLeafBlock(node: MdNode): boolean {
  if (!MD_LEAF_BLOCK_TYPES.has(node.type)) return false;
  return !(node.children ?? []).some((c) => MD_LEAF_BLOCK_TYPES.has(c.type));
}

/**
 * 聚合 mdast 子树内的全部文本。
 * mdast 中带 value 的节点（text/inlineCode/code/html/break 等）内容直接存于
 * value，无 children；若只遍历 children 会导致 code、inlineCode 等文本全部丢失，
 * 使两侧「同文本序」配对失败并错误降级。故先取 value，再聚合 children。
 */
function mdSubtreeText(node: MdNode): string {
  if (node.type === "text") return node.value ?? "";
  if (node.value != null) return node.value;
  return (node.children ?? []).map(mdSubtreeText).join("");
}

/** 找到子树内首个文本节点的字符 offset（块内光标定位用） */
function mdFirstTextOffset(node: MdNode): number | null {
  if (node.type === "text") return node.position?.start?.offset ?? null;
  for (const c of node.children ?? []) {
    const o = mdFirstTextOffset(c);
    if (o != null) return o;
  }
  return null;
}

/**
 * 围栏块（code / math）在 ProseMirror 侧没有围栏语法，
 * 光标内容起点是「内容第一行」，而 position.start 指向围栏行。
 * 这里跳过围栏行，返回内容开头的字符 offset。
 * 兼容 3+ 反引号 / 波浪线围栏，以及独立成行的 $$ 数学块围栏。
 *
 * remark 解析围栏块时，会把「围栏行前导空格」作为公共缩进从内容行移除，
 * 因此内容首字符可能不在围栏行换行后的第一个位置（缩进围栏场景）。
 * 这里按 CommonMark 规则取 contentStart + min(围栏缩进, 内容行缩进)。
 */
function mdContentStart(node: MdNode, source: string): number | null {
  if (node.type !== "code" && node.type !== "math") return null;
  const start = node.position?.start?.offset;
  if (start == null) return null;
  const lineEnd = source.indexOf("\n", start);
  const line = lineEnd < 0 ? source.slice(start) : source.slice(start, lineEnd);
  if (/^\s*(`{3,}|~{3,}|\$\$\s*$)/.test(line)) {
    if (lineEnd < 0) return start;
    const contentStart = lineEnd + 1;
    // 围栏行前导空格数（position.start 指向 "```" 本身，需回溯到行首）
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    const fenceIndent = start - lineStart;
    // 内容第一行的前导空白（remark 与内容行公共缩进比较后取较小者）
    const nl2 = source.indexOf("\n", contentStart);
    const first =
      nl2 < 0 ? source.slice(contentStart) : source.slice(contentStart, nl2);
    const contentIndent = (first.match(/^\s*/) || [""])[0].length;
    return contentStart + Math.min(fenceIndent, contentIndent);
  }
  return null;
}

/** 按文档顺序收集 mdast 中的全部叶子块 */
function collectMdLeafBlocks(
  node: MdNode,
  out: MdLeafBlock[],
  source: string
): void {
  if (isMdLeafBlock(node)) {
    const pos = node.position;
    if (pos?.start?.offset != null && pos?.end?.offset != null) {
      out.push({
        text: mdSubtreeText(node),
        start: pos.start.offset,
        end: pos.end.offset,
        node,
        textStart:
          mdContentStart(node, source) ??
          mdFirstTextOffset(node) ??
          pos.start.offset,
      });
    }
    return; // 叶子块不再下钻（inline 子节点无需处理）
  }
  for (const c of node.children ?? []) collectMdLeafBlocks(c, out, source);
}

/**
 * 收集源码中「独立成行的 [toc]」的字符区间 [start, end)，用于反向光标映射。
 *
 * 注意：toc 在 mdast 侧不是叶子块（不在 MD_LEAF_BLOCK_TYPES 里），
 * collectMdLeafBlocks 不会收集它，因此无法从 mdBlocks 拿到 toc 的源码位置；
 * 这里改为直接按行扫描源码，找「整行仅 [toc]」的行，得到其 [start, end)。
 * 行尾的 \r 已计入 line.length，故 end 落在换行符之前，offset 体系与传入的
 * markdown / offset 保持一致。
 */
function collectSourceTocRanges(src: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  const lines = src.split("\n");
  let offset = 0;
  for (const line of lines) {
    const lineEnd = offset + line.length;
    if (/^\s*\[toc\]\s*$/.test(line)) ranges.push({ start: offset, end: lineEnd });
    offset = lineEnd + 1; // 跳过换行符（CRLF 的 \r 已计入 line.length）
  }
  return ranges;
}

/**
 * 去掉 \r（CRLF 行尾符）后的文本。
 * 源码侧（remark 解析 CRLF 原文件）会保留 \r，而 Milkdown 解析时剥掉 \r，
 * 两侧代码块文本因此不一致导致配对失败。配对与比例计算统一按「可视文本」比较。
 */
const normText = (s: string) => s.replace(/\r/g, "");

/** 统计 raw 文本 [from, to) 区间内的 \r 数量 */
function crCountIn(raw: string, from: number, to: number): number {
  const hi = Math.min(to, raw.length);
  let n = 0;
  for (let i = from; i < hi; i++) {
    if (raw.charCodeAt(i) === 13) n++;
  }
  return n;
}

/** 从 raw 文本 from 位置前进 visible 个「可视字符」（\r 不计），返回目标 offset */
function advanceVisible(raw: string, from: number, visible: number): number {
  let i = from;
  let left = visible;
  while (left > 0 && i < raw.length) {
    if (raw.charCodeAt(i) !== 13) left--;
    i++;
  }
  return i;
}

/**
 * 返回 text 中前 visible 个「可视字符」（\r 不计）占用的原始字符数（含 \r）。
 * 用于把「可视偏移」换算回含 \r 的原始文本坐标（PM 文档侧）。
 */
function visibleSpanRaw(text: string, visible: number): number {
  let left = visible;
  let i = 0;
  while (left > 0 && i < text.length) {
    if (text.charCodeAt(i) !== 13) left--;
    i++;
  }
  return i;
}

/**
 * md 源码区间 ↔ PM 块内偏移 的对应关系（行内级）。
 *
 * mdast 的行内叶子节点（text / inlineCode）自带精确 position，且与 PM 侧的文本
 * 节点逐字符 1:1。据此建表后语法标记（**、`、[]()）自然被跳过，块内偏移无需
 * 再按比例估算——比例估算在「源码含标记、PM 是渲染后文本」时误差会随块长放大。
 */
interface InlineSpan {
  /** md 源码区间起点（原始 offset，含 \r） */
  mdStart: number;
  /** md 源码区间终点（不含） */
  mdEnd: number;
  /** 该片段在 PM 块内的起始偏移（PM 坐标，块内容开头为 0） */
  docOffset: number;
  /** 该片段的可视文本长度 */
  docLen: number;
  /** 该片段在 PM 侧的原始长度（含 \r），用于判断位置是否落在片段末尾 */
  docRawLen: number;
  /** 语法外框起点（含 ** 等标记）；无外框时为 null */
  frameStart: number | null;
  /** 语法外框终点（不含）；无外框时为 null */
  frameEnd: number | null;
}

/** mdast 叶子块中「会渲染成 PM 文本」的节点类型 */
const MD_TEXT_LEAF_TYPES = new Set(["text", "inlineCode"]);

/** 包裹文本的行内标记类型：其 position 含语法标记本身（如 **bold** 的 `**`） */
const MD_MARK_TYPES = new Set([
  "strong",
  "emphasis",
  "link",
  "delete",
  // ^上标^ / ~下标~ 的 ^ ~ 也要算进外框，反向映射时才能把标记还原回去
  "superscript",
  "subscript",
]);

/** mdast 文本叶子 + 其语法外框（含语法标记的范围，供选区边界吸附使用） */
interface MdTextLeaf {
  node: MdNode;
  frameStart: number | null;
  frameEnd: number | null;
}

/**
 * 收集 mdast 子树中会渲染成 PM 文本的叶子节点，同时记录「语法外框」。
 *
 * 外框是包含语法标记的范围：inlineCode 自身的 position 含反引号，
 * strong / emphasis / link 的 position 含 `**`、`*`、`[]()`，而它们子节点
 * （text）的 position 不含标记。反向映射时靠外框把标记还原回去，否则
 * 「选中 **bold** 整段」映射回源码会丢掉 `**`，只剩 `bold`。
 */
function collectMdTextLeaves(
  node: MdNode,
  out: MdTextLeaf[],
  frame: { start: number | null; end: number | null } = { start: null, end: null }
): void {
  if (MD_TEXT_LEAF_TYPES.has(node.type)) {
    const start = node.position?.start?.offset;
    if (start != null) {
      // inlineCode 自身即外框（position 含反引号、value 不含）
      const own =
        node.type === "inlineCode"
          ? { start, end: node.position?.end?.offset ?? null }
          : frame;
      out.push({ node, frameStart: own.start, frameEnd: own.end });
    }
    return;
  }
  // 进入标记节点：嵌套时以最外层标记为准
  const isMark = MD_MARK_TYPES.has(node.type);
  const next =
    isMark && frame.start == null
      ? {
          start: node.position?.start?.offset ?? null,
          end: node.position?.end?.offset ?? null,
        }
      : frame;
  for (const c of node.children ?? []) collectMdTextLeaves(c, out, next);
}

/**
 * 建立「md 叶子块 ↔ PM 叶子块」的行内级映射表。
 *
 * 两侧文本片段严格 1:1 且逐段一致时返回映射表；结构不对等（图片、内联公式、
 * 内联 HTML 等在 PM 侧没有文本对应物）时返回 null，由调用方降级到块级近似，
 * 保证任何情况下都不会映射失败或越界。
 */
function buildInlineMap(md: MdLeafBlock, doc: DocLeafBlock): InlineSpan[] | null {
  // 围栏块（代码 / 数学）整块是纯文本、没有行内节点，按整块直接对应
  if (md.node.type === "code" || md.node.type === "math") {
    const value = md.node.value ?? "";
    if (normText(value) !== normText(doc.text)) return null;
    return [
      {
        mdStart: md.textStart,
        mdEnd: md.end,
        docOffset: 0,
        docLen: normText(value).length,
        // 必须用 PM 侧实际长度：源码侧（remark 解析 CRLF）保留 \r，
        // PM 侧已被规范化掉 \r，用 value.length 会算出越界位置，
        // 代码块派发选区时抛 RangeError（CRLF 文件专有，LF 下两者相等故不暴露）
        docRawLen: doc.text.length,
        frameStart: null,
        frameEnd: null,
      },
    ];
  }
  // PM 侧：按块内偏移顺序收集文本片段（atom 节点无文本，仅推进偏移）
  const docSpans: { offset: number; size: number; text: string }[] = [];
  let offset = 0;
  doc.node.forEach((child) => {
    if (child.isText)
      docSpans.push({ offset, size: child.nodeSize, text: child.text ?? "" });
    offset += child.nodeSize;
  });
  const mdLeaves: MdTextLeaf[] = [];
  collectMdTextLeaves(md.node, mdLeaves);
  if (mdLeaves.length === 0 || mdLeaves.length !== docSpans.length) return null;
  const spans: InlineSpan[] = [];
  for (let i = 0; i < mdLeaves.length; i++) {
    const leaf = mdLeaves[i];
    const start = leaf.node.position?.start?.offset;
    const end = leaf.node.position?.end?.offset;
    if (start == null || end == null) return null;
    // 文本不一致（转义字符解码等）会让块内偏移失真，降级到块级
    if (normText(leaf.node.value ?? "") !== normText(docSpans[i].text)) return null;
    spans.push({
      mdStart: start,
      mdEnd: end,
      docOffset: docSpans[i].offset,
      docLen: normText(docSpans[i].text).length,
      docRawLen: docSpans[i].size,
      frameStart: leaf.frameStart,
      frameEnd: leaf.frameEnd,
    });
  }
  return spans;
}

/** 用行内映射表把 md 字符 offset 换算为 PM 文档位置（字符级） */
function mdOffsetToDocBySpans(
  spans: InlineSpan[],
  doc: DocLeafBlock,
  source: string,
  offset: number
): number {
  // 落在片段间隙时取最近的左侧片段，其后由片段长度收敛
  let span = spans[0];
  for (const s of spans) {
    if (offset >= s.mdStart) span = s;
  }
  const visDelta = Math.max(
    0,
    offset - span.mdStart - crCountIn(source, span.mdStart, offset)
  );
  const rest = doc.text.slice(span.docOffset);
  const adv = visibleSpanRaw(rest, Math.min(visDelta, normText(rest).length));
  return Math.max(
    doc.pos,
    Math.min(doc.pos + doc.size, doc.pos + 1 + span.docOffset + adv)
  );
}

/** 用行内映射表把 PM 文档位置换算为 md 字符 offset（字符级） */
function docPosToMdOffsetBySpans(
  spans: InlineSpan[],
  md: MdLeafBlock,
  doc: DocLeafBlock,
  source: string,
  pos: number,
  /** 是否把落在标记内容边界的位置吸附到含语法的外框 */
  snap: boolean
): number {
  const within = Math.max(0, pos - (doc.pos + 1));
  let span = spans[0];
  for (const s of spans) {
    if (within >= s.docOffset) span = s;
  }
  // 边界吸附：位置正好落在片段内容的首/尾时，把结果扩到语法外框。
  // 否则「选中 **bold** word」反向还原后会丢掉 **，只剩 bold** word。
  // 仅选区启用：光标停靠时吸附会改变输入语义（见 mapCaretToMdOffset 的 snap）
  if (snap && span.frameStart != null && within === span.docOffset) {
    return Math.min(md.end, Math.max(md.start, span.frameStart));
  }
  if (snap && span.frameEnd != null && within === span.docOffset + span.docRawLen) {
    return Math.min(md.end, Math.max(md.start, span.frameEnd));
  }
  const rest = doc.text.slice(span.docOffset);
  const rawDelta = Math.max(0, Math.min(within - span.docOffset, rest.length));
  const visDelta = Math.max(0, rawDelta - crCountIn(rest, 0, rawDelta));
  return Math.min(
    md.end,
    Math.max(md.start, advanceVisible(source, span.mdStart, visDelta))
  );
}

/** 在 blocks 中找出第 ordinal 个 text 相同的块（按去 \r 后的可视文本比较） */
function findBlockByOrdinal<T extends { text: string }>(
  blocks: T[],
  text: string,
  ordinal: number
): T | null {
  const key = normText(text);
  let n = 0;
  for (const b of blocks) {
    if (normText(b.text) === key && ++n === ordinal) return b;
  }
  return null;
}

/** 按文档顺序收集 ProseMirror 中的全部叶子块 */
function collectDocLeafBlocks(doc: PMNode): DocLeafBlock[] {
  const out: DocLeafBlock[] = [];
  doc.descendants((node, pos) => {
    let hasBlockChild = false;
    node.content.forEach((c) => {
      if (c.isBlock) hasBlockChild = true;
    });
    if (node.isBlock && !hasBlockChild) {
      out.push({ text: node.textContent, pos, size: node.nodeSize, node });
    }
    return true;
  });
  return out;
}

/**
 * 把 WYSIWYG 光标位置映射为 markdown 源码中的字符 offset（块级锚点）。
 * 配对优先按「同文本序」消歧重复内容，失败时降级按整体块序号对齐，
 * 保证绝大多数场景都能锚定到同一块所在行（而非返回 null 导致光标不动）。
 * 仅在空文档 / 空源码时返回 null。
 * @param markdown 将展示在源码 textarea 中的文本（与光标定位目标一致）
 */
/**
 * 把 WYSIWYG 中的单个文档位置 pos 映射为 markdown 源码字符 offset（块级锚点）。
 * 逻辑与 wysiwygCaretToMarkdownOffset 完全一致，抽成内部函数以便选区两端共用。
 */
function mapCaretToMdOffset(
  view: EditorView,
  ctx: EditorCtx,
  markdown: string,
  pos: number,
  /**
   * 是否把落在标记内容边界的位置吸附到含语法的外框。
   * 选区需要（保证还原后语法完整，选中 **bold** 而非 bold）；
   * 光标不能要——光标停在 bold 开头时，吸附前后输入 X 分别是
   * X**bold** 与 **Xbold**，语义完全不同。
   */
  snap = false
): number | null {
  const doc = view.state.doc;
  if (doc.content.size <= 0) return null;
  const docBlocks = collectDocLeafBlocks(doc);
  if (docBlocks.length === 0) return null;
  // [toc] 是「整行语法」的块级 atom，光标不可能落在它内部，只能悬在其前后边界。
  // 光标恰在 toc 结束边界（= 其后内容开始之前）时，视觉上属于 [toc] 之后：
  // 后随内容块 → 视同光标在该块内容开头（源码锚到该行文本起点）；
  // toc 是文档末尾的语法块 → 视同光标在文末（源码锚到文本末尾）。
  // 否则会把空 toc 块当锚：其文本为空、md 侧却是文本段落 "[toc]"（两侧结构
  // 天然不对称），配对失败降级到该段落 textStart，光标就落到 `[` 前面。
  for (let guard = 0; guard < docBlocks.length; guard++) {
    const toc = docBlocks.find(
      (b) =>
        b.node.type.name === "toc" &&
        (pos === b.pos || pos === b.pos + b.size)
    );
    if (!toc) break;
    // 多个 toc 时按文档顺序取对应的源码 [toc] 行
    const tocIndex = docBlocks
      .filter((b) => b.node.type.name === "toc")
      .indexOf(toc);
    const src = collectSourceTocRanges(markdown)[tocIndex];
    if (pos === toc.pos + toc.size) {
      // 光标在 toc 之后：文末 → 源码末尾；否则落到下一个内容块开头
      const next = docBlocks.find((b) => b.pos > toc.pos);
      if (!next) return markdown.length; // [toc] 在文档末尾 → 锚到源码末尾
      pos = next.pos + 1; // 跳到下一块内容开头；紧邻仍是 toc 时循环继续跳过
    } else {
      // 光标在 toc 之前：锚到 [toc] 源码行开头，保证「之前」往返一致
      if (src) return src.start;
      pos = toc.pos + 1;
    }
  }
  // 光标所在叶子块：优先取包含 pos 的块；
  // pos 落在块间/文档开头（不在任何块区间内）时，取「块中心」与 pos 最近的块
  const cursor = docBlocks.find((b) => pos >= b.pos && pos <= b.pos + b.size);
  let target: DocLeafBlock;
  if (cursor) {
    target = cursor;
  } else {
    target = docBlocks[0];
    let best = Infinity;
    for (const b of docBlocks) {
      const d = Math.abs(pos - (b.pos + b.size / 2));
      if (d < best) {
        best = d;
        target = b;
      }
    }
  }
  // 块整体序号（配对失败时的降级锚点）
  const index = docBlocks.indexOf(target);
  // 该块是文档中第几个「文本相同」的块（同文本序配对，消歧重复内容）
  let ordinal = 0;
  for (const b of docBlocks) {
    if (normText(b.text) === normText(target.text)) {
      ordinal++;
      if (b === target) break;
    }
  }
  // 块内文本偏移比例：以内容开头（pos + 1）为 0 点、可视内容长度为分母，
  // 与 mdast 侧 textStart（内容开头）+ 可视内容长度 对齐。
  // PM 位置按原始字符计数：CRLF 文件加载的代码块文本含 \r，
  // 直接相减会把 \r 也算进可视偏移导致比例偏大，需先换算为可视偏移。
  const textLen = normText(target.text).length;
  const rawWithin = Math.max(0, pos - (target.pos + 1));
  const within = Math.max(
    0,
    Math.min(
      textLen,
      rawWithin - crCountIn(target.text, 0, Math.min(rawWithin, target.text.length))
    )
  );
  const ratio = textLen > 0 ? within / textLen : 0;
  // mdast 侧定位：同文本序优先，整体序号降级
  // 无闭合围栏的开头 --- 会触发 remark-frontmatter 误吞后续块，解析前先防护；
  // *** 与 --- 等长，mdast position offset 不变，仍可用原始 markdown 做 offset 换算
  const remark = ctx.get(remarkCtx);
  const mdBlocks: MdLeafBlock[] = [];
  collectMdLeafBlocks(
    remark.parse(guardUnclosedFrontmatter(markdown)) as MdNode,
    mdBlocks,
    markdown
  );
  if (mdBlocks.length === 0) return null;
  const md =
    findBlockByOrdinal(mdBlocks, target.text, ordinal) ??
    mdBlocks[Math.min(index, mdBlocks.length - 1)];
  // 优先走行内级精确映射：mdast 行内节点 position 建表，语法标记天然跳过
  const spans = buildInlineMap(md, target);
  if (spans) return docPosToMdOffsetBySpans(spans, md, target, markdown, pos, snap);
  // 结构不对等（图片/公式/内联 HTML）时降级：块内按可视长度比例估算
  // 把可视偏移比例落到 mdast 块：从内容开头前进 ratio*normLen 个可视字符，
  // advanceVisible 跳过 \r，返回与 textarea 同一 offset 体系（含 \r）的位置
  const normLen = normText(md.text).length;
  // 空块（如空脚注定义 `[^1]:`、空表格单元格）：两侧都无文本，比例恒 0，
  // 上面的估算会落到 textStart——脚注的 textStart 是 `[`（行首），表现为
  // 「切源码后光标停在 [^1]: 前面」。空内容本无块内位置可分，直接落到
  // 块尾 = 内容起点（`:` 之后），源码里在此输入即进入脚注内容。
  if (textLen === 0 && normLen === 0) return md.end;
  // PM 空块但 md 侧没有对应空块（配对降级到有内容的块）：常见于文末空段落
  // （回车后未输入就切源码）、[toc] 后新起的空段落等。空块内部没有可量化的
  // 位置，若光标在它内容区且它是文档最后一块，源码里唯一合理锚点是「文本
  // 末尾」——否则比例估算会落到降级块的 textStart（[toc] 的 `[` 前 / 文首）。
  if (
    textLen === 0 &&
    pos >= target.pos + 1 &&
    target === docBlocks[docBlocks.length - 1]
  ) {
    return markdown.length;
  }
  const _f = Math.min(
    md.end,
    Math.max(md.start, advanceVisible(markdown, md.textStart, Math.round(ratio * normLen)))
  );
  return _f;
}

/**
 * 把 WYSIWYG 光标位置映射为 markdown 源码中的字符 offset（块级锚点）。
 * 配对优先按「同文本序」消歧重复内容，失败时降级按整体块序号对齐，
 * 保证绝大多数场景都能锚定到同一块所在行（而非返回 null 导致光标不动）。
 * 仅在空文档 / 空源码时返回 null。
 * @param markdown 将展示在源码 textarea 中的文本（与光标定位目标一致）
 */
export function wysiwygCaretToMarkdownOffset(
  editor: Editor,
  markdown: string
): number | null {
  return editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    return mapCaretToMdOffset(view, ctx, markdown, view.state.selection.head);
  });
}

/** WYSIWYG 选区在 markdown 源码中对应的字符区间（块级锚点近似） */
export interface MdSelectionRange {
  from: number;
  to: number;
}

/**
 * 把 WYSIWYG 选区（含单点光标）映射为 markdown 源码中的字符区间。
 * 选区两个端点各自独立做块级锚点映射，端点同块时字符级精准；
 * 跨块时两端各自落在本块对应行，整体是块级近似。无选区时返回单点区间。
 */
export function wysiwygSelectionToMarkdownOffsets(
  editor: Editor,
  markdown: string
): MdSelectionRange | null {
  return editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const sel = view.state.selection;
    // 仅真实选区吸附语法边界；退化成光标时保持位置保真
    const snap = sel.from !== sel.to;
    const from = mapCaretToMdOffset(view, ctx, markdown, sel.from, snap);
    if (from == null) return null;
    if (sel.from === sel.to) return { from, to: from };
    const to = mapCaretToMdOffset(view, ctx, markdown, sel.to, snap);
    if (to == null) return { from, to: from };
    return { from: Math.min(from, to), to: Math.max(from, to) };
  });
}

/**
 * 把 markdown 源码中的字符 offset 映射为 WYSIWYG 文档位置（块级锚点）。
 * 配对策略与 mapCaretToMdOffset 对称：同文本序优先、整体序号降级。
 */
function mapMdOffsetToDocPos(
  view: EditorView,
  ctx: EditorCtx,
  markdown: string,
  offset: number
): number | null {
  const doc = view.state.doc;
  if (doc.content.size <= 0) return null;
  const docBlocks = collectDocLeafBlocks(doc);
  if (docBlocks.length === 0) return null;
  // mdast 侧找包含 offset 的块；落在块间/末尾空行取最近的左侧块；落在最前取第一块
  // 同 mapCaretToMdOffset：解析前先防无闭合围栏的开头 --- 误吞（*** 与 --- 等长）
  const remark = ctx.get(remarkCtx);
  const ast = remark.parse(guardUnclosedFrontmatter(markdown)) as MdNode;
  const mdBlocks: MdLeafBlock[] = [];
  collectMdLeafBlocks(ast, mdBlocks, markdown);
  // [toc] 反向对称处理：toc 在 mdast 侧不进 mdBlocks（见 MD_LEAF_BLOCK_TYPES），
  // 源码里 [toc] 行是「空洞」。若 offset 落在 [toc] 行（含）到「下一个 md 块起点」
  // 之间（即 toc 之后的空白/空洞区；toc 为文档末尾时不存在下一个 md 块，nextMdStart
  // 为 Infinity），光标应置于该 toc 节点之后。这样既能修正「输入 [toc] 后切源码再切
  // 回，光标跑 toc 前面」的问题，也覆盖「文档仅含 [toc]」这种 mdBlocks 为空的场景
  // （故本分支须放在 mdBlocks 空检查之前）。当 offset 已深入 toc 之后的真实内容块时，
  // 交给下方通用逻辑以保持块内精度。
  const tocRanges = collectSourceTocRanges(markdown);
  const lastTocDoc = [...docBlocks]
    .reverse()
    .find((b) => b.node.type.name === "toc");
  const lastTocSrc = tocRanges.length ? tocRanges[tocRanges.length - 1] : null;
  if (lastTocDoc && lastTocSrc && offset >= lastTocSrc.start) {
    const nextMdStart = mdBlocks
      .filter((b) => b.start > lastTocSrc.start)
      .reduce((m, b) => Math.min(m, b.start), Infinity);
    if (offset < nextMdStart) {
      return lastTocDoc.pos + lastTocDoc.size;
    }
  }
  if (mdBlocks.length === 0) return null;
  let target: MdLeafBlock = mdBlocks[mdBlocks.length - 1];
  for (const b of mdBlocks) {
    if (offset >= b.start && offset <= b.end) {
      target = b;
      break;
    }
    if (offset >= b.start) target = b;
  }
  if (offset < mdBlocks[0].start) target = mdBlocks[0];
  // 块整体序号（配对失败时的降级锚点）
  const index = mdBlocks.indexOf(target);
  // 该块是 mdast 中第几个「文本相同」的块（同文本序配对，消歧重复内容）
  let ordinal = 0;
  for (const b of mdBlocks) {
    if (normText(b.text) === normText(target.text)) {
      ordinal++;
      if (b === target) break;
    }
  }
  // 块内文本偏移比例：offset 到内容开头之间的可视偏移（跳过 \r）÷ 可视内容长度
  const normLen = normText(target.text).length;
  const rawWithin = Math.max(0, offset - target.textStart);
  const visWithin = Math.max(
    0,
    rawWithin - crCountIn(markdown, target.textStart, offset)
  );
  const ratio = normLen > 0 ? Math.min(1, visWithin / normLen) : 0;
  // doc 侧定位：同文本序优先，整体序号降级
  const docBlock =
    findBlockByOrdinal(docBlocks, target.text, ordinal) ??
    docBlocks[Math.min(index, docBlocks.length - 1)];
  // 优先走行内级精确映射：mdast 行内节点 position 建表，语法标记天然跳过
  const spans = buildInlineMap(target, docBlock);
  if (spans) return mdOffsetToDocBySpans(spans, docBlock, markdown, offset);
  // 结构不对等（图片/公式/内联 HTML）时降级：块内按可视长度比例估算
  // 内容开头（docBlock.pos + 1）为 0 点、可视内容长度为分母，与 mdast 侧对齐。
  // PM 位置按原始字符计数：可视偏移换算回 PM 坐标时要把块内 \r 加回
  // （CRLF 文件加载的代码块文本含 \r，直接加可视偏移会少算）。
  const docTextLen = normText(docBlock.text).length;
  const docRawWithin = visibleSpanRaw(docBlock.text, Math.round(docTextLen * ratio));
  const _r = Math.max(
    docBlock.pos,
    Math.min(docBlock.pos + docBlock.size, docBlock.pos + 1 + docRawWithin)
  );
  return _r;
}

/** 安全地派发选区：位置按当前文档长度收敛并兜底异常，避免越界抛错 */
function dispatchSelectionSafely(
  view: EditorView,
  start: number,
  end: number,
  /** 是否把选区滚动到可见。仅首次设置时需要；stabilize 的重放不带滚动，否则连续多次滚动会抖 */
  scroll = false
): boolean {
  try {
    const doc = view.state.doc;
    const size = doc.content.size;
    const f = Math.min(Math.max(start, 0), size);
    const t = Math.min(Math.max(end, 0), size);
    const tr = view.state.tr.setSelection(TextSelection.create(doc, f, t));
    view.dispatch(scroll ? tr.scrollIntoView() : tr);
    return true;
  } catch {
    /* 文档已变动导致位置失效，忽略 */
    return false;
  }
}

/**
 * 文档末尾若是块级原子（如 toc、独立图片），其「之后」不是一个合法的文本光标位，
 * ProseMirror 会把光标吸附到前一块末尾（原子上一行）。此时插入一个空段落承接光标，
 * 使其真正落在原子之后、可继续输入；返回修正后的光标位置。
 * 仅当目标位置恰好等于文档末尾（原子之后）才处理，其余位置原样返回。
 */
function ensureTrailingParagraphForCaret(view: EditorView, pos: number): number {
  const doc = view.state.doc;
  if (pos !== doc.content.size) return pos; // 不在文档末尾（原子之后），无需处理
  const last = doc.lastChild;
  if (!last || last.isTextblock) return pos; // 末尾已是文本块，位置合法
  const paraType = view.state.schema.nodes.paragraph;
  if (!paraType) return pos;
  const para = paraType.createAndFill();
  if (!para) return pos;
  const tr = view.state.tr.insert(doc.content.size, para);
  view.dispatch(tr);
  return tr.doc.content.size - para.nodeSize + 1; // 新段落内容起点
}

/** 请求把当前选区滚动到可见（不改变选区本身） */
function scrollSelectionIntoView(view: EditorView): void {
  try {
    if ((view as unknown as { isDestroyed?: boolean }).isDestroyed) return;
    view.dispatch(view.state.tr.scrollIntoView());
  } catch {
    /* 文档已销毁或状态已变，忽略 */
  }
}

/**
 * 把光标所在块滚动到指定的视口位置。
 *
 * ProseMirror 的 scrollIntoView 只保证「刚好可见」，光标会贴着视口顶部或底部。
 * 切换模式时传入切换前光标在屏幕上的位置，即可让光标停在原处（视线不动）；
 * targetY 为 null 时退化为居中。已在目标附近时不调整，避免无谓滚动。
 */
function alignCaretInScroller(view: EditorView, targetY: number | null): void {
  try {
    if ((view as unknown as { isDestroyed?: boolean }).isDestroyed) return;
    const at = view.domAtPos(view.state.selection.head);
    const node = at.node;
    const el: HTMLElement | null =
      node.nodeType === 3 ? node.parentElement : (node as HTMLElement);
    if (!el) return;
    // 光标所在的可视块：代码块的 CM 行 / 段落 / 标题 / 列表项
    const block =
      el.closest?.(".cm-line") ??
      el.closest?.("p, h1, h2, h3, h4, h5, h6, li") ??
      el;
    // 向上找滚动容器
    let p = block.parentElement;
    let scroller: HTMLElement | null = null;
    while (p) {
      const ov = getComputedStyle(p).overflowY;
      if (ov === "auto" || ov === "scroll") {
        scroller = p;
        break;
      }
      p = p.parentElement;
    }
    if (!scroller) return;
    const blockRect = block.getBoundingClientRect();
    const scRect = scroller.getBoundingClientRect();
    // 未指定目标位置时退化为居中
    const desired = targetY != null ? targetY : (scRect.height - blockRect.height) / 2;
    const delta = blockRect.top - (scRect.top + desired);
    if (Math.abs(delta) < scRect.height * 0.12) return; // 已在目标附近
    scroller.scrollTop += delta;
  } catch {
    /* 布局异常（节点已移除等）时忽略 */
  }
}

/** pos 是否落在某个 code_block 的开头（forwardUpdate 钳住选区的特征） */
function isCodeBlockStart(view: EditorView, pos: number): boolean {
  let found = false;
  view.state.doc.nodesBetween(0, view.state.doc.content.size, (node, p) => {
    // forwardUpdate 推送的位置是 node.pos + 1 + main.from，main.from=0 时为内容开头
    if (node.type.name === "code_block" && (p === pos || p + 1 === pos)) {
      found = true;
      return false;
    }
    return !found;
  });
  return found;
}

/**
 * 延迟重放选区直到稳定。
 *
 * 背景：setMarkdown 重建文档后，交互式代码块的 node-view 是新建的。PM 派发
 * 选区时 node-view 的 setSelection 内部 initializeCodeMirror 创建 CM，但 CM 的
 * DOM 要等 Vue 组件 onMounted 后才挂载（isConnected）；未挂载时 setSelection
 * 会提前 return、丢弃 anchor/head，CM 保持初始选区 [0,0]。随后 CM 挂载并获得
 * 焦点后，code-block 插件的 forwardUpdate 会把 [0,0] 推回 PM，把刚恢复的选区
 * 钳到代码块起点。
 *
 * 对策：等 CM 挂载完成后重放同一选区。此时 node-view 的 setSelection 能真正把
 * 选区同步进 CM，CM 与 PM 一致后 forwardUpdate 不再破坏，选区自然稳定。
 * 重放只在选区仍停留在某个代码块起点（被钳住的标志）时进行，避免覆盖用户
 * 已做的任何调整。
 */
function stabilizeSelection(view: EditorView, start: number, end: number): void {
  let attempts = 8;
  const tick = () => {
    if (attempts-- <= 0) return;
    if ((view as unknown as { isDestroyed?: boolean }).isDestroyed) return;
    const sel = view.state.selection;
    if (sel.from === start && sel.to === end) return; // 已就位
    if (sel.from !== sel.to) return; // 用户已另选区间，尊重
    if (!isCodeBlockStart(view, sel.from)) return; // 非被钳住，尊重用户
    dispatchSelectionSafely(view, start, end);
    setTimeout(tick, 40);
  };
  setTimeout(tick, 40);
}

/**
 * 把 markdown 源码中的字符 offset 映射为 WYSIWYG 光标位置（块级锚点），
 * 并设置光标、聚焦编辑器。配对策略与 wysiwygCaretToMarkdownOffset 对称：
 * 同文本序优先、整体序号降级，失败时保持原光标位置不变。
 * @param markdown 源码 textarea 中的文本（与编辑器当前内容一致）
 */

export function setCaretByMarkdownOffset(
  editor: Editor,
  markdown: string,
  offset: number,
  /**
   * 期望光标停留的视口位置（相对滚动容器顶部的像素）。
   * 切换模式时传入切换前光标在屏幕上的位置，做到「视线不动」；
   * 不传时退化为居中。
   */
  targetViewY: number | null = null
): void {
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const doc = view.state.doc;
    const docSize = doc.content.size;
    if (docSize <= 0) return;
    const pos = mapMdOffsetToDocPos(view, ctx, markdown, offset);
    if (pos == null) return;
    // 文档末尾非文本原子（如 toc）之后不是合法光标位，PM 会吸附到上一行；
    // 插入空段落承接，让光标真正落在原子之后。
    const caretPos = ensureTrailingParagraphForCaret(view, pos);
    dispatchSelectionSafely(view, caretPos, caretPos, true);
    view.focus();
    // 可视化容器可能刚从 display:none 恢复（退出源码模式），首帧布局尚未稳定，
    // scrollIntoView 算不出位置，下一帧补一次滚动
    requestAnimationFrame(() => {
      scrollSelectionIntoView(view);
      alignCaretInScroller(view, targetViewY);
    });
    stabilizeSelection(view, pos, pos);
  });
}

/**
 * 把 markdown 源码中的字符区间映射为 WYSIWYG 选区（块级锚点），
 * 并设置选区、聚焦编辑器。from === to 时等价于设置单点光标。
 * 两个端点各自独立映射，端点同块时字符级精准，跨块时块级近似。
 */
export function setSelectionByMarkdownOffsets(
  editor: Editor,
  markdown: string,
  from: number,
  to: number,
  /** 期望光标停留的视口位置，语义同 setCaretByMarkdownOffset */
  targetViewY: number | null = null
): void {
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const doc = view.state.doc;
    const docSize = doc.content.size;
    if (docSize <= 0) return;
    const a = mapMdOffsetToDocPos(view, ctx, markdown, from);
    if (a == null) return;
    let b = a;
    if (to !== from) {
      const m = mapMdOffsetToDocPos(view, ctx, markdown, to);
      if (m != null) b = m;
    }
    const start = Math.min(a, b);
    const end = Math.max(a, b);
    dispatchSelectionSafely(view, start, end, true);
    view.focus();
    // 同上：容器刚恢复显示时首帧滚不动，下一帧补一次
    requestAnimationFrame(() => {
      scrollSelectionIntoView(view);
      alignCaretInScroller(view, targetViewY);
    });
    stabilizeSelection(view, start, end);
  });
}

/**
 * 测量当前光标在屏幕上的位置（相对滚动容器顶部的像素）。
 * 切换模式前调用，把结果传给另一侧，即可让光标停在原处（视线不动）。
 */
export function getCaretViewY(editor: Editor): number | null {
  return editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    try {
      const at = view.domAtPos(view.state.selection.head);
      const node = at.node;
      const el: HTMLElement | null =
        node.nodeType === 3 ? node.parentElement : (node as HTMLElement);
      if (!el) return null;
      const block =
        el.closest?.(".cm-line") ??
        el.closest?.("p, h1, h2, h3, h4, h5, h6, li") ??
        el;
      let p = block.parentElement;
      let scroller: HTMLElement | null = null;
      while (p) {
        const ov = getComputedStyle(p).overflowY;
        if (ov === "auto" || ov === "scroll") {
          scroller = p;
          break;
        }
        p = p.parentElement;
      }
      const scRect = scroller
        ? scroller.getBoundingClientRect()
        : { top: 0, height: window.innerHeight };
      return block.getBoundingClientRect().top - scRect.top;
    } catch {
      return null;
    }
  });
}

/** 大纲条目（侧边栏「大纲」面板的数据源） */
export interface HeadingItem {
  /** 标题层级（1~6） */
  level: number;
  /** 标题文本；空标题显示为占位文案 */
  text: string;
  /** 标题节点在文档中的位置，用于点击跳转 */
  pos: number;
}

/**
 * 收集当前文档中全部标题，供侧边栏大纲展示。
 * 按文档顺序返回（descendants 为深度优先前序，天然有序）。
 */
export function getHeadings(editor: Editor): HeadingItem[] {
  return editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const out: HeadingItem[] = [];
    view.state.doc.descendants((node, pos) => {
      if (node.type.name !== "heading") return true;
      out.push({
        level: Number(node.attrs.level) || 1,
        text: node.textContent || "（无标题）",
        pos,
      });
      return false; // heading 内部不再下钻
    });
    return out;
  });
}

/** 跳转到文档中指定位置（大纲点击：选中 + 平滑滚动 + 聚焦编辑器） */
export function scrollToPos(editor: Editor, pos: number): void {
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const docSize = view.state.doc.content.size;
    const safePos = Math.min(Math.max(pos, 0), docSize);
    // 落点取节点内部（pos + 1），避免光标停在节点边界上
    const target = view.state.doc.resolve(Math.min(safePos + 1, docSize));
    view.dispatch(view.state.tr.setSelection(TextSelection.near(target)));
    // 滚动到该标题：优先用节点 DOM，回退到坐标位置
    const dom = view.nodeDOM(safePos) as HTMLElement | null;
    if (dom?.scrollIntoView) {
      dom.scrollIntoView({ behavior: "smooth", block: "start" });
    } else {
      const coords = view.coordsAtPos(Math.min(safePos + 1, docSize));
      view.dom.parentElement?.scrollTo?.({ top: coords.top, behavior: "smooth" });
    }
    view.focus();
  });
}

/**
 * 屏幕坐标 → 文档位置（原生拖放的落点定位）。
 * 坐标落在编辑区之外时回退到当前光标位置，保证一定返回合法位置。
 */
export function posAtCoords(editor: Editor, x: number, y: number): number {
  return editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    return view.posAtCoords({ left: x, top: y })?.pos ?? view.state.selection.from;
  });
}

/**
 * 文档位置 → 屏幕坐标（拖拽落点指示线的定位）。
 * 返回视口坐标系下的 left / top / bottom，用于在拖图片的过程中
 * 画一条跟随鼠标的插入位置竖线。
 */
export function coordsAtPos(
  editor: Editor,
  pos: number
): { left: number; top: number; bottom: number } {
  return editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const safe = Math.max(0, Math.min(pos, view.state.doc.content.size));
    const c = view.coordsAtPos(safe);
    return { left: c.left, top: c.top, bottom: c.bottom };
  });
}

/**
 * 聚焦编辑器并把光标放到文档开头。
 *
 * 新建文档后调用：否则焦点还留在工具栏按钮上，用户必须再用鼠标点一下
 * 编辑区才能开始打字。
 */
export function focusEditorStart(editor: Editor): void {
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    // 空文档时内容尺寸为 2（一个空段落），光标收敛到 1 即段落内容起始，
    // 直接用 1 在极端情况下（文档被清空到 0）会解析越界。
    const size = view.state.doc.content.size;
    const pos = Math.min(1, Math.max(0, size));
    try {
      const $pos = view.state.doc.resolve(pos);
      view.dispatch(view.state.tr.setSelection(TextSelection.near($pos)));
    } catch {
      /* 文档结构异常时退化为仅聚焦，不影响主流程 */
    }
    view.focus();
  });
}

/**
 * 创建一个已配置插件、但未 create 的 Milkdown Editor 实例。
 * @param root 挂载的 DOM 容器（必须是带 .milkdown 类的元素）
 * @param defaultValue 初始 Markdown / HTML 内容（默认空）
 * @param onChange 内容变化回调（markdownUpdated 事件）。第一个参数是「有效」
 *   Markdown：行内格式的源码会话期间已剥离临时分隔符，可直接参与脏检查；
 *   markSourceActive 仅说明当前是否有会话打开（供界面调整刷新策略）。
 */
export function createEditor(
  root: HTMLElement,
  defaultValue: string = "",
  onChange?: (markdown: string, markSourceActive: boolean) => void
): Editor {
  let activeCtx: EditorCtx | null = null;
  let pendingChangeState: EditorState | null = null;
  let changeTimer: ReturnType<typeof setTimeout> | null = null;

  const changeTracker = $prose(
    () =>
      new Plugin({
        state: {
          init: () => null,
          apply(tr, _value, _oldState, newState) {
            if (!tr.docChanged) return null;
            if (tr.getMeta(DOC_LOAD_META)) {
              // A new document supersedes any pending change callback from
              // the previous document.
              if (changeTimer !== null) clearTimeout(changeTimer);
              changeTimer = null;
              pendingChangeState = null;
              return null;
            }
            // Every other document change re-arms the report, including
            // addToHistory:false transactions such as mark-source delimiter
            // insertion/removal. Reports made while a source session is open
            // carry markSourceActive=true (callers skip dirty accounting for
            // them); the session-closing transaction re-arms again, so the
            // final document is always reported and dirty state stays
            // correct. Clearing these unconditionally used to drop the dirty
            // update of any edit made inside a source session.
            pendingChangeState = newState;
            if (changeTimer !== null) clearTimeout(changeTimer);
            changeTimer = setTimeout(() => {
              changeTimer = null;
              const state = pendingChangeState;
              pendingChangeState = null;
              if (!activeCtx || !state || !onChange) return;
              try {
                const session = markSourceKey.getState(state);
                // 会话期间文档里混着临时分隔符：序列化前先剥掉，
                // 得到的就是用户眼里的有效文档（撤销回原样时与基线一致）。
                const doc = session
                  ? documentWithoutMarkSource(state.doc, session)
                  : state.doc;
                onChange(
                  cleanMarkdownBr(activeCtx.get(serializerCtx)(doc)),
                  session !== null
                );
              } catch {
                /* Skip malformed serialization without affecting editing. */
              }
            }, 200);
            return null;
          },
        },
        view: () => ({
          destroy: () => {
            if (changeTimer !== null) clearTimeout(changeTimer);
            changeTimer = null;
            pendingChangeState = null;
            activeCtx = null;
          },
        }),
      })
  );

  const editor = Editor.make()
    .config((ctx) => {
      activeCtx = ctx;
      // 挂载根节点
      ctx.set("root", root);
      // 默认值：空文档（使用 defaultValueCtx，而非字符串 key）
      ctx.set(defaultValueCtx, defaultValue);
      // 给 Milkdown 自动生成的 .milkdown 根节点注入 data-theme，
      // 让 tokens.css 的 [data-theme] 变量切换生效。
      ctx.set(rootAttrsCtx, { "data-theme": "light" });
      // 覆盖 text handler：序列化文本时不再转义 [ 和 ]，
      // 使 [toc]、> [!NOTE]（Obsidian Callout）等语法能原样导出，
      // 外部编辑器（Typora/Obsidian 等）可以正常识别。
      // highlight handler：把 highlight mark（==高亮==）序列化回 ==text==。
      const extraHandlers: Record<string, Handle> = {
        text: customTextHandler,
        highlight: (node, _parent, state, info) =>
          `==${state.containerPhrasing(node, info)}==`,
        // 上标 ^x^ / 下标 ~x~（script.ts）：序列化回自定义语法。
        // 下标 handler 输出 ~...~，能被编辑器自己解析成下标的前提是
        // remark-gfm 以 singleTilde: false 运行（plugins.ts / script.ts 已配置）。
        superscript: (node, _parent, state, info) =>
          `^${state.containerPhrasing(node, info)}^`,
        subscript: (node, _parent, state, info) =>
          `~${state.containerPhrasing(node, info)}~`,
        // 下划线 <u>…</u>（underline.ts）：序列化回行内 HTML 源码，
        // 不引入新语法，外部编辑器也能正常显示。
        underline: (node, _parent, state, info) =>
          `<u>${state.containerPhrasing(node, info)}</u>`,
        inlineHtmlMarkup: (node, _parent, state, info) => {
          const record = node as {
            data?: Record<string, unknown>;
            open?: unknown;
            close?: unknown;
          };
          const open = record.open ?? record.data?.open;
          const close = record.close ?? record.data?.close;
          return `${String(open ?? "")}${state.containerPhrasing(
            node,
            info
          )}${String(close ?? "")}`;
        },
        list: customListHandler,
        strong: customStrongHandler,
        emphasis: customEmphasisHandler,
      };
      ctx.update(remarkStringifyOptionsCtx, (options): RemarkStringifyOptions => ({
        ...options,
        // 无序列表用「-」而非默认的「*」：与多数编辑器（Typora/Obsidian/VSCode）
        // 导出的源码一致，避免混用 * / - 两种风格。
        bullet: "-",
        // 分割线用「---」而非默认的「***」：mdast-util-to-markdown 的分割线
        // 选项键是 `rule`（不是 thematicBreak），默认 '*' → 输出 `***`，
        // 改成 '-' 即输出 `---`。
        rule: "-",
        handlers: {
          ...options.handlers,
          ...extraHandlers,
        },
      }));
      // 代码块配置：注入语言列表 + 启用语法高亮。
      // - languages：让语言选择器可搜索/选择 160+ 种语言。
      // - extensions: [syntaxHighlighting(mtHighlightStyle)]：启用 CM6 语法高亮，
      //   输出稳定的 .tok-* 类名，颜色由 code-tokens.css 和主题变量控制。
      // 注意：codeBlockConfig 是 $Ctx（createSlice 的封装），
      // 必须通过 .key（SliceType）传给 ctx.get/set，直接传 $Ctx 会抛 contextNotFound。
      ctx.set(codeBlockConfig.key, {
        ...ctx.get(codeBlockConfig.key),
        extensions: [syntaxHighlighting(mtHighlightStyle)],
        languages,
        // Mermaid 代码块默认直接显示图表；普通语言没有预览，代码编辑器
        // 仍按原逻辑显示。工具条上的按钮可切换回“源码 + 预览”模式。
        previewOnlyByDefault: true,
        previewLabel: "图表",
        previewLoading: "正在渲染图表…",
        // Mermaid 图表通过点击图表进入源码，不显示独立的“编辑源码”按钮。
        previewToggleButton: () => "",
        // 扁平化现代图标（Lucide 线性风格，stroke 跟随文字颜色）
        copyIcon:
          `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
        searchIcon:
          `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`,
        clearSearchIcon:
          `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
        expandIcon:
          `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`,
      });
      // 列表项 NodeView 配置：任务列表渲染为 SVG 复选框（点击切换由组件内置）
      ctx.set(listItemBlockConfig.key, {
        ...ctx.get(listItemBlockConfig.key),
        renderLabel: renderListItemLabel,
      });
    })
    // 注册所有插件（commonmark/gfm/history/math/code-block）
    .use(getEditorPlugins())
    .use(changeTracker);

  return editor;
}

/**
 * 编辑区"周围留白"点击防失焦（对齐 Typora：点周围不丢焦、光标还在、可继续输入）。
 *
 * 布局上 .milkdown 是滚动/根容器，正文列 .ProseMirror 仅 860px 居中，
 * 左右大片留白与顶/底 padding 落在 .ProseMirror 之外。点这些"不可编辑留白"
 * 默认会让 .ProseMirror 失焦（光标消失、无法继续输入）。本函数在捕获阶段
 * 拦截这些 mousedown：阻止默认（避免失焦），保持已有选区；
 * 若当前未聚焦则把焦点交还 .ProseMirror。
 *
 * 不拦截：编辑区内部点击（走 ProseMirror 正常逻辑）、浮层（斜杠菜单/表格菜单/
 * 提示气泡，它们是 .milkdown 的子节点但不应被吞掉）、滚动条拖拽。
 */
let surroundGuardInstalled = false;
export function installSurroundFocusGuard(): void {
  if (surroundGuardInstalled) return;
  surroundGuardInstalled = true;

  document.addEventListener(
    "mousedown",
    (e: MouseEvent) => {
      if (e.button !== 0) return; // 仅处理左键
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const milkdown = target.closest(".milkdown") as HTMLElement | null;
      if (!milkdown) return;

      const pm = milkdown.querySelector(".ProseMirror") as HTMLElement | null;
      if (!pm) return;

      // 点中可编辑区内部：正常交给 ProseMirror 处理
      if (pm.contains(target)) return;

      // 浮层（表格菜单 / 提示 / 链接与表格输入框）：放行，否则点不到菜单项
      if (target.closest(".mt-table-menu, .mt-slash-hint, .mt-slash-linkbox")) {
        return;
      }

      // 滚动条区域：放行，否则无法拖拽滚动
      const rect = milkdown.getBoundingClientRect();
      const sbW = milkdown.offsetWidth - milkdown.clientWidth;
      const sbH = milkdown.offsetHeight - milkdown.clientHeight;
      if (sbW > 0 && e.clientX >= rect.right - sbW) return;
      if (sbH > 0 && e.clientY >= rect.bottom - sbH) return;

      // 命中"不可编辑留白"：阻止默认以避免 .ProseMirror 失焦，保持现有选区。
      e.preventDefault();
      if (!pm.contains(document.activeElement)) {
        // 当前未聚焦则把焦点交还编辑区（光标落到最近一次选区 / 文末）
        pm.focus();
      }
    },
    true,
  );
}
