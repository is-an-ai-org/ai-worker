import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { aiProjects } from "../../drizzle/schema";
import type { AppType } from "../env";
import { AppError } from "../lib/errors";
import {
  FileValidationError,
  MAX_TOTAL_DRAFT_BYTES,
  assertDraftLimits,
  createImageProjectFile,
  decodeBase64Strict,
  validateDraftFiles,
} from "../lib/files";
import { requireSubdomainParam } from "../lib/params";
import { parseProjectFiles, requireOwnedProject } from "../lib/projects";
import { projectFilesSchema } from "../lib/schemas";
import { authMiddleware } from "../middleware/auth";
import type { ProjectFiles } from "../types";

const uploadJsonSchema = z
  .object({
    path: z.string().min(1),
    contentBase64: z.string().optional(),
    dataUrl: z.string().optional(),
    content: z.string().optional(),
  })
  .strict();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asAppError(err: unknown): never {
  if (err instanceof FileValidationError) {
    throw new AppError(400, err.code, err.message);
  }
  throw err;
}

function dataUrlToBase64(value: string): string {
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) {
    throw new FileValidationError("invalid_image", "Image must be a base64 data URL");
  }
  return match[2];
}

function extractJsonUpload(body: unknown): { path: string; bytes: Uint8Array } {
  if (!isRecord(body) || typeof body.path !== "string") {
    throw new AppError(400, "invalid_request", "An image file and path are required");
  }
  const parsed = uploadJsonSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError(400, "invalid_request", "Invalid upload payload");
  }

  let base64: string | undefined;
  if (parsed.data.contentBase64 !== undefined) {
    base64 = parsed.data.contentBase64;
  } else if (parsed.data.dataUrl !== undefined) {
    base64 = dataUrlToBase64(parsed.data.dataUrl);
  } else if (parsed.data.content !== undefined) {
    base64 = parsed.data.content.startsWith("data:")
      ? dataUrlToBase64(parsed.data.content)
      : parsed.data.content;
  }
  if (!base64) {
    throw new AppError(400, "invalid_request", "Image data is required");
  }
  // Reject obviously oversized payloads before allocating decoded bytes.
  if (base64.length > Math.ceil((MAX_TOTAL_DRAFT_BYTES * 4) / 3) + 8) {
    throw new AppError(400, "draft_too_large", "Draft exceeds the 10 MB total limit");
  }
  return { path: parsed.data.path, bytes: decodeBase64Strict(base64) };
}

async function extractMultipartUpload(request: Request): Promise<{ path: string; bytes: Uint8Array }> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new AppError(400, "invalid_request", "Invalid multipart upload");
  }
  const fileEntry: unknown = form.get("file");
  if (fileEntry === null || fileEntry === undefined || typeof fileEntry === "string") {
    throw new AppError(400, "invalid_request", "A file field is required");
  }
  const file = fileEntry as {
    name?: unknown;
    size?: unknown;
    arrayBuffer?: unknown;
  };
  if (typeof file.arrayBuffer !== "function") {
    throw new AppError(400, "invalid_request", "A file field is required");
  }
  const pathField = form.get("path");
  const fileName = typeof file.name === "string" ? file.name : "";
  const path =
    typeof pathField === "string" && pathField.length > 0 ? pathField : fileName;
  if (!path) {
    throw new AppError(400, "invalid_request", "A file path is required");
  }
  if (typeof file.size === "number" && file.size > MAX_TOTAL_DRAFT_BYTES) {
    throw new AppError(400, "draft_too_large", "Draft exceeds the 10 MB total limit");
  }
  const buffer = await (file.arrayBuffer as () => Promise<ArrayBuffer>)();
  const bytes = new Uint8Array(buffer);
  return { path, bytes };
}

export function registerFileRoutes(app: Hono<AppType>): void {
  /**
   * Saves manual editor changes (CodeMirror) for the whole draft map.
   * Validates the path allowlist, file count, per-file and total size caps.
   */
  app.put("/projects/:subdomain/files", authMiddleware, async (c) => {
    const user = c.get("user");
    const db = c.get("db");
    const subdomain = requireSubdomainParam(c.req.param("subdomain"));
    const project = await requireOwnedProject(db, subdomain, user.userId);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new AppError(400, "invalid_request", "Invalid request body");
    }
    const rawFiles = isRecord(body) && "files" in body ? body.files : body;
    const parsed = projectFilesSchema.safeParse(rawFiles);
    if (!parsed.success) {
      throw new AppError(400, "invalid_files", "Invalid files payload");
    }

    let normalized: ProjectFiles;
    try {
      normalized = validateDraftFiles(parsed.data);
    } catch (err) {
      asAppError(err);
    }

    const now = Date.now();
    await db
      .update(aiProjects)
      .set({ draftFilesJson: JSON.stringify(normalized), updatedAt: now })
      .where(eq(aiProjects.id, project.id));

    return c.json({ files: normalized, updatedAt: now });
  });

  /**
   * Safe image upload for .png/.jpg/.jpeg/.webp/.gif.
   * Accepts multipart/form-data (file + optional path, defaulting to file.name)
   * or JSON { path, contentBase64 | dataUrl | content }.
   */
  app.post("/projects/:subdomain/files/upload", authMiddleware, async (c) => {
    const user = c.get("user");
    const db = c.get("db");
    const subdomain = requireSubdomainParam(c.req.param("subdomain"));
    const project = await requireOwnedProject(db, subdomain, user.userId);

    const contentType = (c.req.header("content-type") ?? "").toLowerCase();
    let upload: { path: string; bytes: Uint8Array };
    if (contentType.includes("multipart/form-data")) {
      upload = await extractMultipartUpload(c.req.raw);
    } else {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        throw new AppError(400, "invalid_request", "Invalid upload payload");
      }
      try {
        upload = extractJsonUpload(body);
      } catch (err) {
        asAppError(err);
      }
    }

    let file;
    try {
      file = createImageProjectFile(upload.path, upload.bytes);
    } catch (err) {
      asAppError(err);
    }

    const files = parseProjectFiles(project.draftFilesJson);
    const candidate: ProjectFiles = { ...files, [upload.path]: file };
    try {
      assertDraftLimits(candidate);
    } catch (err) {
      asAppError(err);
    }

    const now = Date.now();
    await db
      .update(aiProjects)
      .set({ draftFilesJson: JSON.stringify(candidate), updatedAt: now })
      .where(eq(aiProjects.id, project.id));

    return c.json(
      {
        file: { path: upload.path, ...file },
        updatedAt: now,
      },
      201,
    );
  });
}
