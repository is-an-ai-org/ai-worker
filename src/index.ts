import { Hono } from "hono";
import { asc, desc, eq } from "drizzle-orm";
import { aiMessages, aiProjects } from "../drizzle/schema";
import type { AppType } from "./env";
import { authMiddleware } from "./middleware/auth";
import { initMiddleware } from "./middleware/init";
import { originMiddleware } from "./middleware/origin";
import { getConfig } from "./lib/config";
import { AppError, errorBody, toErrorResponse } from "./lib/errors";
import { fetchOwnedSubdomains } from "./lib/ownership";
import {
  countProjectsByOwner,
  createStarterFiles,
  findProjectBySubdomain,
  parseProjectFiles,
  requireOwnedProject,
  toMessageDto,
  toProjectSummary,
} from "./lib/projects";
import { requireSubdomainParam } from "./lib/params";
import { getQuota } from "./lib/quota";
import { registerChatRoute } from "./routes/chat";
import { registerFileRoutes } from "./routes/files";
import { registerUndoRoute } from "./routes/undo";

const app = new Hono<AppType>();

// Every request passes the strict Origin gate first; then the D1 client is attached.
app.use("*", originMiddleware);
app.use("*", initMiddleware);

app.onError((err) => toErrorResponse(err));
app.notFound((c) => c.json(errorBody("not_found", "Not found"), 404));

// --- Health ----------------------------------------------------------------

app.get("/health", (c) => c.json({ ok: true }));

// --- Quota -----------------------------------------------------------------

app.get("/quota", authMiddleware, async (c) => {
  const user = c.get("user");
  const quota = await getQuota(c.get("db"), c.env, user.userId);
  return c.json(quota);
});

// --- Projects --------------------------------------------------------------

app.get("/projects", authMiddleware, async (c) => {
  const user = c.get("user");
  const config = getConfig(c.env);

  const rows = await c
    .get("db")
    .select()
    .from(aiProjects)
    .where(eq(aiProjects.ownerId, user.userId))
    .orderBy(desc(aiProjects.updatedAt))
    .limit(config.maxProjectsPerUser);

  return c.json({
    projects: rows.map(toProjectSummary),
    limit: config.maxProjectsPerUser,
  });
});

/**
 * Ensure a builder project exists for a subdomain the caller owns.
 * - Verifies ownership via the main API (`GET /v3/domain/my`), cached 60s in KV.
 * - Enforces MAX_PROJECTS_PER_USER.
 * - Initializes the starter index.html when creating.
 */
app.post("/projects/:subdomain", authMiddleware, async (c) => {
  const user = c.get("user");
  const db = c.get("db");
  const config = getConfig(c.env);
  const subdomain = requireSubdomainParam(c.req.param("subdomain"));

  const existing = await findProjectBySubdomain(db, subdomain);
  if (existing) {
    if (existing.ownerId !== user.userId) {
      throw new AppError(409, "project_exists", "Project already exists");
    }
    return c.json({
      project: toProjectSummary(existing),
      files: parseProjectFiles(existing.draftFilesJson),
      created: false,
    });
  }

  const owned = await fetchOwnedSubdomains(
    c.env,
    user.userId,
    c.get("authToken"),
    subdomain,
  );
  if (!owned.has(subdomain)) {
    throw new AppError(403, "subdomain_not_owned", "You do not own this subdomain");
  }

  const existingCount = await countProjectsByOwner(db, user.userId);
  if (existingCount >= config.maxProjectsPerUser) {
    throw new AppError(403, "project_limit_reached", "Project limit reached");
  }

  const now = Date.now();
  const files = createStarterFiles();
  const values = {
    id: crypto.randomUUID(),
    ownerId: user.userId,
    subdomain,
    draftFilesJson: JSON.stringify(files),
    createdAt: now,
    updatedAt: now,
  };

  try {
    await db.insert(aiProjects).values(values);
  } catch (err) {
    // Handle a race: another request created the same project concurrently.
    const raced = await findProjectBySubdomain(db, subdomain);
    if (raced) {
      if (raced.ownerId !== user.userId) {
        throw new AppError(409, "project_exists", "Project already exists");
      }
      return c.json({
        project: toProjectSummary(raced),
        files: parseProjectFiles(raced.draftFilesJson),
        created: false,
      });
    }
    throw err;
  }

  return c.json(
    {
      project: toProjectSummary(values),
      files,
      created: true,
    },
    201,
  );
});

/** Returns the project, its draft files, the linear chat, and current quota. */
app.get("/projects/:subdomain", authMiddleware, async (c) => {
  const user = c.get("user");
  const db = c.get("db");
  const subdomain = requireSubdomainParam(c.req.param("subdomain"));

  const project = await requireOwnedProject(db, subdomain, user.userId);

  const messageRows = await db
    .select()
    .from(aiMessages)
    .where(eq(aiMessages.projectId, project.id))
    .orderBy(asc(aiMessages.seq));

  const quota = await getQuota(db, c.env, user.userId);

  return c.json({
    project: toProjectSummary(project),
    files: parseProjectFiles(project.draftFilesJson),
    messages: messageRows.map(toMessageDto),
    quota,
  });
});

/** Deletes the project and its chat (ownership required). */
app.delete("/projects/:subdomain", authMiddleware, async (c) => {
  const user = c.get("user");
  const db = c.get("db");
  const subdomain = requireSubdomainParam(c.req.param("subdomain"));

  const project = await requireOwnedProject(db, subdomain, user.userId);

  await db.delete(aiMessages).where(eq(aiMessages.projectId, project.id));
  await db.delete(aiProjects).where(eq(aiProjects.id, project.id));

  return c.json({ ok: true });
});

// --- Phase 2: chat streaming, manual file edits/uploads, undo -------------

registerChatRoute(app);
registerFileRoutes(app);
registerUndoRoute(app);

export default app;
