import { editorViewCtx } from "@milkdown/kit/core";
import type { EditorView } from "@milkdown/kit/prose/view";
import { describe, expect, it } from "vitest";
import { createEditor, getMarkdown, setMarkdown } from "./index";
import { checkBoxCheckedIcon, syncTaskCheckboxA11y } from "./list-item";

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

async function withEditor(
  markdown: string,
  run: (
    editor: ReturnType<typeof createEditor>,
    view: EditorView,
    root: HTMLElement
  ) => void | Promise<void>
): Promise<void> {
  const root = document.createElement("div");
  root.className = "milkdown";
  document.body.appendChild(root);
  const editor = createEditor(root);
  try {
    await editor.create();
    setMarkdown(editor, markdown);
    const view = editor.action((ctx) => ctx.get(editorViewCtx)) as EditorView;
    await run(editor, view, root);
  } finally {
    await editor.destroy();
    root.remove();
  }
}

function clickLabel(wrapper: HTMLElement): void {
  wrapper.dispatchEvent(
    new MouseEvent("pointerdown", { bubbles: true, cancelable: true })
  );
}

/** 模拟逐字符输入，让输入规则（"- " / "1. "）走真实链路 */
function typePlainText(view: EditorView, text: string): void {
  for (const character of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (handler) =>
      handler(view, from, to, character, () => view.state.tr)
    );
    if (!handled) {
      view.dispatch(view.state.tr.insertText(character, from, to));
    }
  }
}

describe("task checkbox rendering", () => {
  it("keeps SVG colors themeable", () => {
    expect(checkBoxCheckedIcon).toContain('fill="currentColor"');
    expect(checkBoxCheckedIcon).toContain('stroke="currentColor"');
    expect(checkBoxCheckedIcon).toContain(
      'stroke="var(--mt-task-check-fg, #fff)"'
    );
  });

  it("adds checkbox semantics and removes them when the item stops being a task", () => {
    const root = document.createElement("div");
    root.innerHTML = `<div class="milkdown-list-item-block"><div class="label-wrapper"><span class="label checked">${checkBoxCheckedIcon}</span></div></div>`;
    const wrapper = root.querySelector<HTMLElement>(".label-wrapper")!;

    syncTaskCheckboxA11y(root);
    expect(wrapper.dataset.taskCheckbox).toBe("true");
    expect(wrapper.getAttribute("role")).toBe("checkbox");
    expect(wrapper.getAttribute("aria-checked")).toBe("true");
    expect(wrapper.tabIndex).toBe(0);

    const label = wrapper.querySelector<HTMLElement>(".label")!;
    label.className = "label bullet";
    syncTaskCheckboxA11y(root);
    expect(wrapper.dataset.taskCheckbox).toBeUndefined();
    expect(wrapper.hasAttribute("role")).toBe(false);
    expect(wrapper.hasAttribute("aria-checked")).toBe(false);
    expect(wrapper.hasAttribute("tabindex")).toBe(false);
  });
});

describe("list item node view", () => {
  it("renders the list-item-block DOM and toggles task state on label click", async () => {
    await withEditor("- [ ] 任务\n- 普通条目\n1. 有序条目", async (editor, _view, root) => {
      // ARIA 由 taskCheckboxA11yPlugin 在下一帧同步
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const blocks = root.querySelectorAll<HTMLElement>(
        ".milkdown-list-item-block"
      );
      expect(blocks.length).toBe(3);

      const task = blocks[0]!;
      // 主题 / 导出依赖的结构与 class 必须与 milkdown 组件一致
      expect(task.querySelector("li.list-item")).not.toBeNull();
      const wrapper = task.querySelector<HTMLElement>(".label-wrapper")!;
      expect(wrapper.getAttribute("contenteditable")).toBe("false");
      expect(wrapper.dataset.taskCheckbox).toBe("true");
      expect(task.querySelector(".children > .content-dom")).not.toBeNull();
      expect(
        wrapper.querySelector(".milkdown-icon.label.unchecked")
      ).not.toBeNull();

      // 点击图标切换 [ ] ↔ [x]，并同步到 markdown
      clickLabel(wrapper);
      expect(getMarkdown(editor)).toContain("- [x] 任务");
      expect(wrapper.querySelector(".label.checked")).not.toBeNull();
      clickLabel(wrapper);
      expect(getMarkdown(editor)).toContain("- [ ] 任务");

      // 普通列表仍使用圆点 / 有序编号
      expect(
        blocks[1]!.querySelector(".label.bullet")
      ).not.toBeNull();
      expect(
        blocks[2]!.querySelector(".label.ordered")?.textContent
      ).toBe("1.");
    });
  });

  it("shows the ordered number immediately after typing '1. '", async () => {
    await withEditor("", async (_editor, view, root) => {
      typePlainText(view, "1. ");
      expect(view.state.doc.firstChild?.type.name).toBe("ordered_list");
      const label = root.querySelector(".milkdown-list-item-block .label");
      expect(label?.className).toContain("ordered");
      expect(label?.textContent).toBe("1.");
    });
  });
});
