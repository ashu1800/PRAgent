export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ApiProtocol =
  | "anthropic-messages"
  | "openai-completions"
  | "openai-responses"
  | "google-generative-ai";

export type StopReason = "stop" | "length" | "toolUse" | "aborted" | "error";

/** Outcome of handing a finished background job's notice to a live run. */
export type JobWakeAck = "injected" | "already-delivered" | "no-run" | "unavailable";

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  durationMs?: number;
  ttftMs?: number;
}

export interface ThinkingBudgets {
  minimal?: number;
  low?: number;
  medium?: number;
  high?: number;
}

export interface CompactionSettings {
  /** Share of the model context window that triggers automatic compaction. */
  thresholdPercent?: number;
  keepRecentTokens?: number;
  /** Optional compaction model; omitted means use the active conversation model. */
  modelProvider?: string;
  modelId?: string;
}

export interface ComputerUseProbeRoute {
  provider: string;
  modelId: string;
  baseUrl: string;
}

export type ComputerUseProbeResult =
  | { kind: "standard"; reason: "standardOnly" | "dedicatedModel" | "notListed" | "disabled" | "noImage" | "readOnly" | "unsupportedApi" }
  | { kind: "candidate"; route: ComputerUseProbeRoute }
  | { kind: "tested"; outcome: {
      status: "verified" | "unsupported" | "unauthorized" | "unavailable" | "cancelled";
      cached: boolean;
      requests: number;
      usage: TokenUsage;
    } };

export type ComputerUseInputMode = "auto" | "foreground" | "background";

export type ComputerUseApprovalPolicy = "askOnce" | "alwaysAsk" | "allowAll";

export interface ComputerUseSettings {
  /** Computer Use 总开关；缺省为开启，关闭后不会暴露或执行桌面工具。 */
  enabled?: boolean;
  /** 全局桌面引擎偏好；不是持续采集或发送图像的授权。 */
  mode?: "auto" | "standard";
  /** 可选的桌面任务模型；省略时跟随当前对话模型。 */
  modelProvider?: string;
  modelId?: string;
  /** 截图与图片输入偏好；缺省沿用按需截图。 */
  screenshots?: "onDemand" | "never";
  /** 持续观察偏好；缺省每次询问，询问不等于授权。 */
  continuousObservation?: "ask" | "never";
  /** 输入执行模式：智能（后台优先 + 前台 SendInput 兜底）/ 仅前台 / 仅后台。 */
  inputMode?: ComputerUseInputMode;
  /** 授权策略：每任务确认一次 / 每次确认 / 允许所有应用。 */
  approvalPolicy?: ComputerUseApprovalPolicy;
  /** 应用白名单（进程名或 "*"）。 */
  allowApps?: string[];
  /** 前台接管全局急停热键（默认 "ctrl+alt+esc"）。 */
  emergencyHotkey?: string;
}

export type ComputerUseAuthorizationScope = "continuous" | "screenshot" | "replScreenshot";

/** 宿主附加在审批事件上的单次采集/截图授权说明；不由模型参数或工具名推断。 */
export interface ComputerUseAuthorization {
  provider: string;
  modelId: string;
  endpoint: string;
  scope: ComputerUseAuthorizationScope;
}

export type ComputerUseStatusMode = "standard" | "fast";

export type ComputerUseStatusPhase = "planning" | "observing" | "acting" | "verifying" | "steering" | "ended";

export type ComputerUseFallbackReason =
  | "standardOnly"
  | "dedicatedModel"
  | "notListed"
  | "disabled"
  | "noImage"
  | "readOnly"
  | "unsupportedApi"
  | "unverified"
  | "unsupported"
  | "unauthorized"
  | "unavailable"
  | "notEnabled";

/** 宿主推送的任务级摘要；前端只展示，不据此授权或猜测能力。 */
export interface ComputerUseStatus {
  taskId: string;
  mode: ComputerUseStatusMode;
  phase: ComputerUseStatusPhase;
  /** 仅表示是否正在持续采集目标窗口。 */
  observing: boolean;
  provider?: string;
  modelId?: string;
  windowLabel?: string;
  reason?: ComputerUseFallbackReason;
}

export interface ComputerUseStatusEvent extends ComputerUseStatus {
  type: "computerUseStatus";
  runId: string;
  /** 同一 run 内单调递增；旧序号或旧 run 的事件必须丢弃。 */
  seq: number;
}

