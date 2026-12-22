/** Returns the primary engine followed by any additional unique contributors. */
export function webSearchSources(
  primary: string | undefined,
  engines?: ReadonlyArray<string>,
): string[] {
  const sources: string[] = [];
  const seen = new Set<string>();
  for (const raw of [primary, ...(engines ?? [])]) {
    const source = raw?.trim();
    if (!source || seen.has(source)) continue;
    seen.add(source);
    sources.push(source);
  }
  return sources;
}
