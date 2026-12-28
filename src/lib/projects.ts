import { count, eq } from "drizzle-orm";
import { aiProjects, type AiMessage, type AiProject } from "../../drizzle/schema";
import type { Database } from "../db";
import type { MessageDto, ProjectFiles, ProjectSummary } from "../types";
import { AppError } from "./errors";
import { projectFilesSchema } from "./schemas";

const STARTER_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>My AI Project</title>
    <style>
      :root { color-scheme: dark; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
        background: #0b1020;
        color: #e8ecf8;
      }
      main { max-width: 36rem; padding: 2rem; text-align: center; }
      h1 { margin: 0 0 0.75rem; font-size: 1.75rem; }
      p { margin: 0; color: #9aa6c4; line-height: 1.55; }
    </style>
  </head>
  <body>
    <main>
      <h1>Your project is ready</h1>
      <p>Describe what you want to build and the AI builder will create your site here.</p>
    </main>
  </body>
</html>
`;

export function toProjectSummary(project: AiProject): ProjectSummary {
  return {
    id: project.id,
    subdomain: project.subdomain,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}

export function parseProjectFiles(draftFilesJson: string): ProjectFiles {
  try {
    const parsed: unknown = JSON.parse(draftFilesJson);
    const result = projectFilesSchema.safeParse(parsed);
    return result.success ? result.data : {};
  } catch {
    return {};
  }
}

export function parseJsonOrNull(raw: string | null): unknown | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function toMessageDto(row: AiMessage): MessageDto {
  return {
    id: row.id,
    projectId: row.projectId,
    seq: row.seq,
    role: row.role,
    content: row.content,
    events: parseJsonOrNull(row.eventsJson),
    snapshot: parseJsonOrNull(row.snapshotJson),
    createdAt: row.createdAt,
  };
}

/** Initial draft files for a brand new project. */
export function createStarterFiles(): ProjectFiles {
  const size = new TextEncoder().encode(STARTER_HTML).byteLength;
  return {
    "index.html": {
      content: STARTER_HTML,
      size,
      contentType: "text/html; charset=utf-8",
      isBinary: false,
    },
  };
}

export async function findProjectBySubdomain(
  db: Database,
  subdomain: string,
): Promise<AiProject | undefined> {
  return db.select().from(aiProjects).where(eq(aiProjects.subdomain, subdomain)).get();
}

export async function countProjectsByOwner(db: Database, ownerId: string): Promise<number> {
  const row = await db
    .select({ value: count() })
    .from(aiProjects)
    .where(eq(aiProjects.ownerId, ownerId))
    .get();
  return row?.value ?? 0;
}

/** Loads a project, treating "missing" and "not yours" identically (404). */
export async function requireOwnedProject(
  db: Database,
  subdomain: string,
  ownerId: string,
): Promise<AiProject> {
  const project = await findProjectBySubdomain(db, subdomain);
  if (!project || project.ownerId !== ownerId) {
    throw new AppError(404, "project_not_found", "Project not found");
  }
  return project;
}
