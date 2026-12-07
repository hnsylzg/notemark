/*
 * list-item.ts — 列表项 NodeView（list-item-block）与任务列表 SVG 复选框
 *
 * 背景：
 * - gfm 的任务列表只输出 <li data-item-type="task" data-checked>…</li> 结构，无任何样式；
 * - 本项目接管列表项渲染，DOM 结构与 @milkdown/components 的 list-item-block
 *   完全一致（主题与导出都依赖它）：
 *     <div class="milkdown-list-item-block">
 *       <li class="list-item">
 *         <div class="label-wrapper">图标</div>
 *         <div class="children">内容</div>
 *       </li>
 *     </div>
 * - 勾选框使用 SVG 图标（替换原 ::marker ☐/☑ 字符方案）：
 *   点击 label 由本文件的 pointerdown 处理 → setNodeAttribute('checked') 切换，
 *   checked 属性经 gfm 序列化回 [x] / [ ]，markdown 往返无损。
 *
 * 为什么不用 @milkdown/components 的 Vue 组件：
 * 它为每个列表项创建一个 Vue app，并在 onMounted 后为每一项排队一个
 * requestAnimationFrame 选区事务；大文档（数百个列表项）打开时，这些
 * 事务把首屏渲染拖长数秒（性能剖析中长任务的主要来源）。这里的 NodeView
 * 同步构建同样的 DOM，不创建框架实例、不额外派发选区事务；节点插入 /
 * 创建列表项时 ProseMirror 本身已把选区放好，无需补偿。
 *
 * 图标说明：
 * - renderLabel 返回的字符串是 HTML（图标）或纯文本（有序列表编号）；
 *   图标是本文件内的常量，编号用 textContent 注入，避免把 label 当 HTML 解析；
 * - 图标颜色不写死：fill/stroke 用 currentColor，随 .label-wrapper 的 color
 *   （主题变量 --mt-color-*，由 CSS 侧控制）；
 * - 已勾选图标保留 currentColor 圆角外框，并用 currentColor 填充框内、
 *   绘制白色对勾，保证与各主题的主色都有足够对比度。
 */
import type { MilkdownPlugin } from "@milkdown/ctx";
import { listItemSchema } from "@milkdown/kit/preset/commonmark";
import { $prose, $view } from "@milkdown/kit/utils";
import { Plugin } from "@milkdown/kit/prose/state";
import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model";
import type { NodeViewConstructor } from "@milkdown/kit/prose/view";

/** 无序列表圆点（实心圆，currentColor） */
export const bulletIcon = `<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="2.6667" fill="currentColor"/></svg>`;

