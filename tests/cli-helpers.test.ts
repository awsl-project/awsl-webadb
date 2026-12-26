import { describe, expect, test } from "bun:test";
import {
  filterElements,
  resolveSessionTarget,
  type SessionSummary,
} from "../src/shared/automation";
import { formatTable, parseCliArgs } from "../src/cli/helpers";

describe("CLI argument parser", () => {
  test("parses long flags, --flag=value, short flags, booleans and passthrough", () => {
    const parsed = parseCliArgs([
      "apps",
      "-d",
      "3",
      "--user=999",
      "--format",
      "table",
      "--user-only",
      "--compact",
      "--",
      "--raw-arg",
      "extra",
    ]);
    expect(parsed.positional).toEqual(["apps", "--raw-arg", "extra"]);
    expect(parsed.options.get("device")).toBe("3");
    expect(parsed.options.get("user")).toBe("999");
    expect(parsed.options.get("format")).toBe("table");
    expect(parsed.flags.has("user-only")).toBe(true);
    expect(parsed.flags.has("compact")).toBe(true);
  });

  test("rejects missing option value", () => {
    expect(() => parseCliArgs(["open", "com.example", "--width"])).toThrow(
      "--width 缺少参数",
    );
  });
});

describe("CLI smart session resolver", () => {
  const sessions: SessionSummary[] = [
    {
      id: "11111111-2222-3333-4444-555555555555",
      packageName: "com.android.chrome",
      userId: 0,
      transportId: "1",
      focusedAt: 100,
    },
    {
      id: "aaaa1111-2222-3333-4444-555555555555",
      packageName: "com.tencent.mm",
      userId: 0,
      transportId: "1",
      focusedAt: 200,
    },
    {
      id: "aaaa2222-2222-3333-4444-555555555555",
      packageName: "com.tencent.mm",
      userId: 999,
      transportId: "1",
      focusedAt: 300,
    },
  ];

  test("resolves full UUID, unique prefix, unique package, and @last", () => {
    expect(
      resolveSessionTarget("11111111-2222-3333-4444-555555555555", sessions),
    ).toBe("11111111-2222-3333-4444-555555555555");
    expect(resolveSessionTarget("111111", sessions)).toBe(
      "11111111-2222-3333-4444-555555555555",
    );
    expect(resolveSessionTarget("com.android.chrome", sessions)).toBe(
      "11111111-2222-3333-4444-555555555555",
    );
    expect(resolveSessionTarget("@last", sessions)).toBe(
      "aaaa2222-2222-3333-4444-555555555555",
    );
  });

  test("throws helpful errors for ambiguous prefix or duplicate package", () => {
    expect(() => resolveSessionTarget("aaaa", sessions)).toThrow(
      /匹配到多个会话/,
    );
    expect(() => resolveSessionTarget("com.tencent.mm", sessions)).toThrow(
      /存在多个会话/,
    );
  });
});

describe("CLI element filter and table formatter", () => {
  test("filters by text, resourceId, description and clickable", () => {
    const nodes = [
      {
        nodeId: "n1",
        text: "确定按钮",
        resourceId: "com.app:id/ok",
        description: "确认提交",
        clickable: true,
      },
      {
        nodeId: "n2",
        text: "取消",
        resourceId: "com.app:id/cancel",
        description: "",
        clickable: false,
      },
    ];
    expect(filterElements(nodes, { text: "确定" })).toHaveLength(1);
    expect(filterElements(nodes, { clickableOnly: true })).toHaveLength(1);
    expect(filterElements(nodes, { resourceId: "cancel" })).toHaveLength(1);
  });

  test("formats aligned table", () => {
    const out = formatTable(
      ["ID", "NAME"],
      [
        ["1", "Alpha"],
        ["22", "Beta"],
      ],
    );
    expect(out.split("\n")).toEqual([
      "ID  NAME ",
      "--  -----",
      "1   Alpha",
      "22  Beta ",
    ]);
  });
});
