export type PaletteCategory = "session" | "workspace" | "model" | "action";

export interface PaletteMatchItem {
  id: string;
  category: PaletteCategory;
  title: string;
  subtitle?: string;
  keywords?: string;
  priorityBoost?: number;
}

/** Selects default results per category so a busy category cannot starve other entry types. */
export function selectDefaultPaletteItems<T extends PaletteMatchItem>(
  items: readonly T[],
  categoryOrder: readonly PaletteCategory[],
  limits: Partial<Record<PaletteCategory, number>>
): T[] {
  const byCategory = new Map<PaletteCategory, T[]>();
  for (const category of categoryOrder) byCategory.set(category, []);
  for (const item of items) byCategory.get(item.category)?.push(item);

  return categoryOrder.flatMap((category) =>
    (byCategory.get(category) ?? [])
      .sort((a, b) => (b.priorityBoost ?? 0) - (a.priorityBoost ?? 0))
      .slice(0, Math.max(0, limits[category] ?? 0))
  );
}

/**
 * Scores and filters command palette entries by case-insensitive token matching,
 * prioritizing prefix matches and attention-needing sessions when query is empty or ties occur.
 */
export function filterAndRankPaletteItems<T extends PaletteMatchItem>(
  items: readonly T[],
  rawQuery: string,
  maxItems = 40
): T[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return [...items]
      .sort((a, b) => (b.priorityBoost ?? 0) - (a.priorityBoost ?? 0))
      .slice(0, maxItems);
  }

  const tokens = query.split(/\s+/).filter(Boolean);
  const scored: Array<{ item: T; score: number }> = [];

  for (const item of items) {
    const titleLower = item.title.toLowerCase();
    const subtitleLower = (item.subtitle ?? "").toLowerCase();
    const keywordsLower = (item.keywords ?? "").toLowerCase();
    const haystack = `${titleLower} ${subtitleLower} ${keywordsLower}`;

    let matchedAll = true;
    let score = item.priorityBoost ?? 0;

    for (const token of tokens) {
      if (!haystack.includes(token)) {
        matchedAll = false;
        break;
      }
      if (titleLower.startsWith(token)) {
        score += 120;
      } else if (titleLower.includes(token)) {
        score += 60;
      } else if (subtitleLower.includes(token)) {
        score += 25;
      } else {
        score += 10;
      }
    }

    if (matchedAll) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxItems).map((s) => s.item);
}