export interface RetrySettings {
  enabled?: boolean;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface SubagentSettings {
  enabled?: boolean;
  teamEnabled?: boolean;
  maxDepth?: number;
  maxActiveSubagents?: number;
  modelSelection?: boolean;
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: ThinkingLevel;
}

export type WebSearchEngine =
  | "auto"
  | "juejin"
  | "csdn"
  | "mwmbl"
  | "github"
  | "github_issues"
  | "stackoverflow"
  | "crates"
  | "npm"
  | "pypi"
  | "tavily"
  | "bocha"
  | "brave"
  | "serper"
  | "exa"
  | "searxng";

export interface WebSearchSettings {
  enabled?: boolean;
  engine?: WebSearchEngine;
  searxngUrl?: string;
  fallbackEnabled?: boolean;
  timeoutSecs?: number;
  proxyUrl?: string;
  disabledEngines?: WebSearchEngine[];
  priorityEngines?: WebSearchEngine[];
}

export type SearchEngineHealthStatus = "unknown" | "healthy" | "degraded" | "failing";

export interface SearchEngineHealth {
  engine: string;
  attempts: number;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  averageLatencyMs: number;
  lastLatencyMs: number | null;
  lastError: string | null;
  lastUsedAt: number | null;
  status: SearchEngineHealthStatus;
}

export type SmartContextMode = "auto" | "economy" | "full" | "off";

/** Global policy for local snapshots and previews in model requests. */
export interface SmartContextSettings {
  mode?: SmartContextMode;
  bash?: boolean;
  grep?: boolean;
  webFetch?: boolean;
  mcp?: boolean;
  read?: boolean;
  /** Cache capacity in MiB; 16..4096, default 500. */
  maxCacheMb?: number;
  /** Cache retention in days; 1..90, default 7. */
  retentionDays?: number;
}

export interface WebSearchTestReport {
  ok: boolean;
  usedEngine?: string;
  fallbackFrom?: string;
  /** Engines that contributed to this test (cache is skipped). */
  engines?: string[];
  lowRelevanceWarning?: boolean;
  latencyMs: number;
  resultCount: number;
  sampleTitle?: string;
  error?: string;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
  sourceEngine?: string;
}

export type TimelineLanguage =
  | "ui"
  | "chat"
  | "en"
  | "zh-CN"
  | "ja"
  | "es"
  | "fr"
  | "de"
  | "ru"
  | "pt";

export interface TimelineSettings {
  enabled?: boolean;
  reportsEnabled?: boolean;
  intervalMs?: number;
  rollupFactors?: number[];
  language?: TimelineLanguage;
  progressDecimals?: 0 | 1 | 2 | 3;
  segmentedProgress?: boolean;
  reminderIterations?: number;
  taskPrompt?: string;
  summaryPrompt?: string;
  levelPrompts?: string[];
  reportMaxTokens?: number;
}

export type TimelineTaskStatus =
  | "pending"
  | "active"
  | "paused"
  | "blocked"
  | "done"
  | "retired";

export type TimelinePriority = "P0" | "P1" | "P2" | "P3";

export interface TimelineTaskRevision {
  parent: string | null;
  title: string;
  description: string;
  status: TimelineTaskStatus;
  progress: number;
  done: [number, number];
  weight: number;
  note: string;
  details: string;
  priority: TimelinePriority | null;
  at: number;
  previousProgress: number | null;
}

export interface TimelineTask {
  id: string;
  parent: string | null;
  title: string;
  description: string;
  status: TimelineTaskStatus;
  done: [number, number];
  timeShare: number;
  remaining: number | null;
  mode: "serial" | "parallel";
  note: string;
  details: string;
  priority: TimelinePriority | null;
  history: TimelineTaskRevision[];
  createdAt: number;
  updatedAt: number;
}

export interface TimelineTree {
  id: string;
  title: string;
  description: string;
  tasks: TimelineTask[];
  createdAt: number;
  lastTaskUpdate?: number;
}

export interface TimelineTaskReceiptItem {
  id: string;
  title: string;
  note: string;
  status: TimelineTaskStatus;
  before: number;
  after: number;
}

export interface TimelineTaskReceipt {
  version: 1;
  tree: string;
  title: string;
  branch: string | null;
  at: number;
  previousAt: number | null;
  before: number;
  after: number;
  total: number;
  tasks: TimelineTaskReceiptItem[];
}

export type TimelineAnnotationTarget =
  | { kind: "tree"; tree: string }
  | { kind: "task"; tree: string; task: string }
  | { kind: "report"; report: string };

export type TimelineControlAction = "pause" | "resume";
export type TimelineControlDelivery = "sending" | "accepted" | "unknown";
export type TimelineControlOutcomeStatus =
  | "applied"
  | "completed"
  | "unavailable"
  | "answered"
  | "superseded";

export interface TimelineAnnotationControl {
  action: TimelineControlAction;
  delivery: TimelineControlDelivery;
  outcome: { status: TimelineControlOutcomeStatus; at: number } | null;
}

export interface TimelineAnnotation {
  id: string;
  target: TimelineAnnotationTarget;
  text: string;
  createdAt: number;
  reply: { text: string; createdAt: number } | null;
  control?: TimelineAnnotationControl;
}

export interface TimelineReportSummary {
  progress: string[];
  uncertainties: string[];
  userActions: string[];
}

export interface TimelineIntervalReport {
  id: string;
  level: number;
  start: number;
  end: number;
  createdAt?: number;
  policy: string;
  children: string[];
  source: "model" | "no-activity";
  toolCount: number;
  covered: number;
  contextSeq: number;
  workMs?: number;
  ranges?: Array<[number, number]>;
  summary: TimelineReportSummary;
}

export interface TimelineView {
  trees: TimelineTree[];
  annotations: TimelineAnnotation[];
  activeTreeId: string | null;
  reports: TimelineIntervalReport[];
  error: string | null;
}

export interface TimelineActionResult {
  view: TimelineView;
  annotationId?: string | null;
  treeId?: string | null;
  reused: boolean;
  notified: boolean;
  promptToSend?: string | null;
}

export type MessageSource =
  | {
      kind: "agentMessage";
      senderSessionId: string;
      senderName: string;
    }
  | {
      kind: "subagentSettled";
      senderSessionId: string;
      senderName: string;
      stopReason: string;
      summary: string;
    };

export interface SubagentInfo {
  childId: string;
  parentSessionId: string;
  rootSessionId: string;
  name: string;
  label: string;
  mode: "spawn" | "fork" | string;
  provider: string;
  modelId: string;
  status: "running" | "completed" | "error" | "aborted" | "inactive" | string;
  stopReason?: string;
  delegationDepth: number;
  createdAt: number;
  /** Start of the current epoch (reset on resume); 0 from older backends. */
  startedAt?: number;
  /** End of the last epoch; absent while running or when unknown. */
  finishedAt?: number;
  sessionPath: string;
}

export interface SubagentTreeSnapshot {
  rootSessionId: string;
  running: number;
  limit: number;
  subagents: SubagentInfo[];
}

export type TeamTaskStatus = "pending" | "in_progress" | "completed" | "deleted";

export interface TeamTaskView {
  id: string;
  revision: number;
  subject: string;
  description: string;
  status: TeamTaskStatus;
  ownerId?: string | null;
  ownerName?: string | null;
  blockedBy: string[];
  writeScopes: string[];
  ready: boolean;
  writeScopeWarnings: string[];
}

export interface TeamView {
  enabled: boolean;
  tasks: TeamTaskView[];
}

export type TaskEvidenceTarget =
  | { kind: "timeline"; treeId: string; taskId: string }
  | { kind: "team"; taskId: string };

export type TaskArtifactLink = { kind: "file"; path: string } | { kind: "link"; url: string };
export type TaskArtifact = TaskArtifactLink & { id: string; label: string };
export type TaskArtifactEdit =
  | { action: "add"; label: string; link: TaskArtifactLink }
  | { action: "remove"; id: string };

export interface TaskArtifacts {
  revision: string;
  cwd: string;
  items: TaskArtifact[];
}

export interface TaskEvidenceEdit {
  id: string;
  path: string;
  tool: string;
  addedLines: number;
  removedLines: number;
  hunks: DiffHunk[];
  truncated: boolean;
}

export interface BashJobRecovered {
  jobId: string;
  command: string;
  cwd: string;
  startedAt: number;
  logTail: string;
  logTruncated: boolean;
}

export interface TaskEvidenceVerificationRun {
  status: "passed" | "failed" | "unverified";
  attempt: number;
  action: "repair" | "stop" | "verified" | "unverified";
}

export interface TaskEvidenceVerification {
  id: string;
  summary: string;
  reproduce: string;
  before?: string;
  after?: string;
  status: "passed" | "failed" | "unverified";
  /** `command` 表示退出码来自本轮实际命令；缺省为旧版模型记录。 */
  source?: "command";
  exitCode?: number;
  truncated: boolean;
}

export interface TaskEvidence {
  sourceAgent: string | null;
  verifications?: TaskEvidenceVerification[];
  edits: TaskEvidenceEdit[];
  netChanges?: TaskEvidenceEdit[];
  observedChanges?: TaskEvidenceEdit[];
  unverifiedEdits?: boolean;
  limitedObservations?: boolean;
  commands: Array<{
    id: string;
    command: string;
    output: string;
    exitCode: number | null;
    outcome: "succeeded" | "failed" | "notRecorded";
    isTest: boolean;
    verificationRun?: TaskEvidenceVerificationRun;
    truncated: boolean;
  }>;
  truncated: boolean;
}

export type EditMode = "auto" | "exact" | "snapshot";

export interface PiSettings {
  $schema?: string;
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: ThinkingLevel;
  modelThinkingLevels?: Record<string, ThinkingLevel>;
  thinkingBudgets?: ThinkingBudgets;
  enabledModels?: string[];
  disabledSkills?: string[];
  defaultTools?: string[];
  editMode?: EditMode;
  modelEditModes?: Record<string, EditMode>;
  diagnosticsAfterEdit?: boolean;
  codeStructure?: boolean;
  codeStructureIndex?: boolean;
  codeRefactor?: boolean;
  verificationLoop?: boolean;
  codingMcpHints?: boolean;
  codeAdvisor?: boolean;
  codeGraph?: boolean;
  codeDebug?: boolean;
  teamCoordination?: boolean;
  hideThinkingBlock?: boolean;
  answerAnchor?: boolean;
  shellPath?: string;
  bashAutoBackgroundSecs?: number;
  compaction?: CompactionSettings;
  computerUse?: ComputerUseSettings;
  retry?: RetrySettings;
  subagent?: SubagentSettings;
  timeline?: TimelineSettings;
  webSearch?: WebSearchSettings;
  usageBudget?: UsageBudgetSettings;
  smartContext?: SmartContextSettings;
  defaultMaxGoalRounds?: number;
  projectDocMaxBytes?: number;
  projectDocFallbackFilenames?: string[];
  enableCodexGlobalGuidance?: boolean;
  [key: string]: unknown;
}

/**
 * How the built-in purge persona is composed with the host system prompt.
 * Ported from pi-purge (ffafeb9): `strict` drops the host prompt, `replace` cuts its
 * identity line, `append` only prepends the persona.
 */
export type PurgeMode = "strict" | "replace" | "append";

/**
 * Per-session prompt purge. Persisted on the session branch so switching it on in one
 * conversation never changes another one; defaults to off in `strict` mode.
 */
export interface SessionPurgeState {
  enabled: boolean;
  mode: PurgeMode;
}

export interface PurgeOverview {
  sessionId?: string | null;
  /** Per-session purge; `null` when no session is open. */
  purge?: SessionPurgeState | null;
  /** Character count of the built-in persona (always the full prompt; no custom source). */
  personaChars: number;
}

export interface PurgeSettingsPatch {
  enabled?: boolean;
  mode?: PurgeMode;
}


export interface ReasoningLevelOption {
  level: string;
  apiValue: string;
}

export interface ModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface OpenAiCompat {
  supportsStore?: boolean;
  supportsDeveloperRole?: boolean;
  supportsReasoningEffort?: boolean;
  supportsUsageInStreaming?: boolean;
  maxTokensField?: "max_tokens" | "max_completion_tokens" | string;
  requiresToolResultName?: boolean;
  cacheTtl?: string;
  promptCacheRetention?: string;
}

export type DesktopProfile = "readOnly" | "pixels" | "relative1000";

export interface ModelDefinition {
  desktopProfile?: DesktopProfile;
  id: string;
  apiKeyId?: string;
  name?: string;
  api?: ApiProtocol;
  reasoning: boolean;
  reasoningLevels?: ReasoningLevelOption[];
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  compactionKeepRecentTokens?: number;
  cost?: ModelCost;
  headers?: Record<string, string>;
  compat?: OpenAiCompat;
}

export interface ApiKeyConfig {
  id: string;
  name?: string;
  hasApiKey?: boolean;
}

export interface ProviderConfig {
  name?: string;
  disabled?: boolean;
  baseUrl: string;
  api?: ApiProtocol;
  /** Never populated by `config_get_state` (redacted); set when the caller wants to store a new key. */
  apiKey?: string;
  apiKeys?: ApiKeyConfig[];
  /** Read-only IPC hint from the backend: a key is stored in models.json but not sent to the webview. */
  hasApiKey?: boolean;
  retryPolicy?: string;
  retryStatusCodes?: number[];
  retryStatusMaxRetries?: number;
  headers?: Record<string, string>;
  authHeader?: boolean;
  compat?: OpenAiCompat;
  models: ModelDefinition[];
}

export interface ModelsConfig {
  $schema?: string;
  providers: Record<string, ProviderConfig>;
}

export type McpToolExposure = "direct" | "deferred" | "hidden";
export type McpClientAuthMethod = "none" | "client_secret_basic" | "client_secret_post";

export interface McpServerConfig {
  transport?: "stdio" | "http" | "streamable-http" | "streamable_http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  oauth?: { clientId?: string; scopes?: string; tokenEndpointAuthMethod?: McpClientAuthMethod; issuer?: string; tokenEndpoint?: string };
  disabled?: boolean;
  allowResources?: boolean;
  allowAppPreviews?: boolean;
  defaultToolExposure?: McpToolExposure;
  toolExposure?: Record<string, McpToolExposure>;
}

export interface McpToolStatus {
  name: string;
  description: string;
  readOnly: boolean;
  exposure: McpToolExposure;
  appResourceUri?: string;
}

export interface McpServerStatus {
  id: string;
  transport: string;
  status: "running" | "stopped" | "error" | "disabled" | string;
  error?: string;
  command?: string;
  url?: string;
  disabled: boolean;
  tools: McpToolStatus[];
  supportsResources?: boolean;
  supportsPrompts?: boolean;
  oauthStatus?: "required" | "signedIn";
  oauthClientSecretConfigured?: boolean;
  oauthClientRevision?: string;
}

export interface McpResourceEntry {
  uri?: string;
  uriTemplate?: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourcePage {
  server: string;
  entries: McpResourceEntry[];
  nextCursor: string | null;
  truncated: boolean;
}

export interface McpResourceRead {
  server: string;
  uri: string;
  truncated: boolean;
  contents: { uri: string; mimeType: string | null; text: string | null; binaryOmitted: boolean }[];
}

export interface McpPromptArgument {
  name: string;
  description?: string;
  required: boolean;
}

export interface McpPromptEntry {
  name: string;
  title?: string;
  description?: string;
  arguments?: McpPromptArgument[];
}

export interface McpPromptPage {
  server: string;
  entries: McpPromptEntry[];
  nextCursor: string | null;
  truncated: boolean;
}

export type McpPromptContent =
  | { type: "text"; text: string }
  | { type: "image"; mimeType?: string; dataOmitted: boolean }
  | { type: "resource"; uri: string; mimeType?: string; text?: string; binaryOmitted: boolean };

export interface McpPromptMessage {
  role: string;
  content: McpPromptContent[];
}

export interface McpPromptGet {
  server: string;
  name: string;
  description?: string;
  messages: McpPromptMessage[];
  truncated: boolean;
}

export type McpNotificationKind =
  | "resourceUpdated"
  | "resourcesListChanged"
  | "promptsListChanged"
  | "toolsListChanged";

export interface McpNotification {
  kind: McpNotificationKind;
  server: string;
  uri?: string;
}

export interface McpState {
  configPath: string;
  config: { mcpServers: Record<string, McpServerConfig> };
  servers: McpServerStatus[];
}

export interface FingerprintProgress {
  completed: number;
  retries: Array<{ attempt: number; waitSeconds: number } | null>;
}

export interface FingerprintReference {
  builtAt: string | null;
  modelCount: number;
  checkedAt: number | null;
  failed: boolean;
}

export interface ModelFingerprint {
  provider: string;
  modelId: string;
  grade: "full" | "partial" | "degraded" | null;
  matchKind: "exact" | "snapshot" | "alias" | "differentSnapshot" | "sameFamily" | "crossFamily" | null;
  badgeVersion: string | null;
  closest: string;
  confidence: number | null;
  targetRank: number | null;
  testedAt: number;
  referenceVersion: string | null;
}

export interface ResolvedModel {
  id: string;
  name: string;
  provider: string;
  api: ApiProtocol;
  baseUrl: string;
  reasoning: boolean;
  reasoningLevels?: ReasoningLevelOption[];
  supportsImage: boolean;
  desktopProfile?: DesktopProfile;
  contextWindow: number;
  maxTokens: number;
  compactionKeepRecentTokens?: number;
  headers: Record<string, string>;
  cost?: ModelCost;
}

export interface ResolvedProvider {
  id: string;
  name: string;
  baseUrl: string;
  api: ApiProtocol;
  retryPolicy?: string;
  isBuiltin: boolean;
  models: ResolvedModel[];
}

export interface AuthStatusEntry {
  provider: string;
  configured: boolean;
  source: string;
  maskedPreview?: string;
  authType?: string;
}

export type AppLocale = "zh-CN" | "en";

export interface UiPreferences {
  locale: AppLocale;
  theme: "light" | "dark";
  fontSize: number;
  sidebarCollapsed: boolean;
  sidebarWidth?: number;
  preferLocalAnthropicFonts?: boolean;
  fontFamilySans?: string;
  fontFamilyMono?: string;
  motionMode?: "system" | "reduced";
  groupToolCalls?: boolean;
  lastCwd?: string;
  recentCwds: string[];
  hotkeys?: Record<string, string>;
  pinnedSessionIds?: string[];
  archivedSessionIds?: string[];
  workspaceAliases?: Record<string, string>;
  workspaceOrder?: string[];
  hiddenWorkspaces?: string[];
  lastProvider?: string;
  lastModelId?: string;
  lastThinkingLevel?: ThinkingLevel;
  autoCheckUpdates?: boolean;
  autoUpdateFingerprintReference?: boolean;
  enableContextMenu?: boolean;
  systemNotifications?: boolean;
}

export interface ProjectMcpStatus {
  status: "untrusted" | "missing" | "invalid" | "review";
  path: string;
  revision: string | null;
  approved: boolean;
  hasApproval: boolean;
  servers: { id: string; url: string; allowResources: boolean; conflicts: boolean }[];
}

export interface ConfigBundle {
  agentDir: string;
  globalSettings: PiSettings;
  projectSettings?: PiSettings;
  effectiveSettings: PiSettings;
  modelsConfig: ModelsConfig;
  resolvedProviders: ResolvedProvider[];
  modelFingerprints?: ModelFingerprint[];
  authStatuses: AuthStatusEntry[];
  webSearchStatuses?: AuthStatusEntry[];
  uiPrefs: UiPreferences;
}

export interface DoctorReport {
  agentDir: string;
  settingsOk: boolean;
  modelsOk: boolean;
  authOk: boolean;
  providerCount: number;
  modelCount: number;
  shellName: string;
  shellProgram: string;
  gitVersion?: string;
  ripgrepAvailable: boolean;
  cwdExists: boolean;
  issues: string[];
}

export interface ShellOption {
  id: string;
  label: string;
  program: string;
  installed: boolean;
  isDefault: boolean;
}

export interface UsageDailyPoint {
  date: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  unpricedTokens: number;
  sessions: number;
  turns: number;
}

export interface UsageModelDailyPoint {
  date: string;
  modelKey: string;
  modelId: string;
  modelName: string;
  totalTokens: number;
  costUsd: number;
}

export interface UsageModelSummary {
  modelKey: string;
  modelId: string;
  modelName: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  turns: number;
}

export interface UsageTokenBreakdown {
  systemPrompt: number;
  toolDefinitions: number;
  userMessages: number;
  injectedContent: number;
  skillInjections: number;
  toolCalls: number;
  modelThinking: number;
  modelReply: number;
}

export interface UsageBudgetSettings {
  dailyCostUsd?: number;
  monthlyCostUsd?: number;
  dailyTokens?: number;
  monthlyTokens?: number;
}

export interface UsageStatsReport {
  today: string;
  totalTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalCostUsd: number;
  unpricedTokens: number;
  unpricedModels: string[];
  totalSessions: number;
  totalTurns: number;
  activeDays: number;
  daily: UsageDailyPoint[];
  modelDaily: UsageModelDailyPoint[];
  models: UsageModelSummary[];
  breakdown: UsageTokenBreakdown;
}

export interface CliStartupOptions {
  cwd?: string;
  continueLatest: boolean;
  resumeQuery?: string | null;
  sessionPath?: string;
  forkFrom?: string;
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  tools?: string[];
  planMode: boolean;
  goal?: string;
}

export interface ImageAttachment {
  data: string; // base64 without data: prefix
  mimeType: string;
  name?: string;
}

export interface QueuedInput {
  id: string;
  text: string;
  images: ImageAttachment[];
  mode: "steer" | "followUp";
  createdAt: number;
}

export interface DiffLine {
  kind: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  content: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface UserQuestion {
  question: string;
  options: Array<{ id: string; label: string; description?: string }>;
  multiSelect?: boolean;
}

export type UserQuestionReply =
  | { type: "answer"; optionId?: string; optionIds?: string[]; text?: string }
  | { type: "cancel" };

export type UserQuestionResult =
  | {
      status: "answered";
      optionId: string | null;
      optionLabel: string | null;
      optionIds?: string[];
      optionLabels?: string[];
      text: string | null;
    }
  | { status: "cancelled" };

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
}

export interface TodoListDetails {
  todos: TodoItem[];
}

export interface ToolFileEditResult {
  path: string;
  recordedPath?: string;
  fileRewindId?: string;
  addedLines: number;
  removedLines: number;
  hunks: DiffHunk[];
  diff: string;
  firstChangedLine?: number;
  replacements?: number;
}

export interface DesktopReview {
  actionId: string;
  status: "verified" | "refuted" | "unverified" | "noProgress" | "stopped";
  source?: "uia" | "frame";
  needsFrame: boolean;
}

/** 宿主在输入回执上附加的同窗自动读回；不增加工具调用，也不改写 actionState。 */
export interface DesktopReadReceipt {
  source: "host";
  toolName: "computer_inspect";
  data?: { window?: string; [key: string]: unknown };
  details?: { desktopReview?: DesktopReview; [key: string]: unknown };
}

export interface ToolResultDetails {
  observationId?: string;
  windowLabel?: string;
  actionId?: string;
  actionState?: "blocked" | "sent" | "unknown" | "verified";
  desktopReview?: DesktopReview;
  /** 输入回执附带的宿主自动读回证据；仅用于额外摘要，不等于输入状态。 */
  desktopRead?: DesktopReadReceipt;
  desktopChange?: "changed" | "unchanged";
  desktopChangedRegions?: Array<{ column: number; row: number }>;
  frameSettled?: boolean;
  path?: string;
  fileUnchanged?: boolean;
  fileRewindId?: string;
  recordedPath?: string;
  diff?: string;
  hunks?: DiffHunk[];
  addedLines?: number;
  removedLines?: number;
  firstChangedLine?: number;
  /** `code_refactor` 预览或应用的逐文件差异，预览时 fileUnchanged 为 true。 */
  files?: ToolFileEditResult[];
  truncated?: boolean;
  fullOutputPath?: string;
  exitCode?: number | null;
  signal?: number | null;
  aborted?: boolean;
  cancelled?: boolean;
  totalLines?: number;
  shownLines?: string;
  encoding?: string;
  encodingLossy?: boolean;
  durationMs?: number;
  childId?: string;
  name?: string;
  description?: string;
  mode?: string;
  target?: string;
  messageId?: string;
  running?: number;
  limit?: number;
  agents?: Array<{ name: string; status: string; description?: string }>;
  timedOut?: boolean;
  timeoutMs?: number;
  jobId?: string;
  background?: boolean;
  status?: string;
  timeline?: TimelineTaskReceipt | null;
  todoList?: TodoListDetails;
  userQuestion?: UserQuestionResult;
  webSearch?: {
    query: string;
    /** Primary engine; each result also carries its own source engine. */
    engine: string;
    fallbackFrom?: string;
    engines?: string[];
    attemptedEngines?: string[];
    lowRelevanceWarning?: boolean;
    cached?: boolean;
    deep?: boolean;
    ranking?: { sources: string[]; score: number; coverage: number }[];
    results: WebSearchResultItem[];
  };
  webFetch?: {
    url: string;
    title?: string;
    contentType: string;
    totalChars: number;
    returnedChars: number;
    offset: number;
    nextOffset?: number;
    truncated: boolean;
  };
  /** Snapshot metadata. Full mode keeps the original content in model requests. */
  smartContext?: {
    id: string;
    originalBytes: number;
    previewBytes: number;
    indexedBytes: number;
    preview?: string | null;
  };
  /** Present on a successful `context_search` lookup: bytes of indexed content brought back into context. */
  searchBytes?: number;
}

/** 过滤 4×4 网格外的非法变化格，仅保留 0..3 的整数坐标并按输入顺序去重。 */
export function filterDesktopChangedRegions(value: unknown): Array<{ column: number; row: number }> {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const regions: Array<{ column: number; row: number }> = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { column, row } = item as { column?: unknown; row?: unknown };
    if (typeof column !== "number" || typeof row !== "number") continue;
    if (!Number.isInteger(column) || !Number.isInteger(row)) continue;
    if (column < 0 || column > 3 || row < 0 || row > 3) continue;
    const key = `${column},${row}`;
    if (seen.has(key)) continue;
    seen.add(key);
    regions.push({ column, row });
  }
  return regions;
}

export interface FileRewindPreview {
  files: Array<{ path: string; action: "restore" | "delete" }>;
  token: string;
}

export type BashJobStatus = "running" | "stopping" | "succeeded" | "failed" | "timed_out" | "cancelled";

export interface BashJobSummary {
  jobId: string;
  sessionId: string;
  /** Root session that owns the job; subagent jobs carry the child id in `sessionId`. */
  rootSessionId?: string;
  runId: string;
  agentName: string | null;
  command: string;
  cwd: string;
  status: BashJobStatus;
  elapsedMs: number;
  exitCode: number | null;
  /**
   * Whether the model should be called back when this detached job finishes.
   * Absent on older backends and false for auto-promoted jobs (they resume in-run).
   */
  notifyOnComplete?: boolean;
}

export interface BashJobSnapshot extends BashJobSummary {
  output: string;
  outputTruncated: boolean;
  error: string | null;
  signal?: number | null;
}

export interface BashJobReceipt {
  jobId: string;
  runId: string;
  status: Exclude<BashJobStatus, "running" | "stopping">;
  elapsedMs: number;
  exitCode: number | null;
  finishedAt: number;
}

export type UserContentPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type AssistantContentPart =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; thinkingSignature?: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

export type ToolResultContentPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type AgentMessage =
  | { role: "user"; content: UserContentPart[]; timestamp: number }
  | {
      role: "assistant";
      content: AssistantContentPart[];
      api: ApiProtocol;
      provider: string;
      model: string;
      usage?: TokenUsage;
      stopReason?: StopReason;
      errorMessage?: string;
      timestamp: number;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: ToolResultContentPart[];
      isError: boolean;
      details?: ToolResultDetails;
      timestamp: number;
    };

export type DisplayEntry =
  | {
      kind: "message";
      id: string;
      timestamp: string;
      label?: string;
      message: AgentMessage;
      source?: MessageSource;
    }
  | {
      kind: "bashExecution";
      id: string;
      timestamp: string;
      command: string;
      output: string;
      exitCode?: number;
      cancelled: boolean;
      truncated: boolean;
      fullOutputPath?: string;
      excludeFromContext: boolean;
    }
  | {
      kind: "compaction";
      id: string;
      timestamp: string;
      summary: string;
      tokensBefore: number;
      firstKeptEntryId: string;
      readFiles: string[];
      modifiedFiles: string[];
    }
  | {
      kind: "branchSummary";
      id: string;
      timestamp: string;
      fromId: string;
      summary: string;
    };

export interface ContextStats {
  estimatedTokens: number;
  contextWindow: number;
  usageRatio: number;
  compactionCount: number;
  systemTokens?: number;
  systemPromptTokens?: number;
  toolsTokens?: number;
  messagesTokens?: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
}

export interface SessionSearchHit {
  sessionId: string;
  sessionPath: string;
  cwd: string;
  sessionName: string | null;
  entryId: string;
  branchLeafId: string | null;
  snippet: string;
}

export interface SessionSearchFilters {
  project?: string;
  updatedSince?: string;
  archive: "active" | "archived" | "all";
  archivedSessionIds: string[];
  includeOldBranches: boolean;
}

export interface SessionSearchResult {
  hits: SessionSearchHit[];
  limited: boolean;
  limitReason?: "hits" | "scanBudget" | "sessionCount" | "directoryEntries";
}

export interface SessionSummary {
  sessionId: string;
  sessionPath: string;
  cwd: string;
  projectCwd?: string;
  name?: string;
  previewText: string;
  updatedAt: string;
  entryCount: number;
  hasUserMessage: boolean;
}

export type SessionImportSource = "zcode" | "dsh" | "claude-code" | "codex" | "generic";
export type SessionImportTarget = "original" | "current";

export interface SessionImportSummary {
  id: string;
  title: string;
  cwd: string;
  updatedAt: string;
  messageCount: number;
  preview: string;
  isChild: boolean;
  alreadyImported: boolean;
}

export interface SessionImportScan {
  source: SessionImportSource;
  available: boolean;
  root: string | null;
  error: string | null;
  /** Non-fatal issues (e.g. a DSH session recovered from a truncated tail). */
  warnings: string[];
  sessions: SessionImportSummary[];
}

export interface ImportedSession {
  id: string;
  title: string;
  sessionPath: string;
  cwd: string;
}

export interface SessionImportFailure {
  id: string;
  title: string;
  error: string;
}

export interface SessionImportResult {
  imported: ImportedSession[];
  failed: SessionImportFailure[];
  /** Non-fatal issues (e.g. only a valid prefix of a truncated DSH session was imported). */
  warnings: string[];
}

export type GoalPhase = "active" | "paused" | "blocked" | "complete";

export interface GoalState {
  goalId: string;
  revision: number;
  objective: string;
  phase: GoalPhase;
  roundsUsed: number;
  maxGoalRounds: number;
  blockedCode?: string;
  blockedReason?: string;
  summary?: string;
  createdAt: number;
  updatedAt: number;
  /** Milliseconds accumulated while the goal was in the `active` phase. */
  activeMs?: number;
  /** Start of the current active span; absent while paused, blocked, or complete. */
  activeSince?: number;
}

export interface SessionLoadedState {
  recoveredInputs?: QueuedInput[];
  hasUnknownToolOutcomes?: boolean;
  sessionId: string;
  sessionPath: string;
  cwd: string;
  worktree?: { projectCwd: string; branch: string; baseCommit: string };
  worktreeUnavailable?: boolean;
  name?: string;
  activeLeafId: string | null;
  activeProvider: string;
  activeModelId: string;
  thinkingLevel: ThinkingLevel;
  planMode: boolean;
  /** Per-session prompt purge; absent means off in strict mode. */
  purge?: SessionPurgeState;
  goalState?: GoalState | null;
  todoList?: TodoItem[];
  timelineView?: TimelineView;
  teamView?: TeamView;
  linearEntries: DisplayEntry[];
  totalEntries: number;
  loadWarnings?: string[];
  contextStats: ContextStats;
}

export interface SessionTreeNode {
  id: string;
  parentId: string | null;
  entryType: string;
  timestamp: string;
  previewText: string;
  label?: string;
  isOnActivePath: boolean;
}

export interface SkillInfo {
  name: string;
  description: string;
  location: string;
  source: "global" | "project" | string;
  enabled: boolean;
  /** Non-empty when the skill folder contains broken "symlink checked out as text"
   *  entries (git on Windows without symlink privileges); scripts/data are missing. */
  warning?: string;
}

export interface SkillsOverview {
  globalDir: string;
  projectDir?: string | null;
  skills: SkillInfo[];
}

export interface SkillDocument {
  name: string;
  description: string;
  body: string;
  location: string;
  source: string;
  enabled: boolean;
}

export interface SaveSkillParams {
  name: string;
  description: string;
  body: string;
  scope: "global" | "project";
  cwd?: string;
  originalLocation?: string;
}

export interface ExternalSkillCandidate {
  name: string;
  description: string;
  location: string;
  sourceDir: string;
  alreadyInstalled: boolean;
}

export interface ExternalAgentSkillsGroup {
  agentId: string;
  agentName: string;
  searchedPaths: string[];
  skills: ExternalSkillCandidate[];
}

export interface ImportSkillsParams {
  sources: string[];
  scope: "global" | "project";
  cwd?: string;
  overwrite: boolean;
}

export interface ImportSkillsResult {
  imported: string[];
  skipped: string[];
  errors: string[];
}

export interface PromptTemplateInfo {
  name: string;
  description?: string;
  content: string;
  location: string;
  source: "global" | "project";
}

export interface ResourcesBundle {
  skills: SkillInfo[];
  promptTemplates: PromptTemplateInfo[];
}

export interface WslWorkspaceTarget {
  distribution: string;
  cwd: string;
  executable: string;
}

export interface SshWorkspaceTarget {
  host: string;
  user: string;
  port: number;
  hostKey: string;
  os: "linux" | "windows";
  authMethod: "key" | "password";
  password?: string;
  cwd: string;
  executable: string;
}

export interface RemoteWorkspaceConnection {
  connectionId: string;
  identity: { workspaceProtocol: number; cwd: string; os: string; arch: string };
}

export type WorkspaceAgentEvent =
  | { type: "text"; delta: string }
  | { type: "inspect"; tool: string };

export type WorkspaceAgentStatus = "completed" | "aborted" | "error";

export interface RemoteGitStatus {
  isGitRepo: boolean;
  branch?: string | null;
  files: { path: string; index: string; worktree: string }[];
  omitted?: boolean;
}

export interface CodingToolStatus {
  node: boolean;
  go: boolean;
  rustAnalyzer: boolean;
  typescriptServer: boolean;
  gopls: boolean;
  pyrightLangserver: boolean;
  astGrep: boolean;
  python: boolean;
  debugpy: boolean;
  gh: boolean;
}

export interface InstalledIde {
  id: string;
  name: string;
}

export interface FileTreeNode {
  name: string;
  relPath: string;
  isDir: boolean;
  size?: number;
  children?: FileTreeNode[] | null;
}

export interface FilePreviewPayload {
  relPath: string;
  kind: "text" | "image" | "binary";
  content?: string;
  mimeType?: string;
  size: number;
  truncated: boolean;
  revision?: string;
}

export type NavigationMode =
  | "definition"
  | "references"
  | "text"
  | "typeDefinition"
  | "hover"
  | "symbols"
  | "diagnostics";

export type NavigationFoundMode = "definition" | "references" | "text" | "typeDefinition";

export interface NavigationLocation {
  path: string;
  line: number;
  column: number;
}

export interface NavigationSymbol {
  name: string;
  line: number;
  column: number;
}

export interface NavigationDiagnostic {
  line: number;
  column: number;
  severity: string;
  message: string;
}

export interface NavigationRequest {
  path: string;
  revision: string;
  line: number;
  column: number;
  mode: NavigationMode;
}

export type NavigationErrorStatus =
  | "untrusted"
  | "unsupported"
  | "missingServer"
  | "stale"
  | "invalidPosition"
  | "busy"
  | "timedOut"
  | "unavailable";

export type NavigationResult =
  | { status: "found"; mode: NavigationFoundMode; locations: NavigationLocation[]; omitted: boolean; limited: boolean }
  | { status: "hover"; text: string; limited: boolean }
  | { status: "symbols"; items: NavigationSymbol[]; limited: boolean }
  | { status: "diagnostics"; items: NavigationDiagnostic[]; limited: boolean }
  | { status: NavigationErrorStatus };

export interface GitFileDiff {
  path: string;
  status: string;
  addedLines: number;
  removedLines: number;
  hunks: DiffHunk[];
}

export type PullRequestCheckState = "passed" | "failed" | "pending" | "skipped" | "cancelled" | "unreported";

export interface PullRequestReview {
  repository: string;
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  baseRef: string;
  headRef: string;
  headSha: string;
  localSha: string | null;
  checksState: PullRequestCheckState;
  checks: Array<{ name: string; state: PullRequestCheckState; detail: string }>;
  moreChecks: boolean;
  changedFiles: number;
  files: Array<{ path: string; changeType: string; additions: number; deletions: number }>;
  moreFiles: boolean;
}

export type PullRequestLookup =
  | { status: "found"; review: PullRequestReview }
  | { status: "notFound"; repository: string; branch: string | null }
  | { status: "ambiguous"; repository: string; numbers: number[] }
  | { status: "noRepository" | "unsupportedRemote" | "missingCli" | "needsBranch" | "invalidNumber" | "unauthorized" | "rateLimited" | "timedOut" | "unavailable" };

export interface GitWorkspaceDiff {
  isGitRepo: boolean;
  branch?: string | null;
  headSha?: string | null;
  files: GitFileDiff[];
  staged: GitFileDiff[];
  unstaged: GitFileDiff[];
  commitSnapshot?: string | null;
  commitIssue?: GitReviewIssue | null;
}

export type GitReviewIssue = "notRepositoryRoot" | "detachedHead" | "operationInProgress" | "indexLocked" | "branchChanged" | "headChanged" | "indexChanged" | "unavailable";

export type GitCommitOutcome = { status: "committed"; id: string } | { status: "rejected"; issue: GitReviewIssue };

export type RunErrorKind = "authentication" | "timeout" | "network" | "provider" | "configuration" | "session" | "tool" | "storage" | "internal";

export interface RunReport {
  schemaVersion: number;
  appVersion: string;
  runId: string;
  protocol: ApiProtocol | null;
  errorKind: RunErrorKind | null;
  droppedRows: number;
  rows: import("../lib/runTrace").TraceRow[];
}

export type AgentStreamEvent =
  | { type: "runStarted"; sessionId: string; runId: string }
  | { type: "turnStarted"; turnIndex: number }
  | { type: "inlineBashStart"; command: string; excludeFromContext: boolean }
  | { type: "inlineBashDelta"; delta: string }
  | { type: "messageStart"; entryId: string; role: "assistant" }
  | { type: "textDelta"; contentIndex: number; delta: string }
  | { type: "thinkingStart"; contentIndex: number }
  | { type: "thinkingDelta"; contentIndex: number; delta: string }
  | { type: "toolCallStart"; contentIndex: number; toolCallId: string; toolName: string }
  | { type: "toolCallArgsDelta"; contentIndex: number; partialJson: string }
  | { type: "toolCallReady"; toolCallId: string; toolName: string; arguments: Record<string, unknown> }
  | { type: "toolExecStart"; toolCallId: string; toolName: string }
  | { type: "toolExecOutputDelta"; toolCallId: string; stream: "stdout" | "stderr"; chunk: string }
  | {
      type: "toolExecEnd";
      toolCallId: string;
      toolName: string;
      isError: boolean;
      durationMs: number;
      result: {
        content: ToolResultContentPart[];
        details?: ToolResultDetails;
      };
    }
  | { type: "messageEnd"; entryId: string; usage?: TokenUsage; contextTokens?: number; stopReason: StopReason; api: ApiProtocol; provider: string; modelId: string }
  | { type: "queueUpdated"; steering: QueuedInput[]; followUp: QueuedInput[]; recovered?: QueuedInput[] }
  | { type: "retrying"; attempt: number; maxAttempts: number; delayMs: number; reason: string }
  | { type: "compactionStart"; reason: "auto" | "manual" }
  | { type: "compactionEnd"; entryId: string; summary: string; tokensBefore: number; firstKeptEntryId: string; contextStats?: ContextStats }
  | { type: "planModeChanged"; planMode: boolean }
  | { type: "planReviewRequested"; reviewId: string; title?: string; plan: string }
  | { type: "planReviewResolved"; reviewId: string; approved: boolean }
  | { type: "toolApprovalRequested"; approvalId: string; toolCallId: string; toolName: string; arguments: Record<string, unknown>; projectMcpUrl?: string; windowLabel?: string; observationId?: string; computerAuthorization?: ComputerUseAuthorization; computerFrame?: { observationId: string; window: string; width: number; height: number; data: string } }
  | ComputerUseStatusEvent
  | { type: "toolApprovalResolved"; approvalId: string; approved: boolean }
  | { type: "userQuestionRequested"; runId: string; requestId: string; question: UserQuestion }
  | { type: "userQuestionResolved"; runId: string; requestId: string }
  | { type: "goalUpdated"; goal?: GoalState | null }
  | { type: "todoListUpdated"; todos: TodoItem[] }
  | { type: "timelineUpdated"; sessionId: string; timeline: TimelineView }
  | { type: "teamUpdated"; sessionId: string; team: TeamView }
  | {
      type: "subagentUpdated";
      rootSessionId: string;
      running: number;
      limit: number;
      subagents: SubagentInfo[];
    }
  | { type: "subagentInboxAppended"; sessionId: string; entry: DisplayEntry }
  | { type: "userMessageAppended"; entry: DisplayEntry }
  | { type: "sessionRenamed"; sessionId: string; name: string }
  | { type: "runFinished"; sessionId: string; runId: string; status: "completed" | "aborted" | "error"; error?: string; errorKind?: RunErrorKind };

export type TerminalEvent =
  | { type: "data"; chunk: string }
  | { type: "exit"; exitCode?: number };

export interface UpdateCheckResult {
  currentVersion: string;
  available: boolean;
  version?: string;
  date?: string;
  notes?: string;
  releaseUrl: string;
}

export interface UpdateDownloadResult {
  version: string;
  date?: string;
  notes?: string;
  releaseUrl: string;
}

export interface UpdateInstallResult {
  version: string;
}

export type UpdateDownloadEvent =
  | { event: "started"; contentLength?: number | null; version: string }
  | { event: "progress"; chunkLength: number; downloaded: number; total?: number | null }
  | { event: "finished" };

export interface TrayMenuLabels {
  show: string;
  newSession: string;
  toggleTheme: string;
  quit: string;
}

export interface TrayUiState {
  locale: string;
  theme: "light" | "dark";
  labels: TrayMenuLabels;
}

export interface TrayRunSession {
  sessionId: string;
  title: string;
  cwd: string;
  sessionPath: string;
  updatedAt: string;
  running: boolean;
  waitingApproval: boolean;
  waitingQuestion: boolean;
  jobCount: number;
}

export interface TrayRunStatus {
  runningSessions: number;
  waitingApproval: number;
  waitingQuestion: number;
  runningJobs: number;
  recentSessions: TrayRunSession[];
  activeJobs: BashJobSummary[];
}
