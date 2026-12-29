import type { ProjectFile, ProjectFiles } from "../types";

export const MAX_FILES_PER_PROJECT = 50;
export const MAX_TEXT_FILE_BYTES = 1800 * 1024;
export const MAX_TOTAL_DRAFT_BYTES = 10 * 1024 * 1024;
/**
 * Cap for the UTF-8 byte length of JSON.stringify(files) stored in D1.
 * Leaves ~100 KB of headroom under D1's 2,000,000-byte string/row limit
 * for the other columns in the row and JSON escaping overhead.
 */
export const MAX_SERIALIZED_DRAFT_BYTES = 1_900_000;

function assertSerializedDraftSize(files: ProjectFiles): void {
  const serializedBytes = utf8Size(JSON.stringify(files));
  if (serializedBytes > MAX_SERIALIZED_DRAFT_BYTES) {
    throw new FileValidationError(
      "draft_too_large",
      `Serialized draft is ${serializedBytes.toLocaleString()} bytes, exceeding the ${MAX_SERIALIZED_DRAFT_BYTES.toLocaleString()}-byte storage limit. Shorten or split large files and try again.`,
    );
  }
}

export type FileKind = "text" | "binary";

export type FileErrorCode =
  | "invalid_path"
  | "path_traversal"
  | "absolute_path"
  | "backslash"
  | "dotfile"
  | "unsupported_extension"
  | "invalid_content"
  | "binary_not_allowed"
  | "invalid_image"
  | "too_many_files"
  | "file_too_large"
  | "draft_too_large"
  | "protected_file";

export class FileValidationError extends Error {
  constructor(
    public readonly code: FileErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "FileValidationError";
  }
}

export type ImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface ValidatedFilePath {
  path: string;
  kind: FileKind;
  extension: string;
  contentType: string;
  imageMime?: ImageMime;
}

const TEXT_EXTENSIONS: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

const IMAGE_EXTENSIONS: Record<string, ImageMime> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MIME_EXTENSIONS: Record<ImageMime, string[]> = {
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/webp": [".webp"],
  "image/gif": [".gif"],
};

const MAX_PATH_LENGTH = 255;
const utf8Encoder = new TextEncoder();

function utf8Size(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/**
 * Validates a project-relative file path and resolves its allowlisted type.
 * Rejects traversal, leading "/", backslashes, dotfiles, and unknown extensions.
 */
export function validateFilePath(filePath: string): ValidatedFilePath {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.length > MAX_PATH_LENGTH) {
    throw new FileValidationError("invalid_path", "Invalid file path");
  }
  if (filePath !== filePath.trim() || /[\u0000-\u001f\u007f]/.test(filePath)) {
    throw new FileValidationError("invalid_path", "Invalid file path");
  }
  if (filePath.startsWith("/")) {
    throw new FileValidationError("absolute_path", "File paths must be relative (no leading /)");
  }
  if (filePath.includes("\\")) {
    throw new FileValidationError("backslash", "File paths must use forward slashes, not backslashes");
  }
  if (filePath.includes("..")) {
    throw new FileValidationError("path_traversal", "File paths may not contain ..");
  }

  const segments = filePath.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === ".") {
      throw new FileValidationError("invalid_path", "Invalid file path");
    }
    if (segment.startsWith(".")) {
      throw new FileValidationError("dotfile", "Dotfiles and hidden paths are not allowed");
    }
    if (segment.endsWith(".") || segment.endsWith(" ")) {
      throw new FileValidationError("invalid_path", "Invalid file path");
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._ -]*$/.test(segment)) {
      throw new FileValidationError("invalid_path", "File path contains unsupported characters");
    }
  }

  const filename = segments[segments.length - 1];
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex <= 0) {
    throw new FileValidationError("unsupported_extension", "File type is not allowed");
  }
  const extension = filename.slice(dotIndex).toLowerCase();

  const textType = TEXT_EXTENSIONS[extension];
  if (textType) {
    return { path: filePath, kind: "text", extension, contentType: textType };
  }
  const imageMime = IMAGE_EXTENSIONS[extension];
  if (imageMime) {
    return {
      path: filePath,
      kind: "binary",
      extension,
      contentType: imageMime,
      imageMime,
    };
  }
  throw new FileValidationError(
    "unsupported_extension",
    `File extension ${extension} is not allowed`,
  );
}

export function validateTextFilePath(filePath: string): ValidatedFilePath {
  const info = validateFilePath(filePath);
  if (info.kind !== "text") {
    throw new FileValidationError(
      "binary_not_allowed",
      "Binary image files cannot be created or edited by the AI tools",
    );
  }
  return info;
}

export function validateImageFilePath(filePath: string): ValidatedFilePath {
  const info = validateFilePath(filePath);
  if (info.kind !== "binary") {
    throw new FileValidationError(
      "invalid_image",
      "Only .png, .jpg, .jpeg, .webp, and .gif image files may be uploaded",
    );
  }
  return info;
}

