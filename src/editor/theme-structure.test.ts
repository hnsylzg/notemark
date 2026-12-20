import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createEditor, setMarkdown } from "./index";
import { checkBoxCheckedIcon } from "./list-item";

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

describe("theme structural spacing", () => {
  it("uses the document background for the checked task mark in light and dark modes", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(
      resolve(process.cwd(), "src/editor/theme/tokens.css"),
      "utf8"
    );
    document.head.appendChild(style);
    const root = document.createElement("div");
    root.className = "milkdown";
    const probe = document.createElement("span");
    probe.style.color = "var(--mt-task-check-fg, #fff)";
    root.innerHTML = checkBoxCheckedIcon;
    root.appendChild(probe);
    document.body.appendChild(root);

    try {
      expect(getComputedStyle(probe).color).toBe("rgb(255, 255, 255)");
      root.dataset.theme = "dark";
      expect(getComputedStyle(probe).color).toBe("rgb(30, 33, 39)");
    } finally {
      root.remove();
      style.remove();
    }
  });

  it("adds entry spacing only to quotes nested in alert content", () => {
    const baseCss = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/code.css"),
        "utf8"
      ),
    ].join("\n");
    const structuralCss = readFileSync(
      resolve(process.cwd(), "src/editor/theme/index.css"),
      "utf8"
    );

    for (const themeFile of [
      "built-in",
      "github.css",
      "latex.css",
      "rose.css",
      "emerald.css",
      "forest.css",
    ]) {
      const style = document.createElement("style");
      style.textContent =
        `@layer mt-theme {\n${baseCss}\n}\n${structuralCss}` +
        (themeFile === "built-in"
          ? ""
          : "\n" +
            readFileSync(resolve(process.cwd(), themeFile), "utf8"));
      document.head.appendChild(style);
      const root = document.createElement("div");
      root.className = "milkdown";
      root.innerHTML =
        '<div class="editor"><blockquote class="md-alert md-alert-note">' +
        '<span class="md-alert-title">Note</span>' +
        '<div class="md-alert-content"><blockquote><p>引用内容</p></blockquote></div>' +
        "</blockquote></div>";
      document.body.appendChild(root);

      try {
        const alert = root.querySelector<HTMLElement>(".md-alert")!;
        const nested = alert.querySelector<HTMLElement>(
          ".md-alert-content > blockquote"
        )!;
        const alertStyle = getComputedStyle(alert);
        const nestedStyle = getComputedStyle(nested);
        expect(
          parseFloat(alertStyle.rowGap),
          themeFile
        ).toBeCloseTo(parseFloat(alertStyle.fontSize) * 0.15, 3);
        expect(
          parseFloat(nestedStyle.marginBlockStart),
          themeFile
        ).toBeCloseTo(parseFloat(nestedStyle.fontSize) * 0.5, 3);
      } finally {
        root.remove();
        style.remove();
      }
    }
  });

  it("adds quote entry spacing through list content wrappers", () => {
    const baseCss = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/code.css"),
        "utf8"
      ),
    ].join("\n");
    const structuralCss = readFileSync(
      resolve(process.cwd(), "src/editor/theme/index.css"),
      "utf8"
    );

    for (const themeFile of [
      "built-in",
      "github.css",
      "latex.css",
      "rose.css",
      "emerald.css",
      "forest.css",
    ]) {
      const style = document.createElement("style");
      style.textContent =
        `@layer mt-theme {\n${baseCss}\n}\n${structuralCss}` +
        (themeFile === "built-in"
          ? ""
          : "\n" +
            readFileSync(resolve(process.cwd(), themeFile), "utf8"));
      document.head.appendChild(style);
      const root = document.createElement("div");
      root.className = "milkdown";
      root.innerHTML =
        '<div class="editor"><blockquote><ul>' +
        '<div class="milkdown-list-item-block"><li class="list-item">' +
        '<div class="children"><div class="content-dom">' +
        "<p>列表项正文</p>" +
        '<blockquote data-quote-gap="true"><p>内层引用</p></blockquote>' +
        "</div></div></li></div></ul></blockquote></div>";
      document.body.appendChild(root);

      try {
        const nested =
          root.querySelector<HTMLElement>(".content-dom > blockquote")!;
        const nestedStyle = getComputedStyle(nested);
        expect(
          parseFloat(nestedStyle.marginBlockStart),
          themeFile
        ).toBeCloseTo(parseFloat(nestedStyle.fontSize) * 0.5 + 10, 3);
      } finally {
        root.remove();
        style.remove();
      }
    }
  });

  it("keeps vertical padding equal across nested quote levels", () => {
    const style = document.createElement("style");
    style.textContent = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
    ].join("\n");
    document.head.appendChild(style);
    const root = document.createElement("div");
    root.className = "milkdown";
    root.innerHTML =
      '<div class="editor"><blockquote><p>一级</p>' +
      "<blockquote><p>二级</p><blockquote><p>三级</p></blockquote>" +
      "</blockquote></blockquote></div>";
    document.body.appendChild(root);

    try {
      const quotes = Array.from(
        root.querySelectorAll<HTMLElement>(".editor blockquote")
      );
      expect(quotes).toHaveLength(3);
      expect(getComputedStyle(quotes[1]!).paddingBlockStart).toBe("6px");
      expect(getComputedStyle(quotes[1]!).paddingBlockEnd).toBe("6px");
      expect(getComputedStyle(quotes[2]!).paddingBlockStart).toBe("6px");
      expect(getComputedStyle(quotes[2]!).paddingBlockEnd).toBe("6px");
    } finally {
      root.remove();
      style.remove();
    }
  });

  it("uses the quote paragraph gap between adjacent quote paragraphs", async () => {
    const style = document.createElement("style");
    style.textContent = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
    ].join("\n");
    document.head.appendChild(style);
    const root = document.createElement("div");
    root.className = "milkdown";
    document.body.appendChild(root);
    const editor = createEditor(root);

    try {
      await editor.create();
      setMarkdown(editor, "> 第一段\n>\n> 第二段");
      const paragraphs = Array.from(
        root.querySelectorAll<HTMLElement>(".editor blockquote > p")
      );
      expect(paragraphs).toHaveLength(2);
      expect(getComputedStyle(paragraphs[1]!).marginBlockStart).toBe("10px");
    } finally {
      await editor.destroy();
      root.remove();
      style.remove();
    }
  });

  it("removes quote heading edge margins across bundled themes", () => {
    const baseCss = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
    ].join("\n");
    const structuralCss = readFileSync(
      resolve(process.cwd(), "src/editor/theme/index.css"),
      "utf8"
    );

    for (const themeFile of [
      "built-in",
      "github.css",
      "latex.css",
      "rose.css",
      "emerald.css",
      "forest.css",
    ]) {
      const style = document.createElement("style");
      style.textContent =
        `@layer mt-theme {\n${baseCss}\n}\n${structuralCss}` +
        (themeFile === "built-in"
          ? ""
          : "\n" +
            readFileSync(resolve(process.cwd(), themeFile), "utf8"));
      document.head.appendChild(style);
      const root = document.createElement("div");
      root.className = "milkdown";
      root.innerHTML =
        '<div class="editor"><blockquote><h2>顶部标题</h2>' +
        "<p>引用正文</p><h2>尾部标题</h2></blockquote></div>";
      document.body.appendChild(root);

      try {
        const headings = Array.from(
          root.querySelectorAll<HTMLElement>(".editor blockquote > h2")
        );
        expect(headings).toHaveLength(2);
        expect(getComputedStyle(headings[0]!).marginBlockStart).toBe("0px");
        expect(getComputedStyle(headings[1]!).marginBlockEnd).toBe("0px");
      } finally {
        root.remove();
        style.remove();
      }
    }
  });

  it("removes quote list edge margins across bundled themes", () => {
    const baseCss = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
    ].join("\n");
    const structuralCss = readFileSync(
      resolve(process.cwd(), "src/editor/theme/index.css"),
      "utf8"
    );

    for (const themeFile of [
      "built-in",
      "github.css",
      "latex.css",
      "rose.css",
      "emerald.css",
      "forest.css",
    ]) {
      const style = document.createElement("style");
      style.textContent =
        `@layer mt-theme {\n${baseCss}\n}\n${structuralCss}` +
        (themeFile === "built-in"
          ? ""
          : "\n" +
            readFileSync(resolve(process.cwd(), themeFile), "utf8"));
      document.head.appendChild(style);
      const root = document.createElement("div");
      root.className = "milkdown";
      root.innerHTML =
        '<div class="editor">' +
        "<blockquote><ul><li>顶部列表</li></ul><p>后文</p></blockquote>" +
        "<blockquote><p>前文</p><ul><li>尾部列表</li></ul></blockquote>" +
        "</div>";
      document.body.appendChild(root);

      try {
        const quotes = root.querySelectorAll<HTMLElement>(
          ".editor > blockquote"
        );
        const topList = quotes[0]!.querySelector<HTMLElement>(":scope > ul")!;
        const bottomList =
          quotes[1]!.querySelector<HTMLElement>(":scope > ul")!;
        expect(getComputedStyle(topList).marginBlockStart).toBe("0px");
        expect(getComputedStyle(bottomList).marginBlockEnd).toBe("0px");
      } finally {
        root.remove();
        style.remove();
      }
    }
  });

  it("removes edge margins from every direct quote block across themes", () => {
    const baseCss = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/code.css"),
        "utf8"
      ),
    ].join("\n");
    const structuralCss = readFileSync(
      resolve(process.cwd(), "src/editor/theme/index.css"),
      "utf8"
    );
    const blocks = [
      ["paragraph", '<p data-test-block>单段引用</p>'],
      ["code", '<div class="milkdown-code-block" data-test-block></div>'],
      [
        "math",
        '<div class="milkdown-math-block" data-type="math_block" data-test-block></div>',
      ],
      [
        "table",
        '<table data-test-block><tbody><tr><td><p>x</p></td></tr></tbody></table>',
      ],
      ["hr", '<hr data-test-block>'],
      [
        "html",
        '<div class="mt-html-block" data-type="htmlblock" data-test-block>' +
          '<div class="mt-html-block-preview"><p>x</p></div></div>',
      ],
      [
        "toc",
        '<div class="mt-toc" data-type="toc" data-test-block>' +
          '<ul class="mt-toc-list"><li class="mt-toc-item mt-toc-level-1">' +
          '<a href="#x">x</a></li></ul></div>',
      ],
      [
        "link-reference",
        '<div class="mt-link-reference-definition" data-test-block></div>',
      ],
      [
        "footnote",
        '<dl data-type="footnote_definition" data-test-block>' +
          "<dt>1</dt><dd><p>x</p></dd></dl>",
      ],
      [
        "nested-quote",
        '<blockquote data-test-block><p>x</p></blockquote>',
      ],
    ];

    for (const themeFile of [
      "built-in",
      "github.css",
      "latex.css",
      "rose.css",
      "emerald.css",
      "forest.css",
    ]) {
      const style = document.createElement("style");
      style.textContent =
        `@layer mt-theme {\n${baseCss}\n}\n${structuralCss}` +
        (themeFile === "built-in"
          ? ""
          : "\n" +
            readFileSync(resolve(process.cwd(), themeFile), "utf8"));
      document.head.appendChild(style);

      try {
        for (const [name, block] of blocks) {
          const root = document.createElement("div");
          root.className = "milkdown";
          root.innerHTML =
            `<div class="editor"><blockquote>${block}<p>后文</p></blockquote>` +
            `<blockquote><p>前文</p>${block}</blockquote></div>`;
          document.body.appendChild(root);

          try {
            const targets =
              root.querySelectorAll<HTMLElement>("[data-test-block]");
            expect(
              getComputedStyle(targets[0]!).marginBlockStart,
              `${themeFile}: ${name} top`
            ).toBe(name === "html" ? "18px" : "0px");
            expect(
              getComputedStyle(targets[1]!).marginBlockEnd,
              `${themeFile}: ${name} bottom`
            ).toBe("0px");
          } finally {
            root.remove();
          }
        }
      } finally {
        style.remove();
      }
    }
  });

  it("lets themes override quote edge spacing without important", () => {
    const baseCss = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/code.css"),
        "utf8"
      ),
    ].join("\n");
    const structuralCss = readFileSync(
      resolve(process.cwd(), "src/editor/theme/index.css"),
      "utf8"
    );
    const baseStyle = document.createElement("style");
    baseStyle.textContent = `@layer mt-theme {\n${baseCss}\n}\n${structuralCss}`;
    const themeStyle = document.createElement("style");
    themeStyle.textContent = [
      ".milkdown .editor blockquote:not(.md-alert) > :first-child {",
      "  margin-block-start: 0.5em;",
      "}",
      ".milkdown .editor blockquote:not(.md-alert) > :last-child {",
      "  margin-block-end: 0.5em;",
      "}",
    ].join("\n");
    document.head.append(baseStyle, themeStyle);
    const root = document.createElement("div");
    root.className = "milkdown";
    root.innerHTML =
      '<div class="editor"><blockquote><p>单段引用</p></blockquote></div>';
    document.body.appendChild(root);

    try {
      const paragraph =
        root.querySelector<HTMLElement>(".editor blockquote > p")!;
      expect(getComputedStyle(paragraph).marginBlockStart).toBe("7.5px");
      expect(getComputedStyle(paragraph).marginBlockEnd).toBe("7.5px");
    } finally {
      root.remove();
      baseStyle.remove();
      themeStyle.remove();
    }
  });

  it("shares the standard block gap across standard block types", () => {
    const style = document.createElement("style");
    style.textContent = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/code.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/index.css"),
        "utf8"
      ),
    ].join("\n");
    document.head.appendChild(style);
    const root = document.createElement("div");
    root.className = "milkdown";
    root.innerHTML =
      '<div class="editor">' +
      "<hr><div class=\"milkdown-code-block\"></div>" +
      '<div class="milkdown-math-block" data-type="math_block"></div>' +
      "<table><tbody><tr><td><p>x</p></td></tr></tbody></table>" +
      '<div class="mt-html-block" data-type="htmlblock"></div>' +
      '<div class="mt-frontmatter" data-type="yaml"></div>' +
      "</div>";
    document.body.appendChild(root);

    try {
      const selectors = [
        "hr",
        ".milkdown-code-block",
        ".milkdown-math-block",
        "table",
        ".mt-html-block",
        ".mt-frontmatter",
      ];
      for (const selector of selectors) {
        const element = root.querySelector<HTMLElement>(selector)!;
        expect(
          getComputedStyle(element).marginBlockEnd,
          `${selector} bottom`
        ).toBe("15px");
      }
      expect(
        getComputedStyle(
          root.querySelector<HTMLElement>(".mt-html-block")!
        ).marginBlockStart
      ).toBe("18px");
      expect(
        getComputedStyle(
          root.querySelector<HTMLElement>(".mt-frontmatter")!
        ).marginBlockStart
      ).toBe("0px");
    } finally {
      root.remove();
      style.remove();
    }
  });

  it("keeps HTML toolbar clearance at the top of a quote", () => {
    const style = document.createElement("style");
    style.textContent = `@layer mt-theme {\n${[
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/code.css"),
        "utf8"
      ),
    ].join("\n")}\n}\n${readFileSync(
      resolve(process.cwd(), "src/editor/theme/index.css"),
      "utf8"
    )}`;
    document.head.appendChild(style);
    const root = document.createElement("div");
    root.className = "milkdown";
    root.innerHTML =
      '<div class="editor">' +
      '<blockquote><div class="mt-html-block" data-type="htmlblock"></div>' +
      "<p>后文</p></blockquote>" +
      '<blockquote><p>前文</p>' +
      '<div class="mt-html-block" data-type="htmlblock"></div></blockquote>' +
      "</div>";
    document.body.appendChild(root);

    try {
      const htmlBlocks = root.querySelectorAll<HTMLElement>(".mt-html-block");
      expect(getComputedStyle(htmlBlocks[0]!).marginBlockStart).toBe("18px");
      expect(getComputedStyle(htmlBlocks[1]!).marginBlockEnd).toBe("0px");
    } finally {
      root.remove();
      style.remove();
    }
  });

  it("adds 10px on top of the normal gap only after a blank quote line", async () => {
    const css =
      readFileSync(resolve(process.cwd(), "src/editor/theme/tokens.css"), "utf8") +
      "\n" +
      readFileSync(resolve(process.cwd(), "src/editor/theme/base.css"), "utf8");
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
    const root = document.createElement("div");
    root.className = "milkdown";
    document.body.appendChild(root);
    const editor = createEditor(root);

    try {
      await editor.create();
      setMarkdown(editor, "> 块引用\n>\n> > 嵌套引用");
      const spaced = root.querySelector<HTMLElement>(
        ".editor blockquote > blockquote"
      );
      expect(spaced).not.toBeNull();
      expect(spaced!.dataset.quoteGap).toBe("true");
      expect(getComputedStyle(spaced!).marginBlockStart).toBe("17.5px");

      setMarkdown(editor, "> 块引用\n> > 紧邻嵌套");
      const immediate = root.querySelector<HTMLElement>(
        ".editor blockquote > blockquote"
      );
      expect(immediate).not.toBeNull();
      expect(immediate!.dataset.quoteGap).toBeUndefined();
      expect(getComputedStyle(immediate!).marginBlockStart).toBe("7.5px");
    } finally {
      await editor.destroy();
      root.remove();
      style.remove();
    }
  });

  it("keeps application chrome typography independent from document themes", () => {
    const tokens = readFileSync(
      resolve(process.cwd(), "src/editor/theme/tokens.css"),
      "utf8"
    );
    const toolbar = readFileSync(
      resolve(process.cwd(), "src/components/AppToolbar.vue"),
      "utf8"
    );
    const app = readFileSync(
      resolve(process.cwd(), "src/App.vue"),
      "utf8"
    );
    const sidebar = readFileSync(
      resolve(process.cwd(), "src/components/Sidebar.vue"),
      "utf8"
    );
    const findBar = readFileSync(
      resolve(process.cwd(), "src/components/FindBar.vue"),
      "utf8"
    );
    const contextMenu = readFileSync(
      resolve(process.cwd(), "src/editor/theme/context-menu.css"),
      "utf8"
    );

    expect(tokens).toContain("--mt-font-ui:");
    expect(app).toMatch(
      /\.notemark-app\s*\{[\s\S]*?font-family:\s*var\(--mt-font-ui\)[\s\S]*?font-weight:\s*400/
    );
    expect(toolbar).toMatch(
      /\.mt-toolbar\s*\{[\s\S]*?font-family:\s*var\(--mt-font-ui\)/
    );
    expect(toolbar).toMatch(
      /\.mt-toolbar button\s*\{[\s\S]*?font-family:\s*var\(--mt-font-ui\)[\s\S]*?font-weight:\s*400/
    );
    expect(toolbar).toMatch(
      /\.mt-theme-menu\s*\{[\s\S]*?font-family:\s*var\(--mt-font-ui\)/
    );
    expect(toolbar).toMatch(
      /\.mt-theme-wrap\s*\{[\s\S]*?display:\s*inline-flex[\s\S]*?align-items:\s*center/
    );
    expect(sidebar).toMatch(
      /\.mt-sidebar button\s*\{[\s\S]*?font-family:\s*var\(--mt-font-ui\)/
    );
    expect(sidebar).toMatch(
      /\.mt-sidebar__action\s*\{[\s\S]*?line-height:\s*1\.2/
    );
    expect(sidebar).toMatch(
      /\.mt-sidebar__tab\s*\{[\s\S]*?height:\s*24px[\s\S]*?line-height:\s*1\.2/
    );
    expect(findBar).toMatch(
      /\.mt-find button,[\s\S]*?font-family:\s*var\(--mt-font-ui\)/
    );
    expect(contextMenu).toMatch(
      /\.mt-context-menu button\s*\{[\s\S]*?font-family:\s*var\(--mt-font-ui\)/
    );
    expect(app).toMatch(
      /\.mt-modal button,[\s\S]*?font-family:\s*var\(--mt-font-ui\)/
    );
  });

  it("keeps list item paragraphs compact under external theme margins", () => {
    const themeCss = readFileSync(
      resolve(process.cwd(), "src/editor/theme/index.css"),
      "utf8"
    );
    const baseStyle = document.createElement("style");
    baseStyle.textContent = themeCss;
    const externalTheme = document.createElement("style");
    externalTheme.textContent = ".milkdown p{margin:0 0 1em}";
    document.head.append(baseStyle, externalTheme);
    const root = document.createElement("div");
    root.className = "milkdown";
    root.innerHTML =
      '<div class="editor">' +
      '<div class="milkdown-list-item-block">' +
      '<div class="list-item"><div class="children">' +
      '<div class="content-dom">' +
      "<p>item</p><p>second paragraph</p>" +
      "<ul><li>nested</li></ul><p>after nested</p>" +
      "</div>" +
      "</div></div></div></div>";
    const editorRoot = root.querySelector<HTMLElement>(".editor")!;
    const secondItem = document.createElement("div");
    secondItem.className = "milkdown-list-item-block";
    secondItem.innerHTML =
      '<div class="list-item"><div class="children">' +
      '<div class="content-dom"><p>second</p></div>' +
      "</div></div>";
    editorRoot.appendChild(secondItem);
    document.body.appendChild(root);

    try {
      const paragraphs = root.querySelectorAll(".content-dom > p");
      const paragraph = paragraphs[0]!;
      const secondParagraph = paragraphs[1]!;
      const nestedList = root.querySelector(".content-dom > ul")!;
      const paragraphAfterNestedList = root.querySelector(
        ".content-dom > ul + p"
      )!;
      expect(getComputedStyle(paragraph).marginBlockStart).toBe("0px");
      expect(getComputedStyle(paragraph).marginBottom).toBe("0px");
      expect(
        parseFloat(getComputedStyle(secondParagraph).marginBlockStart)
      ).toBeGreaterThan(0);
      expect(getComputedStyle(secondParagraph).marginBottom).toBe("0px");
      expect(getComputedStyle(secondParagraph).marginBlockEnd).toBe("0px");
      expect(
        parseFloat(getComputedStyle(nestedList).marginBlockStart)
      ).toBeGreaterThan(0);
      expect(getComputedStyle(nestedList).marginBlockEnd).toBe("0px");
      expect(
        parseFloat(
          getComputedStyle(paragraphAfterNestedList).marginBlockStart
        )
      ).toBeGreaterThan(0);
      expect(
        getComputedStyle(paragraphAfterNestedList).marginBlockEnd
      ).toBe("0px");
      expect(parseFloat(getComputedStyle(secondItem).marginTop)).toBeGreaterThan(
        0
      );
    } finally {
      root.remove();
      baseStyle.remove();
      externalTheme.remove();
    }
  });

  it("matches the real Milkdown list content DOM", async () => {
    const themeCss = readFileSync(
      resolve(process.cwd(), "src/editor/theme/index.css"),
      "utf8"
    );
    const baseStyle = document.createElement("style");
    baseStyle.textContent = themeCss;
    const root = document.createElement("div");
    root.className = "milkdown";
    document.body.appendChild(root);
    const editor = createEditor(root);
    const externalTheme = document.createElement("style");
    externalTheme.textContent =
      ".milkdown p{margin:0 0 1em}";
    document.head.append(baseStyle, externalTheme);

    try {
      await editor.create();
      setMarkdown(editor, "- 第一项\n- 第二项\n  - 嵌套项");
      const paragraphs = Array.from(
        root.querySelectorAll<HTMLElement>(
          ".milkdown-list-item-block .content-dom > p"
        )
      );
      expect(paragraphs.length).toBeGreaterThan(0);
      for (const paragraph of paragraphs) {
        expect(getComputedStyle(paragraph).marginBottom).toBe("0px");
      }
    } finally {
      await editor.destroy();
      baseStyle.remove();
      externalTheme.remove();
      root.remove();
    }
  });

  it("spaces multiple paragraphs inside a real list item", async () => {
    const themeCss = readFileSync(
      resolve(process.cwd(), "src/editor/theme/index.css"),
      "utf8"
    );
    const baseStyle = document.createElement("style");
    baseStyle.textContent = themeCss;
    const externalTheme = document.createElement("style");
    externalTheme.textContent = ".milkdown p{margin:0 0 1em}";
    const root = document.createElement("div");
    root.className = "milkdown";
    document.body.appendChild(root);
    const editor = createEditor(root);
    document.head.append(baseStyle, externalTheme);

    try {
      await editor.create();
      setMarkdown(editor, "- first\n\n  second\n- next");
      const firstItem = root.querySelector(".milkdown-list-item-block");
      expect(firstItem).not.toBeNull();
      const paragraphs = Array.from(
        firstItem!.querySelectorAll<HTMLElement>(".content-dom > p")
      );
      expect(paragraphs).toHaveLength(2);
      expect(getComputedStyle(paragraphs[0]!).marginBlockStart).toBe("0px");
      expect(
        parseFloat(getComputedStyle(paragraphs[1]!).marginBlockStart)
      ).toBeGreaterThan(0);
      expect(getComputedStyle(paragraphs[1]!).marginBottom).toBe("0px");
      expect(getComputedStyle(paragraphs[1]!).marginBlockEnd).toBe("0px");
    } finally {
      await editor.destroy();
      baseStyle.remove();
      externalTheme.remove();
      root.remove();
    }
  });

  it("spaces an optional continuation paragraph after a nested list", async () => {
    const themeCss = readFileSync(
      resolve(process.cwd(), "src/editor/theme/index.css"),
      "utf8"
    );
    const baseStyle = document.createElement("style");
    baseStyle.textContent = themeCss;
    const externalTheme = document.createElement("style");
    externalTheme.textContent = ".milkdown p{margin:0 0 1em}";
    const root = document.createElement("div");
    root.className = "milkdown";
    document.body.appendChild(root);
    const editor = createEditor(root);
    document.head.append(baseStyle, externalTheme);

    try {
      await editor.create();
      setMarkdown(editor, "- parent\n  - nested\n\n  continuation");
      const firstItem = root.querySelector(".milkdown-list-item-block");
      expect(firstItem).not.toBeNull();
      const paragraph = firstItem!.querySelector<HTMLElement>(
        ".content-dom > ul + p"
      );
      expect(paragraph).not.toBeNull();
      expect(
        parseFloat(getComputedStyle(paragraph!).marginBlockStart)
      ).toBeGreaterThan(0);
      expect(getComputedStyle(paragraph!).marginBottom).toBe("0px");
    } finally {
      await editor.destroy();
      baseStyle.remove();
      externalTheme.remove();
      root.remove();
    }
  });

  it("uses Typora heading rhythm in the built-in theme", () => {
    const style = document.createElement("style");
    style.textContent = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/index.css"),
        "utf8"
      ),
    ].join("\n");
    document.head.appendChild(style);
    const root = document.createElement("div");
    root.className = "milkdown";
    root.innerHTML =
      '<div class="editor"><h1>One</h1><h2>Two</h2><h6>Six</h6></div>';
    document.body.appendChild(root);

    try {
      for (const heading of root.querySelectorAll("h1, h2, h6")) {
        const computed = getComputedStyle(heading);
        expect(computed.marginBlockStart).toBe("15px");
        expect(computed.marginBlockEnd).toBe("15px");
        expect(
          parseFloat(computed.lineHeight) / parseFloat(computed.fontSize)
        ).toBeCloseTo(1.4, 3);
      }
    } finally {
      root.remove();
      style.remove();
    }
  });

  it("lets Rose and Emerald inherit the built-in heading rhythm", () => {
    const baseCss = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/index.css"),
        "utf8"
      ),
    ].join("\n");

    for (const themeFile of ["rose.css", "emerald.css"]) {
      const style = document.createElement("style");
      style.textContent =
        baseCss +
        "\n" +
        readFileSync(resolve(process.cwd(), themeFile), "utf8");
      document.head.appendChild(style);
      const root = document.createElement("div");
      root.className = "milkdown";
      root.innerHTML =
        '<div class="editor">' +
        '<h1 id="one">One</h1><h6>Six</h6>' +
        '<ul class="mt-toc-list"><li class="mt-toc-item">' +
        '<a href="#one">One</a></li></ul>' +
        "</div>";
      document.body.appendChild(root);

      try {
        for (const heading of root.querySelectorAll("h1, h6")) {
          const computed = getComputedStyle(heading);
          expect(computed.marginBlockStart).toBe("15px");
          expect(computed.marginBlockEnd).toBe("15px");
          expect(
            parseFloat(computed.lineHeight) / parseFloat(computed.fontSize)
          ).toBeCloseTo(1.4, 3);
        }
        expect(
          getComputedStyle(
            root.querySelector<HTMLElement>(".mt-toc-item a")!
          ).borderBottomWidth
        ).toBe("0px");
      } finally {
        root.remove();
        style.remove();
      }
    }
  });

  it("shares article rhythm and inline-code spacing inside tables", () => {
    const baseCss = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/index.css"),
        "utf8"
      ),
    ].join("\n");

    for (const themeFile of [
      "github.css",
      "latex.css",
      "rose.css",
      "emerald.css",
      "forest.css",
    ]) {
      const paragraphMarginEm =
        themeFile === "forest.css"
          ? 0.5142857
          : themeFile === "latex.css"
            ? 0.175
            : themeFile === "github.css"
              ? 0.35
              : 0.4666667;
      const style = document.createElement("style");
      style.textContent =
        baseCss +
        "\n" +
        readFileSync(resolve(process.cwd(), themeFile), "utf8");
      document.head.appendChild(style);
      const root = document.createElement("div");
      root.className = "milkdown";
      root.innerHTML =
        '<div class="editor">' +
        "<p>正文 <code>outside</code></p>" +
        "<table><tbody><tr><td><p>单元格 <code>inside</code></p></td></tr></tbody></table>" +
        "</div>";
      document.body.appendChild(root);

      try {
        const article = root.querySelector<HTMLElement>(".editor > p")!;
        const cell = root.querySelector<HTMLElement>("td")!;
        const cellParagraph = cell.querySelector<HTMLElement>("p")!;
        const outsideCode = article.querySelector<HTMLElement>("code")!;
        const insideCode = cellParagraph.querySelector<HTMLElement>("code")!;

        expect(parseFloat(getComputedStyle(cell).lineHeight)).toBeCloseTo(
          parseFloat(getComputedStyle(article).lineHeight),
          3
        );
        expect(getComputedStyle(insideCode).paddingTop).toBe(
          getComputedStyle(outsideCode).paddingTop
        );
        expect(getComputedStyle(insideCode).paddingBottom).toBe(
          getComputedStyle(outsideCode).paddingBottom
        );
        expect(
          parseFloat(getComputedStyle(cell).paddingTop)
        ).toBeCloseTo(
          0,
          3
        );
        expect(
          parseFloat(getComputedStyle(cell).paddingBottom)
        ).toBeCloseTo(
          0,
          3
        );
        expect(
          parseFloat(getComputedStyle(cellParagraph).marginBlockStart)
        ).toBeCloseTo(
          parseFloat(getComputedStyle(root).fontSize) * paragraphMarginEm,
          3
        );
        if (themeFile === "github.css") {
          expect(getComputedStyle(cell).verticalAlign).not.toBe("top");
        }
      } finally {
        root.remove();
        style.remove();
      }
    }
  });

  it("keeps decorative link borders out of TOC geometry", () => {
    const baseCss = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/index.css"),
        "utf8"
      ),
    ].join("\n");

    for (const themeFile of [
      "github.css",
      "latex.css",
      "rose.css",
      "emerald.css",
      "forest.css",
    ]) {
      const style = document.createElement("style");
      style.textContent =
        baseCss +
        "\n" +
        readFileSync(resolve(process.cwd(), themeFile), "utf8");
      document.head.appendChild(style);
      const root = document.createElement("div");
      root.className = "milkdown";
      root.innerHTML =
        '<div class="editor"><ul class="mt-toc-list">' +
        '<li class="mt-toc-item"><a href="#section">Section</a></li>' +
        "</ul></div>";
      document.body.appendChild(root);

      try {
        expect(
          getComputedStyle(
            root.querySelector<HTMLElement>(".mt-toc-item a")!
          ).borderBottomWidth
        ).toBe("0px");
      } finally {
        root.remove();
        style.remove();
      }
    }
  });

  it("keeps footnote reference spacing outside its clickable box", () => {
    const style = document.createElement("style");
    style.textContent = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/index.css"),
        "utf8"
      ),
    ].join("\n");
    document.head.appendChild(style);
    const root = document.createElement("div");
    root.className = "milkdown";
    root.innerHTML =
      '<div class="editor"><p><sup data-type="footnote_reference">1</sup></p></div>';
    document.body.appendChild(root);

    try {
      const reference = root.querySelector<HTMLElement>(
        '[data-type="footnote_reference"]'
      )!;
      expect(getComputedStyle(reference).paddingLeft).toBe("0px");
      expect(getComputedStyle(reference).paddingRight).toBe("0px");
      expect(getComputedStyle(reference).marginLeft).toBe("1px");
      expect(getComputedStyle(reference).marginRight).toBe("1px");
    } finally {
      root.remove();
      style.remove();
    }
  });

  it("keeps GitHub code blocks on the shared block rhythm", () => {
    const style = document.createElement("style");
    style.textContent = [
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/tokens.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/base.css"),
        "utf8"
      ),
      readFileSync(
        resolve(process.cwd(), "src/editor/theme/index.css"),
        "utf8"
      ),
      readFileSync(resolve(process.cwd(), "github.css"), "utf8"),
    ].join("\n");
    document.head.appendChild(style);
    const root = document.createElement("div");
    root.className = "milkdown";
    root.innerHTML =
      '<div class="editor"><div class="milkdown-code-block"></div></div>';
    document.body.appendChild(root);

    try {
      const code = root.querySelector(".milkdown-code-block")!;
      expect(getComputedStyle(code).marginBlockStart).toBe("16px");
      expect(getComputedStyle(code).marginBlockEnd).toBe("16px");
    } finally {
      root.remove();
      style.remove();
    }
  });

});
