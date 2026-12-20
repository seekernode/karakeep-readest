/**
 * The sync filter: which unarchived bookmarks become books. A bookmark syncs
 * when it carries the override tag, or when it matches the query and its host
 * is not excluded. Matching is Karakeep's own search, so the query takes
 * Karakeep's syntax (`#tag`, `list:Name`, `or`, parentheses).
 */

import type { KarakeepBookmark } from "./article";

/** Ids the query matched; `all` for the `*` query, `unknown` when the search failed. */
export type Matches = { kind: "all" } | { kind: "ids"; ids: Set<string> } | { kind: "unknown" };

export interface FilterRule {
  matches: Matches;
  overrideTag: string;
  excludeDomains: readonly string[];
}

/** The search to send for `query`, or null when `*` means every bookmark. */
export function searchQuery(query: string): string | null {
  const q = query.trim();
  return q === "*" ? null : `(${q}) -is:archived`;
}

export function hostExcluded(url: string | null | undefined, domains: readonly string[]): boolean {
  if (!url || !domains.length) return false;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

export const hasTag = (b: KarakeepBookmark, name: string) =>
  (b.tags ?? []).some((t) => t.name === name);

/**
 * Whether an unarchived bookmark belongs on the shelf. With the matches
 * unknown, nothing changes: a book on the shelf stays and nothing new comes.
 */
export function inFilter(b: KarakeepBookmark, rule: FilterRule, onShelf: boolean): boolean {
  if (hasTag(b, rule.overrideTag)) return true;
  const m = rule.matches;
  if (m.kind === "unknown") return onShelf;
  const matched = m.kind === "all" || m.ids.has(b.id);
  return matched && !hostExcluded(b.content?.url, rule.excludeDomains);
}

/** A pass that would take more than half the shelf off is held until confirmed. */
export const holdsFilter = (removals: number, onShelf: number) =>
  removals > 0 && removals * 2 > onShelf;
