import { afterEach, describe, expect, it } from "vitest";
import {
  getMermaidConfig,
  MERMAID_FONT_FAMILY,
  renderMermaidSvg,
} from "./mermaid-renderer";

/** First dynamic Mermaid import can exceed Vitest's 5s default after a clean build. */
const MERMAID_COLD_RENDER_TIMEOUT_MS = 20_000;

afterEach(() => {
  document.body.replaceChildren();
  delete document.documentElement.dataset.theme;
});

describe("Mermaid theme boundary", () => {
  it("uses theme colors while keeping font and graph geometry fixed", () => {
    document.documentElement.dataset.theme = "light";
    const root = document.createElement("div");
    root.className = "milkdown";
    const diagram = document.createElement("div");
    diagram.className = "diagram";
    diagram.style.setProperty("--mermaid-theme", "neutral");
    diagram.style.setProperty("--mermaid-font-family", '"Test Serif"');
    diagram.style.setProperty("--mermaid-look", "neo");
    diagram.style.setProperty("--mermaid-layout", "elk");
    diagram.style.setProperty("--mermaid-flowchart-curve", "linear");
    diagram.style.setProperty("--mermaid-flowchart-html-labels", "true");
    diagram.style.setProperty("--mermaid-flowchart-node-spacing", "120");
    diagram.style.setProperty("--mermaid-flowchart-rank-spacing", "140");
    root.appendChild(diagram);
    document.body.appendChild(root);

    expect(getMermaidConfig()).toEqual({
      startOnLoad: false,
      theme: "neutral",
      look: "classic",
      layout: "dagre",
      fontFamily: MERMAID_FONT_FAMILY,
      htmlLabels: false,
      suppressErrorRendering: true,
      flowchart: { look: "classic" },
    });
  });

  it("leaves no temporary DOM behind when a render fails", async () => {
    // mermaid 默认会在 body 里留下临时容器 + 错误 SVG；预览用唯一 id
    // 渲染，若不清理，编辑无效语法时每次按键都会累积一个残留节点。
    document.body.replaceChildren();
    await expect(
      renderMermaidSvg("this is not a mermaid diagram !!", "err", 1)
    ).rejects.toThrow();
    expect(document.body.querySelectorAll("[id]")).toHaveLength(0);
  }, MERMAID_COLD_RENDER_TIMEOUT_MS);
});
