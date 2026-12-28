import { and, asc, eq, gte } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { aiMessages, aiProjects } from "../../drizzle/schema";
import type { AppType } from "../env";
import { AppError } from "../lib/errors";
import { FileValidationError, validateDraftFiles } from "../lib/files";
import { requireSubdomainParam } from "../lib/params";
import { requireOwnedProject, toMessageDto } from "../lib/projects";
import { projectFilesSchema } from "../lib/schemas";
import { authMiddleware } from "../middleware/auth";

const undoBodySchema = z.object({ messageId: z.string().min(1) }).strict();

export function registerUndoRoute(app: Hono<AppType>): void {
  /**
   * Restores the draft snapshot taken before the target user message and
   * deletes that message plus every message after it (seq >= target.seq).
   */
  app.post("/projects/:subdomain/undo", authMiddleware, async (c) => {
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
    const parsedBody = undoBodySchema.safeParse(body);
    if (!parsedBody.success) {
      throw new AppError(400, "invalid_request", "messageId is required");
    }

    const target = await db
      .select()
      .from(aiMessages)
      .where(
        and(
          eq(aiMessages.projectId, project.id),
          eq(aiMessages.id, parsedBody.data.messageId),
        ),
      )
      .get();

    if (!target) {
      throw new AppError(404, "message_not_found", "Message not found");
    }
    if (target.role !== "user") {
      throw new AppError(400, "invalid_undo_target", "Only user messages can be undone");
    }
    if (target.snapshotJson === null) {
      throw new AppError(409, "snapshot_unavailable", "Snapshot is not available for this message");
    }

    let files;
    try {
      const rawSnapshot: unknown = JSON.parse(target.snapshotJson);
      const parsedSnapshot = projectFilesSchema.safeParse(rawSnapshot);
      if (!parsedSnapshot.success) {
        throw new AppError(409, "snapshot_unavailable", "Snapshot is not available for this message");
      }
      files = validateDraftFiles(parsedSnapshot.data);
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof FileValidationError) {
        throw new AppError(409, "snapshot_unavailable", "Snapshot is not available for this message");
      }
      throw new AppError(409, "snapshot_unavailable", "Snapshot is not available for this message");
    }

    const now = Date.now();
    await db
      .update(aiProjects)
      .set({ draftFilesJson: JSON.stringify(files), updatedAt: now })
      .where(eq(aiProjects.id, project.id));

    await db
      .delete(aiMessages)
      .where(
        and(eq(aiMessages.projectId, project.id), gte(aiMessages.seq, target.seq)),
      );

    const remaining = await db
      .select()
      .from(aiMessages)
      .where(eq(aiMessages.projectId, project.id))
      .orderBy(asc(aiMessages.seq));

    return c.json({
      files,
      messages: remaining.map(toMessageDto),
    });
  });
}
