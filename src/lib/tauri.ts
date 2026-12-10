import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  AgentStreamEvent,
  ApiProtocol,
  BashJobReceipt,
  BashJobRecovered,
  BashJobSnapshot,
  BashJobSummary,
  CliStartupOptions,
  ConfigBundle,
  DisplayEntry,
  DoctorReport,
  DesktopNotificationPayload,
  ExternalAgentSkillsGroup,
  FilePreviewPayload,
  FileRewindPreview,
  FileTreeNode,
  GitCommitOutcome,
  GitWorkspaceDiff,
  GoalState,
  ImageAttachment,
  ImportSkillsParams,
  ImportSkillsResult,
  InstructionsOverview,
  JobWakeAck,
  MandateScope,
  McpResourcePage,
  McpResourceRead,
  McpServerConfig,
  McpState,
  McpToolExposure,
  ModelDefinition,
  ModelProbeReport,
  ModelsConfig,
  NavigationRequest,
  NavigationResult,
  PiSettings,
  ProjectMcpStatus,
  ProjectTrustStatus,
  ProviderTestReport,
  PullRequestLookup,
  QueuedInput,
  RemoteGitStatus,
  RemoteWorkspaceConnection,
  ResourcesBundle,
  RuleMode,
  RunReport,
  SaveSkillParams,
  ScheduleActivityView,
  ScheduleSnapshot,
  ScheduleTaskView,
  SessionLoadedState,
  SessionImportResult,
  SessionImportScan,
  SessionImportSource,
  SessionImportTarget,
  SessionSearchFilters,
  SessionSearchResult,
  SessionSummary,
  SessionTreeNode,
  ShellOption,
  SkillDocument,
  SkillInfo,
  SkillsOverview,
  SshWorkspaceTarget,
  SubagentTreeSnapshot,
  TaskArtifactEdit,
  TaskArtifactLink,
  TaskArtifacts,
  TaskEvidence,
  TaskEvidenceTarget,
  TeamView,
  TerminalEvent,
  ThinkingLevel,
  TimelineActionResult,
  TimelineAnnotationTarget,
  TimelineControlAction,
  TimelineControlDelivery,
  TimelinePriority,
  TimelineView,
  TrayUiState,
  UiPreferences,
  UpdateCheckResult,
  UpdateDownloadEvent,
  UpdateDownloadResult,
  UpdateInstallResult,
  UsageStatsReport,
  UserQuestionReply,
  WebSearchEngine,
  WebSearchTestReport,
  WorkspaceAgentEvent,
  WorkspaceAgentStatus,
  WslWorkspaceTarget,
} from "@/types/ipc";

/**
 * `invoke` with a streaming callback: wraps the Tauri `Channel` boilerplate shared by every
 * event-emitting command (agent stream, terminal PTY, update download).
 */
function invokeWithChannel<T, R>(
  cmd: string,
  args: Record<string, unknown>,
  channelKey: string,
  onMessage: (ev: T) => void
): Promise<R> {
  const channel = new Channel<T>();
  channel.onmessage = onMessage;
  return invoke<R>(cmd, { ...args, [channelKey]: channel });
}

