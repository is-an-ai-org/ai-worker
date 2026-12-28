import { z } from "zod";
import { generateDiff, type FileDiff } from "../lib/diff";
import {
  FileValidationError,
  assertDraftLimits,
  createTextProjectFile,
  validateFilePath,
  validateTextFilePath,
} from "../lib/files";
import { wrapFileContent } from "../lib/prompt";
import type { ProviderTool } from "../providers/types";
import type { ProjectFile, ProjectFiles } from "../types";

/** In-memory working state for one agent turn. Persisted at the end of the turn. */
export interface ToolContext {
  files: ProjectFiles;
  originalIndexHtml?: ProjectFile;
  createdIndexInFlow: boolean;
}

export interface ToolExecutionResult {
  ok: boolean;
  tool: string;
  title: string;
  /** String sent back to the model as the tool result. */
  result: string;
  error?: string;
  detail?: string;
  diff?: FileDiff;
}

export function createToolContext(files: ProjectFiles): ToolContext {
  const cloned: ProjectFiles = {};
  for (const [filePath, file] of Object.entries(files)) {
    cloned[filePath] = { ...file };
  }
  const originalIndex = cloned["index.html"];
  return {
    files: cloned,
    originalIndexHtml: originalIndex ? { ...originalIndex } : undefined,
    createdIndexInFlow: false,
  };
}

const listFilesSchema = z.object({}).strict();
const readFileSchema = z
  .object({
    path: z.string(),
    start_line: z.number().int().min(1).optional(),
    end_line: z.number().int().min(1).optional(),
  })
  .strict();
const createFileSchema = z.object({ path: z.string(), content: z.string() }).strict();
const editFileSchema = z
  .object({ path: z.string(), search: z.string(), replace: z.string() })
  .strict();
const deleteFileSchema = z.object({ path: z.string() }).strict();

/** OpenAI-compatible tool schemas advertised to the provider. */
export const AGENT_TOOLS: ProviderTool[] = [
  {
    name: "list_files",
    description: "List all files in the current draft project with size and binary flag.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description:
      "Read numbered lines from a text file in the draft project. Use before edit_file when exact text is unknown.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Project-relative file path, e.g. index.html" },
        start_line: { type: "integer", minimum: 1, description: "Optional 1-based first line" },
        end_line: { type: "integer", minimum: 1, description: "Optional 1-based last line" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "create_file",
    description:
      "Create a new static text file (or replace an existing/protected one) in the draft project. Do not use for binary images.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Project-relative file path with an allowed extension" },
        content: { type: "string", description: "Complete file content" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "edit_file",
    description:
      "Apply an exact partial search/replace patch to a text file. 'search' must match exactly once. Never rewrite a whole file for a small change.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Project-relative text file path" },
        search: {
          type: "string",
          description: "Exact existing text to find (unique match, include surrounding lines)",
        },
        replace: { type: "string", description: "Replacement text for the matched search text" },
      },
      required: ["path", "search", "replace"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_file",
    description:
      "Delete a file from the draft project. index.html is protected unless it was recreated in this same flow.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Project-relative file path" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
];

function failure(tool: string, title: string, error: string): ToolExecutionResult {
  return {
    ok: false,
    tool,
    title,
    result: JSON.stringify({ ok: false, error }),
    error,
    detail: error,
  };
}

function parseArgs<T>(
  schema: z.ZodType<T>,
  rawArgs: unknown,
): { ok: true; data: T } | { ok: false; error: string } {
  let candidate = rawArgs;
  if (typeof candidate === "string") {
    try {
      candidate = candidate.trim().length === 0 ? {} : JSON.parse(candidate);
    } catch {
      return { ok: false, error: "Tool arguments must be valid JSON." };
    }
  }
  const parsed = schema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const location = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return { ok: false, error: `Invalid tool arguments: ${location}${issue?.message ?? "invalid"}` };
  }
  return { ok: true, data: parsed.data };
}

