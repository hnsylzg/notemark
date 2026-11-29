import { Schema } from "@milkdown/prose/model";
import {
  EditorState,
  TextSelection,
} from "@milkdown/prose/state";
import { history, undo } from "@milkdown/prose/history";
import { EditorView } from "@milkdown/prose/view";
import { describe, expect, it, vi } from "vitest";
import {
  MARK_SOURCE_SYNTAX,
  autoFormatInlineMarkdown,
  closeActiveMarkSource,
  createMarkSourcePlugin,
  createMarkSourceTransaction,
  markSourceKey,
  sourceSessionBlockElement,
  startMarkSource,
  startMarkSourceRange,
} from "./mark-source";
import { LINK_REFERENCE_MARK_NAME } from "./link-reference-definition";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", 0],
    },
    hard_break: {
      group: "inline",
      inline: true,
      selectable: false,
      parseDOM: [{ tag: "br" }],
      toDOM: () => ["br"],
    },
    text: { group: "inline" },
  },
  marks: {
    strong: { toDOM: () => ["strong", 0] },
    emphasis: { toDOM: () => ["em", 0] },
    strike_through: { toDOM: () => ["del", 0] },
    inlineCode: { inclusive: true, toDOM: () => ["code", 0] },
    highlight: { toDOM: () => ["mark", 0] },
    underline: { toDOM: () => ["u", 0] },
    superscript: { toDOM: () => ["sup", 0] },
    subscript: { toDOM: () => ["sub", 0] },
    link: {
      attrs: {
        href: {},
        title: { default: null },
      },
      toDOM: (mark) => [
        "a",
        { href: mark.attrs.href, title: mark.attrs.title },
        0,
      ],
    },
    [LINK_REFERENCE_MARK_NAME]: {
      attrs: {
        identifier: {},
        label: {},
        url: {},
        title: { default: null },
        referenceType: { default: "full" },
      },
      toDOM: (mark) => [
        "a",
        {
          href: mark.attrs.url,
          title: mark.attrs.title,
          "data-reference-label": mark.attrs.label,
        },
        0,
      ],
    },
  },
});

function stateWithText(
  text: string,
  from = 1,
  to = from
): EditorState {
  const doc = schema.node("doc", null, [
    schema.node("paragraph", null, text ? schema.text(text) : undefined),
  ]);
  return EditorState.create({
    schema,
    doc,
    selection: TextSelection.create(doc, from, to),
    plugins: [createMarkSourcePlugin()],
  });
}

function formatState(state: EditorState): EditorState {
  const tr = autoFormatInlineMarkdown(state, false);
  return tr ? state.applyTransaction(tr).state : state;
}

