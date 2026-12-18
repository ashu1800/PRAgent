interface WorkbenchPathProps {
  path: string;
  status?: string;
  stacked?: boolean;
}

/** 目录先省略；列表里文件名在上，文本顺序仍然是完整路径。 */
export function WorkbenchPath({ path, status, stacked = false }: WorkbenchPathProps) {
  const trimmed = path.replace(/[\\/]+$/, "");
  const start = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1;
  return (
    <span title={path} className={`pragent-wb-path flex min-w-0 flex-1 ${stacked ? "flex-col-reverse" : "font-mono leading-[20px]"}`}>
      {start > 0 && (
        <span className="truncate font-mono text-[12px] font-normal text-tx-secondary">{path.slice(0, start)}</span>
      )}
      <span className={`flex max-w-full shrink-0 text-tx-primary ${stacked ? "text-[13px]" : "font-semibold"}`}>
        <span className="truncate">{path.slice(start)}</span>
        {status && <span className="shrink-0 whitespace-pre">{` (${status})`}</span>}
      </span>
    </span>
  );
}
