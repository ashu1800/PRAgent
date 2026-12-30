// 合法的批量参数中，edits 之前至多有一个 file_path。字符串中的括号和转义不表示块边界。
const batchHeader = /^\s*\{\s*(?:"file_path"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*)?"edits"\s*:\s*\[/;
const trailingPath = /^\s*,\s*"file_path"\s*:\s*("(?:[^"\\]|\\.)*")/;

export function createPartialEditBatch() {
  let offset = 0;
  let arrayEnd = 0;
  let depth = 0;
  let start = 0;
  let quoted = false;
  let escaped = false;
  let path: string | undefined;
  let edits: unknown[] = [];

  return (raw: string): Record<string, unknown> | undefined => {
    if (!offset) {
      const header = batchHeader.exec(raw);
      if (!header) return undefined;
      offset = header[0].length;
      if (header[1]) {
        try { path = JSON.parse(header[1]); } catch { return undefined; }
      }
    }
    const received: unknown[] = [];
    for (; !arrayEnd && offset < raw.length; offset++) {
      const char = raw[offset];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') {
        quoted = true;
      } else if (char === "{" || char === "[") {
        if (!depth) start = offset;
        depth++;
      } else if (char === "]" && !depth) {
        arrayEnd = offset + 1;
      } else if (char === "}" || char === "]") {
        depth--;
        if (!depth && char === "}") {
          try { received.push(JSON.parse(raw.slice(start, offset + 1))); }
          catch { /* 参数尚未通过工具校验，忽略无法解析的块。 */ }
        }
      }
    }
    if (received.length) edits = edits.concat(received);
    if (arrayEnd && path === undefined) {
      const match = trailingPath.exec(raw.slice(arrayEnd));
      if (match) {
        try { path = JSON.parse(match[1]); } catch { /* 继续等待完整工具参数。 */ }
      }
    }
    return path === undefined ? { edits } : { edits, file_path: path };
  };
}
