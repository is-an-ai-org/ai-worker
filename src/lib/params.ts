import { AppError } from "./errors";
import { subdomainParamSchema } from "./schemas";

export function requireSubdomainParam(raw: string): string {
  const parsed = subdomainParamSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError(400, "invalid_subdomain", "Invalid subdomain name");
  }
  return parsed.data;
}
