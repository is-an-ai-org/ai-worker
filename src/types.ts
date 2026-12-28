/** A single draft file stored in `draft_files_json`. */
export interface ProjectFile {
  content: string;
  size: number;
  contentType: string;
  isBinary: boolean;
}

/** Map of file path -> file metadata/content. */
export type ProjectFiles = Record<string, ProjectFile>;

export interface ProjectSummary {
  id: string;
  subdomain: string;
  createdAt: number;
  updatedAt: number;
}

export interface MessageDto {
  id: string;
  projectId: string;
  seq: number;
  role: "user" | "assistant";
  content: string;
  events: unknown | null;
  snapshot: unknown | null;
  createdAt: number;
}
