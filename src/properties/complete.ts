/**
 * A page object carries at most 25 entries of a relation and flags the rest
 * with `has_more`; fetch them, so output and write-back are complete.
 */

import { notionRequest } from "../http.js";

interface PartialProperty {
  id?: string;
  type?: string;
  has_more?: boolean;
  [key: string]: unknown;
}

export async function completeProperties(page: { id: string; properties: Record<string, unknown> }): Promise<void> {
  for (const value of Object.values(page.properties ?? {})) {
    const prop = value as PartialProperty;
    if (!prop || prop.has_more !== true || !prop.id || !prop.type) continue;
    const type = prop.type;
    const full = await notionRequest<{ results: Array<Record<string, unknown>> }>(
      "GET",
      // Ids come back percent-encoded already; encode exactly once.
      `/pages/${page.id}/properties/${encodeURIComponent(decodeURIComponent(prop.id))}`,
    );
    prop[type] = full.results.map((item) => item[type]);
    prop.has_more = false;
  }
}
