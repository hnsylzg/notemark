import { describe, expect, it } from "vitest";
import { createEditor, setMarkdown } from "./index";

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

describe("image block decoration", () => {
  it("marks only images that occupy a whole paragraph", async () => {
    const root = document.createElement("div");
    root.className = "milkdown";
    document.body.appendChild(root);
    const editor = createEditor(root);
    try {
      await editor.create();
      setMarkdown(
        editor,
        "![standalone](a.png)\n\n文字 ![inline](b.png) 文字\n\n- ![in list](c.png)"
      );
      const wrappers = root.querySelectorAll<HTMLElement>(
        ".ProseMirror .mt-image-node"
      );
      expect(wrappers).toHaveLength(3);
      // 独占段落的图片（含列表项内）带主题标记
      expect(wrappers[0]!.classList.contains("mt-image-block")).toBe(true);
      expect(wrappers[2]!.classList.contains("mt-image-block")).toBe(true);
      // 与文字同排的图片不带标记
      expect(wrappers[1]!.classList.contains("mt-image-block")).toBe(false);
      // 标记必须落在图片包裹层上，主题用 p:has(> .mt-image-node.mt-image-block) 才能命中
      expect(wrappers[0]!.parentElement?.tagName).toBe("P");
    } finally {
      await editor.destroy();
      root.remove();
    }
  });
});
