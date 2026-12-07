import { describe, expect, it } from "vitest";
import { mergeMarkdown } from "./md-merge";

describe("mergeMarkdown dollar escaping", () => {
  it("keeps untouched lines with $ when the serializer escaped them", () => {
    // 原文（磁盘上）的 $ 未转义；序列化器（remark-math 的 unsafe 规则）会把
    // 正文文本里的 $ 写成 \$。未编辑的行必须保留原文，不能被回写改写
    //（Typora 同样不会回写）。
    const raw = "6. [student@localhost ~]$ _：\n\n这一行的 $ 是提示字符";
    const serialized =
      "6. [student@localhost ~]\\$ _：\n\n这一行的 \\$ 是提示字符\n";
    expect(mergeMarkdown(raw, serialized)).toBe(raw);
  });

  it("still applies genuinely edited lines", () => {
    const raw = "第一段 $ 未改\n\n第二段 原文";
    const serialized = "第一段 \\$ 未改\n\n第二段 已修改";
    const merged = mergeMarkdown(raw, serialized);
    expect(merged).toContain("第一段 $ 未改");
    expect(merged).toContain("第二段 已修改");
  });

  it("keeps untouched table cells with $ when only escaping differs", () => {
    // 表格整体参与比对：正文 $ 被序列化成 \$ 时不能让整张表被判定为变化
    const raw = "| 命令 | 说明 |\n| --- | --- |\n| $ | 提示符 |";
    const serialized =
      "| 命令 | 说明 |\n| --- | --- |\n| \\$ | 提示符 |\n";
    expect(mergeMarkdown(raw, serialized)).toBe(raw);
  });

  it("restores the dollar on an edited line too (Typora parity)", () => {
    // 用户直接编辑了含 $ 的行：Typora 保存时同样不写 \$，这里还原
    const raw = "提示 $ 原样";
    const serialized = "提示 \\$ 新内容\n";
    const merged = mergeMarkdown(raw, serialized);
    expect(merged).toContain("提示 $ 新内容");
    expect(merged).not.toContain("\\$");
  });

  it("keeps the escape when restoring would form an inline math pair", () => {
    // 还原后变成 $x$ 单行配对 → 下次打开会被解析成公式，必须保留转义
    const raw = "$x$ 原文";
    const serialized = "\\$x\\$ 新内容\n";
    expect(mergeMarkdown(raw, serialized)).toContain("\\$x\\$ 新内容");
  });

  it("never restores dollars inside code fences or inline code", () => {
    // 代码里的 \$ 是字面内容（不是序列化转义），任何情况下原样保留
    const raw = "```\nx \\$ y\n```\n\n行内 `\\$` 代码\n\n第二段 原文";
    const serialized =
      "```\nx \\$ y\n```\n\n行内 `\\$` 代码\n\n第二段 已修改\n";
    const merged = mergeMarkdown(raw, serialized);
    expect(merged).toContain("x \\$ y");
    expect(merged).toContain("`\\$`");
    expect(merged).toContain("第二段 已修改");
  });
});
