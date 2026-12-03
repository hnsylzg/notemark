import { Schema } from "@milkdown/prose/model";
import { undoDepth } from "@milkdown/prose/history";
import { EditorState, NodeSelection, TextSelection } from "@milkdown/prose/state";
import { EditorView } from "@milkdown/prose/view";
import { describe, expect, it, vi } from "vitest";
import {
  createInlineHtmlNodeView,
  sanitizeHtml,
  sanitizeHtmlBlock,
} from "./html-view";

describe("HTML sanitizer", () => {
  it("removes scripts, event handlers and dangerous URL protocols", () => {
    const result = sanitizeHtml(
      '<span onclick="alert(1)">safe</span><script>alert(1)</script><a href="javascript:alert(1)">bad</a>'
    );
    expect(result).toContain("safe");
    expect(result).not.toContain("onclick");
    expect(result).not.toContain("<script");
    expect(result).not.toContain("javascript:");
  });

  it("forces remote iframes into an opaque sandbox", () => {
    const result = sanitizeHtml(
      '<iframe src="https://example.com/embed" sandbox="allow-top-navigation" allow="camera; fullscreen"></iframe>'
    );
    expect(result).toContain('sandbox="allow-scripts allow-presentation allow-popups');
    expect(result).not.toContain("allow-top-navigation");
    expect(result).not.toContain("camera");
    expect(result).toContain("referrerpolicy=\"no-referrer\"");
    expect(result).toContain("allowfullscreen");
    expect(result).toContain("autoplay");
    expect(result).toContain("encrypted-media");
    expect(result).toContain("picture-in-picture");
    expect(result).not.toContain("allow-same-origin");
  });

  it("allows same-origin requests only for Python Tutor embeds", () => {
    const pythonTutor = sanitizeHtml(
      '<iframe src="https://pythontutor.com/iframe-embed.html#code=print(1)" height="620"></iframe>'
    );
    const untrusted = sanitizeHtml(
      '<iframe src="https://example.com/embed"></iframe>'
    );

    expect(pythonTutor).toContain("allow-same-origin");
    expect(pythonTutor).toContain('data-md-embed-provider="pythontutor"');
    expect(pythonTutor).toContain('height="620"');
    expect(untrusted).not.toContain("allow-same-origin");
  });

  it("grants explicit media hosts the permissions required for playback", () => {
    const youtube = sanitizeHtml(
      '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" width="560" height="315"></iframe>'
    );
    const bilibili = sanitizeHtmlBlock(
      '<iframe src="https://player.bilibili.com/player.html?bvid=BV1GJ411x7h7" width="480" height="270"></iframe>'
    );

    for (const result of [youtube, bilibili]) {
      expect(result).toContain("allow-scripts");
      expect(result).toContain("allow-same-origin");
      expect(result).toContain(
        'referrerpolicy="strict-origin-when-cross-origin"'
      );
      expect(result).toContain('data-md-embed-provider="media"');
      expect(result).toContain("allowfullscreen");
      expect(result).toContain("encrypted-media");
      expect(result).not.toContain("no-referrer");
    }
  });

  it("keeps YouTube embed attributes through the block whitelist", () => {
    const result = sanitizeHtmlBlock(
      '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" width="560" height="315" allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>'
    );

    expect(result).toContain('width="560"');
    expect(result).toContain('height="315"');
    // 用户声明的非敏感权限与硬编码补上的播放权限都要在
    for (const permission of [
      "accelerometer",
      "clipboard-write",
      "encrypted-media",
      "gyroscope",
      "picture-in-picture",
      "autoplay",
      "fullscreen",
    ]) {
      expect(result).toContain(permission);
    }
    expect(result).toContain("allowfullscreen");
    expect(result).toContain("allow-same-origin");
  });

  it("sanitizes block HTML with the same frame policy", () => {
    const result = sanitizeHtmlBlock(
      '<div><iframe src="https://example.com" allow="top-navigation"></iframe></div>'
    );
    expect(result).toContain("md-iframe-wrap");
    expect(result).not.toContain("top-navigation");
  });

  it("normalizes HTML table cells to the Markdown table paragraph structure", () => {
    const result = sanitizeHtmlBlock(
      "<table><tbody><tr><td>张三</td><td><strong>20</strong></td></tr></tbody></table>"
    );

    expect(result).toContain("<td><p>张三</p></td>");
    expect(result).toContain("<td><p><strong>20</strong></p></td>");
  });

  it("normalizes inline HTML blockquote content without changing block structure", () => {
    const result = sanitizeHtmlBlock(
      "<blockquote>普通引用</blockquote><blockquote><p>已有段落</p></blockquote>"
    );

    expect(result).toContain("<blockquote><p>普通引用</p></blockquote>");
    expect(result).toContain("<blockquote><p>已有段落</p></blockquote>");
  });

  it("strips layout and focus-stealing attributes from inline HTML", () => {
    const result = sanitizeHtml(
      '<span style="position:fixed" autofocus>文字</span>' +
        '<img src="https://example.com/a.png" srcset="https://example.com/2x.png 2x">'
    );
    // 行内是黑名单式属性过滤：style/srcset/autofocus 一律移除
    expect(result).toContain("<span>文字</span>");
    expect(result).not.toContain("style=");
    expect(result).not.toContain("srcset");
    expect(result).not.toContain("autofocus");
    expect(result).toContain('src="https://example.com/a.png"');
  });

  it("keeps legacy align attributes on block HTML", () => {
    // 图注常见写法 <div align="center">：align 是浏览器排版提示，需原样保留；
    // 事件属性等危险属性仍按白名单剥离。
    const result = sanitizeHtmlBlock(
      '<div align="center" onclick="alert(1)">图 0.1.1、云运算示意图</div>'
    );
    expect(result).toContain('<div align="center">图 0.1.1、云运算示意图</div>');
    expect(result).not.toContain("onclick");
  });

  it("keeps content-bearing attributes on allowed block tags", () => {
    const result = sanitizeHtmlBlock(
      '<a href="https://example.com" name="fig1">链接</a>' +
        "<details open><summary>标题</summary><p>内容</p></details>" +
        '<ol start="3" reversed type="A"><li value="7">条目</li></ol>' +
        '<time datetime="2024-01-01">元旦</time>' +
        '<div role="note" aria-label="说明" lang="zh" dir="rtl">注解</div>' +
        "<div hidden>隐藏内容</div>" +
        '<table><tbody><tr><td scope="col" headers="h" valign="top" bgcolor="#eee">单元</td></tr></tbody></table>' +
        '<font color="red" face="宋体" size="5">红字</font>'
    );

    expect(result).toContain('href="https://example.com"');
    expect(result).toContain('name="fig1"');
    // 布尔属性经 DOM 序列化后为 open="" / reversed=""
    expect(result).toContain('<details open="">');
    expect(result).toContain('start="3"');
    expect(result).toContain('reversed=""');
    expect(result).toContain('value="7"');
    expect(result).toContain('datetime="2024-01-01"');
    expect(result).toContain('role="note"');
    expect(result).toContain('aria-label="说明"');
    expect(result).toContain('lang="zh"');
    expect(result).toContain('dir="rtl"');
    expect(result).toContain('scope="col"');
    expect(result).toContain('valign="top"');
    expect(result).toContain('bgcolor="#eee"');
    expect(result).toContain('hidden=""');
    expect(result).toContain(
      '<font color="red" face="宋体" size="5">红字</font>'
    );
  });

  it("keeps text-level inline styles but strips layout properties", () => {
    const styled = sanitizeHtml(
      '<span style="color:red;font-size:20px;position:fixed;inset:0;background:url(https://tracker/x)">文字</span>'
    );
    expect(styled).toContain("color: red");
    expect(styled).toContain("font-size: 20px");
    expect(styled).not.toContain("position");
    expect(styled).not.toContain("inset");
    expect(styled).not.toContain("url(");

    // 背景色简写是 Typora/Obsidian 高亮文字的常用写法，需保留
    const highlighted = sanitizeHtml(
      '<mark style="background:yellow">重点</mark>'
    );
    // CSSOM 会把 background 简写展开为 background-color
    expect(highlighted).toContain("background-color: yellow");
  });

  it("keeps inline video/audio but strips autoplay and unsafe sources", () => {
    const video = sanitizeHtml(
      '<video src="https://example.com/a.mp4" controls poster="cover.png" autoplay onplay="alert(1)"></video>'
    );
    expect(video).toContain("<video");
    expect(video).toContain('src="https://example.com/a.mp4"');
    expect(video).toContain("controls");
    expect(video).toContain('poster="cover.png"');
    expect(video).not.toContain("autoplay");
    expect(video).not.toContain("onplay");

    const audio = sanitizeHtml(
      '<audio src="https://example.com/a.mp3" controls></audio>'
    );
    expect(audio).toContain("<audio");
    expect(audio).toContain("controls");

    const unsafe = sanitizeHtml('<video src="javascript:alert(1)"></video>');
    expect(unsafe).not.toContain("javascript:");

    // 相对路径按图片规则保存原始值，供 setImageBaseDir 变化后刷新
    const relative = sanitizeHtml('<video src="clips/a.mp4"></video>');
    expect(relative).toContain('data-md-src="clips/a.mp4"');
  });

  it("keeps block video/audio with native playback attributes", () => {
    const result = sanitizeHtmlBlock(
      '<div><video src="https://example.com/a.mp4" controls poster="cover.png" autoplay></video>' +
        '<audio src="https://example.com/a.mp3" controls loop muted preload="metadata"></audio></div>'
    );

    expect(result).toContain("<video");
    expect(result).toContain('src="https://example.com/a.mp4"');
    expect(result).toContain("controls");
    expect(result).toContain('poster="cover.png"');
    expect(result).not.toContain("autoplay");
    expect(result).toContain("<audio");
    expect(result).toContain('preload="metadata"');
  });

  it("keeps legacy presentational tags in inline HTML", () => {
    const result = sanitizeHtml(
      '<font color="red" size="5">红字</font><tt>等宽</tt><big>大</big><strike>删</strike>'
    );

    expect(result).toContain('<font color="red" size="5">红字</font>');
    expect(result).toContain("<tt>等宽</tt>");
    expect(result).toContain("<big>大</big>");
    expect(result).toContain("<strike>删</strike>");
  });

  it("keeps scheme-less relative link targets", () => {
    const inline = sanitizeHtml(
      '<a href="other.md">文档</a><a href="images/a.png">图</a>'
    );
    const block = sanitizeHtmlBlock('<a href="../notes/other.md">文档</a>');

    expect(inline).toContain('href="other.md"');
    expect(inline).toContain('href="images/a.png"');
    expect(block).toContain('href="../notes/other.md"');
  });

  it("rejects control-character obfuscated schemes", () => {
    // 浏览器解析 URL 时会剥离制表/换行：java&#9;script: 实际等价于 javascript:
    const inline = sanitizeHtml('<a href="java&#9;script:alert(1)">x</a>');
    const block = sanitizeHtmlBlock('<a href="java&#9;script:alert(1)">x</a>');

    expect(inline).not.toContain("href");
    expect(block).not.toContain("href");
  });

  it("drops dangerous URL schemes and iframe event attributes in block HTML", () => {
    const result = sanitizeHtmlBlock(
      '<a href="javascript:alert(1)">坏链接</a>' +
        '<iframe src="https://example.com" onload="alert(1)" srcdoc="<script>alert(2)</script>"></iframe>'
    );

    expect(result).not.toContain("javascript:");
    expect(result).not.toContain("onload");
    expect(result).not.toContain("srcdoc");
    expect(result).toContain("https://example.com");
  });

  it("keeps block layout styles but never lets elements grab focus", () => {
    const result = sanitizeHtmlBlock(
      '<div style="text-align:center" autofocus>居中</div><button autofocus>无操作</button>'
    );
    // 块级是白名单式属性过滤：style 为版式保留；autofocus 不在白名单，
    // 防止共享文档在每次渲染时抢走编辑器焦点
    expect(result).toContain('<div style="text-align:center">居中</div>');
    expect(result).toContain("<button>无操作</button>");
    expect(result).not.toContain("autofocus");
  });

  it("allows data URLs only for images in img src", () => {
    const image = sanitizeHtml('<img src="data:image/png;base64,iVBOR">');
    const script = sanitizeHtml('<img src="data:text/html,<script>alert(1)</script>">');

    expect(image).toContain('src="data:image/png;base64,iVBOR"');
    expect(script).not.toContain("data:text/html");
  });

  it("treats unknown tags as text so raw-text tricks cannot escape", () => {
    const result = sanitizeHtml(
      "<title></title><script>alert(1)</script><base href=\"https://evil.example/\"><noscript><img src=x onerror=alert(1)></noscript>"
    );
    // title/base/noscript 不在白名单：整体降级为纯文本，属性随之消失。
    // noscript 的内容按原文保留为【转义文本】——再次解析也只会显示字面文字，
    // 永远不会还原成标记，这是安全性质本身。
    expect(result).not.toContain("<base");
    expect(result).not.toContain('href="https://evil.example/');
    expect(result).not.toContain("<script");
    expect(result).not.toContain("<img");
    expect(result).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});

describe("inline HTML source editing", () => {
  const schema = new Schema({
    nodes: {
      doc: { content: "paragraph+" },
      paragraph: {
        group: "block",
        content: "inline*",
        toDOM: () => ["p", 0],
      },
      text: { group: "inline" },
      html: {
        group: "inline",
        inline: true,
        atom: true,
        attrs: { value: { default: "" } },
        toDOM: () => ["span", { "data-html-node": "true" }],
      },
    },
  });

  function createView(value: string) {
    const html = schema.nodes.html.create({ value });
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, html),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({ schema, doc }),
      nodeViews: { html: createInlineHtmlNodeView },
    });
    return { view, host };
  }

  it("renders legacy font tags instead of their literal source", () => {
    const { view, host } = createView('<font color="red">红字</font>');

    try {
      const preview = view.dom.querySelector<HTMLElement>(
        ".mt-inline-html-preview"
      )!;
      expect(preview.querySelector("font")?.getAttribute("color")).toBe("red");
      expect(preview.textContent).toBe("红字");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("opens paired text HTML without dispatching when unchanged", () => {
    const { view, host } = createView("<mark>高亮</mark>");

    try {
      const preview = view.dom.querySelector<HTMLElement>(
        ".mt-inline-html-preview"
      )!;
      const source = view.dom.querySelector<HTMLElement>(
        ".mt-inline-html-source"
      )!;
      const dispatch = vi.spyOn(view, "dispatch");

      preview.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(source.hidden).toBe(false);
      source.dispatchEvent(new FocusEvent("blur"));

      expect(dispatch).not.toHaveBeenCalled();
      expect(view.state.doc.firstChild?.firstChild?.attrs.value).toBe(
        "<mark>高亮</mark>"
      );
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("enters editing on mousedown without selecting the atom", () => {
    const { view, host } = createView("<mark>高亮</mark>");

    try {
      const preview = view.dom.querySelector<HTMLElement>(
        ".mt-inline-html-preview"
      )!;
      const source = view.dom.querySelector<HTMLElement>(
        ".mt-inline-html-source"
      )!;
      const selectionBefore = view.state.selection.toJSON();
      const docBefore = view.state.doc.toJSON();
      const depthBefore = undoDepth(view.state);
      const dispatch = vi.spyOn(view, "dispatch");

      preview.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          cancelable: true,
          button: 0,
        })
      );

      expect(source.hidden).toBe(false);
      expect(view.state.selection.toJSON()).toEqual(selectionBefore);
      expect(view.state.doc.toJSON()).toEqual(docBefore);
      expect(undoDepth(view.state)).toBe(depthBefore);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("converts an atom NodeSelection into inline source editing", async () => {
    const { view, host } = createView("<mark>高亮</mark>");

    try {
      const source = view.dom.querySelector<HTMLElement>(
        ".mt-inline-html-source"
      )!;
      view.dispatch(
        view.state.tr.setSelection(NodeSelection.create(view.state.doc, 1))
      );
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve())
      );

      expect(source.hidden).toBe(false);
      expect(view.state.selection).toBeInstanceOf(TextSelection);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("commits edited raw HTML as one node update", () => {
    const { view, host } = createView("<mark>高亮</mark>");

    try {
      const preview = view.dom.querySelector<HTMLElement>(
        ".mt-inline-html-preview"
      )!;
      const source = view.dom.querySelector<HTMLElement>(
        ".mt-inline-html-source"
      )!;

      preview.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      source.textContent = "<mark class=\"x\">已修改</mark>";
      source.dispatchEvent(new FocusEvent("blur"));

      expect(view.state.doc.firstChild?.firstChild?.attrs.value).toBe(
        "<mark class=\"x\">已修改</mark>"
      );
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("keeps partial tag text visible and editable", () => {
    const { view, host } = createView("<mark>高亮</mark>");

    try {
      const preview = view.dom.querySelector<HTMLElement>(
        ".mt-inline-html-preview"
      )!;
      const source = view.dom.querySelector<HTMLElement>(
        ".mt-inline-html-source"
      )!;

      preview.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      source.textContent = "<mark";
      source.dispatchEvent(new FocusEvent("blur"));

      expect(view.state.doc.firstChild?.firstChild?.attrs.value).toBe("<mark");
      expect(preview.textContent).toBe("<mark");
      expect(preview.hidden).toBe(false);

      preview.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(source.hidden).toBe(false);
      expect(source.textContent).toBe("<mark");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it.each([
    "<br>",
    '<a href="https://example.com">链接</a>',
    '<img src="https://example.com/a.png">',
    '<iframe src="https://example.com/embed"></iframe>',
  ])("does not capture click editing for %s", (value) => {
    const { view, host } = createView(value);

    try {
      view.dom
        .querySelector<HTMLElement>(".mt-inline-html-preview")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(
        view.dom.querySelector<HTMLElement>(".mt-inline-html-source")!.hidden
      ).toBe(true);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("opens an inline iframe source through its floating edit button", () => {
    const value =
      '<iframe src="https://example.com/embed" width="480" height="270"></iframe>';
    const { view, host } = createView(value);

    try {
      const button = view.dom.querySelector<HTMLButtonElement>(
        ".mt-inline-html-edit"
      )!;
      const source = view.dom.querySelector<HTMLElement>(
        ".mt-inline-html-source"
      )!;
      expect(button.hidden).toBe(false);

      button.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true })
      );
      expect(source.hidden).toBe(false);
      expect(source.textContent).toBe(value);
      expect(button.hidden).toBe(true);
    } finally {
      view.destroy();
      host.remove();
    }
  });
});