/** 已勾选复选框：外框和填充跟随主题，对勾颜色可由主题变量覆盖 */
export const checkBoxCheckedIcon = `<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><rect x="1.75" y="1.75" width="12.5" height="12.5" rx="3.2" fill="currentColor" stroke="currentColor" stroke-width="1.5"/><path d="m4.5 8.2 2.4 2.4 4.6-5" fill="none" stroke="var(--mt-task-check-fg, #fff)" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** 未勾选复选框：空心圆角方块（currentColor 描边） */
export const checkBoxUncheckedIcon = `<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><rect x="1.75" y="1.75" width="12.5" height="12.5" rx="3.2" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`;

/** 列表项 label 的渲染参数（与 list-item-block 的 renderLabel 形状一致） */
interface ListItemLabelProps {
  label: string;
  listType: string;
  readonly?: boolean;
  checked?: boolean | null;
}

/**
 * 列表项 label 渲染：
 * - 普通无序列表 → 实心圆点图标
 * - 普通有序列表 → 数字文本（如 "1."，颜色/字重由 CSS 控制）
 * - 任务列表 → 勾选/未勾选 SVG 方块（点击切换见 createListItemNodeView）
 */
function renderListItemLabel({
  label,
  listType,
  checked,
}: ListItemLabelProps): string {
  if (checked == null) {
    if (listType === "bullet") return bulletIcon;
    return label;
  }
  return checked ? checkBoxCheckedIcon : checkBoxUncheckedIcon;
}

/** label 的类型 class：主题按 .label.bullet / .ordered / .checked / .unchecked 着色 */
function labelTypeClass(listType: string, checked: boolean | null): string {
  if (checked == null) return listType === "bullet" ? "bullet" : "ordered";
  return checked ? "checked" : "unchecked";
}

const TASK_WRAPPER_SELECTOR = '[data-task-checkbox="true"]';

/**
 * list-item-block NodeView。
 *
 * 行为与 @milkdown/components 的 Vue 版本保持一致，但同步构建 DOM：
 * - update 时同步 label 图标与类型 class（有序列表编号变化、勾选切换）；
 * - 点击 label 切换任务勾选状态；
 * - ignoreMutation 只认可 contentDOM 内部的编辑，其余 DOM 变化不回流文档；
 * - selectNode / deselectNode 维护主题使用的高亮 class。
 */
const createListItemNodeView: NodeViewConstructor = (
  initialNode,
  view,
  getPos
) => {
  const dom = document.createElement("div");
  dom.className = "milkdown-list-item-block";

  const item = document.createElement("li");
  item.className = "list-item";

  const labelWrapper = document.createElement("div");
  labelWrapper.className = "label-wrapper";
  labelWrapper.setAttribute("contenteditable", "false");

  const icon = document.createElement("span");
  icon.className = "milkdown-icon label";

  const children = document.createElement("div");
  children.className = "children";

  const contentDOM = document.createElement("div");
  contentDOM.className = "content-dom";
  contentDOM.setAttribute("data-content-dom", "true");

  labelWrapper.appendChild(icon);
  item.append(labelWrapper, children);
  dom.appendChild(item);
  children.appendChild(contentDOM);

  /**
   * 从所在列表推导显示的编号/类型，而不是只看节点自身属性。
   *
   * 输入规则（如输入 `1. `）生成的有序列表，其 list_item 仍是 schema
   * 默认属性（label "•"、listType "bullet"）——milkdown 的排序同步插件
   * 刻意跳过带输入规则 meta 的事务，要等下一次普通事务才回填属性。
   * 旧 Vue 组件靠挂载后的一次延迟选区事务“顺手”触发同步；本实现没有
   * 那次事务，若只看属性，新建有序列表会一直显示圆点，直到用户再输入。
   * 这里直接读取父列表的真实类型与序号，首帧即为正确编号。
   */
  const readDisplay = (
    node: ProseMirrorNode
  ): { label: string; listType: string; checked: boolean | null } => {
    const { label, listType, checked } = node.attrs as {
      label: string;
      listType: string;
      checked: boolean | null;
    };
    const pos = getPos();
    if (pos != null && pos >= 0 && pos <= view.state.doc.content.size) {
      const $pos = view.state.doc.resolve(pos);
      if ($pos.parent.type.name === "ordered_list") {
        const order = Number($pos.parent.attrs.order ?? 1);
        return { label: `${order + $pos.index()}.`, listType: "ordered", checked };
      }
    }
    return { label, listType, checked };
  };

  const bindAttrs = (node: ProseMirrorNode) => {
    const { label, listType, checked } = readDisplay(node);
    const html = renderListItemLabel({ label, listType, checked });
    // 图标是本文件的常量（innerHTML）；有序列表编号是纯文本（textContent）
    if (html === label) icon.textContent = html;
    else icon.innerHTML = html;
    icon.className = [
      "milkdown-icon",
      "label",
      labelTypeClass(listType, checked),
      view.editable ? "" : "readonly",
    ]
      .filter(Boolean)
      .join(" ");
  };

  // 点击图标区：任务列表切换勾选；其余列表项只阻止默认行为（与 Vue 版本一致）
  labelWrapper.addEventListener("pointerdown", (event) => {
    event.stopPropagation();
    event.preventDefault();
    const checked = node.attrs.checked as boolean | null;
    if (checked == null || !view.editable) return;
    const pos = getPos();
    if (pos == null) return;
    if (!view.hasFocus()) view.focus();
    view.dispatch(view.state.tr.setNodeAttribute(pos, "checked", !checked));
  });

  let node = initialNode;
  bindAttrs(node);

  return {
    dom,
    contentDOM,
    update: (updatedNode) => {
      if (updatedNode.type !== initialNode.type) return false;
      if (updatedNode.sameMarkup(node) && updatedNode.content.eq(node.content)) {
        return true;
      }
      node = updatedNode;
      bindAttrs(updatedNode);
      return true;
    },
    ignoreMutation: (mutation) => {
      if ((mutation.type as unknown) === "selection") return false;
      if (contentDOM === mutation.target && mutation.type === "attributes") {
        return true;
      }
      if (contentDOM.contains(mutation.target)) return false;
      return true;
    },
    selectNode: () => {
      dom.classList.add("selected");
      item.classList.add("ProseMirror-selectednode");
    },
    deselectNode: () => {
      dom.classList.remove("selected");
      item.classList.remove("ProseMirror-selectednode");
    },
  };
};

const listItemView = $view(listItemSchema.node, () => createListItemNodeView);

export function syncTaskCheckboxA11y(root: HTMLElement): void {
  for (const wrapper of root.querySelectorAll<HTMLElement>(TASK_WRAPPER_SELECTOR)) {
    const label = wrapper.querySelector<HTMLElement>(
      ".label.checked, .label.unchecked"
    );
    if (!label) {
      wrapper.removeAttribute("role");
      wrapper.removeAttribute("aria-checked");
      wrapper.removeAttribute("aria-label");
      wrapper.removeAttribute("tabindex");
      delete wrapper.dataset.taskCheckbox;
      continue;
    }
    const checked = label.classList.contains("checked");
    wrapper.setAttribute("role", "checkbox");
    wrapper.setAttribute("aria-checked", String(checked));
    wrapper.setAttribute("aria-label", "任务完成状态");
    wrapper.tabIndex = 0;
  }

  for (const wrapper of root.querySelectorAll<HTMLElement>(
    ".milkdown-list-item-block .label-wrapper"
  )) {
    const label = wrapper.querySelector<HTMLElement>(
      ".label.checked, .label.unchecked"
    );
    if (!label) continue;
    wrapper.dataset.taskCheckbox = "true";
    wrapper.setAttribute("role", "checkbox");
    wrapper.setAttribute("aria-checked", String(label.classList.contains("checked")));
    wrapper.setAttribute("aria-label", "任务完成状态");
    wrapper.tabIndex = 0;
  }
}

/** 为列表项 NodeView 补原生复选框的 ARIA 与 Space 键操作。 */
const taskCheckboxA11yPlugin = $prose(
  () =>
    new Plugin({
      props: {
        handleDOMEvents: {
          keydown(view, event) {
            if (event.key !== " " && event.key !== "Spacebar") return false;
            const target = event.target as Element | null;
            const wrapper = target?.closest<HTMLElement>(TASK_WRAPPER_SELECTOR);
            if (!wrapper) return false;

            const label = wrapper.querySelector<HTMLElement>(
              ".label.checked, .label.unchecked"
            );
            const item = wrapper.closest<HTMLElement>(
              ".milkdown-list-item-block"
            );
            if (!label || !item) return false;

            const pos = view.posAtDOM(item, 0);
            if (pos < 0 || pos > view.state.doc.content.size) return false;
            event.preventDefault();
            event.stopPropagation();
            view.dispatch(
              view.state.tr.setNodeAttribute(
                pos,
                "checked",
                !label.classList.contains("checked")
              )
            );
            return true;
          },
        },
      },
      view(view) {
        let frame = 0;
        const sync = () => {
          frame = 0;
          if (!view.isDestroyed) syncTaskCheckboxA11y(view.dom);
        };
        const schedule = () => {
          if (!frame) frame = requestAnimationFrame(sync);
        };
        const observer = new MutationObserver(schedule);
        observer.observe(view.dom, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["class"],
        });
        sync();
        return {
          update: schedule,
          destroy: () => {
            observer.disconnect();
            if (frame) cancelAnimationFrame(frame);
          },
        };
      },
    })
);

/** 注册给 getEditorPlugins() 的插件集合 */
export const listItemPlugins: MilkdownPlugin[] = [
  listItemView,
  taskCheckboxA11yPlugin,
];