function errorText(err: unknown): string {
  if (err instanceof FileValidationError) return err.message;
  if (err instanceof Error && err.message.length > 0) return err.message;
  return "Tool execution failed";
}

function listFiles(ctx: ToolContext): ToolExecutionResult {
  const list = Object.entries(ctx.files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([filePath, file]) => ({
      path: filePath,
      size: file.size,
      isBinary: file.isBinary,
    }));
  return {
    ok: true,
    tool: "list_files",
    title: "List files",
    result: JSON.stringify(list),
    detail: `${list.length} file${list.length === 1 ? "" : "s"}`,
  };
}

function getTextLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  return lines;
}

function readFile(ctx: ToolContext, args: z.infer<typeof readFileSchema>): ToolExecutionResult {
  const title = `Read ${args.path}`;
  const info = validateFilePath(args.path);
  const file = ctx.files[args.path];
  if (!file) {
    return failure(
      "read_file",
      title,
      `File not found: ${args.path}. Use list_files to see available files.`,
    );
  }
  if (info.kind === "binary" || file.isBinary) {
    return failure(
      "read_file",
      title,
      `Cannot read binary image file ${args.path} as text; it is a reference asset only.`,
    );
  }

  const lines = getTextLines(file.content);
  if (lines.length === 0) {
    return {
      ok: true,
      tool: "read_file",
      title,
      result: wrapFileContent(args.path, "(empty file)"),
      detail: `${args.path} is empty`,
    };
  }

  const start = args.start_line ?? 1;
  const requestedEnd = args.end_line ?? lines.length;
  if (start > lines.length) {
    return failure(
      "read_file",
      title,
      `start_line ${start} is beyond the end of ${args.path} (${lines.length} lines).`,
    );
  }
  if (requestedEnd < start) {
    return failure("read_file", title, "end_line must be greater than or equal to start_line.");
  }
  const end = Math.min(requestedEnd, lines.length);
  const numbered = lines
    .slice(start - 1, end)
    .map((text, index) => `${start + index}: ${text}`)
    .join("\n");

  return {
    ok: true,
    tool: "read_file",
    title,
    result: wrapFileContent(args.path, numbered),
    detail: `Read lines ${start}-${end} of ${lines.length} from ${args.path}`,
  };
}

function createFile(ctx: ToolContext, args: z.infer<typeof createFileSchema>): ToolExecutionResult {
  const existing = ctx.files[args.path];
  const title = existing ? `Update ${args.path}` : `Create ${args.path}`;
  if (existing?.isBinary) {
    return failure(
      "create_file",
      title,
      `Cannot overwrite binary image file ${args.path}. Use edit_file only for text files.`,
    );
  }

  const file = createTextProjectFile(args.path, args.content);
  const candidate: ProjectFiles = { ...ctx.files, [args.path]: file };
  assertDraftLimits(candidate);

  ctx.files[args.path] = file;
  if (args.path === "index.html") ctx.createdIndexInFlow = true;

  const diff = generateDiff(args.path, existing?.content ?? "", args.content);
  return {
    ok: true,
    tool: "create_file",
    title,
    result: JSON.stringify({
      ok: true,
      path: args.path,
      created: !existing,
      size: file.size,
      added: diff.added,
      removed: diff.removed,
    }),
    detail: `${existing ? "Updated" : "Created"} ${args.path} (+${diff.added} -${diff.removed})`,
    diff,
  };
}

