export function isValidTaskArtifactUrl(value: string): boolean {
  const url = value.trim();
  if (!url || url.length > 2048 || /\p{Cc}/u.test(url) || url.includes("?") || url.includes("\\")) return false;
  if (!/^https:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return Boolean(parsed.hostname) && !parsed.username && !parsed.password && parsed.toString().length <= 2048;
  } catch {
    return false;
  }
}
