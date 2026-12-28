import { z } from "zod";

/** Draft file shape persisted in `ai_projects.draft_files_json`. */
export const projectFileSchema = z.object({
  content: z.string(),
  size: z.number().int().nonnegative(),
  contentType: z.string().min(1),
  isBinary: z.boolean(),
});

export const projectFilesSchema = z.record(z.string().min(1), projectFileSchema);

/** Subdomain names accepted for builder projects (base, non-vendor names). */
export const subdomainParamSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(63)
  .refine((name) => {
    if (name.includes(" ") || name.startsWith("_") || name.startsWith(".") || name.endsWith(".")) {
      return false;
    }
    if (name.startsWith("-") || name.endsWith("-") || name.includes("..")) return false;
    const labels = name.split(".");
    return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
  }, "Invalid subdomain name");
