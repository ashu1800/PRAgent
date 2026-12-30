export function initialSourceCaretOffset(content: string, line: number): number {
  const lines = content.split("\n");
  if (line < 1 || line > lines.length) return 0;
  let offset = 0;
  for (let index = 0; index < line - 1; index += 1) offset += lines[index].length + 1;
  const text = lines[line - 1].replace(/\r$/, "");
  const indent = /^\s*/.exec(text)?.[0] ?? "";
  return indent.length === text.length ? offset : offset + indent.length;
}
