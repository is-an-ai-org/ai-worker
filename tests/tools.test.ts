import { describe, expect, it } from "vitest";
import { createTextProjectFile } from "../src/lib/files";
import { createToolContext, executeTool } from "../src/tools";
import type { ProjectFiles } from "../src/types";

function makeContext(): ReturnType<typeof createToolContext> {
  const files: ProjectFiles = {
    "index.html": createTextProjectFile(
      "index.html",
      ["<main>", "  <h1>Old title</h1>", "  <p>Keep me</p>", "  <p>Keep me</p>", "</main>"].join("\n"),
    ),
    "assets/logo.png": {
      content: "data:image/png;base64,iVBORw0KGgo=",
      size: 8,
      contentType: "image/png",
      isBinary: true,
    },
  };
  return createToolContext(files);
}

describe("edit_file partial patches", () => {
  it("applies an exact unique replacement and returns only a partial diff", () => {
    const ctx = makeContext();
    const result = executeTool(ctx, "edit_file", {
      path: "index.html",
      search: "  <h1>Old title</h1>",
      replace: "  <h1>New title</h1>",
    });

    expect(result.ok).toBe(true);
    expect(ctx.files["index.html"].content).toContain("<h1>New title</h1>");
    expect(result.diff?.path).toBe("index.html");
    expect(result.diff?.added).toBe(1);
    expect(result.diff?.removed).toBe(1);
    expect(result.diff?.hunks).toHaveLength(1);
    expect(result.diff?.hunks[0].lines).toEqual([
      { type: "ctx", lineNo: 1, text: "<main>" },
      { type: "del", lineNo: 2, text: "  <h1>Old title</h1>" },
      { type: "add", lineNo: 2, text: "  <h1>New title</h1>" },
      { type: "ctx", lineNo: 3, text: "  <p>Keep me</p>" },
      { type: "ctx", lineNo: 4, text: "  <p>Keep me</p>" },
    ]);
  });

  it("returns a helpful error and does not modify the file when search text is missing", () => {
    const ctx = makeContext();
    const before = ctx.files["index.html"].content;
    const result = executeTool(ctx, "edit_file", {
      path: "index.html",
      search: "<h1>Does not exist</h1>",
      replace: "<h1>New</h1>",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not found/i);
    expect(result.error).toMatch(/read_file/i);
    expect(ctx.files["index.html"].content).toBe(before);
  });

  it("rejects an ambiguous search match and reports the occurrence count", () => {
    const ctx = makeContext();
    const before = ctx.files["index.html"].content;
    const result = executeTool(ctx, "edit_file", {
      path: "index.html",
      search: "  <p>Keep me</p>",
      replace: "  <p>Changed</p>",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/2 times/i);
    expect(result.error).toMatch(/unique/i);
    expect(ctx.files["index.html"].content).toBe(before);
  });

  it("refuses to edit binary image files", () => {
    const ctx = makeContext();
    const result = executeTool(ctx, "edit_file", {
      path: "assets/logo.png",
      search: "x",
      replace: "y",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/binary/i);
  });
});

describe("other agent tools", () => {
  it("lists, reads numbered lines, creates with a full-add diff, and protects index.html", () => {
    const ctx = makeContext();

    const listed = executeTool(ctx, "list_files", {});
    expect(listed.ok).toBe(true);
    expect(JSON.parse(listed.result)).toEqual([
      { path: "assets/logo.png", size: 8, isBinary: true },
      { path: "index.html", size: ctx.files["index.html"].size, isBinary: false },
    ]);

    const read = executeTool(ctx, "read_file", { path: "index.html", start_line: 2, end_line: 3 });
    expect(read.ok).toBe(true);
    expect(read.result).toContain("<file_content");
    expect(read.result).toContain("2:   <h1>Old title</h1>");
    expect(read.result).not.toContain("4: ");

    const created = executeTool(ctx, "create_file", { path: "about.html", content: "<h1>About</h1>\n<p>Hi</p>" });
    expect(created.ok).toBe(true);
    expect(created.diff?.added).toBe(2);
    expect(created.diff?.removed).toBe(0);

    const blockedDelete = executeTool(ctx, "delete_file", { path: "index.html" });
    expect(blockedDelete.ok).toBe(false);
    expect(blockedDelete.error).toMatch(/protected/i);
    expect(ctx.files["index.html"]).toBeDefined();

    const recreated = executeTool(ctx, "create_file", { path: "index.html", content: "<h1>Recreated</h1>" });
    expect(recreated.ok).toBe(true);
    const allowedDelete = executeTool(ctx, "delete_file", { path: "index.html" });
    expect(allowedDelete.ok).toBe(true);
    expect(ctx.files["index.html"]).toBeUndefined();
  });
});
