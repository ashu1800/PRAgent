// xterm 的 select(column, row, length) 使用终端单元格坐标；中文、全角符号和 emoji 占 2 列，
// 因此不能把 JS 字符串下标直接当作列号传给 xterm。

function charDisplayWidth(codePoint: number): number {
  const wide =
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x1f000 && codePoint <= 0x1faff) ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3041 && codePoint <= 0x33ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xa000 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x20000 && codePoint <= 0x2fa1f) ||
    (codePoint >= 0x30000 && codePoint <= 0x323af);
  return wide ? 2 : 1;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += charDisplayWidth(ch.codePointAt(0) ?? 0);
  return width;
}

/** 按显示列宽查找行内所有（不区分大小写）匹配项，返回可直接传给 term.select 的列号与长度。 */
export function findTerminalMatchesInLine(
  text: string,
  query: string
): Array<{ col: number; length: number }> {
  const lowerQuery = query.toLowerCase();
  if (!text || !lowerQuery) return [];
  let lowerText = "";
  // 某些字符转小写后长度会变化，逐字符记录每个小写 UTF-16 下标对应的显示列。
  const colAtLowerIndex: number[] = [];
  let col = 0;
  for (const ch of text) {
    const lowerCh = ch.toLowerCase();
    for (let k = 0; k < lowerCh.length; k += 1) colAtLowerIndex.push(col);
    lowerText += lowerCh;
    col += charDisplayWidth(ch.codePointAt(0) ?? 0);
  }
  colAtLowerIndex.push(col);

  const matchLength = displayWidth(query);
  const hits: Array<{ col: number; length: number }> = [];
  let pos = 0;
  while (true) {
    const idx = lowerText.indexOf(lowerQuery, pos);
    if (idx === -1) break;
    hits.push({ col: colAtLowerIndex[idx], length: matchLength });
    pos = idx + lowerQuery.length;
  }
  return hits;
}
