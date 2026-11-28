/**
 * Rewrites every `id="x"`, `url(#x)` and `href="#x"` in an SVG fragment body so several copies
 * of the same icon can coexist in the document without their `<defs>` colliding.
 */
export function scopeSvgIds(body: string, prefix: string): string {
  const ids = new Set<string>();
  const idRe = /\bid="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(body)) !== null) {
    ids.add(m[1]);
  }
  if (ids.size === 0) return body;

  let out = body;
  for (const id of ids) {
    const scoped = `${prefix}${id}`;
    out = out
      .split(`id="${id}"`)
      .join(`id="${scoped}"`)
      .split(`url(#${id})`)
      .join(`url(#${scoped})`)
      .split(`href="#${id}"`)
      .join(`href="#${scoped}"`);
  }
  return out;
}