function dispatchMousedown(
  view: EditorView,
  pos: number,
  target: Element,
  init: MouseEventInit = {}
): MouseEvent {
  vi.spyOn(view, "posAtCoords").mockReturnValue({
    pos,
    inside: -1,
  });
  const event = new MouseEvent("mousedown", {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: 10,
    clientY: 10,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

describe("Typora-style mark source editing", () => {
  it("inserts text after an expanded mark instead of after the next inline mark", () => {
    const strong = schema.marks.strong.create();
    const emphasis = schema.marks.emphasis.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("粗体", [strong]),
        schema.text("强调", [emphasis]),
      ]),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 2),
        plugins: [history(), createMarkSourcePlugin()],
      }),
    });

    try {
      Object.defineProperty(view, "scrollToSelection", {
        configurable: true,
        value: () => {},
      });
      expect(startMarkSourceRange(view, "strong", 1, 3)).toBe(true);
      const session = markSourceKey.getState(view.state)!;
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.create(view.state.doc, session.to)
        )
      );
      const inputFrom = session.to;
      const inputTo = session.to;
      const handled = view.someProp("handleTextInput", (handler) =>
        handler(
          view,
          inputFrom,
          inputTo,
          "X",
          () =>
            view.state.tr.insertText(
              "X",
              inputFrom,
              inputTo
            )
        )
      );
      if (!handled) {
        view.dispatch(
          view.state.tr.insertText("X", inputFrom, inputTo)
        );
      }

      expect(view.state.doc.textContent).toBe("粗体X强调");
      let typedMarks: readonly import("@milkdown/prose/model").Mark[] =
        [];
      view.state.doc.descendants((node) => {
        if (node.isText && node.text === "X") typedMarks = node.marks;
      });
      expect(typedMarks).toEqual([]);
      expect(undo(view.state, view.dispatch)).toBe(true);
      expect(view.state.doc.textContent).toBe("粗体强调");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("formats plain markdown when the missing opening star is added", () => {
    const state = stateWithText("*xx**", 2);
    const inserted = state.applyTransaction(
      state.tr.insertText("*", 1, 1)
    ).state;
    const next = formatState(inserted);

    expect(next.doc.textContent).toBe("xx");
    expect(next.doc.firstChild?.firstChild?.marks[0].type.name).toBe(
      "strong"
    );
  });

  it("formats completed plain syntax when focus leaves", () => {
    const state = stateWithText("*ddd*", 1);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state });

    try {
      view.someProp("handleTextInput", (handler) =>
        handler(view, 5, 5, "*", () => view.state.tr)
      );
      document.body.dispatchEvent(
        new MouseEvent("click", { bubbles: false })
      );
      expect(view.state.doc.textContent).toBe("ddd");
      expect(
        view.state.doc.firstChild?.firstChild?.marks[0].type.name
      ).toBe("emphasis");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("does not format literal Markdown without user input", () => {
    const state = stateWithText("`literal`", 2);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state });

    try {
      document.body.dispatchEvent(
        new MouseEvent("click", { bubbles: false })
      );
      expect(view.state.doc.textContent).toBe("`literal`");
      expect(view.state.doc.firstChild?.firstChild?.marks).toHaveLength(0);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("does not format untouched blocks after user input", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text("active")),
      schema.node("paragraph", null, schema.text("`literal`")),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 2),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      view.someProp("handleTextInput", (handler) =>
        handler(view, 7, 7, "x", () => view.state.tr)
      );
      document.body.dispatchEvent(
        new MouseEvent("click", { bubbles: false })
      );
      expect(view.state.doc.child(1).textContent).toBe("`literal`");
      expect(view.state.doc.child(1).firstChild?.marks).toHaveLength(0);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("formats only the syntax at the caret inside the active block", () => {
    const state = stateWithText("`literal` *ddd*", 14);
    const next = formatState(state);

    expect(next.doc.textContent).toBe("`literal` ddd");
    expect(
      next.doc.firstChild?.lastChild?.marks[0].type.name
    ).toBe("emphasis");
  });

  it("does not open source editing for a mark around a line break", () => {
    const codeMark = schema.marks.inlineCode.create();
    const lineBreak = schema.nodes.hard_break.create(null, null, [codeMark]);
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("before"),
        lineBreak,
        schema.text("after"),
      ]),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 8),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      expect(startMarkSourceRange(view, "inlineCode", 7, 8, 8)).toBe(false);
      expect(view.state.doc.textContent).toBe("beforeafter");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("waits until the caret leaves before formatting italics", () => {
    const editing = stateWithText("*ddd*", 6);
    expect(autoFormatInlineMarkdown(editing)).toBeNull();

    const afterSpace = stateWithText("*ddd* ", 7);
    const tr = autoFormatInlineMarkdown(afterSpace);
    const next = tr
      ? afterSpace.applyTransaction(tr).state
      : afterSpace;
    expect(next.doc.textContent).toBe("ddd ");
    expect(next.doc.firstChild?.firstChild?.marks[0].type.name).toBe(
      "emphasis"
    );
  });

  it("formats a plain inline fragment beside existing formatted text", () => {
    const strong = schema.marks.strong.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("前", [strong]),
        schema.text("*斜**"),
      ]),
    ]);
    const state = EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, 3),
      plugins: [createMarkSourcePlugin()],
    });
    const inserted = state.applyTransaction(
      state.tr.insertText("*", 2, 2)
    ).state;
    const next = formatState(inserted);

    expect(next.doc.textContent).toBe("前斜");
    expect(
      next.doc.firstChild?.firstChild?.marks[0].type.name
    ).toBe("strong");
  });

  it.each([
    ["strong", "*x**", "*"],
    ["emphasis", "x*", "*"],
    ["strike_through", "~x~~", "~"],
    ["inlineCode", "x`", "`"],
    ["highlight", "=x==", "="],
    ["underline", "x</u>", "<u>"],
    ["superscript", "x^", "^"],
    ["subscript", "x~", "~"],
  ])(
    "formats %s when the leading delimiter is completed",
    (markName, incomplete, leading) => {
      const state = stateWithText(incomplete, 2);
      const inserted = state.applyTransaction(
        state.tr.insertText(leading, 1, 1)
      ).state;
      const next = formatState(inserted);

      expect(next.doc.textContent).toBe("x");
      expect(next.doc.firstChild?.firstChild?.marks[0].type.name).toBe(
        markName
      );
    }
  );

  it.each([
    "strong",
    "emphasis",
    "strike_through",
    "inlineCode",
    "highlight",
    "underline",
    "superscript",
    "subscript",
  ])(
    "repairs and renders the %s delimiters after an outside click",
    (markName) => {
      const mark = schema.marks[markName].create();
      const doc = schema.node("doc", null, [
        schema.node("paragraph", null, schema.text("x", [mark])),
      ]);
      const host = document.createElement("div");
      document.body.appendChild(host);
      const view = new EditorView(host, {
        state: EditorState.create({
          schema,
          doc,
          selection: TextSelection.create(doc, 2),
          plugins: [createMarkSourcePlugin()],
        }),
      });

      try {
        expect(startMarkSource(view, markName)).toBe(true);
        const syntax = MARK_SOURCE_SYNTAX[markName];
        const source = view.state.doc.textContent ?? "";
        const closeStart = 1 + syntax.open.length + 1;
        const deletedAt =
          closeStart + (syntax.close.length > 1 ? 1 : 0);
        view.dispatch(
          view.state.tr.delete(deletedAt, deletedAt + 1)
        );
        expect(markSourceKey.getState(view.state)).not.toBeNull();
        view.dispatch(
          view.state.tr.insertText(
            source[deletedAt - 1],
            deletedAt,
            deletedAt
          )
        );
        expect(markSourceKey.getState(view.state)).not.toBeNull();

        document.body.dispatchEvent(
          new MouseEvent("click", { bubbles: false })
        );
        expect(view.state.doc.textContent).toBe("x");
        expect(
          view.state.doc.firstChild?.firstChild?.marks[0].type.name
        ).toBe(markName);
      } finally {
        view.destroy();
        host.remove();
      }
    }
  );

  it.each([
    "strong",
    "emphasis",
    "strike_through",
    "inlineCode",
    "highlight",
    "underline",
    "superscript",
    "subscript",
  ])(
    "expands a rendered %s mark when the keyboard caret enters it",
    (markName) => {
      const mark = schema.marks[markName].create();
      const doc = schema.node("doc", null, [
        schema.node("paragraph", null, schema.text("x", [mark])),
      ]);
      const state = EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 1),
        plugins: [createMarkSourcePlugin()],
      });
      const next = state.applyTransaction(
        state.tr.setSelection(TextSelection.create(doc, 2))
      ).state;

      expect(next.doc.textContent).toBe(
        `${MARK_SOURCE_SYNTAX[markName].open}x` +
          MARK_SOURCE_SYNTAX[markName].close
      );
      expect(markSourceKey.getState(next)?.markName).toBe(markName);
    }
  );

  it("formats a link when the leading bracket is completed", () => {
    const state = stateWithText("x](https://example.com)", 2);
    const inserted = state.applyTransaction(
      state.tr.insertText("[", 1, 1)
    ).state;
    const next = formatState(inserted);

    expect(next.doc.textContent).toBe("x");
    expect(next.doc.firstChild?.firstChild?.marks[0].type.name).toBe(
      "link"
    );
    expect(next.doc.firstChild?.firstChild?.marks[0].attrs.href).toBe(
      "https://example.com"
    );
  });

  it("keeps the keyboard caret on the entry side of an expanded mark", () => {
    const mark = schema.marks.strong.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text("abcd", [mark])),
    ]);

    const fromStart = EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, 5),
      plugins: [createMarkSourcePlugin()],
    });
    const before = fromStart.applyTransaction(
      fromStart.tr.setSelection(TextSelection.create(doc, 1))
    ).state;
    expect(before.doc.textContent).toBe("**abcd**");
    expect(before.selection.from).toBe(1);

    const fromEnd = EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, 1),
      plugins: [createMarkSourcePlugin()],
    });
    const after = fromEnd.applyTransaction(
      fromEnd.tr.setSelection(TextSelection.create(doc, 5))
    ).state;
    expect(after.doc.textContent).toBe("**abcd**");
    expect(after.selection.from).toBe(9);
  });

  it.each([
    [1, 1],
    [3, 5],
    [5, 9],
  ])(
    "expands when clicking the mark at %i and keeps the mapped caret at %i",
    (clickCaret, expectedCaret) => {
      const mark = schema.marks.strong.create();
      const doc = schema.node("doc", null, [
        schema.node("paragraph", null, schema.text("abcd", [mark])),
      ]);
      const state = EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 1),
        plugins: [createMarkSourcePlugin()],
      });
      const host = document.createElement("div");
      document.body.appendChild(host);
      const view = new EditorView(host, { state });

      try {
        expect(startMarkSourceRange(view, "strong", 1, 5, clickCaret)).toBe(
          true
        );
        expect(view.state.doc.textContent).toBe("**abcd**");
        expect(view.state.selection.from).toBe(expectedCaret);
      } finally {
        view.destroy();
        host.remove();
      }
    }
  );

  it("expands a rendered link when the keyboard caret enters it", () => {
    const link = schema.marks.link.create({
      href: "https://example.com",
    });
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text("x", [link])),
    ]);
    const state = EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, 1),
      plugins: [createMarkSourcePlugin()],
    });
    const next = state.applyTransaction(
      state.tr.setSelection(TextSelection.create(doc, 2))
    ).state;

    expect(next.doc.textContent).toBe(
      "[x](https://example.com)"
    );
    expect(markSourceKey.getState(next)?.markName).toBe("link");
  });

  it("turns a selected mark into editable source delimiters", () => {
    const state = stateWithText("hello", 1, 6);
    const tr = createMarkSourceTransaction(state, "strong")!;
    const next = state.applyTransaction(tr).state;

    expect(next.doc.textContent).toBe("**hello**");
    expect(next.doc.firstChild?.firstChild?.marks).toEqual([]);
    let contentMarks: readonly import("@milkdown/prose/model").Mark[] = [];
    next.doc.descendants((node) => {
      if (node.isText && node.text === "hello") contentMarks = node.marks;
    });
    expect(contentMarks[0].type.name).toBe("strong");
    expect(markSourceKey.getState(next)).toMatchObject({
      markName: "strong",
      from: 1,
      to: 10,
      attrs: undefined,
    });
  });

  it("opens an empty source pair with editable delimiter text", () => {
    const state = stateWithText("", 1, 1);
    const opened = state.applyTransaction(
      createMarkSourceTransaction(state, "strong")!
    ).state;
    expect(markSourceKey.getState(opened)).toMatchObject({
      markName: "strong",
      from: 1,
      to: 5,
      attrs: undefined,
    });

    const typed = opened.applyTransaction(
      opened.tr.insertText("粗体", 3, 3)
    ).state;
    expect(typed.doc.textContent).toBe("**粗体**");
    expect(markSourceKey.getState(typed)).toMatchObject({
      markName: "strong",
      from: 1,
      to: 7,
      attrs: undefined,
    });
  });

  it("opens an empty link with the caret inside the brackets", () => {
    const state = stateWithText("", 1, 1);
    const opened = state.applyTransaction(
      createMarkSourceTransaction(state, "link")!
    ).state;

    expect(opened.doc.textContent).toBe("[]()");
    expect(opened.selection.from).toBe(2);
    expect(markSourceKey.getState(opened)).toMatchObject({
      markName: "link",
      from: 1,
      to: 5,
      attrs: { href: "" },
    });
  });

  it("removes an untouched empty link when the source session closes", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const state = stateWithText("", 1, 1);
    const view = new EditorView(host, { state });

    try {
      expect(startMarkSource(view, "link")).toBe(true);
      expect(view.state.doc.textContent).toBe("[]()");
      expect(view.state.selection.from).toBe(2);

      const escape = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      expect(
        view.someProp("handleKeyDown", (handler) =>
          handler(view, escape)
        )
      ).toBe(true);

      expect(markSourceKey.getState(view.state)).toBeNull();
      expect(view.state.doc.textContent).toBe("");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("clears stored marks after deleting all text in a paragraph", () => {
    const strong = schema.marks.strong.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text("粗体", [strong])),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, doc.content.size - 1),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      view.dispatch(view.state.tr.delete(1, doc.content.size - 1));
      expect(view.state.doc.textContent).toBe("");

      view.dispatch(view.state.tr.insertText("普通", 1));
      expect(view.state.doc.firstChild?.firstChild?.marks).toEqual([]);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("closes the active source session before leaving visual editing", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const state = stateWithText("", 1, 1);
    const view = new EditorView(host, { state });

    try {
      expect(startMarkSource(view, "strong")).toBe(true);
      view.dispatch(view.state.tr.insertText("粗体", 3, 3));
      expect(view.state.doc.textContent).toBe("**粗体**");

      expect(closeActiveMarkSource(view)).toBe(true);
      expect(markSourceKey.getState(view.state)).toBeNull();
      expect(view.state.doc.textContent).toBe("粗体");
      expect(view.state.doc.firstChild?.firstChild?.marks[0].type.name).toBe(
        "strong"
      );
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("does not restore a deleted empty link when leaving visual editing", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state: stateWithText("", 1, 1) });

    try {
      expect(startMarkSource(view, "link")).toBe(true);
      expect(view.state.doc.textContent).toBe("[]()");

      view.dispatch(view.state.tr.delete(1, 5));
      expect(view.state.doc.textContent).toBe("");

      closeActiveMarkSource(view);
      expect(markSourceKey.getState(view.state)).toBeNull();
      expect(view.state.doc.textContent).toBe("");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("keeps source mode after deleting and restoring one delimiter character", () => {
    const state = stateWithText("", 1, 1);
    const opened = state.applyTransaction(
      createMarkSourceTransaction(state, "strong")!
    ).state;
    expect(opened.doc.textContent).toBe("****");

    const deleted = opened.applyTransaction(
      opened.tr.delete(3, 4)
    ).state;
    expect(deleted.doc.textContent).toBe("***");
    expect(markSourceKey.getState(deleted)).not.toBeNull();

    const restored = deleted.applyTransaction(
      deleted.tr.insertText("*", 3, 3)
    ).state;
    expect(restored.doc.textContent).toBe("****");
    expect(markSourceKey.getState(restored)).not.toBeNull();
  });

  it("renders normally after repairing the closing delimiter around text", () => {
    const state = stateWithText("", 1, 1);
    const opened = state.applyTransaction(
      createMarkSourceTransaction(state, "strong")!
    ).state;
    const typed = opened.applyTransaction(
      opened.tr.insertText("粗体", 3, 3)
    ).state;
    expect(typed.doc.textContent).toBe("**粗体**");

    const deleted = typed.applyTransaction(
      typed.tr.delete(5, 6)
    ).state;
    expect(deleted.doc.textContent).toBe("**粗体*");
    const restored = deleted.applyTransaction(
      deleted.tr.insertText("*", 5, 5)
    ).state;
    expect(restored.doc.textContent).toBe("**粗体**");

    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state: restored });
    try {
      document.body.dispatchEvent(
        new MouseEvent("click", { bubbles: false })
      );
      expect(view.state.doc.textContent).toBe("粗体");
      expect(
        view.state.doc.firstChild?.firstChild?.marks[0].type.name
      ).toBe("strong");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("closes source editing as soon as the caret leaves the marked range", () => {
    const state = stateWithText("粗体 正文", 1, 3);
    const opened = state.applyTransaction(
      createMarkSourceTransaction(state, "strong")!
    ).state;
    expect(opened.doc.textContent).toBe("**粗体** 正文");
    expect(markSourceKey.getState(opened)?.to).toBe(7);

    const moved = opened.applyTransaction(
      opened.tr.setSelection(TextSelection.create(opened.doc, 9))
    ).state;
    expect(markSourceKey.getState(moved)).toBeNull();
    expect(moved.doc.textContent).toBe("粗体 正文");
    expect(
      moved.doc.firstChild?.firstChild?.marks[0].type.name
    ).toBe("strong");
  });

  it.each([
    ["forward", "from", "to"],
    ["backward", "to", "from"],
  ] as const)(
    "keeps a complete %s selection open at its release boundary",
    (_direction, anchorSide, clickSide) => {
      const strong = schema.marks.strong.create();
      const doc = schema.node("doc", null, [
        schema.node("paragraph", null, [
          schema.text("bold", [strong]),
          schema.text(" after"),
        ]),
      ]);
      const host = document.createElement("div");
      document.body.appendChild(host);
      const view = new EditorView(host, {
        state: EditorState.create({
          schema,
          doc,
          selection: TextSelection.create(doc, 2),
          plugins: [createMarkSourcePlugin()],
        }),
      });

      try {
        expect(startMarkSource(view, "strong")).toBe(true);
        const session = markSourceKey.getState(view.state)!;
        view.dispatch(
          view.state.tr.setSelection(
            TextSelection.create(
              view.state.doc,
              anchorSide === "from" ? session.from : session.to,
              anchorSide === "from" ? session.to : session.from
            )
          )
        );

        expect(markSourceKey.getState(view.state)).not.toBeNull();
        expect(view.state.doc.textContent).toBe("**bold** after");
        expect(view.state.selection.empty).toBe(false);

        vi.spyOn(view, "posAtCoords").mockReturnValue({
          pos: clickSide === "from" ? session.from : session.to,
          inside: -1,
        });
        view.dom.querySelector("p")!.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            clientX: 10,
            clientY: 10,
          })
        );

        expect(markSourceKey.getState(view.state)).not.toBeNull();
        expect(view.state.selection.empty).toBe(false);
      } finally {
        view.destroy();
        host.remove();
      }
    }
  );

  it("preserves native vertical movement before closing source editing", () => {
    const strong = schema.marks.strong.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text("bold", [strong])),
      schema.node("paragraph", null, schema.text("target")),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 2),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      expect(startMarkSource(view, "strong")).toBe(true);
      const keyDown = new KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      });
      expect(
        view.someProp("handleKeyDown", (handler) =>
          handler(view, keyDown)
        )
      ).toBeFalsy();
      expect(keyDown.defaultPrevented).toBe(false);

      const secondBlockStart = view.state.doc.child(0).nodeSize;
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.create(
            view.state.doc,
            secondBlockStart + 3
          )
        )
      );
      expect(markSourceKey.getState(view.state)).not.toBeNull();

      view.someProp("handleDOMEvents", (handlers) => {
        handlers.keyup?.(
          view,
          new KeyboardEvent("keyup", {
            key: "ArrowDown",
            bubbles: true,
          })
        );
        return false;
      });

      expect(markSourceKey.getState(view.state)).toBeNull();
      expect(view.state.doc.textContent).toBe("boldtarget");
      expect(view.state.selection.$from.parent.textContent).toBe("target");
      expect(view.state.selection.$from.parentOffset).toBe(2);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("renders the delimiters as real editable document text", () => {
    const state = stateWithText("粗体", 1, 3);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state,
    });

    try {
      view.dispatch(view.state.tr.setSelection(
        TextSelection.create(view.state.doc, 1, 3)
      ));
      startMarkSource(view, "strong");
      expect(view.dom.querySelector("p")?.textContent).toBe("**粗体**");
      expect(view.dom.querySelector("strong")?.textContent).toBe("粗体");
      expect(
        view.dom.querySelectorAll(".mt-mark-source-marker")
      ).toHaveLength(0);
      view.dispatch(view.state.tr.delete(1, 3));
      expect(view.dom.querySelector("p")?.textContent).toBe("粗体**");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("renders edited content after clicking outside", () => {
    const state = stateWithText("粗体 正文", 1, 3);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state });

    try {
      expect(startMarkSource(view, "strong")).toBe(true);
      view.dispatch(view.state.tr.insertText("重点", 3, 5));
      expect(view.dom.querySelector("p")?.textContent).toBe(
        "**重点** 正文"
      );

      document.body.dispatchEvent(
        new MouseEvent("click", { bubbles: false })
      );

      expect(view.dom.querySelector("p")?.textContent).toBe("重点 正文");
      expect(view.dom.querySelector("strong")?.textContent).toBe("重点");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("keeps source mode when the pointer lands on the source end boundary", () => {
    const state = stateWithText("粗体", 1, 3);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state });

    try {
      expect(startMarkSource(view, "strong")).toBe(true);
      const session = markSourceKey.getState(view.state)!;
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.create(view.state.doc, session.from)
        )
      );
      vi.spyOn(view, "posAtCoords").mockReturnValue({
        pos: session.to,
        inside: -1,
      });
      view.dom.querySelector("p")!.dispatchEvent(
        new MouseEvent("click", {
          bubbles: false,
          clientX: 10,
          clientY: 10,
        })
      );

      expect(markSourceKey.getState(view.state)).not.toBeNull();
      expect(view.state.doc.textContent).toBe("**粗体**");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("keeps source mode when the pointer lands on the source start boundary", () => {
    const state = stateWithText("bold", 1, 5);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state });

    try {
      expect(startMarkSource(view, "strong")).toBe(true);
      const session = markSourceKey.getState(view.state)!;
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.create(view.state.doc, session.to)
        )
      );
      vi.spyOn(view, "posAtCoords").mockReturnValue({
        pos: session.from,
        inside: -1,
      });
      view.dom.querySelector("p")!.dispatchEvent(
        new MouseEvent("click", {
          bubbles: false,
          clientX: 10,
          clientY: 10,
        })
      );

      expect(markSourceKey.getState(view.state)).not.toBeNull();
      expect(view.state.doc.textContent).toBe("**bold**");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("closes source mode just outside the source end", () => {
    const state = stateWithText("bold", 1, 5);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state });

    try {
      expect(startMarkSource(view, "strong")).toBe(true);
      const session = markSourceKey.getState(view.state)!;
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.create(view.state.doc, session.from)
        )
      );
      vi.spyOn(view, "posAtCoords").mockReturnValue({
        pos: session.to + 1,
        inside: -1,
      });
      view.dom.querySelector("p")!.dispatchEvent(
        new MouseEvent("click", {
          bubbles: false,
          clientX: 10,
          clientY: 10,
        })
      );

      expect(markSourceKey.getState(view.state)).toBeNull();
      expect(view.dom.querySelector("p")?.textContent).toBe("bold");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("renders underline after repairing a deleted closing slash", () => {
    const underline = schema.marks.underline.create();
    const doc = schema.node("doc", null, [
      schema.node(
        "paragraph",
        null,
        schema.text("underline", [underline])
      ),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 3),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      expect(startMarkSource(view, "underline")).toBe(true);
      expect(view.dom.querySelector("p")?.textContent).toBe(
        "<u>underline</u>"
      );
      const source = view.state.doc.textContent ?? "";
      const slash = 1 + source.indexOf("</u>") + 1;
      view.dispatch(view.state.tr.delete(slash, slash + 1));
      expect(view.state.doc.textContent).toBe("<u>underline<u>");
      expect(markSourceKey.getState(view.state)).not.toBeNull();

      view.dispatch(view.state.tr.insertText("/", slash, slash));
      expect(view.state.doc.textContent).toBe("<u>underline</u>");
      expect(markSourceKey.getState(view.state)).not.toBeNull();
      document.body.dispatchEvent(
        new MouseEvent("click", { bubbles: false })
      );

      expect(view.state.doc.textContent).toBe("underline");
      expect(view.dom.querySelector("u")?.textContent).toBe("underline");
      expect(
        view.state.doc.firstChild?.firstChild?.marks[0].type.name
      ).toBe("underline");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("upgrades an expanded emphasis to strong when both stars are added", () => {
    const emphasis = schema.marks.emphasis.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text("x", [emphasis])),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 2),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      expect(startMarkSource(view, "emphasis")).toBe(true);
      expect(view.state.doc.textContent).toBe("*x*");
      view.dispatch(view.state.tr.insertText("*", 1, 1));
      const session = markSourceKey.getState(view.state)!;
      view.dispatch(
        view.state.tr.insertText("*", session.to, session.to)
      );
      expect(view.state.doc.textContent).toBe("**x**");

      document.body.dispatchEvent(
        new MouseEvent("click", { bubbles: false })
      );
      expect(view.state.doc.textContent).toBe("x");
      expect(
        view.state.doc.firstChild?.firstChild?.marks.map(
          (mark) => mark.type.name
        )
      ).toEqual(["strong"]);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("commits the current source when clicking syntax in another line", () => {
    const emphasis = schema.marks.emphasis.create();
    const strong = schema.marks.strong.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text("a", [emphasis])),
      schema.node("paragraph", null, schema.text("b", [strong])),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 2),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      expect(startMarkSource(view, "emphasis")).toBe(true);
      const session = markSourceKey.getState(view.state)!;
      vi.spyOn(view, "posAtCoords").mockReturnValue({
        pos: session.from,
        inside: -1,
      });
      const at = view.domAtPos(session.from + 1);
      const sourceNode =
        at.node.nodeType === Node.TEXT_NODE
          ? at.node.parentElement
          : (at.node as Element);
      expect(sourceNode?.closest("p")).toBe(
        view.dom.querySelector("p")
      );
      expect(
        sourceSessionBlockElement(view, session)
      ).toBe(view.dom.querySelector("p"));
      const otherLine = view.dom.querySelector("strong")!;
      otherLine.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true })
      );
      // Pointer selection is completed by ProseMirror before the session closes.
      expect(markSourceKey.getState(view.state)).not.toBeNull();
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.create(
            view.state.doc,
            view.state.doc.child(0).nodeSize + 1
          )
        )
      );
      expect(markSourceKey.getState(view.state)).toBeNull();
      otherLine.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true })
      );
      otherLine.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );

      expect(markSourceKey.getState(view.state)).toBeNull();
      expect(view.state.doc.firstChild?.textContent).toBe("a");
      expect(
        view.state.doc.firstChild?.firstChild?.marks[0].type.name
      ).toBe("emphasis");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("removes the format when both editable delimiters are deleted", () => {
    const state = stateWithText("粗体", 1, 3);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state });

    try {
      expect(startMarkSource(view, "strong")).toBe(true);
      expect(view.dom.querySelector("p")?.textContent).toBe("**粗体**");
      const tr = view.state.tr.delete(5, 7).delete(1, 3);
      tr.setSelection(TextSelection.create(tr.doc, 2));
      view.dispatch(tr);
      view.someProp("handleDOMEvents", (handlers) => {
        handlers.blur?.(view, new FocusEvent("blur"));
        return false;
      });

      expect(view.state.doc.textContent).toBe("粗体");
      expect(view.state.doc.firstChild?.firstChild?.marks).toEqual([]);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it.each([
    "strong",
    "emphasis",
    "strike_through",
    "inlineCode",
    "highlight",
    "underline",
    "superscript",
    "subscript",
  ])("keeps partial %s delimiters as literal text", (markName) => {
    const mark = schema.marks[markName].create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text("x", [mark])),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 2),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      expect(startMarkSource(view, markName)).toBe(true);
      const session = markSourceKey.getState(view.state)!;
      const opened = view.state.doc.textContent ?? "";
      view.dispatch(
        view.state.tr.delete(session.to - 1, session.to)
      );
      document.body.dispatchEvent(
        new MouseEvent("click", { bubbles: false })
      );

      expect(view.state.doc.textContent).toBe(opened.slice(0, -1));
      expect(view.state.doc.firstChild?.firstChild?.marks).toEqual([]);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("keeps a partial opening delimiter as literal text", () => {
    const state = stateWithText("粗体", 1, 3);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state });

    try {
      expect(startMarkSource(view, "strong")).toBe(true);
      view.dispatch(view.state.tr.delete(1, 2));
      document.body.dispatchEvent(
        new MouseEvent("click", { bubbles: false })
      );

      expect(view.state.doc.textContent).toBe("*粗体**");
      expect(view.state.doc.firstChild?.firstChild?.marks).toEqual([]);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("places editable delimiter text around the caret", () => {
    const state = stateWithText("", 1, 1);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state });

    try {
      expect(startMarkSource(view, "emphasis")).toBe(true);
      const paragraph = view.dom.querySelector("p")!;
      expect(paragraph.textContent).toBe("**");
      expect(markSourceKey.getState(view.state)).toMatchObject({
        markName: "emphasis",
        from: 1,
        to: 3,
        attrs: undefined,
      });
      expect(view.state.selection.from).toBe(2);
      view.dispatch(view.state.tr.insertText("测试", 2, 2));
      expect(view.dom.querySelector("p")?.textContent).toBe("*测试*");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("does not leak the source mark into text after the source range", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph"),
      schema.node(
        "paragraph",
        null,
        schema.text("正文")
      ),
    ]);
    const state = EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, 1),
      plugins: [createMarkSourcePlugin()],
    });
    const opened = state.applyTransaction(
      createMarkSourceTransaction(state, "strong")!
    ).state;
    expect(
      opened.storedMarks?.some((mark) => mark.type.name === "strong")
    ).toBe(true);
    expect(opened.doc.firstChild?.textContent).toBe("****");
    const typedInside = opened.applyTransaction(
      opened.tr.insertText("粗体", 3, 3)
    ).state;

    const moved = typedInside.applyTransaction(
      typedInside.tr.setSelection(
        TextSelection.create(
          typedInside.doc,
          typedInside.doc.content.size - 1
        )
      )
    ).state;
    expect(markSourceKey.getState(moved)).toBeNull();
    expect(moved.storedMarks ?? []).toEqual([]);
    expect(moved.doc.firstChild?.textContent).toBe("粗体");
    expect(
      moved.doc.firstChild?.firstChild?.marks[0].type.name
    ).toBe("strong");

    const typed = moved.applyTransaction(
      moved.tr.insertText(
        "普通",
        moved.doc.content.size - 1,
        moved.doc.content.size - 1
      )
    ).state;
    let plainTextMarks: readonly import("@milkdown/prose/model").Mark[] = [];
    typed.doc.descendants((node) => {
      if (node.isText && node.text?.includes("普通")) {
        plainTextMarks = node.marks;
      }
    });
    expect(
      plainTextMarks.some((mark) => mark.type.name === "strong")
    ).toBe(false);
  });

  it("clears stored marks when the editor blurs or the pointer clicks outside", () => {
    const state = stateWithText("", 1, 1);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, { state });

    try {
      expect(startMarkSource(view, "strong")).toBe(true);
      view.someProp("handleDOMEvents", (handlers) => {
        handlers.blur?.(view, new FocusEvent("blur"));
        return false;
      });
      expect(markSourceKey.getState(view.state)).toBeNull();
      expect(view.state.storedMarks ?? []).toEqual([]);

      expect(startMarkSource(view, "strong")).toBe(true);
      document.body.dispatchEvent(
        new MouseEvent("click", {
          bubbles: false,
          clientX: 20,
          clientY: 20,
        })
      );
      expect(markSourceKey.getState(view.state)).toBeNull();
      expect(view.state.storedMarks ?? []).toEqual([]);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("reopens a rendered mark on mousedown", () => {
    const strong = schema.marks.strong.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text("粗体", [strong])),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 3),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      const strongElement = view.dom.querySelector("strong");
      expect(strongElement).not.toBeNull();
      const event = dispatchMousedown(view, 2, strongElement!);
      expect(event.defaultPrevented).toBe(true);
      expect(markSourceKey.getState(view.state)).toMatchObject({
        markName: "strong",
        from: 1,
        to: 7,
        attrs: undefined,
      });
      expect(view.state.selection.empty).toBe(true);
      expect(view.state.selection.from).toBe(4);
      expect(view.dom.querySelector("p")?.textContent).toBe("**粗体**");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("expands a rendered link into Markdown source on mousedown", () => {
    const link = schema.marks.link.create({ href: "https://example.com" });
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text("链接", [link])),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 2),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      const anchor = view.dom.querySelector("a");
      expect(anchor).not.toBeNull();
      const event = dispatchMousedown(view, 2, anchor!);
      expect(event.defaultPrevented).toBe(true);
      expect(markSourceKey.getState(view.state)).toMatchObject({
        markName: "link",
        from: 1,
      });
      expect(view.dom.querySelector("p")?.textContent).toBe(
        "[链接](https://example.com)"
      );
      expect(view.dom.querySelector("a")?.textContent).toBe("链接");
      const activeLinkDown = dispatchMousedown(
        view,
        2,
        view.dom.querySelector("a")!
      );
      expect(activeLinkDown.defaultPrevented).toBe(true);

      const href = "https://example.com";
      const urlStart =
        (view.state.doc.textContent ?? "").indexOf(href) + 1;
      view.dispatch(
        view.state.tr.insertText(
          "https://openai.com",
          urlStart,
          urlStart + href.length
        )
      );
      expect(view.dom.querySelector("p")?.textContent).toBe(
        "[链接](https://openai.com)"
      );

      document.body.dispatchEvent(
        new MouseEvent("click", { bubbles: false })
      );
      const linkedText = view.state.doc.firstChild?.firstChild;
      expect(view.state.doc.textContent).toBe("链接");
      expect(linkedText?.marks[0].attrs.href).toBe(
        "https://openai.com"
      );
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("expands a reference link and renders it again after mouse exit", () => {
    const reference = schema.marks[LINK_REFERENCE_MARK_NAME].create({
      identifier: "site",
      label: "site",
      url: "https://example.com",
      title: null,
      referenceType: "full",
    });
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text("链接", [reference])),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 2),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      const anchor = view.dom.querySelector(
        "a[data-reference-label]"
      );
      expect(anchor).not.toBeNull();
      const event = dispatchMousedown(view, 2, anchor!);
      expect(event.defaultPrevented).toBe(true);
      expect(markSourceKey.getState(view.state)?.markName).toBe(
        LINK_REFERENCE_MARK_NAME
      );
      expect(view.dom.querySelector("p")?.textContent).toBe(
        "[链接][site]"
      );

      view.dispatch(view.state.tr.insertText("新", 2));
      document.body.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true })
      );

      expect(markSourceKey.getState(view.state)).toBeNull();
      expect(view.dom.querySelector("p")?.textContent).toBe("新链接");
      expect(
        view.state.doc.firstChild?.firstChild?.marks[0].type.name
      ).toBe(LINK_REFERENCE_MARK_NAME);
      expect(
        view.dom
          .querySelector("a[data-reference-label]")
          ?.getAttribute("href")
      ).toBe("https://example.com");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it.each([
    [
      "link",
      schema.marks.link.create({ href: "https://example.com" }),
      "[链接](https://example.com)",
    ],
    [
      LINK_REFERENCE_MARK_NAME,
      schema.marks[LINK_REFERENCE_MARK_NAME].create({
        identifier: "site",
        label: "site",
        url: "https://example.com",
        title: null,
        referenceType: "full",
      }),
      "[链接][site]",
    ],
  ])(
    "activates a %s when mousedown lands on the paragraph at its tail",
    (markName, mark, source) => {
      const doc = schema.node("doc", null, [
        schema.node("paragraph", null, schema.text("链接", [mark])),
      ]);
      const host = document.createElement("div");
      document.body.appendChild(host);
      const view = new EditorView(host, {
        state: EditorState.create({
          schema,
          doc,
          selection: TextSelection.create(doc, 2),
          plugins: [createMarkSourcePlugin()],
        }),
      });

      try {
        const event = dispatchMousedown(
          view,
          3,
          view.dom.querySelector("p")!
        );

        expect(event.defaultPrevented).toBe(true);
        expect(markSourceKey.getState(view.state)?.markName).toBe(
          markName
        );
        expect(view.dom.querySelector("p")?.textContent).toBe(source);
      } finally {
        view.destroy();
        host.remove();
      }
    }
  );

  it("expands a trailing mark on mousedown over paragraph whitespace", () => {
    const strong = schema.marks.strong.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("粗体", [strong]),
        schema.text("   "),
      ]),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, doc.content.size - 1),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      vi.spyOn(view, "posAtCoords").mockReturnValue({
        pos: doc.content.size - 1,
        inside: -1,
      });
      const mousedown = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 10,
        clientY: 10,
      });
      view.dom
        .querySelector("p")!
        .dispatchEvent(mousedown);

      expect(mousedown.defaultPrevented).toBe(true);
      expect(markSourceKey.getState(view.state)?.markName).toBe(
        "strong"
      );
      expect(view.dom.querySelector("p")?.textContent).toBe(
        "**粗体**   "
      );
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("does not expand from a release-time click over a selection", () => {
    const strong = schema.marks.strong.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("bold", [strong]),
        schema.text("after"),
      ]),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 1, 10),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      const handled = view.someProp("handleClick", (handler) =>
        handler(view, 10, {
          button: 0,
          target: view.dom.querySelector("p"),
        } as unknown as MouseEvent)
      );
      expect(handled).toBeFalsy();
      expect(markSourceKey.getState(view.state)).toBeNull();
      expect(view.state.selection.from).toBe(1);
      expect(view.state.selection.to).toBe(10);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("expands at the mark boundary on mousedown", () => {
    const strong = schema.marks.strong.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("bold", [strong]),
        schema.text("after"),
      ]),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 2),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      vi.spyOn(view, "posAtCoords").mockReturnValue({
        pos: 5,
        inside: -1,
      });
      const paragraph = view.dom.querySelector("p")!;
      const mousedown = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 10,
        clientY: 10,
      });
      paragraph.dispatchEvent(mousedown);

      expect(mousedown.defaultPrevented).toBe(true);
      expect(markSourceKey.getState(view.state)?.markName).toBe("strong");
      expect(paragraph.textContent).toBe("**bold**after");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("does not expand a mark when clicking text immediately after it", () => {
    const strong = schema.marks.strong.create();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("教学重点", [strong]),
        schema.text("："),
      ]),
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc,
        selection: TextSelection.create(doc, 2),
        plugins: [createMarkSourcePlugin()],
      }),
    });

    try {
      const paragraph = view.dom.querySelector("p")!;
      for (const pos of [6]) {
        const event = dispatchMousedown(view, pos, paragraph);
        expect(event.defaultPrevented).toBe(false);
        expect(markSourceKey.getState(view.state)).toBeNull();
        expect(paragraph.textContent).toBe("教学重点：");
      }
    } finally {
      view.destroy();
      host.remove();
    }
  });

});
