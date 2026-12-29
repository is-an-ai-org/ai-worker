import { describe, expect, it } from "vitest";
import {
  FileValidationError,
  MAX_TEXT_FILE_BYTES,
  assertDraftLimits,
  createTextProjectFile,
  validateDraftFiles,
  validateFilePath,
} from "../src/lib/files";
import type { ProjectFiles } from "../src/types";

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(FileValidationError);
    return (err as FileValidationError).code;
  }
  throw new Error("expected validation to fail");
}

describe("validateFilePath", () => {
  it("accepts allowed text and image extensions, including nested paths", () => {
    for (const [path, kind] of [
      ["index.html", "text"],
      ["styles/main.css", "text"],
      ["src/app.js", "text"],
      ["src/app.mjs", "text"],
      ["data/config.json", "text"],
      ["assets/icon.svg", "text"],
      ["notes/readme.txt", "text"],
      ["docs/guide.md", "text"],
      ["assets/photo.png", "binary"],
      ["assets/photo.jpg", "binary"],
      ["assets/photo.jpeg", "binary"],
      ["assets/photo.webp", "binary"],
      ["assets/photo.gif", "binary"],
    ] as const) {
      const result = validateFilePath(path);
      expect(result.path).toBe(path);
      expect(result.kind).toBe(kind);
    }
  });

  it("rejects traversal, absolute paths, backslashes, dotfiles, and unknown extensions", () => {
    const cases: Array<[string, string]> = [
      ["../secret.html", "path_traversal"],
      ["assets/../../secret.html", "path_traversal"],
      ["/index.html", "absolute_path"],
      ["assets\\logo.png", "backslash"],
      [".env", "dotfile"],
      [".htaccess", "dotfile"],
      ["config/.env", "dotfile"],
      ["index.php", "unsupported_extension"],
      ["script.py", "unsupported_extension"],
      ["assets/logo.exe", "unsupported_extension"],
      ["README", "unsupported_extension"],
    ];
    for (const [path, expected] of cases) {
      expect(errorCode(() => validateFilePath(path))).toBe(expected);
    }
    expect(errorCode(() => validateFilePath(""))).toBe("invalid_path");
  });
});

describe("draft limits", () => {
  const makeFiles = (count: number, content: string): ProjectFiles => {
    const files: ProjectFiles = {};
    for (let i = 0; i < count; i++) {
      files[`file-${i}.txt`] = createTextProjectFile(`file-${i}.txt`, content);
    }
    return files;
  };

  it("enforces the 50 file limit", () => {
    const files = makeFiles(51, "x");
    expect(errorCode(() => validateDraftFiles(files))).toBe("too_many_files");
  });

  it("enforces the per-text-file limit", () => {
    const files: ProjectFiles = {
      "index.html": createTextProjectFile("index.html", "ok"),
      "big.txt": {
        content: "a".repeat(MAX_TEXT_FILE_BYTES + 1),
        size: MAX_TEXT_FILE_BYTES + 1,
        contentType: "text/plain; charset=utf-8",
        isBinary: false,
      },
    };
    expect(errorCode(() => validateDraftFiles(files))).toBe("file_too_large");
  });

  it("enforces the serialized draft byte limit including JSON escaping", () => {
    const escapedHeavyHtml = '<a href="a">a</a>\n'.repeat(100_000);
    const files: ProjectFiles = {
      "index.html": createTextProjectFile("index.html", escapedHeavyHtml),
    };
    expect(errorCode(() => validateDraftFiles(files))).toBe("draft_too_large");
  });

  it("enforces the 10 MB total draft limit", () => {
    const overLimit: ProjectFiles = {
      "index.html": createTextProjectFile("index.html", "ok"),
      "big.png": {
        content: "",
        size: 10 * 1024 * 1024,
        contentType: "image/png",
        isBinary: true,
      },
    };
    expect(errorCode(() => assertDraftLimits(overLimit))).toBe(
      "draft_too_large",
    );
  });
});