function editFile(ctx: ToolContext, args: z.infer<typeof editFileSchema>): ToolExecutionResult {
  const title = `Edit ${args.path}`;
  validateTextFilePath(args.path);
  if (args.search.length === 0) {
    return failure(
      "edit_file",
      title,
      "search must not be empty. Copy the exact existing text you want to replace.",
    );
  }

  const existing = ctx.files[args.path];
  if (!existing) {
    return failure(
      "edit_file",
      title,
      `File not found: ${args.path}. Use list_files to see available files or create_file to add it.`,
    );
  }
  if (existing.isBinary) {
    return failure("edit_file", title, `Cannot edit binary image file ${args.path}.`);
  }

  const content = existing.content;
  let firstIndex = -1;
  let matches = 0;
  let fromIndex = 0;
  while (fromIndex <= content.length) {
    const found = content.indexOf(args.search, fromIndex);
    if (found === -1) break;
    if (firstIndex === -1) firstIndex = found;
    matches++;
    fromIndex = found + 1;
  }

  if (matches === 0) {
    return failure(
      "edit_file",
      title,
      `Search text was not found in ${args.path}. Call read_file and copy the exact existing text, then retry edit_file.`,
    );
  }
  if (matches > 1) {
    return failure(
      "edit_file",
      title,
      `Search text matched ${matches} times in ${args.path}; it must match exactly once to be safe. Include more surrounding lines to make the search unique.`,
    );
  }

  const newContent =
    content.slice(0, firstIndex) + args.replace + content.slice(firstIndex + args.search.length);
  const file = createTextProjectFile(args.path, newContent);
  const candidate: ProjectFiles = { ...ctx.files, [args.path]: file };
  assertDraftLimits(candidate);

  ctx.files[args.path] = file;
  const diff = generateDiff(args.path, content, newContent);
  return {
    ok: true,
    tool: "edit_file",
    title,
    result: JSON.stringify({
      ok: true,
      path: args.path,
      added: diff.added,
      removed: diff.removed,
      changed: content !== newContent,
    }),
    detail: `Edited ${args.path} (+${diff.added} -${diff.removed})`,
    diff,
  };
}

function deleteFile(ctx: ToolContext, args: z.infer<typeof deleteFileSchema>): ToolExecutionResult {
  const title = `Delete ${args.path}`;
  validateFilePath(args.path);
  const existing = ctx.files[args.path];
  if (!existing) {
    return failure(
      "delete_file",
      title,
      `File not found: ${args.path}. Use list_files to see available files.`,
    );
  }
  if (args.path === "index.html" && !ctx.createdIndexInFlow) {
    return failure(
      "delete_file",
      title,
      "index.html is protected and cannot be deleted unless it is recreated in the same flow. Use create_file to replace it or recreate it first.",
    );
  }

  delete ctx.files[args.path];
  const diff = existing.isBinary
    ? undefined
    : generateDiff(args.path, existing.content, "");
  return {
    ok: true,
    tool: "delete_file",
    title,
    result: JSON.stringify({
      ok: true,
      path: args.path,
      deleted: true,
      removed: diff?.removed ?? 0,
    }),
    detail: `Deleted ${args.path}`,
    diff,
  };
}

/** Executes one structured agent tool against the in-memory draft map only. */
export function executeTool(
  ctx: ToolContext,
  name: string,
  rawArgs: unknown,
): ToolExecutionResult {
  try {
    switch (name) {
      case "list_files": {
        const parsed = parseArgs(listFilesSchema, rawArgs);
        return parsed.ok ? listFiles(ctx) : failure(name, "List files", parsed.error);
      }
      case "read_file": {
        const parsed = parseArgs(readFileSchema, rawArgs);
        return parsed.ok ? readFile(ctx, parsed.data) : failure(name, "Read file", parsed.error);
      }
      case "create_file": {
        const parsed = parseArgs(createFileSchema, rawArgs);
        return parsed.ok
          ? createFile(ctx, parsed.data)
          : failure(name, "Create file", parsed.error);
      }
      case "edit_file": {
        const parsed = parseArgs(editFileSchema, rawArgs);
        return parsed.ok
          ? editFile(ctx, parsed.data)
          : failure(name, "Edit file", parsed.error);
      }
      case "delete_file": {
        const parsed = parseArgs(deleteFileSchema, rawArgs);
        return parsed.ok
          ? deleteFile(ctx, parsed.data)
          : failure(name, "Delete file", parsed.error);
      }
      default:
        return failure(name || "unknown", "Unknown tool", `Unknown tool: ${name}`);
    }
  } catch (err) {
    return failure(name, `Run ${name}`, errorText(err));
  }
}
