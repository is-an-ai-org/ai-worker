import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

/**
 * AI builder projects.
 *
 * `draft_files_json` is a JSON object mapping file path ->
 * { content, size, contentType, isBinary }. Timestamps are epoch milliseconds.
 */
export const aiProjects = sqliteTable(
  "ai_projects",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    subdomain: text("subdomain").notNull().unique(),
    draftFilesJson: text("draft_files_json").notNull().default("{}"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("idx_ai_projects_owner_id").on(table.ownerId)],
);

/**
 * Strictly one linear chat per project. `seq` is the 1-based position of the
 * message within that chat. `events_json` holds persisted trace/diff events;
 * `snapshot_json` holds the project's `draft_files_json` from BEFORE the user
 * turn so Undo can restore it instantly.
 */
export const aiMessages = sqliteTable(
  "ai_messages",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => aiProjects.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    content: text("content").notNull(),
    eventsJson: text("events_json"),
    snapshotJson: text("snapshot_json"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_ai_messages_project_id").on(table.projectId),
    index("idx_ai_messages_project_seq").on(table.projectId, table.seq),
  ],
);

/** Per-user daily message counter, keyed by UTC date (YYYY-MM-DD). */
export const aiUsage = sqliteTable(
  "ai_usage",
  {
    ownerId: text("owner_id").notNull(),
    dateUtc: text("date_utc").notNull(),
    count: integer("count").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.ownerId, table.dateUtc] })],
);

/** Global daily message counter, keyed by UTC date (YYYY-MM-DD). */
export const aiGlobalUsage = sqliteTable("ai_global_usage", {
  dateUtc: text("date_utc").primaryKey(),
  count: integer("count").notNull().default(0),
});

export type AiProject = typeof aiProjects.$inferSelect;
export type NewAiProject = typeof aiProjects.$inferInsert;
export type AiMessage = typeof aiMessages.$inferSelect;
export type NewAiMessage = typeof aiMessages.$inferInsert;
export type AiUsage = typeof aiUsage.$inferSelect;
export type AiGlobalUsage = typeof aiGlobalUsage.$inferSelect;