export const api = {
  composerClipboardPaths(): Promise<string[]> {
    return invoke<string[]>("composer_clipboard_paths");
  },
  copyImageToClipboard(payload: { data?: string; url?: string }): Promise<void> {
    return invoke<void>("copy_image_to_clipboard", payload);
  },
  // Agent
  agentPrompt(
    sessionId: string,
    text: string,
    images: ImageAttachment[],
    mode: "normal" | "steer" | "followUp",
    onEvent: (ev: AgentStreamEvent) => void,
    expandResources = false,
  ): Promise<{ runId: string; queued: boolean }> {
    return invokeWithChannel<AgentStreamEvent, { runId: string; queued: boolean }>(
      "agent_prompt",
      { sessionId, text, images, mode, expandResources },
      "onEvent",
      onEvent
    );
  },

  agentAbort(sessionId: string): Promise<void> {
    return invoke("agent_abort", { sessionId });
  },

  /**
   * Re-runs the run that failed right after `entryId`, reusing the persisted user
   * message instead of appending a duplicate prompt to the transcript.
   */
  agentRetry(
    sessionId: string,
    entryId: string,
    onEvent: (ev: AgentStreamEvent) => void
  ): Promise<{ runId: string; queued: boolean }> {
    return invokeWithChannel<AgentStreamEvent, { runId: string; queued: boolean }>(
      "agent_retry",
      { sessionId, entryId },
      "onEvent",
      onEvent
    );
  },

  agentSendRecovered(sessionId: string, itemId: string, onEvent: (event: AgentStreamEvent) => void): Promise<{ runId: string; queued: boolean }> {
    return invokeWithChannel("agent_send_recovered", { sessionId, itemId }, "onEvent", onEvent);
  },

  agentRemoveQueued(
    sessionId: string,
    queueType: "steer" | "followUp",
    itemId: string
  ): Promise<QueuedInput | null> {
    return invoke("agent_remove_queued", { sessionId, queueType, itemId });
  },

  agentUpdateQueued(
    sessionId: string,
    queueType: "steer" | "followUp",
    itemId: string,
    text: string
  ): Promise<QueuedInput | null> {
    return invoke("agent_update_queued", { sessionId, queueType, itemId, text });
  },

  agentSetModel(sessionId: string, provider: string, modelId: string): Promise<ThinkingLevel> {
    return invoke("agent_set_model", { sessionId, provider, modelId });
  },

  agentSetThinking(sessionId: string, level: ThinkingLevel): Promise<void> {
    return invoke("agent_set_thinking", { sessionId, level });
  },

  agentSetPlanMode(sessionId: string, enabled: boolean): Promise<boolean> {
    return invoke("agent_set_plan_mode", { sessionId, enabled });
  },

  agentResolvePlanReview(
    sessionId: string,
    reviewId: string,
    approved: boolean,
    feedback?: string
  ): Promise<void> {
    return invoke("agent_resolve_plan_review", {
      sessionId,
      reviewId,
      approved,
      feedback,
    });
  },

  agentResolveToolApproval(
    sessionId: string,
    approvalId: string,
    approved: boolean,
    allowForSession = false,
    feedback?: string
  ): Promise<void> {
    return invoke("agent_resolve_tool_approval", {
      sessionId,
      approvalId,
      approved,
      allowForSession,
      feedback,
    });
  },

  agentResolveUserQuestion(
    sessionId: string,
    runId: string,
    requestId: string,
    reply: UserQuestionReply
  ): Promise<void> {
    return invoke("agent_resolve_user_question", { sessionId, runId, requestId, reply });
  },

  jobsList(sessionId: string): Promise<BashJobSummary[]> {
    return invoke("jobs_list", { sessionId });
  },

  jobsReceipts(sessionId: string): Promise<BashJobReceipt[]> {
    return invoke("jobs_receipts", { sessionId });
  },

  jobsRecovered(sessionId: string): Promise<BashJobRecovered[]> {
    return invoke("jobs_recovered", { sessionId });
  },

  agentRunReport(sessionId: string): Promise<RunReport | null> {
    return invoke("agent_run_report", { sessionId });
  },

  jobsSnapshot(sessionId: string, jobId: string): Promise<BashJobSnapshot> {
    return invoke("jobs_snapshot", { sessionId, jobId });
  },

  jobsStop(sessionId: string, jobId: string): Promise<BashJobSummary> {
    return invoke("jobs_stop", { sessionId, jobId });
  },

  /**
   * Hands a finished detached job's notice to the session's live run.
   * - `injected`: pushed into the running turn, the model will continue at its next boundary.
   * - `already-delivered`: another window/attempt already woke the run; do not wake it again.
   * - `no-run`: nobody is running, so the caller should start a fresh turn.
   * - `unavailable`: unknown/still-running/foreign job; fall back to the plain delivery path.
   */
  jobsWake(sessionId: string, jobId: string): Promise<JobWakeAck> {
    return invoke("jobs_wake", { sessionId, jobId });
  },

  agentGoalCommand(
    sessionId: string,
    action: "set" | "edit" | "pause" | "resume" | "complete" | "clear",
    objective?: string,
    maxGoalRounds?: number
  ): Promise<GoalState | null> {
    return invoke("agent_goal_command", {
      sessionId,
      action,
      objective,
      maxGoalRounds,
    });
  },

  agentRunInlineBash(
    sessionId: string,
    command: string,
    excludeFromContext: boolean,
    onEvent: (ev: AgentStreamEvent) => void
  ): Promise<DisplayEntry> {
    return invokeWithChannel<AgentStreamEvent, DisplayEntry>(
      "agent_run_inline_bash",
      { sessionId, command, excludeFromContext },
      "onEvent",
      onEvent
    );
  },

  // Sessions
  sessionList(cwd?: string, limit = 100): Promise<SessionSummary[]> {
    return invoke("session_list", { cwd, limit });
  },

  sessionImportScan(source: SessionImportSource, limit?: number): Promise<SessionImportScan> {
    return invoke("session_import_scan", { source, limit });
  },

  sessionImportApply(
    source: SessionImportSource,
    ids: string[],
    target: SessionImportTarget,
    cwd?: string
  ): Promise<SessionImportResult> {
    return invoke("session_import_apply", { source, ids, target, cwd });
  },

  sessionCreate(
    cwd: string,
    provider?: string,
    modelId?: string,
    planMode?: boolean,
    goalObjective?: string,
    maxGoalRounds?: number,
    thinkingLevel?: ThinkingLevel,
    worktreeRevision?: string,
  ): Promise<SessionLoadedState> {
    return invoke("session_create", {
      cwd,
      provider,
      modelId,
      planMode,
      goalObjective,
      maxGoalRounds,
      thinkingLevel,
      worktreeRevision,
    });
  },

  sessionSearch(query: string, filters: SessionSearchFilters): Promise<SessionSearchResult> {
    return invoke("session_search", { query, filters });
  },

  sessionPreviewFileRewind(sessionId: string, turnId: string): Promise<FileRewindPreview> {
    return invoke("session_preview_file_rewind", { sessionId, turnId });
  },

  sessionApplyFileRewind(sessionId: string, turnId: string, token: string): Promise<number> {
    return invoke("session_apply_file_rewind", { sessionId, turnId, token });
  },

  sessionLoad(sessionPath: string): Promise<SessionLoadedState> {
    return invoke("session_load", { sessionPath });
  },

  sessionGetTree(sessionId: string): Promise<SessionTreeNode[]> {
    return invoke("session_get_tree", { sessionId });
  },

  sessionSwitchBranch(
    sessionId: string,
    targetEntryId: string,
    summarizeAbandoned = false,
    requiredEntryId?: string,
  ): Promise<SessionLoadedState> {
    return invoke("session_switch_branch", {
      sessionId,
      targetEntryId,
      summarizeAbandoned,
      requiredEntryId,
    });
  },

  sessionFork(sessionId: string, entryId: string, beforeUserMessage?: boolean, worktreeRevision?: string): Promise<SessionLoadedState> {
    return invoke("session_fork", { sessionId, entryId, beforeUserMessage, worktreeRevision });
  },

  sessionSetLabel(sessionId: string, targetId: string, label: string | null): Promise<void> {
    return invoke("session_set_label", { sessionId, targetId, label });
  },

  sessionRename(sessionId: string, name: string): Promise<void> {
    return invoke("session_rename", { sessionId, name });
  },

  sessionRenameByPath(sessionPath: string, name: string): Promise<void> {
    return invoke("session_rename_by_path", { sessionPath, name });
  },

  sessionCompact(
    sessionId: string,
    customInstructions: string | undefined,
    onEvent: (ev: AgentStreamEvent) => void
  ): Promise<void> {
    return invokeWithChannel<AgentStreamEvent, void>(
      "session_compact",
      { sessionId, customInstructions },
      "onEvent",
      onEvent
    );
  },

  sessionDelete(sessionPath: string): Promise<void> {
    return invoke("session_delete", { sessionPath });
  },

  sessionExportHtml(sessionId: string, outPath: string): Promise<string> {
    return invoke("session_export_html", { sessionId, outPath });
  },

  // Subagents
  subagentListTree(sessionId: string): Promise<SubagentTreeSnapshot> {
    return invoke("subagent_list_tree", { sessionId });
  },

  subagentGetTranscript(
    sessionId: string,
    rootSessionId?: string
  ): Promise<SessionLoadedState> {
    return invoke("subagent_get_transcript", { sessionId, rootSessionId });
  },

  subagentInterrupt(rootSessionId: string, targetId: string): Promise<boolean> {
    return invoke("subagent_interrupt", { rootSessionId, targetId });
  },

  subagentSendMessage(
    rootSessionId: string,
    targetId: string,
    message: string
  ): Promise<string> {
    return invoke("subagent_send_message", { rootSessionId, targetId, message });
  },

  teamSetEnabled(sessionId: string, enabled: boolean): Promise<TeamView> {
    return invoke("team_set_enabled", { sessionId, enabled });
  },

  taskGetEvidence(sessionId: string, target: TaskEvidenceTarget): Promise<TaskEvidence | null> {
    return invoke("task_get_evidence", { sessionId, target });
  },

  taskListArtifacts(sessionId: string, target: TaskEvidenceTarget): Promise<TaskArtifacts> {
    return invoke("task_list_artifacts", { sessionId, target });
  },

  taskEditArtifact(sessionId: string, target: TaskEvidenceTarget, revision: string, edit: TaskArtifactEdit): Promise<TaskArtifacts> {
    return invoke("task_edit_artifact", { sessionId, target, revision, edit });
  },

  taskArtifactDestination(sessionId: string, target: TaskEvidenceTarget, revision: string, id: string): Promise<TaskArtifactLink> {
    return invoke("task_artifact_destination", { sessionId, target, revision, id });
  },

  // Config & Resources
  configGetState(cwd?: string): Promise<ConfigBundle> {
    return invoke("config_get_state", { cwd });
  },

  configGetProjectTrust(cwd: string): Promise<ProjectTrustStatus> {
    return invoke("config_get_project_trust", { cwd });
  },

  configSetProjectTrust(cwd: string, expectedRevision: string, trusted: boolean): Promise<ProjectTrustStatus> {
    return invoke("config_set_project_trust", { cwd, expectedRevision, trusted });
  },

  mcpProjectStatus(cwd: string): Promise<ProjectMcpStatus> {
    return invoke("mcp_project_status", { cwd });
  },

  mcpSetProjectApproval(cwd: string, expectedRevision: string | null, approved: boolean): Promise<ProjectMcpStatus> {
    return invoke("mcp_set_project_approval", { cwd, expectedRevision, approved });
  },

  configGetStartupOptions(): Promise<CliStartupOptions | null> {
    return invoke("config_get_startup_options");
  },

  configSaveSettings(
    settings: PiSettings,
    scope: "global" | "project",
    cwd?: string
  ): Promise<void> {
    return invoke("config_save_settings", { settings, scope, cwd });
  },

  configSaveModels(models: ModelsConfig): Promise<void> {
    return invoke("config_save_models", { models });
  },

  configSaveAuthKey(provider: string, apiKey: string | null): Promise<void> {
    return invoke("config_save_auth_key", { provider, apiKey });
  },

  authOauthLogin(params: {
    providerId: string;
    authUrl: string;
    tokenUrl: string;
    clientId: string;
    clientSecret?: string;
    scopes?: string;
  }): Promise<{ provider: string; expiresAt?: number; hasRefreshToken: boolean }> {
    return invoke("auth_oauth_login", { params });
  },

  authLogout(provider: string): Promise<void> {
    return invoke("auth_logout", { provider });
  },

  configSaveUiPrefs(prefs: UiPreferences): Promise<void> {
    return invoke("config_save_ui_prefs", { prefs });
  },

  configFetchModels(
    baseUrl: string,
    api: ApiProtocol,
    apiKey?: string,
    providerId?: string
  ): Promise<ModelDefinition[]> {
    return invoke("config_fetch_models", { baseUrl, api, apiKey, providerId });
  },

  configTestProvider(
    providerId: string,
    baseUrl?: string,
    api?: ApiProtocol,
    apiKey?: string
  ): Promise<ProviderTestReport> {
    return invoke("config_test_provider", { providerId, baseUrl, api, apiKey });
  },

  configTestWebSearch(opts: {
    engine?: WebSearchEngine;
    searxngUrl?: string;
    apiKey?: string;
    fallbackEnabled?: boolean;
    timeoutSecs?: number;
    proxyUrl?: string;
    query?: string;
  }): Promise<WebSearchTestReport> {
    return invoke("config_test_web_search", opts);
  },

  scheduleList(): Promise<ScheduleSnapshot> {
    return invoke("schedule_list");
  },

  scheduleCreate(opts: {
    name: string;
    cwd: string;
    intervalMinutes: number;
    provider: string;
    model: string;
    prompt: string;
    scope?: MandateScope;
    mode?: RuleMode;
  }): Promise<ScheduleTaskView> {
    return invoke("schedule_create", opts);
  },

  scheduleSetMode(id: string, mode: RuleMode): Promise<ScheduleTaskView> {
    return invoke("schedule_set_mode", { id, mode });
  },

  scheduleSetEnabled(id: string, enabled: boolean): Promise<ScheduleTaskView> {
    return invoke("schedule_set_enabled", { id, enabled });
  },

  scheduleDelete(id: string): Promise<void> {
    return invoke("schedule_delete", { id });
  },

  scheduleRunNow(id: string): Promise<ScheduleActivityView> {
    return invoke("schedule_run_now", { id });
  },

  configProbeModel(providerId: string, modelId: string): Promise<ModelProbeReport> {
    return invoke("config_probe_model", { providerId, modelId });
  },

  configProbeDraftModel(baseUrl: string, api: ApiProtocol, modelId: string, apiKey?: string): Promise<ModelProbeReport> {
    return invoke("config_probe_draft_model", { baseUrl, api, modelId, apiKey });
  },

  systemDoctor(cwd?: string): Promise<DoctorReport> {
    return invoke("system_doctor", { cwd });
  },

  systemListShells(): Promise<ShellOption[]> {
    return invoke("system_list_shells");
  },

  systemPickShell(): Promise<string | null> {
    return invoke("system_pick_shell");
  },

  systemGetUsageStats(): Promise<UsageStatsReport> {
    return invoke("system_get_usage_stats");
  },

  resourcesList(cwd: string): Promise<ResourcesBundle> {
    return invoke("resources_list", { cwd });
  },

  // Custom Instructions (AGENTS.md / AGENTS.override.md)
  instructionsGetOverview(cwd?: string): Promise<InstructionsOverview> {
    return invoke("instructions_get_overview", { cwd });
  },

  instructionsSaveGlobalFile(
    target: "pragent" | "codex",
    kind: "base" | "override",
    content: string
  ): Promise<string> {
    return invoke("instructions_save_global_file", { target, kind, content });
  },

  instructionsDeleteGlobalFile(
    target: "pragent" | "codex",
    kind: "base" | "override"
  ): Promise<void> {
    return invoke("instructions_delete_global_file", { target, kind });
  },

  // Hot-Toggle Rules & Workspace Instruction Policies
  rulesGetState(
    cwd?: string,
    sessionId?: string
  ): Promise<import("@/types/ipc").RulesOverview> {
    return invoke("rules_get_state", { cwd, sessionId });
  },

  rulesUpdateSettings(
    patch: import("@/types/ipc").RulesSettingsPatch,
    cwd?: string,
    sessionId?: string
  ): Promise<import("@/types/ipc").RulesOverview> {
    return invoke("rules_update_settings", { patch, cwd, sessionId });
  },

  rulesSaveRuleset(
    id: string,
    name: string,
    description: string,
    content: string,
    cwd?: string,
    sessionId?: string
  ): Promise<import("@/types/ipc").RulesOverview> {
    return invoke("rules_save_ruleset", { id, name, description, content, cwd, sessionId });
  },

  rulesDeleteRuleset(
    id: string,
    cwd?: string,
    sessionId?: string
  ): Promise<import("@/types/ipc").RulesOverview> {
    return invoke("rules_delete_ruleset", { id, cwd, sessionId });
  },

  // Skills Management
  skillsListAll(cwd?: string): Promise<SkillsOverview> {
    return invoke("skills_list_all", { cwd });
  },

  skillsSetEnabled(name: string, enabled: boolean, cwd?: string): Promise<SkillsOverview> {
    return invoke("skills_set_enabled", { name, enabled, cwd });
  },

  skillsReadContent(location: string, cwd?: string): Promise<SkillDocument> {
    return invoke("skills_read_content", { location, cwd });
  },

  skillsSave(params: SaveSkillParams): Promise<SkillInfo> {
    return invoke("skills_save", { params });
  },

  skillsDelete(location: string, cwd?: string): Promise<void> {
    return invoke("skills_delete", { location, cwd });
  },

  skillsScanExternalAgents(cwd?: string): Promise<ExternalAgentSkillsGroup[]> {
    return invoke("skills_scan_external_agents", { cwd });
  },

  skillsImport(params: ImportSkillsParams): Promise<ImportSkillsResult> {
    return invoke("skills_import", { params });
  },

  skillsPickSource(mode: "folder" | "file"): Promise<string | null> {
    return invoke("skills_pick_source", { mode });
  },

  // MCP
  mcpGetState(): Promise<McpState> {
    return invoke("mcp_get_state");
  },

  mcpListResources(id: string, templates: boolean, cursor?: string): Promise<McpResourcePage> {
    return invoke("mcp_list_resources", { id, templates, cursor });
  },

  mcpReadResource(id: string, uri: string): Promise<McpResourceRead> {
    return invoke("mcp_read_resource", { id, uri });
  },

  mcpReadAppPreview(id: string, toolName: string, uri: string): Promise<string> {
    return invoke("mcp_read_app_preview", { id, toolName, uri });
  },

  mcpOAuthLogin(id: string): Promise<McpState> {
    return invoke("mcp_oauth_login", { id });
  },

  mcpOAuthLogout(id: string): Promise<McpState> {
    return invoke("mcp_oauth_logout", { id });
  },

  mcpSetOAuthClientSecret(id: string, expectedRevision: string, secret: string | null): Promise<McpState> {
    return invoke("mcp_set_oauth_client_secret", { id, expectedRevision, secret });
  },

  mcpSaveServer(id: string, server: McpServerConfig): Promise<McpState> {
    return invoke("mcp_save_server", { id, server });
  },

  mcpSetToolExposure(id: string, toolName: string, exposure: McpToolExposure | null): Promise<McpState> {
    return invoke("mcp_set_tool_exposure", { id, toolName, exposure });
  },

  mcpDeleteServer(id: string): Promise<McpState> {
    return invoke("mcp_delete_server", { id });
  },

  mcpRestartAll(): Promise<McpState> {
    return invoke("mcp_restart_all");
  },

  mcpRestartServer(id: string): Promise<McpState> {
    return invoke("mcp_restart_server", { id });
  },

  // Workspace
  remoteWorkspaceConnectWsl(target: WslWorkspaceTarget): Promise<RemoteWorkspaceConnection> {
    return invoke("remote_workspace_connect_wsl", { target });
  },

  remoteWorkspaceConnectSsh(target: SshWorkspaceTarget): Promise<RemoteWorkspaceConnection> {
    return invoke("remote_workspace_connect_ssh", { target });
  },

  async remoteWorkspaceTree(connectionId: string, path?: string): Promise<FileTreeNode[]> {
    const result = await invoke<{ files: FileTreeNode[] }>("remote_workspace_query", {
      connectionId, query: { kind: "tree", path },
    });
    return result.files;
  },

  remoteWorkspacePreview(connectionId: string, path: string): Promise<FilePreviewPayload> {
    return invoke("remote_workspace_query", { connectionId, query: { kind: "preview", path } });
  },

  remoteWorkspaceGitStatus(connectionId: string): Promise<RemoteGitStatus> {
    return invoke("remote_workspace_query", { connectionId, query: { kind: "gitStatus" } });
  },

  remoteWorkspaceDisconnect(connectionId: string): Promise<void> {
    return invoke("remote_workspace_disconnect", { connectionId });
  },

  remoteWorkspacePrompt(connectionId: string, message: string, onEvent: (event: WorkspaceAgentEvent) => void): Promise<WorkspaceAgentStatus> {
    return invokeWithChannel("remote_workspace_prompt", { connectionId, message }, "onEvent", onEvent);
  },

  remoteWorkspaceStopPrompt(connectionId: string): Promise<void> {
    return invoke("remote_workspace_stop_prompt", { connectionId });
  },

  remoteWorkspaceTerminal(connectionId: string, cols: number, rows: number, onData: (event: TerminalEvent) => void): Promise<{ terminalId: string; shellName: string }> {
    return invokeWithChannel("remote_workspace_terminal", { connectionId, cols, rows }, "onData", onData);
  },

  workspacePickDirectory(): Promise<string | null> {
    return invoke("workspace_pick_directory");
  },

  workspaceListTree(cwd: string, relPath?: string, maxDepth = 2): Promise<FileTreeNode[]> {
    return invoke("workspace_list_tree", { cwd, relPath, maxDepth });
  },

  workspaceSearchFiles(cwd: string, query: string, limit = 50): Promise<string[]> {
    return invoke("workspace_search_files", { cwd, query, limit });
  },

  workspaceOpenDir(path: string): Promise<void> {
    return invoke("workspace_open_dir", { path });
  },

  workspaceReadFilePreview(cwd: string, path: string): Promise<FilePreviewPayload> {
    return invoke("workspace_read_file_preview", { cwd, path });
  },

  workspaceNavigate(cwd: string, request: NavigationRequest): Promise<NavigationResult> {
    return invoke("workspace_navigate", { cwd, request });
  },

  workspaceGitStatusAndDiff(cwd: string): Promise<GitWorkspaceDiff> {
    return invoke("workspace_git_status_and_diff", { cwd });
  },

  workspacePullRequest(cwd: string, number?: number): Promise<PullRequestLookup> {
    return invoke("workspace_pull_request", { cwd, number });
  },

  workspaceGitStage(cwd: string, path: string): Promise<void> {
    return invoke("workspace_git_stage", { cwd, path });
  },

  workspaceGitUnstage(cwd: string, path: string): Promise<void> {
    return invoke("workspace_git_unstage", { cwd, path });
  },

  workspaceGitCommit(cwd: string, message: string, snapshot: string): Promise<GitCommitOutcome> {
    return invoke("workspace_git_commit", { cwd, message, snapshot });
  },

  // Terminal
  terminalSpawn(
    cwd: string,
    cols: number,
    rows: number,
    onData: (ev: TerminalEvent) => void
  ): Promise<{ terminalId: string; shellName: string }> {
    return invokeWithChannel<TerminalEvent, { terminalId: string; shellName: string }>(
      "terminal_spawn",
      { cwd, cols, rows },
      "onData",
      onData
    );
  },

  terminalWrite(terminalId: string, data: string): Promise<void> {
    return invoke("terminal_write", { terminalId, data });
  },

  terminalResize(terminalId: string, cols: number, rows: number): Promise<void> {
    return invoke("terminal_resize", { terminalId, cols, rows });
  },

  terminalKill(terminalId: string): Promise<void> {
    return invoke("terminal_kill", { terminalId });
  },

  // Timeline
  timelineGetView(sessionId: string): Promise<TimelineView> {
    return invoke("timeline_get_view", { sessionId });
  },

  timelineAnnotate(
    sessionId: string,
    id: string,
    target: TimelineAnnotationTarget,
    text: string
  ): Promise<TimelineActionResult> {
    return invoke("timeline_annotate", { sessionId, id, target, text });
  },

  timelineControlTask(
    sessionId: string,
    action: TimelineControlAction,
    treeId: string,
    taskId?: string
  ): Promise<TimelineActionResult> {
    return invoke("timeline_control_task", { sessionId, action, treeId, taskId });
  },

  timelineMarkDelivery(
    sessionId: string,
    id: string,
    delivery: TimelineControlDelivery
  ): Promise<TimelineView> {
    return invoke("timeline_mark_delivery", { sessionId, id, delivery });
  },

  timelineSetPriority(
    sessionId: string,
    treeId: string,
    taskId: string,
    priority: TimelinePriority | null
  ): Promise<TimelineView> {
    return invoke("timeline_set_priority", { sessionId, treeId, taskId, priority });
  },

  timelineImportTree(
    sessionId: string,
    callId: string,
    content: string,
    copy: boolean,
    shouldContinue: boolean
  ): Promise<TimelineActionResult> {
    return invoke("timeline_import_tree", {
      sessionId,
      callId,
      content,
      copy,
      shouldContinue,
    });
  },

  timelineImportFromPath(
    sessionId: string,
    path: string,
    copy: boolean,
    shouldContinue: boolean
  ): Promise<TimelineActionResult> {
    return invoke("timeline_import_from_path", {
      sessionId,
      path,
      copy,
      shouldContinue,
    });
  },

  timelineRemoveTree(sessionId: string, treeId: string): Promise<TimelineActionResult> {
    return invoke("timeline_remove_tree", { sessionId, treeId });
  },

  // Updater
  appCheckUpdate(): Promise<UpdateCheckResult> {
    return invoke("app_check_update");
  },

  appDownloadUpdate(
    onEvent: (ev: UpdateDownloadEvent) => void
  ): Promise<UpdateDownloadResult> {
    // Rust side names this parameter `channel` (not `onEvent`), keep it in sync.
    return invokeWithChannel<UpdateDownloadEvent, UpdateDownloadResult>(
      "app_download_update",
      {},
      "channel",
      onEvent
    );
  },

  appInstallUpdate(): Promise<UpdateInstallResult> {
    return invoke("app_install_update");
  },

  appRelaunch(): Promise<void> {
    return invoke("app_relaunch");
  },

  // System Tray Popup
  trayGetState(): Promise<TrayUiState> {
    return invoke("tray_get_state");
  },

  trayShowMain(): Promise<void> {
    return invoke("tray_show_main");
  },

  trayNewSession(): Promise<void> {
    return invoke("tray_new_session");
  },

  trayToggleTheme(resolvedDark?: boolean): Promise<UiPreferences> {
    return invoke("tray_toggle_theme", { resolvedDark });
  },

  trayHideMenu(): Promise<void> {
    return invoke("tray_hide_menu");
  },

  trayQuitApp(): Promise<void> {
    return invoke("tray_quit_app");
  },

  // Themed desktop notification window
  desktopNotificationPush(notification: DesktopNotificationPayload): Promise<void> {
    return invoke("desktop_notification_push", { notification });
  },

  desktopNotificationReady(): Promise<DesktopNotificationPayload[]> {
    return invoke("desktop_notification_ready");
  },

  desktopNotificationDismiss(id: number): Promise<void> {
    return invoke("desktop_notification_dismiss", { id });
  },

  desktopNotificationOpen(sessionPath: string): Promise<void> {
    return invoke("desktop_notification_open", { sessionPath });
  },
};
