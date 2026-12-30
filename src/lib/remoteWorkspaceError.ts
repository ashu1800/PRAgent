// AppError crosses the IPC boundary as a string. Only this canonical error drops the connection.
export function isRemoteWorkspaceConnectionLost(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message === "Configuration error: Remote workspace disconnected. Reconnect explicitly; no local fallback";
}