export function createTextProjectFile(filePath: string, content: string): ProjectFile {
  const info = validateTextFilePath(filePath);
  if (typeof content !== "string") {
    throw new FileValidationError("invalid_content", "File content must be text");
  }
  const size = utf8Size(content);
  if (size > MAX_TEXT_FILE_BYTES) {
    throw new FileValidationError(
      "file_too_large",
      `Text files may not exceed ${MAX_TEXT_FILE_BYTES} bytes`,
    );
  }
  return { content, size, contentType: info.contentType, isBinary: false };
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function decodeBase64Strict(base64: string): Uint8Array {
  if (
    typeof base64 !== "string" ||
    base64.length === 0 ||
    base64.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)
  ) {
    throw new FileValidationError("invalid_image", "Invalid base64 image data");
  }
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new FileValidationError("invalid_image", "Invalid base64 image data");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function startsWithBytes(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((value, index) => bytes[offset + index] === value);
}

/** Detects the image MIME from magic bytes only (never from a client-supplied type). */
export function detectImageMime(bytes: Uint8Array): ImageMime | null {
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  if (
    startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return "image/gif";
  }
  if (
    startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWithBytes(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return "image/webp";
  }
  return null;
}

/** Creates an image file from raw bytes, verifying magic bytes and extension match. */
export function createImageProjectFile(filePath: string, bytes: Uint8Array): ProjectFile {
  const info = validateImageFilePath(filePath);
  if (bytes.length === 0) {
    throw new FileValidationError("invalid_image", "Image file is empty");
  }
  if (bytes.length > MAX_TOTAL_DRAFT_BYTES) {
    throw new FileValidationError("draft_too_large", "Draft exceeds the 10 MB total limit");
  }
  const detected = detectImageMime(bytes);
  if (!detected) {
    throw new FileValidationError(
      "invalid_image",
      "Unsupported or invalid image data (expected PNG, JPEG, WEBP, or GIF)",
    );
  }
  if (detected !== info.imageMime) {
    throw new FileValidationError(
      "invalid_image",
      "Image data does not match the file extension",
    );
  }
  const base64 = encodeBase64(bytes);
  return {
    content: `data:${detected};base64,${base64}`,
    size: bytes.length,
    contentType: detected,
    isBinary: true,
  };
}

function normalizeBinaryFile(info: ValidatedFilePath, file: ProjectFile): ProjectFile {
  if (!file.isBinary) {
    throw new FileValidationError("invalid_image", "Image files must be marked as binary");
  }
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(
    file.content,
  );
  if (!match) {
    throw new FileValidationError(
      "invalid_image",
      "Image files must be stored as base64 data URLs",
    );
  }
  const declaredMime = match[1] as ImageMime;
  const bytes = decodeBase64Strict(match[2]);
  const detected = detectImageMime(bytes);
  if (!detected || detected !== declaredMime || declaredMime !== info.imageMime) {
    throw new FileValidationError("invalid_image", "Image data or type is invalid");
  }
  return {
    content: file.content,
    size: bytes.length,
    contentType: detected,
    isBinary: true,
  };
}

/**
 * Validates and normalizes a complete draft map:
 * - allowlisted paths/extensions only
 * - at most 50 files
 * - at most 1.8 MB per text file
 * - at most 10 MB total
 */
export function validateDraftFiles(files: ProjectFiles): ProjectFiles {
  const entries = Object.entries(files);
  if (entries.length > MAX_FILES_PER_PROJECT) {
    throw new FileValidationError(
      "too_many_files",
      `Projects may contain at most ${MAX_FILES_PER_PROJECT} files`,
    );
  }

  const normalized: ProjectFiles = {};
  let total = 0;
  for (const [filePath, file] of entries) {
    const info = validateFilePath(filePath);
    let next: ProjectFile;
    if (info.kind === "text") {
      if (file.isBinary) {
        throw new FileValidationError("invalid_content", "Text files must not be marked binary");
      }
      if (typeof file.content !== "string") {
        throw new FileValidationError("invalid_content", "File content must be text");
      }
      const size = utf8Size(file.content);
      if (size > MAX_TEXT_FILE_BYTES) {
        throw new FileValidationError(
          "file_too_large",
          `Text files may not exceed ${MAX_TEXT_FILE_BYTES} bytes`,
        );
      }
      next = { content: file.content, size, contentType: info.contentType, isBinary: false };
    } else {
      next = normalizeBinaryFile(info, file);
    }
    total += next.size;
    normalized[filePath] = next;
  }

  if (total > MAX_TOTAL_DRAFT_BYTES) {
    throw new FileValidationError("draft_too_large", "Draft exceeds the 10 MB total limit");
  }
  assertSerializedDraftSize(normalized);
  return normalized;
}

/**
 * Lightweight limit check for an in-memory draft that has already been
 * validated per file (used after tool mutations).
 */
export function assertDraftLimits(files: ProjectFiles): void {
  const entries = Object.entries(files);
  if (entries.length > MAX_FILES_PER_PROJECT) {
    throw new FileValidationError(
      "too_many_files",
      `Projects may contain at most ${MAX_FILES_PER_PROJECT} files`,
    );
  }
  let total = 0;
  for (const [filePath, file] of entries) {
    const info = validateFilePath(filePath);
    if (info.kind === "text") {
      if (file.isBinary || typeof file.content !== "string") {
        throw new FileValidationError("invalid_content", "Invalid text file");
      }
      const size = utf8Size(file.content);
      if (size > MAX_TEXT_FILE_BYTES) {
        throw new FileValidationError(
          "file_too_large",
          `Text files may not exceed ${MAX_TEXT_FILE_BYTES} bytes`,
        );
      }
      total += size;
    } else {
      if (!file.isBinary || !Number.isFinite(file.size) || file.size < 0) {
        throw new FileValidationError("invalid_image", "Invalid image file");
      }
      total += file.size;
    }
  }
  if (total > MAX_TOTAL_DRAFT_BYTES) {
    throw new FileValidationError("draft_too_large", "Draft exceeds the 10 MB total limit");
  }
  assertSerializedDraftSize(files);
}

export function isImageExtensionAllowed(extension: string): boolean {
  return extension.toLowerCase() in IMAGE_EXTENSIONS;
}

export function extensionForImageMime(mime: ImageMime): string {
  return MIME_EXTENSIONS[mime][0];
}
