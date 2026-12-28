import { describe, expect, it } from "vitest";
import { generateDiff } from "../src/lib/diff";

describe("generateDiff", () => {
  it("returns only edited lines plus two context lines", () => {
    const oldContent = ["line1", "line2", "line3", "line4", "line5", "line6", "line7", "line8", "line9"].join("\n");
    const newContent = ["line1", "line2", "line3", "line4", "changed5", "line6", "line7", "line8", "line9"].join("\n");

    const diff = generateDiff("index.html", oldContent, newContent);

    expect(diff).toEqual({
      path: "index.html",
      added: 1,
      removed: 1,
      hunks: [
        {
          lines: [
            { type: "ctx", lineNo: 3, text: "line3" },
            { type: "ctx", lineNo: 4, text: "line4" },
            { type: "del", lineNo: 5, text: "line5" },
            { type: "add", lineNo: 5, text: "changed5" },
            { type: "ctx", lineNo: 6, text: "line6" },
            { type: "ctx", lineNo: 7, text: "line7" },
          ],
        },
      ],
    });
  });

  it("splits distant edits into separate hunks and omits untouched middle lines", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line${i + 1}`);
    const changed = [...lines];
    changed[2] = "changed3";
    changed[26] = "changed27";

    const diff = generateDiff("app.js", lines.join("\n"), changed.join("\n"));

    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(2);
    expect(diff.hunks).toHaveLength(2);
    expect(diff.hunks[0].lines.map((line) => line.text)).toEqual([
      "line1",
      "line2",
      "line3",
      "changed3",
      "line4",
      "line5",
    ]);
    expect(diff.hunks[1].lines.map((line) => line.text)).toEqual([
      "line25",
      "line26",
      "line27",
      "changed27",
      "line28",
      "line29",
    ]);
  });

  it("returns a full-add hunk for a newly created file", () => {
    const diff = generateDiff("new.txt", "", "alpha\nbeta\n");

    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(0);
    expect(diff.hunks).toEqual([
      {
        lines: [
          { type: "add", lineNo: 1, text: "alpha" },
          { type: "add", lineNo: 2, text: "beta" },
        ],
      },
    ]);
  });

  it("returns a full-delete hunk and an empty result for identical content", () => {
    const deleted = generateDiff("old.css", "a {}\nb {}", "");
    expect(deleted.removed).toBe(2);
    expect(deleted.hunks[0].lines).toEqual([
      { type: "del", lineNo: 1, text: "a {}" },
      { type: "del", lineNo: 2, text: "b {}" },
    ]);

    expect(generateDiff("same.css", "a {}\nb {}", "a {}\nb {}")).toEqual({
      path: "same.css",
      added: 0,
      removed: 0,
      hunks: [],
    });
  });
});
