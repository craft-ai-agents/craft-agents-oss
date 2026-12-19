import type { EventSink, RpcServer } from '@craft-agent/server-core/transport'
import { CLIENT_BROWSER_INVOKE } from '@craft-agent/server-core/transport'
import type { ISessionManager, IBrowserPaneManager, ExecutePromptAutomationInput, AdmittedMessage, MessageAdmission } from '@craft-agent/server-core/handlers'
import { RemoteBrowserPaneManager } from './RemoteBrowserPaneManager'
import { validateFilePath, getWorkspaceAllowedDirs } from '@craft-agent/server-core/handlers'
import { createScopedLogger, CONSOLE_LOGGER, type PlatformServices, type Logger } from '@craft-agent/server-core/runtime'
import { basename, dirname, join } from 'path'
import { existsSync } from 'fs'
import { readFile, writeFile, mkdir } from 'fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { type AgentEvent, type AgentCarryOverState, type ChatOptions, getPermissionMode, setPermissionMode, setGuardedModeActiveResolver, clampPermissionMode, planExecutionMode, parsePermissionMode, hydratePreviousPermissionMode, getPermissionModeDiagnostics, type PermissionMode, unregisterSessionScopedToolCallbacks, mergeSessionScopedToolCallbacks, AbortReason, type AuthRequest, type AuthResult, type CredentialAuthRequest, type BrowserPaneFns, generateConversationSummary, resolveKeepBackgroundTasksAlive } from '@craft-agent/shared/agent'
import {
  resolveSessionConnection,
  createBackendFromConnection,
  resolveBackendContext,
  createBackendFromResolvedContext,
  cleanupSourceRuntimeArtifacts,
  providerTypeToAgentProvider,
  type AgentBackend,
  type BackendHostRuntimeContext,
  type PostInitResult,
} from '@craft-agent/shared/agent/backend'
import { getLlmConnection, getLlmConnections, getDefaultThinkingLevel, canSwitchClaudeAccount, resetManagedAnthropicAuthEnvVars, resolveMidStreamBehavior, getPersistedUiLanguage, resolveTitleLanguageName } from '@craft-agent/shared/config'
import type { MidStreamBehavior } from '@craft-agent/shared/config'
import { PrivilegedExecutionBroker } from '@craft-agent/server-core/services'
import { isValidWorkingDirectory } from '../utils/path-validation'
import { InitGate } from '@craft-agent/server-core/domain'
import { i18n } from '@craft-agent/shared/i18n'
import {
  getWorkspaces,
  getWorkspaceByNameOrId,
  loadConfigDefaults,
  loadPreferences,
  migrateLegacyCredentials,
  migrateLegacyLlmConnectionsConfig,
  migrateOrphanedDefaultConnections,
  MODEL_REGISTRY,
  type Workspace,
  type WorkspaceInfo,
} from '@craft-agent/shared/config'
import type { ActiveSessionInfo, ContextUsageSnapshot, PermissionRisk, SessionProcessingStatus } from '@craft-agent/core/types'
import { loadWorkspaceConfig } from '@craft-agent/shared/workspaces'
import {
  // Session persistence functions
  listSessionsAsync as listStoredSessionsAsync,
  loadSession as loadStoredSession,
  saveSession as saveStoredSession,
  createSession as createStoredSession,
  deleteSession as deleteStoredSession,
  updateSessionMetadata,
  canUpdateSdkCwd,
  setPendingPlanExecution as setStoredPendingPlanExecution,
  markCompactionComplete as markStoredCompactionComplete,
  markPendingPlanExecutionDispatched as markStoredPendingPlanExecutionDispatched,
  clearPendingPlanExecution as clearStoredPendingPlanExecution,
  getPendingPlanExecution as getStoredPendingPlanExecution,
  getSessionAttachmentsPath,
  getSessionPath as getSessionStoragePath,
  ensureSessionDir,
  getSessionFilePath,
  readSessionHeader,
  generateSessionId,
  sessionPersistenceQueue,
  getHeaderMetadataSignature,
  writeSessionJsonl,
  serializeSession,
  validateBundle,
  type SessionBundle,
  type DispatchMode,
  type StoredSession,
  type StoredMessage,
  type SessionMetadata,
  type SessionStatus,
  type SessionHeader,
  pickSessionFields,
} from '@craft-agent/shared/sessions'
import { serializeHeaderCredential, loadWorkspaceSources, loadAllSources, getSourcesBySlugs, isSourceUsable, type LoadedSource, type McpServerConfig, getSourcesNeedingAuth, getSourceCredentialManager, TokenRefreshManager } from '@craft-agent/shared/sources'
import { buildTaskSessionContext, listTaskSlugs, loadTaskSpec, parseTaskSpec, taskSubtasks, taskYamlPath, uniqueTaskSlug, type TaskSpec } from '@craft-agent/shared/tasks'
import type { SessionTaskInfo } from '@craft-agent/session-tools-core'
import { createTaskFromSpec, resolveCreateTaskProjectId } from '../tasks'
import { buildPagesToolCallbacks } from '../pages/tool-callbacks'
import { buildPrWatchToolCallbacks } from '../pr-watch/tool-callbacks'
import { prEntryId } from '@craft-agent/shared/pr-watch'
import { getPrAutoFixMonitor, getPrWatchRegistry } from '../handlers/rpc/pr-watch'
import { buildDecisionToolCallbacks } from '../decisions/tool-callbacks'
import { buildServersFromSources as buildServersFromSourcesShared } from '../sources/build-servers'
import { buildMcpSourceToolCallbacks } from '../sources/mcp-source-tool-callbacks'
import { ConfigWatcher, type ConfigWatcherCallbacks } from '@craft-agent/shared/config'
import { toolMetadataStore, getLastApiError } from '@craft-agent/shared/interceptor'
import { isParentTaskTool } from '@craft-agent/shared/utils/toolNames'
import { redactBrowserPasswordFills } from '@craft-agent/shared/agent'
import { restoreFiles } from '@craft-agent/shared/utils/bundle-files'
import { getCredentialManager } from '@craft-agent/shared/credentials'
import { CraftMcpClient, McpClientPool, McpPoolServer } from '@craft-agent/shared/mcp'
import { type Session, type SessionEvent, type FileAttachment, type SendMessageOptions, type UnreadSummary, type RemoteSessionTransferPayload, type ImportRemoteSessionTransferResult, type BackgroundTaskOutput, type StopBackgroundTaskResult, type BoundPr, type PrMonitorState, type ProjectMoveEntry, type ProjectMoveResult, type SessionProjectState, RPC_CHANNELS, generateMessageId } from '@craft-agent/shared/protocol'
import { launchOutputFile, readBackgroundTaskOutput } from './background-task-output'
import { messageToStored, storedToMessage, withoutRetractedMessages, type Message, type StoredAttachment, type ToolDisplayMeta, type TokenUsage } from '@craft-agent/core/types'
import { formatPathsToRelative, formatToolInputPaths, perf, encodeIconToDataUrlAsync, getEmojiIcon, resetSummarizationClient, resolveToolIcon, readFileAttachment, selectSpreadMessages, normalizePath, mapWithConcurrency } from '@craft-agent/shared/utils'
import { loadAllSkills, loadSkillBySlug, invalidateSkillsCache, type LoadedSkill } from '@craft-agent/shared/skills'
import { invalidateContextFileCache } from '@craft-agent/shared/prompts/system'
import { getToolIconsDir, getMiniModel } from '@craft-agent/shared/config'
import { getDefaultSummarizationModel } from '@craft-agent/shared/config/models'
import type { SummarizeCallback } from '@craft-agent/shared/sources'
import { type ThinkingLevel, DEFAULT_THINKING_LEVEL, normalizeThinkingLevel } from '@craft-agent/shared/agent/thinking-levels'
import { evaluateAutoLabels, autoLabelMatchToEntry, newAutoLabelEntries, type AutoLabelMatch } from '@craft-agent/shared/labels/auto'
import { evaluateSemanticLabelsForMessage } from '../decisions/semantic-labels'
import { classifyTurnOutcome, TURN_OUTCOME_ATTENTION_STATUS } from '../decisions/turn-outcome'
import { isSmallTalk, titleNoLongerFits, TITLE_DRIFT_RECENT_MESSAGES } from '../decisions/smart-titles'
import { pickTurnThinkingLevel, recordThinkingFollowUp } from '../decisions/adaptive-thinking'
import { decideMidTurnDelivery, isContinuation } from '../decisions/mid-turn-messages'
import { candidatesUsedBy, collectSuggestionCandidates, formatSuggestionHint, pickSuggestion, suggestionFollowUp, wantsSuggestion, type SuggestionTrace } from '../decisions/suggestions'
import { isDecisionFeatureActive, type DecisionLayerFeature, type DecisionResult } from '@craft-agent/shared/decisions'
import { setLargeResultFilter } from '@craft-agent/shared/utils'
import { buildLargeResultFilter, finishLargeResultExcerpts, noteLargeResultFileUse } from '../decisions/large-results'
import { buildGuardedModeCheck } from '../decisions/guarded-mode'
import { buildSubagentModelPicker } from '../decisions/subagent-models'
import { assessPermissionRisks } from '../decisions/permission-risks'
import { checkAutomationCondition } from '../decisions/automation-condition'
import { listLabels, loadLabelConfig } from '@craft-agent/shared/labels/storage'
import { extractLabelId, resolveSessionLabels, findTaskItemLabelId, LabelEntrySet, canonicalizeSessionLabels, foldsValueCase, type LabelConfig } from '@craft-agent/shared/labels'
import { ensureLabelsExist, ensureTaskItemLabel } from '@craft-agent/shared/labels/crud'
import { loadStatusConfig } from '@craft-agent/shared/statuses/storage'
import { AutomationSystem, createPromptHistoryEntry, appendAutomationHistoryEntry, type AutomationSystemMetadataSnapshot, type PendingPrompt } from '@craft-agent/shared/automations'
import { buildBackendRuntimeSignature, buildRestartRequiredSignature, filterAttachmentsForModelInput } from './runtime-config'
import { validateArchiveTarget } from './archive-guards'
import { RUNTIME_RELEASE_SWEEP_MS, runtimeReleaseBlocker, type RuntimeReleaseState } from './runtime-release'
import { listSessionsPage } from './list-sessions'
import { spawnedSessionOptions, spawnRequestError } from './spawn-options'
import { planProjectMove, type ProjectChange, type ProjectMoveNode } from './project-move'
import { runGit } from '../services/git'
import { addTurnUsage, branchStartTotals, type BranchParent } from './turn-usage'

// Import from server-core domain utilities
import { sanitizeForTitle, shouldActivateBrowserOverlay, normalizeBrowserToolName, rollbackFailedBranchCreation, releaseBrowserOwnershipOnForcedStop } from '@craft-agent/server-core/domain'
import { resizeImageForAPI, resizeIconBuffer } from '@craft-agent/server-core/services'
export { sanitizeForTitle }

// Module-level platform ref — set once during init via setSessionPlatform()
let _platform: PlatformServices | null = null

// Scoped logger — upgraded from console fallback when setSessionPlatform() is called.
// Named `sessionLog` so all ~30 existing call sites remain unchanged.
let sessionLog: Logger = createScopedLogger(CONSOLE_LOGGER, 'session')

export function setSessionPlatform(platform: PlatformServices): void {
  _platform = platform
  sessionLog = createScopedLogger(platform.logger, 'session')
}

interface SessionRuntimeHooks {
  updateBadgeCount: (count: number) => void
  captureException: (error: unknown, context?: { errorSource?: string; sessionId?: string }) => void
  onSessionStarted: () => void
  onSessionStopped: () => void
}

const defaultSessionRuntimeHooks: SessionRuntimeHooks = {
  updateBadgeCount: () => {},
  onSessionStarted: () => {},
  onSessionStopped: () => {},
  captureException: (error, context) => {
    const err = error instanceof Error ? error : new Error(String(error))
    if (_platform?.captureError) {
      _platform.captureError(err)
      return
    }
    sessionLog.error('[runtime-hooks] captureException fallback:', {
      errorSource: context?.errorSource,
      sessionId: context?.sessionId,
      message: err.message,
      stack: err.stack,
    })
  },
}

let sessionRuntimeHooks: SessionRuntimeHooks = defaultSessionRuntimeHooks

export function setSessionRuntimeHooks(hooks: Partial<SessionRuntimeHooks>): void {
  sessionRuntimeHooks = {
    ...sessionRuntimeHooks,
    ...hooks,
  }
}

function buildBackendHostRuntimeContext(): BackendHostRuntimeContext {
  if (!_platform) throw new Error('setSessionPlatform() must be called before session creation')
  return {
    appRootPath: _platform.appRootPath,
    resourcesPath: _platform.resourcesPath,
    isPackaged: _platform.isPackaged,
  }
}

/**
 * Feature flags for agent behavior
 */
export const AGENT_FLAGS = {
  /** Default modes enabled for new sessions */
  defaultModesEnabled: true,
} as const

const MAX_ADMIN_REMEMBER_MINUTES = 60
const MAX_ANNOTATIONS_PER_MESSAGE = 200
const MAX_ANNOTATION_JSON_BYTES = 32 * 1024

// Window during which fs.watch metadata-revert events from our own atomic write
// are ignored, so the watcher does not roll back the in-memory mutation we
// just persisted. See onSessionMetadataChange.
const METADATA_WRITE_GUARD_MS = 5000

/** Chats a project move saves at once: a bulk move of a few hundred finishes well inside an RPC timeout. */
const PROJECT_MOVE_WRITE_CONCURRENCY = 4

/**
 * Text sent to the session when a plan is approved from outside the desktop
 * UI (e.g. Telegram button). Mirrors the English `plan.approved` i18n key
 * used by the desktop flow at `plan-approval-message.ts`. Not localized —
 * the agent reads this, not the end user.
 */
const PLAN_APPROVAL_MESSAGE = 'Plan approved, please execute.'

// validateSpawnAttachmentPath removed — use shared validateFilePath from @craft-agent/server-core/handlers

const PI_TURN_ANCHORS_VERSION = 1
const PI_TURN_ANCHORS_FILE = 'pi-turn-anchors.json'

interface PiTurnAnchorsIndex {
  version: number
  anchors: Record<string, string>
}

function getPiTurnAnchorsPath(sessionPath: string): string {
  return join(sessionPath, 'meta', PI_TURN_ANCHORS_FILE)
}

export async function loadPiTurnAnchors(sessionPath: string): Promise<PiTurnAnchorsIndex> {
  const filePath = getPiTurnAnchorsPath(sessionPath)
  try {
    const raw = await readFile(filePath, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<PiTurnAnchorsIndex>
    const anchors = (parsed.anchors && typeof parsed.anchors === 'object') ? parsed.anchors : {}
    const normalized: Record<string, string> = {}
    for (const [messageId, anchor] of Object.entries(anchors)) {
      if (typeof messageId === 'string' && typeof anchor === 'string' && messageId && anchor) {
        normalized[messageId] = anchor
      }
    }
    return {
      version: PI_TURN_ANCHORS_VERSION,
      anchors: normalized,
    }
  } catch {
    return {
      version: PI_TURN_ANCHORS_VERSION,
      anchors: {},
    }
  }
}

async function getPiTurnAnchor(sessionPath: string, messageId: string): Promise<string | undefined> {
  if (!messageId) return undefined
  const index = await loadPiTurnAnchors(sessionPath)
  return index.anchors[messageId]
}

export async function savePiTurnAnchor(sessionPath: string, messageId: string, anchorId: string): Promise<void> {
  if (!messageId || !anchorId) return

  const index = await loadPiTurnAnchors(sessionPath)
  if (index.anchors[messageId] === anchorId) return

  index.anchors[messageId] = anchorId

  const filePath = getPiTurnAnchorsPath(sessionPath)
  await mkdir(join(sessionPath, 'meta'), { recursive: true })
  await writeFile(filePath, JSON.stringify(index), 'utf-8')
}

/**
 * Copy Pi turn anchors from the source session into the branch session,
 * filtered to the messages actually carried into the branch.
 *
 * Without this, branching a branch is silently lossy: the source branch's
 * sidecar contains no anchors for messages copied from its own parent, so a
 * downstream branch falls back to "full-history fork" — discarding the
 * branch cutoff and producing a session whose visible history doesn't match
 * what the LLM sees. See craft-agents-oss#782.
 */
export async function copyPiTurnAnchorsForBranch(
  sourceSessionPath: string,
  branchSessionPath: string,
  branchedMessageIds: Iterable<string>,
): Promise<void> {
  const index = await loadPiTurnAnchors(sourceSessionPath)
  if (Object.keys(index.anchors).length === 0) return
  const idSet = new Set(branchedMessageIds)
  const filtered: Record<string, string> = {}
  for (const [messageId, anchor] of Object.entries(index.anchors)) {
    if (idSet.has(messageId)) {
      filtered[messageId] = anchor
    }
  }
  if (Object.keys(filtered).length === 0) return
  await mkdir(join(branchSessionPath, 'meta'), { recursive: true })
  await writeFile(
    getPiTurnAnchorsPath(branchSessionPath),
    JSON.stringify({ version: PI_TURN_ANCHORS_VERSION, anchors: filtered }),
    'utf-8',
  )
}

const CLAUDE_TURN_ANCHORS_VERSION = 1
const CLAUDE_TURN_ANCHORS_FILE = 'claude-turn-anchors.json'

interface ClaudeTurnAnchorRecord {
  sdkSessionId: string
  sdkMessageUuid: string
}

interface ClaudeTurnAnchorsIndex {
  version: number
  anchors: Record<string, ClaudeTurnAnchorRecord>
}

function getClaudeTurnAnchorsPath(sessionPath: string): string {
  return join(sessionPath, 'meta', CLAUDE_TURN_ANCHORS_FILE)
}

function isClaudeMessageUuid(turnId: string): boolean {
  return /^msg_[A-Za-z0-9]+$/.test(turnId)
}

async function loadClaudeTurnAnchors(sessionPath: string): Promise<ClaudeTurnAnchorsIndex> {
  const filePath = getClaudeTurnAnchorsPath(sessionPath)
  try {
    const raw = await readFile(filePath, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<ClaudeTurnAnchorsIndex>
    const anchors = (parsed.anchors && typeof parsed.anchors === 'object') ? parsed.anchors : {}
    const normalized: Record<string, ClaudeTurnAnchorRecord> = {}

    for (const [messageId, value] of Object.entries(anchors)) {
      if (!messageId || typeof messageId !== 'string') continue
      if (!value || typeof value !== 'object') continue
      const sdkSessionId = (value as { sdkSessionId?: unknown }).sdkSessionId
      const sdkMessageUuid = (value as { sdkMessageUuid?: unknown }).sdkMessageUuid
      if (typeof sdkSessionId === 'string' && sdkSessionId && typeof sdkMessageUuid === 'string' && sdkMessageUuid) {
        normalized[messageId] = { sdkSessionId, sdkMessageUuid }
      }
    }

    return {
      version: CLAUDE_TURN_ANCHORS_VERSION,
      anchors: normalized,
    }
  } catch {
    return {
      version: CLAUDE_TURN_ANCHORS_VERSION,
      anchors: {},
    }
  }
}

async function getClaudeTurnAnchor(sessionPath: string, messageId: string): Promise<ClaudeTurnAnchorRecord | undefined> {
  if (!messageId) return undefined
  const index = await loadClaudeTurnAnchors(sessionPath)
  return index.anchors[messageId]
}

async function saveClaudeTurnAnchor(
  sessionPath: string,
  messageId: string,
  sdkSessionId: string,
  sdkMessageUuid: string,
): Promise<void> {
  if (!messageId || !sdkSessionId || !sdkMessageUuid) return

  const index = await loadClaudeTurnAnchors(sessionPath)
  const previous = index.anchors[messageId]
  if (previous && previous.sdkSessionId === sdkSessionId && previous.sdkMessageUuid === sdkMessageUuid) return

  index.anchors[messageId] = {
    sdkSessionId,
    sdkMessageUuid,
  }

  const filePath = getClaudeTurnAnchorsPath(sessionPath)
  await mkdir(join(sessionPath, 'meta'), { recursive: true })
  await writeFile(filePath, JSON.stringify(index), 'utf-8')
}

/**
 * Build MCP and API servers from sources using the new unified modules.
 * Handles credential loading and server building in one step.
 * When auth errors occur, updates source configs to reflect actual state.
 *
 * @param sources - Sources to build servers for
 * @param sessionPath - Optional path to session folder for saving large API responses
 * @param tokenRefreshManager - Optional TokenRefreshManager for OAuth token refresh
 */
/**
 * Session-flavored wrapper around the shared builder: keeps the ~7 existing
 * call sites unchanged while routing logs through sessionLog. The
 * implementation lives in ../sources/build-servers.ts so the pages action
 * executor uses the exact same credential path.
 */
async function buildServersFromSources(
  sources: LoadedSource[],
  sessionPath?: string,
  tokenRefreshManager?: TokenRefreshManager,
  summarize?: SummarizeCallback
) {
  return buildServersFromSourcesShared(sources, sessionPath, tokenRefreshManager, summarize, sessionLog)
}

/**
 * Result of expired-credential refresh.
 */
interface RefreshExpiredCredentialsResult {
  /** Number of sources whose tokens were successfully refreshed */
  refreshedCount: number
  /** Sources that failed to refresh (for warning display) */
  failedSources: Array<{ slug: string; reason: string }>
}

/**
 * Refresh expired OAuth / renew-endpoint tokens for the given sources.
 *
 * Side effects (carried by `TokenRefreshManager.ensureFreshToken`):
 * - Success: source.config.isAuthenticated = true (in-memory + on disk).
 * - Failure: source.config.isAuthenticated = false + connectionStatus = 'needs_auth'
 *   (in-memory + on disk), so isSourceUsable() returns false and the source is
 *   excluded from intendedSlugs by callers.
 *
 * The caller is responsible for building servers AFTER this returns — that way
 * a single fresh build sees the correct credentials and the correct usable set.
 * Issue #710.
 */
async function refreshExpiredCredentials(
  sources: LoadedSource[],
  tokenRefreshManager: TokenRefreshManager
): Promise<RefreshExpiredCredentialsResult> {
  sessionLog.debug('[OAuth] Checking if any tokens need refresh')

  const needRefresh = await tokenRefreshManager.getSourcesNeedingRefresh(sources)
  if (needRefresh.length === 0) {
    return { refreshedCount: 0, failedSources: [] }
  }

  sessionLog.debug(`[OAuth] Refreshing ${needRefresh.length} source(s): ${needRefresh.map(s => s.config.slug).join(', ')}`)

  const { refreshed, failed } = await tokenRefreshManager.refreshSources(needRefresh)

  const failedSources = failed.map(({ source, reason }) => ({
    slug: source.config.slug,
    reason,
  }))

  return { refreshedCount: refreshed.length, failedSources }
}

/**
 * Resolve tool display metadata for a tool call.
 * Returns metadata with base64-encoded icon for viewer compatibility.
 *
 * @param toolName - Tool name from the event (e.g., "Skill", "mcp__linear__list_issues")
 * @param toolInput - Tool input (used for Skill tool to get skill identifier)
 * @param workspaceRootPath - Path to workspace for loading skills/sources
 * @param sources - Loaded sources for the workspace
 */
const BROWSER_TOOL_ICON_FILENAME = 'chrome.svg'
let browserToolIconDataUrlCache: string | null | undefined

async function getBrowserToolIconDataUrl(): Promise<string | undefined> {
  // Cache miss sentinel: undefined means "not computed yet"
  if (browserToolIconDataUrlCache !== undefined) {
    return browserToolIconDataUrlCache ?? undefined
  }

  try {
    const iconCandidates = [
      join(getToolIconsDir(), BROWSER_TOOL_ICON_FILENAME),
      // Dev fallback (before sync to ~/.craft-agent/tool-icons)
      join(process.cwd(), 'apps', 'electron', 'resources', 'tool-icons', BROWSER_TOOL_ICON_FILENAME),
      // Packaged fallback (app resources)
      join(process.resourcesPath, 'tool-icons', BROWSER_TOOL_ICON_FILENAME),
    ]

    for (const iconPath of iconCandidates) {
      if (!existsSync(iconPath)) continue
      const encoded = await encodeIconToDataUrlAsync(iconPath, { resize: resizeIconBuffer })
      if (encoded) {
        browserToolIconDataUrlCache = encoded
        return encoded
      }
    }

    browserToolIconDataUrlCache = null
  } catch {
    browserToolIconDataUrlCache = null
  }

  return browserToolIconDataUrlCache ?? undefined
}

async function resolveToolDisplayMeta(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  workspaceRootPath: string,
  sources: LoadedSource[]
): Promise<ToolDisplayMeta | undefined> {
  // Check if it's an MCP tool (format: mcp__<serverSlug>__<toolName>)
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__')
    if (parts.length >= 3) {
      const serverSlug = parts[1]
      const toolSlug = parts.slice(2).join('__')

      // Internal MCP server tools (session)
      const internalMcpServers: Record<string, Record<string, string>> = {
        'session': {
          'SubmitPlan': 'Submit Plan',
          'call_llm': 'LLM Query',
          'config_validate': 'Validate Config',
          'skill_validate': 'Validate Skill',
          'mermaid_validate': 'Validate Mermaid',
          'source_test': 'Test Source',
          'source_oauth_trigger': 'OAuth',
          'source_google_oauth_trigger': 'Google Auth',
          'source_slack_oauth_trigger': 'Slack Auth',
          'source_microsoft_oauth_trigger': 'Microsoft Auth',
          'source_credential_prompt': 'Enter Credentials',
          'transform_data': 'Transform Data',
          'render_template': 'Render Template',
          'update_user_preferences': 'Update Preferences',
          'send_developer_feedback': 'Send Feedback',
          'browser_tool': 'Browser',
        },
      }

      const internalServer = internalMcpServers[serverSlug]
      if (internalServer) {
        const displayName = internalServer[toolSlug]
        if (displayName) {
          const normalizedBrowserTool = normalizeBrowserToolName(toolSlug)
          return {
            displayName,
            iconDataUrl: normalizedBrowserTool ? await getBrowserToolIconDataUrl() : undefined,
            category: 'native' as const,
          }
        }
      }

      // External source tools
      let sourceSlug = serverSlug

      // Special case: api-bridge server embeds source slug in tool name as "api_{slug}"
      // e.g., mcp__api-bridge__api_stripe → sourceSlug = "stripe"
      if (sourceSlug === 'api-bridge' && toolSlug.startsWith('api_')) {
        sourceSlug = toolSlug.slice(4)
      }

      const source = sources.find(s => s.config.slug === sourceSlug)
      if (source) {
        // Try file-based icon first, fall back to emoji icon from config
        const iconDataUrl = source.iconPath
          ? await encodeIconToDataUrlAsync(source.iconPath, { resize: resizeIconBuffer })
          : getEmojiIcon(source.config.icon)
        return {
          displayName: source.config.name,
          iconDataUrl,
          description: source.config.tagline,
          category: 'source' as const,
        }
      }
    }
    return undefined
  }

  // Check if it's the Skill tool
  if (toolName === 'Skill' && toolInput) {
    // Skill input has 'skill' param with format: "skillSlug" or "workspaceId:skillSlug"
    const skillParam = toolInput.skill as string | undefined
    if (skillParam) {
      // Extract skill slug (remove workspace prefix if present)
      const skillSlug = skillParam.includes(':') ? skillParam.split(':').pop() : skillParam
      if (skillSlug) {
        // Load skills and find the one being invoked
        try {
          const skills = loadAllSkills(workspaceRootPath)
          const skill = skills.find(s => s.slug === skillSlug)
          if (skill) {
            // Try file-based icon first, fall back to emoji icon from metadata
            const iconDataUrl = skill.iconPath
              ? await encodeIconToDataUrlAsync(skill.iconPath, { resize: resizeIconBuffer })
              : getEmojiIcon(skill.metadata.icon)
            return {
              displayName: skill.metadata.name,
              iconDataUrl,
              description: skill.metadata.description,
              category: 'skill' as const,
            }
          }
        } catch {
          // Skills loading failed, skip
        }
      }
    }
    return undefined
  }

  // CLI tool icon resolution for Bash commands
  // Parses the command string to detect known tools (git, npm, docker, etc.)
  // and resolves their brand icon from ~/.craft-agent/tool-icons/
  if (toolName === 'Bash' && toolInput?.command) {
    try {
      const toolIconsDir = getToolIconsDir()
      const match = resolveToolIcon(String(toolInput.command), toolIconsDir)
      if (match) {
        return {
          displayName: match.displayName,
          iconDataUrl: match.iconDataUrl,
          category: 'native' as const,
        }
      }
    } catch {
      // Icon resolution is best-effort — never crash the session for it
    }
  }

  // Native browser tool names (with Chrome icon)
  const normalizedBrowserToolName = normalizeBrowserToolName(toolName)
  if (normalizedBrowserToolName) {
    const browserDisplayName = normalizedBrowserToolName
      .split('_')
      .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join(' ')
      .replace(/^browser\s+/i, 'Browser ')

    return {
      displayName: browserDisplayName,
      iconDataUrl: await getBrowserToolIconDataUrl(),
      category: 'native' as const,
    }
  }

  // Native tool display names (no icons - UI handles these with built-in icons)
  // This ensures toolDisplayMeta is always populated for consistent display
  const nativeToolNames: Record<string, string> = {
    'Read': 'Read',
    'Write': 'Write',
    'Edit': 'Edit',
    'Bash': 'Terminal',
    'Grep': 'Search',
    'Glob': 'Find Files',
    'Task': 'Agent',
    'Agent': 'Agent',
    'WebFetch': 'Fetch URL',
    'WebSearch': 'Web Search',
    'TodoWrite': 'Update Todos',
    'NotebookEdit': 'Edit Notebook',
    'KillShell': 'Kill Shell',
    'TaskOutput': 'Task Output',
  }

  const nativeDisplayName = nativeToolNames[toolName]
  if (nativeDisplayName) {
    return {
      displayName: nativeDisplayName,
      category: 'native' as const,
    }
  }

  // Unknown tool - no display metadata (will fall back to tool name in UI)
  return undefined
}

/** Agent type - unified backend interface for all providers */
type AgentInstance = AgentBackend

/**
 * Status of a background task in the main-process registry.
 * - `running`   — backgrounded and no terminal notification seen yet.
 * - `completed`/`failed`/`stopped` — a real SDK task_notification arrived.
 * - `orphaned`  — the turn that owned the task ended before a terminal
 *   notification arrived. With the (default) per-turn subprocess model the task
 *   almost certainly died with the subprocess, so reporting it as still
 *   "running" would be a lie. Once WS2 keep-alive is enabled these are no longer
 *   produced because the query outlives the turn.
 */
type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'orphaned'

/** A background task tracked from launch, for cross-subprocess status queries. */
interface RunningBackgroundTask {
  taskId: string
  toolUseId?: string
  intent?: string
  /** ms timestamp when the task was backgrounded */
  startTime: number
  /** ms timestamp of the last task_progress notification, if any */
  lastProgressAt?: number
  /** elapsed seconds from the most recent progress notification, if any */
  elapsedSeconds?: number
  status: BackgroundTaskStatus
  /** ms timestamp when the task reached a terminal/orphaned status */
  completedAt?: number
  /** turn that launched the task (used to orphan on that turn's completion) */
  turnId?: string
  /** Workflow run id (wf_...) — set when this task is a Workflow launch. */
  workflowId?: string
  /** Count of workflow sub-agents completed so far (Workflow tasks only). */
  agentsCompleted?: number
  /** What the session's agent launched: a background agent, a Workflow, a Bash command, or another task (Monitor, MCP...). */
  kind?: 'agent' | 'workflow' | 'shell' | 'task'
  /**
   * A completion for a task this session's agent did not launch (typically a subagent's own
   * background task). Its start time is unknown, and it never wakes the session.
   */
  untracked?: boolean
  /** The session's own task, but its launch was not seen: the start time is unknown. */
  startUnknown?: boolean
  /** The user stopped it from its chip: its `stopped` completion is expected, so it wakes nothing. */
  stopRequestedAt?: number
}

interface ManagedSession {
  id: string
  workspace: Workspace
  agent: AgentInstance | null  // Lazy-loaded - null until first message
  messages: Message[]
  isProcessing: boolean
  /** Set when user requests stop - allows event loop to drain before clearing isProcessing */
  stopRequested?: boolean
  lastMessageAt: number
  streamingText: string
  /** Identity of the unfinished assistant text, used for retry discard boundaries. */
  streamingTurnId?: string
  // Incremented each time a new message starts processing.
  // Used to detect if a follow-up message has superseded the current one (stale-request guard).
  processingGeneration: number
  // NOTE: Parent-child tracking state (pendingTools, parentToolStack, toolToParentMap,
  // pendingTextParent) has been removed. CraftAgent now provides parentToolUseId
  // directly on all events using the SDK's authoritative parent_tool_use_id field.
  // See: packages/shared/src/agent/tool-matching.ts
  // Session name (user-defined or AI-generated)
  name?: string
  /** Last title the app set (initial or AI); a different `name` means the user or an external edit renamed it. */
  autoTitle?: string
  /** Smart titles: the first message was small talk, so the next request gets the title. */
  titleDeferred?: boolean
  /** Smart titles: user-message count at the last drift check. */
  titleCheckedAtUserCount?: number
  isFlagged: boolean
  /** Whether this session is archived */
  isArchived?: boolean
  /** Timestamp when session was archived (for retention policy) */
  archivedAt?: number
  /** Permission mode for this session ('safe', 'ask', 'guarded', 'allow-all') */
  permissionMode?: PermissionMode
  /** Previous permission mode (preserved across restarts for session_state modeTransition context) */
  previousPermissionMode?: PermissionMode
  /** Centralized MCP client pool for this session's source connections */
  mcpPool?: McpClientPool
  /** HTTP MCP server exposing pool tools to external SDK subprocesses */
  poolServer?: McpPoolServer
  // SDK session ID for conversation continuity
  sdkSessionId?: string
  /** Accept & Compact state; persisted with the session header. */
  pendingPlanExecution?: StoredSession['pendingPlanExecution']
  // Token usage for display
  tokenUsage?: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    contextTokens: number
    costUsd: number
    cacheReadTokens?: number
    cacheCreationTokens?: number
    /** Model's context window size in tokens (from SDK modelUsage) */
    contextWindow?: number
    /** Current occupancy, separate from cumulative/billable counters. */
    contextUsage?: ContextUsageSnapshot
    /** Backend running totals already counted into costUsd/outputTokens (see `addTurnUsage`). */
    lastRunningTotals?: { costUsd: number; outputTokens: number }
  }
  // Session status (user-controlled) - determines open vs closed
  // Dynamic status ID referencing workspace status config
  sessionStatus?: string
  // Read/unread tracking - ID of last message user has read
  lastReadMessageId?: string
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean
  // Per-session source selection (slugs of enabled sources)
  enabledSourceSlugs?: string[]
  // Labels applied to this session (additive tags, many-per-session)
  labels?: string[]
  // Workspace-scoped project binding (undefined = unbound)
  projectId?: string
  projectOverride?: true
  // Parent session id — when set, this session is a subtask of the parent (undefined = top-level task)
  parentSessionId?: string
  // Kanban board column id ('todo' | 'in-progress' | 'done'); independent of sessionStatus
  kanbanColumn?: string
  // Tasks Conductor: slug of the task spec this session belongs to (orchestrator + child nodes)
  taskSlug?: string
  // Tasks Conductor: id of the run that spawned this child session (child nodes only)
  taskRunId?: string
  // Tasks Conductor: id of the DAG node this child session executes (child nodes only)
  taskNodeId?: string
  // Tasks Conductor: total DAG node count (orchestrator only) — stable board progress denominator
  taskNodeCount?: number
  // Tasks Conductor: hidden generate-time orchestrator awaiting validated adoption (off the board)
  taskDraft?: boolean
  // Tasks Conductor: fingerprint of the task context last sent to this task session's agent
  taskContextFingerprint?: string
  // Working directory for this session (used by agent for bash commands)
  workingDirectory?: string
  // SDK cwd for session storage - set once at creation, never changes.
  // Ensures SDK can find session transcripts regardless of workingDirectory changes.
  sdkCwd?: string
  // Shared viewer URL (if shared via viewer)
  sharedUrl?: string
  // Shared session ID in viewer (for revoke)
  sharedId?: string
  // Model to use for this session (overrides global config if set)
  model?: string
  // LLM connection slug for this session (locked after first message)
  llmConnection?: string
  // Whether the connection is locked (cannot be changed after first agent creation)
  connectionLocked?: boolean
  // Thinking level for this session ('off', 'think', 'max')
  thinkingLevel?: ThinkingLevel
  // Coding mode: lean coding prompt + session-tool profile (fixed once the session has messages)
  codingMode?: boolean
  // Coding mode: PRs pinned to this session (chat-header PR carousel; see pr_bind / pr_unbind)
  boundPrs?: BoundPr[]
  // Coding mode: per-PR monitor state (auto-fix toggle + what it last acted on), keyed by PR id
  prMonitors?: Record<string, PrMonitorState>
  // System prompt preset for mini agents ('default' | 'mini')
  systemPromptPreset?: 'default' | 'mini' | string
  // Role/type of the last message (for badge display without loading messages)
  lastMessageRole?: 'user' | 'assistant' | 'plan' | 'tool' | 'error'
  // ID of the last final (non-intermediate) assistant message - pre-computed for unread detection
  lastFinalMessageId?: string
  // Turn baseline: last final assistant message ID at turn start (runtime-only, not persisted)
  turnStartFinalMessageId?: string
  // External session metadata updates seen while processing (applied after turn stop)
  pendingExternalMetadata?: SessionHeader
  // Guard: suppress external metadata revert after programmatic writes (setSessionStatus/setSessionLabels).
  // fs.watch fires during atomic write (unlink+rename) and can read stale data, reverting in-memory state.
  _metadataWriteGuardUntil?: number
  // Whether an async operation is ongoing (sharing, updating share, revoking, title regeneration)
  // Used for shimmer effect on session title
  isAsyncOperationOngoing?: boolean
  // Preview of first user message (for sidebar display fallback)
  preview?: string
  // When the session was first created (ms timestamp from JSONL header)
  createdAt?: number
  // Total message count (pre-computed in JSONL header for fast list loading)
  messageCount?: number
  // Message queue for handling new messages while processing
  // When a message arrives during processing, we interrupt and queue
  messageQueue: Array<{
    message: string
    attachments?: FileAttachment[]
    storedAttachments?: StoredAttachment[]
    options?: SendMessageOptions
    messageId?: string  // Pre-generated ID for matching with UI
    optimisticMessageId?: string  // Frontend's ID for reliable event matching
    /**
     * Mid-turn messages: replay together with this earlier entry (same request). A reference, not
     * a flag, so an entry spliced in between (a recovered steer) never gets merged by position.
     */
    mergeWith?: object
    /** Mid-turn messages: the pending continuation check that may set `mergeWith`. */
    continuationCheck?: Promise<void>
  }>
  /**
   * Replays of the queue that are due but haven't claimed the session yet (see
   * `reserveQueueReplay`). While there is one, a message sent to the idle session is queued behind
   * the queued messages instead of starting a turn ahead of them.
   */
  pendingQueueReplays?: number
  // Original host payloads for backends that can return undelivered text steers.
  // Runtime-only; Pi's native steering does not opt into an acknowledgement protocol.
  acceptedSteers?: Map<string, ManagedSession['messageQueue'][number]>
  // Map of taskId -> output info for background task results
  backgroundTaskOutputs: Map<string, { outputFile: string; summary: string; status: string; completedAt: number }>
  // Registry of background tasks (running + recently-terminal) for this session.
  // Unlike backgroundTaskOutputs (which only stores COMPLETED tasks for output
  // retrieval), this tracks tasks from the moment they are backgrounded, so a
  // cross-subprocess "status?" query can enumerate what is actually live. The
  // SDK's in-subprocess task tools cannot answer this: their state dies with the
  // subprocess at turn end, so this main-process registry is the real source of
  // truth for background-task status. See RunningBackgroundTask.
  backgroundTaskRegistry: Map<string, RunningBackgroundTask>
  // Whether messages have been loaded from disk (for lazy loading)
  messagesLoaded: boolean
  // Pending auth request tracking (for unified auth flow)
  pendingAuthRequestId?: string
  pendingAuthRequest?: AuthRequest
  // Auth retry tracking (for mid-session token expiry)
  // Store last sent message/attachments to enable retry after token refresh
  lastSentMessage?: string
  // IDs of the user bubbles the last send stands for (several for a merged replay); the auth retry
  // removes exactly these before resending.
  lastSentMessageIds?: string[]
  // Merged replays in flight: first entry's message ID → IDs of every bubble it replays.
  replayMergedIds?: Map<string, string[]>
  lastSentAttachments?: FileAttachment[]
  lastSentStoredAttachments?: StoredAttachment[]
  lastSentOptions?: SendMessageOptions
  // Flag to prevent infinite retry loops (reset at start of each sendMessage)
  authRetryAttempted?: boolean
  // Flag indicating auth retry is in progress (to prevent complete handler from interfering)
  authRetryInProgress?: boolean
  // Whether this session is hidden from session list (e.g., mini edit sessions)
  hidden?: boolean
  // Nobody answers prompts here (CLI runs); in memory only. See isAttendedSession.
  unattended?: boolean
  // Incremented by every Stop (cancelProcessing). A turn captures it when it starts: a risk-badge
  // prompt or a turn start that sees it change was stopped meanwhile.
  stopEpoch?: number
  branchFromMessageId?: string
  // Branch context strategy:
  // - sdk-fork: provider-level fork from parent SDK session
  // - seeded-fresh-session: fresh backend session seeded with transcript up to branch cutoff
  branchContextStrategy?: 'sdk-fork' | 'seeded-fresh-session'
  // Parent session's SDK session ID (used only when branchContextStrategy === 'sdk-fork')
  branchFromSdkSessionId?: string
  // Parent session's storage path (used only when branchContextStrategy === 'sdk-fork')
  branchFromSessionPath?: string
  // Parent session's sdkCwd — needed so the fork subprocess uses the correct
  // ~/.claude/projects/{cwd-hash}/ directory to find the parent's session file.
  branchFromSdkCwd?: string
  // SDK assistant message UUID at the branch point — used as resumeSessionAt
  // to trim the forked conversation at the branch point.
  branchFromSdkTurnId?: string
  // One-shot flag for seeded branch mode - set true after first turn seed injection.
  branchSeedApplied?: boolean
  // One-shot hidden summary injected on the first turn after a remote transfer.
  transferredSessionSummary?: string
  // Whether the transferred-session summary has already been injected.
  transferredSessionSummaryApplied?: boolean
  // Continued from another session: its summary is still being generated (continueSessionInNewSession).
  // The first turn waits for it, at most HANDOFF_SUMMARY_WAIT_MS. Not persisted.
  pendingHandoffSummary?: Promise<void>
  // Token refresh manager for OAuth token refresh with rate limiting
  tokenRefreshManager: TokenRefreshManager
  // Metadata for sessions created by automations
  triggeredBy?: { automationName?: string; automationId?: string; event?: string; timestamp?: number; depth?: number }
  // Promise that resolves when the agent instance is ready (for title gen to await)
  agentReady?: Promise<void>
  agentReadyResolve?: () => void
  // Per-session env overrides for SDK subprocess (e.g., ANTHROPIC_BASE_URL).
  // Stored on managed session so it persists across agent recreations (auth-retry, etc.)
  envOverrides?: Record<string, string>
  // Runtime-affecting backend config signature captured when the live agent was created/refreshed.
  backendRuntimeSignature?: string
  /**
   * Signature over fields that cannot be propagated via `update_runtime_config`
   * (see `runtime-config.ts:buildRestartRequiredSignature`). When this drifts,
   * the agent must be disposed + recreated rather than refreshed in place.
   */
  backendRestartSignature?: string
  /**
   * Runtime-only: what the disposed agent held in memory ("Always Allow" answers, seen sources),
   * restored into the session's next agent (disposeManagedAgentRuntime → getOrCreateAgent).
   */
  agentCarryOver?: AgentCarryOverState
  /** Runtime-only: last turn start/end or agent event, for the idle runtime release (runtime-release.ts). */
  lastRuntimeActivityAt?: number
  // Whether the previous turn was interrupted (for context injection on next message).
  // Ephemeral — not persisted to disk. Cleared after one-shot injection.
  wasInterrupted?: boolean
  /**
   * Runtime-only: Pi SDK message id → Craft assistant message id.
   * Populated when a `text_complete` arrives carrying `sdkMessageId`, and read
   * when the follow-up `pi_turn_anchor` event arrives (deferred by one microtask
   * so the SDK's session-manager has updated its leaf — see craft-agents-oss#782).
   * Capped at PI_SDK_MESSAGE_ID_CACHE_LIMIT to bound memory in long sessions.
   */
  piSdkMessageToCraftMessage?: Map<string, string>
  // Source-activation auto-retry (craft-agents-oss#804). When a source activates
  // mid-turn, we re-send the original message with a "[<slug> activated]" suffix
  // after a short delay. The pending slot lets `sendMessage` dedup a duplicate
  // RPC from a legacy renderer that still ships the client-side auto_retry.
  autoRetryTimer?: ReturnType<typeof setTimeout>
  autoRetryPending?: {
    content: string
    deadlineMs: number
    /** True after the first matching sendMessage consumes the slot; later matches drop. */
    committed: boolean
  }
  /**
   * Exact content of the server's own auto-retry, set just before it calls sendMessage so the
   * retry is recognised: it runs hidden (the user already sees their message and the activation)
   * and triggers no per-message decision points.
   */
  pendingActivationResend?: string
  /** Messages steered into the running turn; an auto-retry carries them after the original request. */
  turnSteers?: string[]
  /** Thinking level adaptive thinking chose for the current request; an auto-retry keeps it. */
  turnThinkingOverride?: ThinkingLevel | null
  /**
   * The current request began with a message the user sent, not an app-generated hidden one (a
   * background-task wake-up). Source-activation and auth retries keep it.
   */
  turnFromUser?: boolean
  /** Suggestion hint sent with the current request; an auth retry sends it again. */
  turnSuggestionHint?: string | null
  /** Task context sent with the current request; an auth retry sends it again. */
  turnTaskContext?: string | null
  /** Adaptive thinking's answer for the last user turn, for the next turn's `corrected`/`accepted` follow-up. */
  thinkingTrace?: DecisionResult
  /** Suggestions answer for the current request and the candidates it used, for the follow-up line. */
  suggestionTrace?: { trace: SuggestionTrace; used: Set<string> }
}

const PI_SDK_MESSAGE_ID_CACHE_LIMIT = 256

export interface AutoRetryPendingHost {
  autoRetryPending?: {
    content: string
    deadlineMs: number
    committed: boolean
  }
}

export function claimAutoRetryPending(
  host: AutoRetryPendingHost,
  message: string,
  nowMs = Date.now(),
): 'send' | 'drop' {
  const pending = host.autoRetryPending
  if (pending && message === pending.content) {
    if (nowMs < pending.deadlineMs) {
      if (pending.committed) return 'drop'
      pending.committed = true
      return 'send'
    }
    host.autoRetryPending = undefined
    return 'send'
  }

  if (pending && nowMs >= pending.deadlineMs) {
    host.autoRetryPending = undefined
  }

  return 'send'
}

/**
 * Most-recent non-empty user message content, for the source-activation auto-retry
 * fallback (bugfix/session-continuation). The per-turn capture
 * (`getCurrentTurnUserMessage`) can come back empty — an empty/attachment-only turn,
 * or a capture that raced turn teardown — which used to strand the session: the
 * activation ended the turn but nothing was re-sent. Falling back to the last
 * persisted user message keeps the turn continuing, while preserving the "no bogus
 * empty resend" intent (returns '' only when there is genuinely nothing to resend).
 */
export function lastUserMessageContent(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      return m.content
    }
  }
  return ''
}

/**
 * The source-activation auto-retry. `plain` is the original request plus the `[<slug> activated]`
 * suffix (also what a legacy renderer's own retry sends, so it is the dedupe key). `retry` is what
 * the server sends: corrections steered into the turn follow the original request, so the latest
 * instruction the model reads is the corrected one, not the request it replaced.
 */
export function buildActivationRetryMessage(original: string, steers: readonly string[], sourceSlug: string): { plain: string; retry: string } {
  const suffix = `[${sourceSlug} activated]`
  const plain = `${original}\n\n${suffix}`
  const kept = steers.filter(text => text.trim())
  return { plain, retry: kept.length > 0 ? `${original}\n\n${kept.join('\n\n')}\n\n${suffix}` : plain }
}

/** Longest chain of automation-created sessions that may trigger further automations (loop guard). */
export const MAX_AUTOMATION_CHAIN_DEPTH = 3

/**
 * Whether someone can answer a prompt in this session: not an automation, task-run, hidden, mini
 * or unattended session. `unattended` marks `craft run` sessions and is inherited by sessions an
 * unattended session spawns (not by subtasks a user adds under it).
 */
export function isAttendedSession(managed: ManagedSession): boolean {
  return !(managed.triggeredBy || managed.taskRunId || managed.taskSlug || managed.hidden || managed.unattended
    || managed.systemPromptPreset === 'mini')
}

/**
 * Whether the session's conversation has started. The agent's system prompt is fixed from then on
 * (Claude pins it per SDK session), so per-session settings that shape it,
 * like coding mode, can only change before this.
 */
export function hasConversationStarted(managed: Pick<ManagedSession, 'sdkSessionId' | 'messageCount' | 'messages'>): boolean {
  return !!managed.sdkSessionId
    || (managed.messageCount ?? 0) > 0
    || managed.messages.some(m => m.role === 'user')
}

/**
 * Create a ManagedSession from any session-like source (SessionMetadata, SessionConfig, StoredSession).
 * Spreads all matching fields from the source so new persistent fields automatically propagate.
 * Runtime-only fields get sensible defaults.
 */
export function createManagedSession(
  source: { id: string } & Partial<ManagedSession>,
  workspace: Workspace,
  overrides?: Partial<ManagedSession>,
): ManagedSession {
  const s = source as Record<string, unknown>
  const sourceFields = Object.fromEntries(
    Object.entries(s).filter(([, v]) => v !== undefined)
  ) as Partial<ManagedSession>

  if ('thinkingLevel' in sourceFields) {
    // TODO: Remove legacy 'think' normalization after old persisted session
    // headers have realistically aged out across upgrades.
    const normalizedThinkingLevel = normalizeThinkingLevel(sourceFields.thinkingLevel)
    if (normalizedThinkingLevel) {
      sourceFields.thinkingLevel = normalizedThinkingLevel
    } else {
      delete sourceFields.thinkingLevel
    }
  }

  const managed = {
    // Spread all session-like fields from source (id, name, permissionMode, labels, model, etc.)
    // This ensures new persistent fields automatically flow through without manual copying.
    ...sourceFields,
    // Runtime-only defaults (not persisted)
    workspace,
    agent: null,
    messages: [],
    isProcessing: false,
    lastMessageAt: (s.lastMessageAt ?? s.lastUsedAt ?? Date.now()) as number,
    streamingText: '',
    processingGeneration: 0,
    isFlagged: (s.isFlagged ?? false) as boolean,
    messageQueue: [],
    backgroundTaskOutputs: new Map(),
    backgroundTaskRegistry: new Map(),
    messagesLoaded: false,
    tokenRefreshManager: new TokenRefreshManager(getSourceCredentialManager(), {
      log: (msg) => sessionLog.debug(msg),
    }),
    // Caller overrides (permissionMode defaults, thinkingLevel, messagesLoaded, etc.)
    ...overrides,
  } as ManagedSession

  if (managed.branchFromMessageId && !managed.branchContextStrategy) {
    managed.branchContextStrategy = managed.branchFromSdkSessionId
      ? 'sdk-fork'
      : 'seeded-fresh-session'
  }

  if (managed.branchContextStrategy === 'seeded-fresh-session' && managed.branchSeedApplied === undefined) {
    // If an SDK session ID already exists, first turn has already happened.
    managed.branchSeedApplied = !!managed.sdkSessionId
  }

  return managed
}

/**
 * Resolve supportsBranching for a managed session.
 * Prefers the live agent instance; falls back to true for all backends.
 */
function resolveSupportsBranching(managed: ManagedSession): boolean {
  // If agent is live, use its instance property (authoritative)
  if (managed.agent) {
    return managed.agent.supportsBranching
  }

  return true // default: branching enabled for all backends
}

const DEFAULT_TOKEN_USAGE = {
  inputTokens: 0, outputTokens: 0, totalTokens: 0,
  contextTokens: 0, costUsd: 0,
}

/** Two bound PRs are the same pin when their host/owner/repo/number match (case-insensitive). */
function sameBoundPr(
  a: { host: string; owner: string; repo: string; number: number },
  b: { host: string; owner: string; repo: string; number: number },
): boolean {
  return a.number === b.number
    && a.host.toLowerCase() === b.host.toLowerCase()
    && a.owner.toLowerCase() === b.owner.toLowerCase()
    && a.repo.toLowerCase() === b.repo.toLowerCase()
}

/**
 * Convert a ManagedSession to a renderer-side Session object.
 * Uses pickSessionFields() for persistent fields so new fields propagate automatically.
 */
function managedToSession(m: ManagedSession, overrides?: Partial<Session>): Session {
  return {
    ...pickSessionFields(m),
    // Pre-computed fields from header (not in SESSION_PERSISTENT_FIELDS)
    preview: m.preview,
    lastMessageRole: m.lastMessageRole,
    tokenUsage: m.tokenUsage,
    messageCount: m.messageCount,
    lastFinalMessageId: m.lastFinalMessageId,
    // Runtime-only fields
    workspaceId: m.workspace.id,
    workspaceName: m.workspace.name,
    messages: [],
    isProcessing: m.isProcessing,
    sessionFolderPath: getSessionStoragePath(m.workspace.rootPath, m.id),
    supportsBranching: resolveSupportsBranching(m),
    // The source's session folder is named by its id
    branchFromSessionId: m.branchFromSessionPath ? basename(m.branchFromSessionPath) : undefined,
    ...overrides,
  } as Session
}

// Performance: Batch IPC delta events to reduce renderer load
const DELTA_BATCH_INTERVAL_MS = 50  // Flush batched deltas every 50ms

/**
 * How long the first turn of a session continued from another one (Coding mode switch) waits for
 * the earlier conversation's summary, which is generated in the background (a few seconds).
 */
const HANDOFF_SUMMARY_WAIT_MS = 30_000

/** How long an auth retry waits for the failed turn's loop to end before it disposes that agent. */
const AUTH_RETRY_TURN_DRAIN_MS = 10_000

interface PendingDelta {
  delta: string
  turnId?: string
}

/** A place in a session's admission order (see `SessionManager.sendMessage`). */
interface AdmissionSlot {
  /** Resolves once every earlier send to the session is admitted. */
  ready: Promise<void>
  /** Lets the next send in (idempotent); it still waits for the earlier sends. */
  release: () => void
}

/** Frame an app-generated message the agent receives as a user turn, so it is not mistaken for the user. */
export function labelSystemNotice(text: string): string {
  return [
    '<system-notification>',
    'Sent by Craft Agents automatically, not typed by the user. It is not a reply to, or approval of, anything you asked.',
    text,
    '</system-notification>',
  ].join('\n')
}

/**
 * In-process session-completion signal for the Tasks Conductor.
 *
 * Emitted once per turn from `onProcessingStopped` when the session's message
 * queue is empty (i.e. true completion, not a hand-off between queued turns),
 * carrying the stop `reason`. This is an internal, side-effect-free seam — it is
 * NOT a renderer event and NOT exposed to agents. A turn the user stopped is
 * `interrupted` (or `timeout` when it did not drain), never `complete`.
 */
export interface SessionCompletionEvent {
  sessionId: string
  workspaceId: string
  reason: 'complete' | 'interrupted' | 'error' | 'timeout'
  /** The final (non-intermediate) assistant message this turn produced, if any. */
  finalMessageId?: string
  /** That message's text. Absent when the turn produced none: never an earlier turn's reply. */
  finalText?: string
  /**
   * Background agents and Workflows the session launched that are still running after the turn.
   * Their completion wakes the session for another turn, so the work is not finished yet.
   * Background shells and other tasks (Monitor...) are not counted: they may never end.
   */
  backgroundWorkRunning?: number
  /** The turn answered a message the user sent; false for an app-generated one (a background-task wake-up). */
  fromUser?: boolean
  /** The session's cumulative token usage, so the Conductor can meter token_budget without re-fetching. */
  tokenUsage?: TokenUsage
}

export interface MidStreamDeliveryOutcome {
  shouldQueue: boolean
  wasInterrupted: boolean
}

/**
 * Translate backend delivery into queue/interruption semantics. Queue mode never
 * aborts the active turn; a failed steer does, and must annotate the replay.
 */
export function resolveMidStreamDeliveryOutcome(
  behavior: MidStreamBehavior,
  steered: boolean,
): MidStreamDeliveryOutcome {
  return {
    shouldQueue: !steered,
    wasInterrupted: behavior === 'steer' && !steered,
  }
}

/**
 * Whether a mid-stream text message should be steered into the live turn.
 * A manual compaction owns the turn without an agent loop to consume steers,
 * so the message is queued for replay after `complete` instead (OSS #1058).
 * So is a message that arrives while the agent isn't streaming the turn (its setup, or its end):
 * redirect() would abort an agent with nothing to abort, and the replay would be told the turn
 * was interrupted.
 */
export function shouldAttemptMidStreamSteer(
  behavior: MidStreamBehavior,
  textOnly: boolean,
  agent: { isCompactionInFlight?: () => boolean; canSteerNow?: () => boolean } | null | undefined,
): boolean {
  if (behavior !== 'steer' || !textOnly || !agent) return false
  return agent.isCompactionInFlight?.() !== true && agent.canSteerNow?.() !== false
}

/**
 * Mid-turn messages: whether a queued entry is one half of a continued message, i.e. it continues
 * an entry still waiting in the queue or a waiting entry continues it. Such pairs replay together.
 */
export function isInQueuedContinuation(queue: ReadonlyArray<{ message: string; mergeWith?: object }>, entry: { message: string; mergeWith?: object }): boolean {
  return (entry.mergeWith !== undefined && queue.some(other => other === entry.mergeWith))
    || queue.some(other => other.mergeWith === entry)
}

/** Text redirects cannot carry attachments or options that affect model input. */
export function canSteerTextPayload(
  attachments?: FileAttachment[],
  storedAttachments?: StoredAttachment[],
  options?: SendMessageOptions,
): boolean {
  if (attachments?.length || storedAttachments?.length) return false
  return !Object.entries(options ?? {}).some(([key, value]) => {
    if (value === undefined || key === 'optimisticMessageId') return false
    if ((key === 'skillSlugs' || key === 'badges') && Array.isArray(value) && !value.length) return false
    if (key === 'hidden' && value === false) return false
    // Unknown future options conservatively use the full-payload path.
    return true
  })
}

export class SessionManager implements ISessionManager {
  private sessions: Map<string, ManagedSession> = new Map()
  /** Test seam for HANDOFF_SUMMARY_WAIT_MS. */
  private handoffSummaryWaitMs = HANDOFF_SUMMARY_WAIT_MS
  // Delta batching for performance - reduces IPC events from 50+/sec to ~20/sec
  private pendingDeltas: Map<string, PendingDelta> = new Map()
  private deltaFlushTimers: Map<string, NodeJS.Timeout> = new Map()
  // Config watchers for live updates (sources, etc.) - one per workspace
  private configWatchers: Map<string, ConfigWatcher> = new Map()
  // Automation systems for workspace event automations - one per workspace (includes scheduler, diffing, and handlers)
  private automationSystems: Map<string, AutomationSystem> = new Map()
  // Pending credential request resolvers (keyed by requestId)
  private pendingCredentialResolvers: Map<string, (response: import('@craft-agent/shared/protocol').CredentialResponse) => void> = new Map()
  // Permission request metadata tracking (keyed by requestId)
  private pendingPermissionRequests: Map<string, {
    sessionId: string
    type?: 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval'
    commandHash?: string
  }> = new Map()
  // Privileged approval binding + audit logger
  private privilegedExecutionBroker = new PrivilegedExecutionBroker(sessionLog)
  // Session-local admin remember windows (exact command hash binding)
  private adminRememberApprovals: Map<string, {
    createdAt: number
    expiresAt: number
    sourceRequestId: string
  }> = new Map()
  // Promise deduplication for lazy-loading messages (prevents race conditions)
  private messageLoadingPromises: Map<string, Promise<void>> = new Map()
  /**
   * Track which session the user is actively viewing (per workspace).
   * Map of workspaceId -> sessionId. Used to determine if a session should be
   * marked as unread when assistant completes - if user is viewing it, don't mark unread.
   */
  private activeViewingSession: Map<string, string> = new Map()
  /** Coordinates fast-path startup waiters (auth, config watchers). Resolves
   *  before sessions are loaded so the first window can open. */
  private initGate = new InitGate()
  /** Coordinates waiters for the background session-disk load, which runs off
   *  the critical path (so cloud-evicted files can't block the first window —
   *  craft-agents#1113). List endpoints await this via waitForSessionsLoaded. */
  private sessionsGate = new InitGate()
  /**
   * WS2 keep-alive flag (default ON, opt-out via `CRAFT_KEEP_BG_AGENTS_ALIVE=0`).
   * When true, a persistent streaming query keeps the subprocess alive across
   * turns so background sub-agents survive, and orphaning is suppressed. When
   * false (kill-switch), sub-agents are bound to a single turn's subprocess and
   * die at turn end, so markOrphanedBackgroundTasks() flips still-running registry
   * entries to `orphaned` on turn completion. Resolved via the shared
   * `resolveKeepBackgroundTasksAlive` so the main process and the Claude backend
   * can never disagree about whether keep-alive is on.
   */
  private readonly keepBackgroundTasksAlive: boolean = resolveKeepBackgroundTasksAlive()
  /**
   * Per-session in-flight runtime-refresh promise. Ensures `updateRuntimeConfig`
   * (or a dispose) cannot overlap with another refresh OR with a send-path
   * `getOrCreateAgent` on the same session. Without this serialization, a
   * `SAVE`-triggered refresh and a `sendMessage`-triggered refresh can both
   * see `agent.isProcessing()=false`, both fire `updateRuntimeConfig`, and the
   * subprocess can race the resulting `chat` against the still-pending update.
   */
  private agentRefreshLocks: Map<string, Promise<void>> = new Map()
  // Idle agent release (CRAFT_IDLE_AGENT_RELEASE_MIN): sweep timer and last time each session was seen busy.
  private idleReleaseTimer: ReturnType<typeof setInterval> | null = null
  private idleBusySeenAt: Map<string, number> = new Map()
  /**
   * Tail of each session's admission chain: sends to one session are admitted one at a time, each
   * until it is queued, steered or has started its turn (see `sendMessage`).
   */
  private admissionTails: Map<string, Promise<void>> = new Map()
  /** Sweep releasing idle sessions' runtimes (releaseIdleRuntimes); started by initialize(), cleared by cleanup(). */
  private runtimeReleaseTimer: ReturnType<typeof setInterval> | null = null
  /**
   * Turn loops iterating each agent's chat() (sendAdmittedMessage), with whoever waits for them to
   * end. An agent is not disposed while one runs: destroying it mid-turn ends its stream early,
   * which a Claude agent takes for a failed resume (it clears the SDK session and retries).
   */
  private agentTurnLoops = new WeakMap<AgentInstance, { count: number; waiters: Array<() => void> }>()
  /** Monotonic clock to ensure strictly increasing message timestamps */
  private lastTimestamp = 0

  /**
   * Optional binder installed by the messaging-gateway bootstrap. When set,
   * `executePromptAutomation` calls it after creating a session whose matcher
   * declared `telegramTopic`, so the new session is bound to a Telegram forum
   * topic in the workspace's paired supergroup. Best-effort — failures must
   * not block the session.
   */
  private automationBinder?: (input: {
    workspaceId: string
    sessionId: string
    topicName: string
  }) => Promise<void>

  /**
   * Merge auto-label matches into the session's labels (valued entries as `id::value`,
   * plain ones as the bare id), persist and broadcast when anything changed. Labels the
   * session already has by meaning are skipped (`newAutoLabelEntries`), so case variants
   * and legacy `bug::bug` entries never pile up or fire LabelAdd again.
   */
  private applyAutoLabelMatches(managed: ManagedSession, matches: AutoLabelMatch[], labelTree: LabelConfig[]): void {
    if (matches.length === 0) return
    const existingLabels = managed.labels ?? []
    const newEntries = newAutoLabelEntries(existingLabels, matches, labelTree)
    if (newEntries.length === 0) return
    managed.labels = [...existingLabels, ...newEntries]
    this.persistSession(managed)
    this.sendEvent({
      type: 'labels_changed',
      sessionId: managed.id,
      labels: managed.labels,
    }, managed.workspace.id)
  }

  /**
   * Semantic auto-label rules (decision model). Off the turn's critical path: the
   * first await yields so even the settings read happens after the caller has
   * moved on. A session deleted while we waited is left alone, and a label the
   * user removed during the round trip is not re-added. Never throws.
   */
  private async applySemanticAutoLabels(managed: ManagedSession, message: string, labelTree: LabelConfig[]): Promise<void> {
    const labelsAtDispatch = [...(managed.labels ?? [])]
    try {
      await Promise.resolve()
      const matches = await evaluateSemanticLabelsForMessage(message, labelTree, {
        sessionId: managed.id,
        existingEntries: labelsAtDispatch,
        log: (line) => sessionLog.info(line),
      })
      if (matches.length === 0) return
      if (this.sessions.get(managed.id) !== managed) return
      // Present at dispatch → either still present (dedupe) or removed by the user since (respect it).
      const atDispatch = new LabelEntrySet(labelsAtDispatch, foldsValueCase(labelTree))
      const fresh = matches.filter(m => !atDispatch.has(autoLabelMatchToEntry(m)))
      this.applyAutoLabelMatches(managed, fresh, labelTree)
    } catch (e) {
      sessionLog.warn(`Semantic auto-label evaluation failed for session ${managed.id}:`, e)
    }
  }

  /**
   * Turn outcome (decision model, toggle `turnOutcome`): when a completed turn ends with
   * the agent asking the user something or giving up, move an open session to Needs
   * Review. Off the completion path; never throws, never touches a closed session, and
   * the answer is dropped if a new turn started meanwhile.
   */
  private async applyTurnOutcome(managed: ManagedSession, finalMessageId: string): Promise<void> {
    try {
      await Promise.resolve()
      const index = managed.messages.findIndex(m => m.id === finalMessageId)
      const reply = index === -1 ? undefined : managed.messages[index]?.content
      if (!reply) return
      let request: string | undefined
      for (let i = index - 1; i >= 0 && request === undefined; i--) {
        if (managed.messages[i]?.role === 'user') request = managed.messages[i]?.content
      }

      const result = await classifyTurnOutcome({ request, reply }, {
        sessionId: managed.id,
        log: (line) => sessionLog.info(line),
      })
      if (!result || result.outcome === 'finished') return
      // Dropped when a newer turn started or already finished meanwhile: it answers for that turn.
      if (this.sessions.get(managed.id) !== managed || managed.isProcessing) return
      if (this.getLastFinalAssistantMessageId(managed.messages) !== finalMessageId) return

      const statuses = loadStatusConfig(managed.workspace.rootPath).statuses
      const target = statuses.find(status => status.id === TURN_OUTCOME_ATTENTION_STATUS && status.category === 'open')
      const current = statuses.find(status => status.id === managed.sessionStatus)
      if (!target || managed.sessionStatus === target.id || current?.category === 'closed') return
      sessionLog.info(`Turn outcome ${result.outcome} (confidence ${result.confidence.toFixed(2)}): session ${managed.id} → ${target.id}`)
      await this.setSessionStatus(managed.id, target.id)
    } catch (e) {
      sessionLog.warn(`Turn outcome check failed for session ${managed.id}:`, e)
    }
  }

  /**
   * Automation loop guard. An automation never runs for an event about a session it created
   * itself: that session's own prompt (a semantic or regex label rule matching it, a label the
   * matcher puts on its sessions) would otherwise re-trigger it without end. Chains through
   * other automations stop at `MAX_AUTOMATION_CHAIN_DEPTH` sessions deep. Runs before the
   * semantic condition, so a loop costs no model call either.
   */
  private automationLoopGuard(pending: PendingPrompt): { run: true; depth: number } | { run: false; reason: string } {
    const payload = pending.eventPayload ?? {}
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : undefined
    const origin = sessionId ? this.sessions.get(sessionId)?.triggeredBy : undefined
    if (!origin) return { run: true, depth: 1 }
    // Sessions created before automation ids were recorded carry only the name.
    const sameAutomation = origin.automationId
      ? origin.automationId === pending.matcherId
      : !!origin.automationName && origin.automationName === pending.automationName
    if (sameAutomation) return { run: false, reason: 'the event is about a session this automation created (loop guard)' }
    const depth = (origin.depth ?? 1) + 1
    if (depth > MAX_AUTOMATION_CHAIN_DEPTH) {
      return { run: false, reason: `automation chain deeper than ${MAX_AUTOMATION_CHAIN_DEPTH} sessions (loop guard)` }
    }
    return { run: true, depth }
  }

  /**
   * Automation `semanticCondition` (decision model, toggle `automationConditions`). Without a
   * condition, or when the model is off, unavailable or fails, the prompt runs as it always did; a
   * "yes" probability below the condition's threshold (default 0.5) skips it. For session events the
   * question also sees the session's latest exchange (loaded first for sessions not opened yet).
   */
  private async shouldRunPromptAutomation(pending: PendingPrompt): Promise<{ run: boolean; reason?: string }> {
    if (!pending.semanticCondition) return { run: true }
    try {
      const payload = pending.eventPayload ?? {}
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : undefined
      const managed = sessionId ? this.sessions.get(sessionId) : undefined
      // Sessions changed from outside the app since launch have only their metadata in memory.
      if (managed) await this.ensureMessagesLoaded(managed)
      const lastContent = (role: 'user' | 'assistant') =>
        managed?.messages.findLast(message => message.role === role && !message.isIntermediate)?.content
      const verdict = await checkAutomationCondition(pending.semanticCondition, {
        event: pending.event ?? 'unknown',
        automationName: pending.automationName,
        payload,
        session: managed
          ? {
              name: managed.name,
              labels: managed.labels,
              status: managed.sessionStatus,
              lastUserMessage: lastContent('user'),
              lastAssistantMessage: lastContent('assistant'),
            }
          : undefined,
      }, { sessionId, matcherId: pending.matcherId, log: (line) => sessionLog.info(line) })
      if (!verdict || verdict.run) return { run: true }
      return { run: false, reason: `condition not met ("yes" probability ${verdict.probability.toFixed(2)})` }
    } catch (e) {
      sessionLog.warn('[Automations] Semantic condition check failed, running the automation:', e)
      return { run: true }
    }
  }

  /**
   * Run the prompt actions an automation event produced. Each prompt starts as soon as its own
   * `semanticCondition` (decision model) is judged, so prompts without one never wait on another
   * matcher's check. A matcher is judged once per batch, so its prompt actions all run or are all
   * skipped. Every outcome is written to the automation history.
   */
  private async runReadyPrompts(workspaceId: string, workspaceRootPath: string, readyPrompts: PendingPrompt[]): Promise<void> {
    const conditionChecks = new Map<string, Promise<{ run: boolean; reason?: string }>>()
    const checkCondition = (pending: PendingPrompt) => {
      if (!pending.semanticCondition || !pending.matcherId) return this.shouldRunPromptAutomation(pending)
      let check = conditionChecks.get(pending.matcherId)
      if (!check) conditionChecks.set(pending.matcherId, check = this.shouldRunPromptAutomation(pending))
      return check
    }
    const writeHistory = (entry: Parameters<typeof createPromptHistoryEntry>[0]) =>
      appendAutomationHistoryEntry(workspaceRootPath, createPromptHistoryEntry(entry))
        .catch(e => sessionLog.warn('[Automations] Failed to write history:', e))

    await Promise.all(readyPrompts.map(async (pending, idx) => {
      const guard = this.automationLoopGuard(pending)
      if (!guard.run) {
        sessionLog.info(`[Automations] ${pending.automationName ?? 'Automation'} skipped: ${guard.reason}`)
        if (pending.matcherId) void writeHistory({ matcherId: pending.matcherId, ok: true, prompt: pending.prompt, skipped: guard.reason })
        return
      }
      const verdict = await checkCondition(pending)
      if (!verdict.run) {
        sessionLog.info(`[Automations] ${pending.automationName ?? 'Automation'} skipped: ${verdict.reason}`)
        if (pending.matcherId) void writeHistory({ matcherId: pending.matcherId, ok: true, prompt: pending.prompt, skipped: verdict.reason })
        return
      }

      // Execute the prompt automation by creating a new session; history gets the session ID.
      try {
        const { sessionId } = await this.executePromptAutomation({
          workspaceId,
          workspaceRootPath,
          prompt: pending.prompt,
          labels: pending.labels,
          projectId: pending.projectId,
          permissionMode: pending.permissionMode,
          mentions: pending.mentions,
          llmConnection: pending.llmConnection,
          model: pending.model,
          thinkingLevel: pending.thinkingLevel,
          automationName: pending.automationName,
          automationId: pending.matcherId,
          triggerEvent: pending.event,
          chainDepth: guard.depth,
          telegramTopic: pending.telegramTopic,
        })
        if (pending.matcherId) void writeHistory({ matcherId: pending.matcherId, ok: true, sessionId, prompt: pending.prompt })
        sessionLog.info(`[Automations] Created session ${sessionId} from prompt action`)
      } catch (error) {
        if (pending.matcherId) void writeHistory({ matcherId: pending.matcherId, ok: false, prompt: pending.prompt, error: String(error) })
        sessionLog.error(`[Automations] Failed to execute prompt action ${idx + 1}:`, error)
      }
    }))
  }

  /**
   * Smart titles (decision model, toggle `smartTitles`): a first message that is only small
   * talk gets no AI title; the next request is titled instead (see sendMessage).
   */
  private async generateTitleUnlessSmallTalk(managed: ManagedSession, message: string): Promise<void> {
    try {
      if (await isSmallTalk(message, { sessionId: managed.id, log: (line) => sessionLog.info(line) })) {
        managed.titleDeferred = true
        sessionLog.info(`[smart-titles] Small talk in session ${managed.id}: waiting for a request to title`)
        return
      }
    } catch (e) {
      sessionLog.warn(`[smart-titles] Small-talk check failed for session ${managed.id}:`, e)
    }
    await this.generateTitle(managed, message)
  }

  /**
   * Smart titles: every few user messages, refresh an automatic title that no longer
   * describes the conversation. Titles the user set are never touched.
   */
  private async refreshTitleIfDrifted(managed: ManagedSession): Promise<void> {
    try {
      if (!managed.name || managed.name !== managed.autoTitle || managed.titleDeferred) return
      // Auto-retries and nudges are hidden: they are not new user messages.
      const userMessages = managed.messages.filter(m => m.role === 'user' && !m.hidden).map(m => m.content)
      const checkedAt = managed.titleCheckedAtUserCount ?? 1
      if (userMessages.length < TITLE_DRIFT_RECENT_MESSAGES || userMessages.length - checkedAt < TITLE_DRIFT_RECENT_MESSAGES) return
      managed.titleCheckedAtUserCount = userMessages.length
      const drifted = await titleNoLongerFits(managed.name, userMessages, { sessionId: managed.id, log: (line) => sessionLog.info(line) })
      if (!drifted || managed.name !== managed.autoTitle || managed.isProcessing || this.sessions.get(managed.id) !== managed) return
      sessionLog.info(`[smart-titles] Title of session ${managed.id} no longer fits, refreshing`)
      await this.refreshTitle(managed.id, { onlyIfName: managed.name })
    } catch (e) {
      sessionLog.warn(`[smart-titles] Title drift check failed for session ${managed.id}:`, e)
    }
  }

  /**
   * Mid-turn messages: steer or queue, as judged against the request the running turn is
   * working on (the latest user message that is not waiting in the queue). `null` keeps the
   * connection's configured behaviour.
   */
  private async decideMidTurnDelivery(managed: ManagedSession, message: string, configured: 'steer' | 'queue'): Promise<'steer' | 'queue' | null> {
    try {
      const runningRequest = managed.messages.findLast(m => m.role === 'user' && !m.isQueued && !m.hidden)?.content
      const delivery = await decideMidTurnDelivery({ runningRequest, newMessage: message, configured }, {
        sessionId: managed.id,
        log: (line) => sessionLog.info(line),
      })
      if (delivery) sessionLog.info(`[mid-turn] Session ${managed.id}: ${delivery} (decision model)`)
      return delivery
    } catch (e) {
      sessionLog.warn(`[mid-turn] Delivery check failed for session ${managed.id}:`, e)
      return null
    }
  }

  /**
   * Mid-turn messages: judge in the background whether a newly queued plain-text message
   * continues the plain-text message queued just before it; if the answer arrives before the
   * replay, both are replayed as one turn (see processNextQueuedMessage). Otherwise nothing changes.
   */
  private async markQueuedContinuation(managed: ManagedSession, payload: ManagedSession['messageQueue'][number]): Promise<void> {
    try {
      const index = managed.messageQueue.indexOf(payload)
      const previous = index > 0 ? managed.messageQueue[index - 1] : undefined
      if (!previous || !canSteerTextPayload(previous.attachments, previous.storedAttachments, previous.options)) return
      if (!canSteerTextPayload(payload.attachments, payload.storedAttachments, payload.options)) return
      const same = await isContinuation(previous.message, payload.message, { sessionId: managed.id, log: (line) => sessionLog.info(line) })
      // Both must still be waiting, in the same order, when the answer arrives.
      const now = managed.messageQueue.indexOf(payload)
      if (same && now > 0 && managed.messageQueue[now - 1] === previous) payload.mergeWith = previous
    } catch (e) {
      sessionLog.warn(`[mid-turn] Continuation check failed for session ${managed.id}:`, e)
    }
  }

  /**
   * Mid-turn messages: a text message sent during a turn was recorded as queued. If the model
   * says it corrects the running work (or has no answer and the connection steers by default),
   * move it into the turn as a steer, but only while it is still waiting in the queue, the same
   * turn is running and the backend can take a steer without its abort fallback. Otherwise it stays
   * queued and replays after the turn, exactly as a queued message always did.
   *
   * Half of a continued message is never steered: its continuation check is awaited, and a message
   * that continues a queued one (or is continued by one) replays with it. Steering only
   * "call it X" out of "when you create the event later," / "call it X" delivered the second
   * half on its own, and without "later" it read as "create the event now".
   */
  private async steerQueuedIfDecided(
    managed: ManagedSession,
    payload: ManagedSession['messageQueue'][number],
    userMessage: Message,
    configured: 'steer' | 'queue',
  ): Promise<void> {
    try {
      const generation = managed.processingGeneration
      const [decided] = await Promise.all([
        this.decideMidTurnDelivery(managed, payload.message, configured),
        payload.continuationCheck,
      ])
      if ((decided ?? configured) !== 'steer') return
      if (isInQueuedContinuation(managed.messageQueue, payload)) {
        sessionLog.info('[mid-turn] Not steering part of a continued message; it replays with the rest', { sessionId: managed.id, messageId: payload.messageId })
        return
      }
      const index = managed.messageQueue.indexOf(payload)
      const agent = managed.agent
      if (index === -1 || this.sessions.get(managed.id) !== managed || !managed.isProcessing
        || managed.processingGeneration !== generation || !agent?.canSteerNow?.()) return
      managed.messageQueue.splice(index, 1)
      if (!agent.redirect(payload.message, { messageId: payload.messageId })) {
        managed.messageQueue.splice(index, 0, payload)  // canSteerNow promised otherwise; keep it queued
        return
      }
      if (agent.takePendingSteers && payload.messageId) (managed.acceptedSteers ??= new Map()).set(payload.messageId, payload)
      ;(managed.turnSteers ??= []).push(payload.message)
      userMessage.isQueued = false
      sessionLog.info('mid-stream send steered after decision', { sessionId: managed.id, messageId: payload.messageId })
      this.sendEvent({
        type: 'user_message',
        sessionId: managed.id,
        message: userMessage,
        status: 'accepted',
        optimisticMessageId: payload.optimisticMessageId,
      }, managed.workspace.id)
      this.persistSession(managed)
    } catch (e) {
      sessionLog.warn(`[mid-turn] Steering a queued message failed for session ${managed.id}:`, e)
    }
  }

  /** Suggestions follow-up: note the candidates a tool call or a source activation used. */
  private noteSuggestionUse(managed: ManagedSession, call: Parameters<typeof candidatesUsedBy>[1]): void {
    const tracked = managed.suggestionTrace
    if (!tracked) return
    for (const key of candidatesUsedBy(tracked.trace.candidates, call)) tracked.used.add(key)
  }

  /** Suggestions follow-up: record whether the request used the pick. Once per request. */
  private finishSuggestionTrace(managed: ManagedSession): void {
    const tracked = managed.suggestionTrace
    if (!tracked) return
    managed.suggestionTrace = undefined
    suggestionFollowUp(tracked.trace, tracked.used)
  }

  /** Synchronous toggle check for the decision points run here (a seam for tests). */
  private decisionFeatureActive(feature: DecisionLayerFeature): boolean {
    return isDecisionFeatureActive(feature)
  }

  /**
   * Decisions taken before a turn starts (toggles `adaptiveThinking` and `suggestions`). Started
   * before agent setup so the calls overlap it; each part is `null` when off, unsure or failed.
   */
  private startPreTurnDecisions(
    managed: ManagedSession,
    message: string,
    options?: SendMessageOptions,
    turn: { activationResend?: boolean; authRetry?: boolean; attachments?: FileAttachment[] } = {},
  ): Promise<{ thinkingOverride: ThinkingLevel | null; suggestionHint: string | null }> | null {
    // An auto-retry continues the same request: keep its thinking level, ask nothing again. An
    // auth retry re-sends the attempt the provider rejected, so it keeps that attempt's hint too.
    if (turn.activationResend || turn.authRetry) {
      const thinkingOverride = managed.turnThinkingOverride ?? null
      const suggestionHint = turn.authRetry ? managed.turnSuggestionHint ?? null : null
      return thinkingOverride || suggestionHint ? Promise.resolve({ thinkingOverride, suggestionHint }) : null
    }
    managed.turnThinkingOverride = null
    managed.turnSuggestionHint = null
    this.finishSuggestionTrace(managed)
    // Valid only while the last reply answers that turn: any other message in between drops it.
    const previousThinking = managed.thinkingTrace
    managed.thinkingTrace = undefined
    const log = (line: string) => sessionLog.info(line)
    const interactive = !managed.hidden && managed.systemPromptPreset !== 'mini'
    // A caller-chosen level for this turn wins and is kept for its retries (see the branch above).
    const explicitThinking = options?.thinkingLevel ?? null
    // Slash commands are instructions to the app, and hidden messages (background-task nudges) are
    // the app's own: neither is a request to rate, so they run at the session level.
    const rateThinking = !explicitThinking && interactive && !options?.hidden && !message.trim().startsWith('/') && this.decisionFeatureActive('adaptiveThinking')
    const suggest = interactive && !managed.taskRunId && !managed.taskSlug
      && this.decisionFeatureActive('suggestions') && wantsSuggestion(message, options)
    // Nothing to ask: the caller skips the await entirely.
    if (!rateThinking && !suggest) {
      if (!explicitThinking) return null
      managed.turnThinkingOverride = explicitThinking
      return Promise.resolve({ thinkingOverride: explicitThinking, suggestionHint: null })
    }

    // Adaptive thinking: a lower level for a simple turn, never above the session's. It reads the
    // message with the end of the previous reply and the attachments' names (never their content).
    const thinking = rateThinking
      ? pickTurnThinkingLevel({
          message,
          previousReply: managed.messages.findLast(m => m.role === 'assistant' && !m.isIntermediate)?.content,
          attachments: turn.attachments?.map(a => `${a.name} (${a.type}, ${Math.max(1, Math.round(a.size / 1024))} KB)`),
        }, managed.thinkingLevel ?? DEFAULT_THINKING_LEVEL, { sessionId: managed.id, log })
          .then(({ level, result }) => {
            if (previousThinking) recordThinkingFollowUp(previousThinking, result)
            if (result) managed.thinkingTrace = result
            if (level) sessionLog.info(`[adaptive-thinking] Session ${managed.id}: thinking ${level} for this turn`)
            return level
          })
          .catch((e) => {
            sessionLog.warn(`[adaptive-thinking] Check failed for session ${managed.id}:`, e)
            return null
          })
      : Promise.resolve(explicitThinking)

    // Suggestions: point the agent at a skill or usable inactive source the message plainly needs.
    const suggestion = suggest
      ? (async () => {
          const workspaceRoot = managed.workspace.rootPath
          const candidates = collectSuggestionCandidates({
            skills: loadAllSkills(workspaceRoot, managed.workingDirectory),
            sources: loadAllSources(workspaceRoot),
            activeSourceSlugs: managed.enabledSourceSlugs ?? [],
          })
          const { hint, trace } = await pickSuggestion(message, candidates, { sessionId: managed.id, log })
          // Kept until the request is over, to record whether the agent used the pick anyway.
          if (trace) managed.suggestionTrace = { trace, used: new Set() }
          if (!hint) return null
          sessionLog.info(`[suggestions] Session ${managed.id}: suggesting ${hint.kind} "${hint.slug}"`)
          return formatSuggestionHint(hint)
        })().catch((e) => {
          sessionLog.warn(`[suggestions] Check failed for session ${managed.id}:`, e)
          return null
        })
      : Promise.resolve(null)

    return Promise.all([thinking, suggestion]).then(([thinkingOverride, suggestionHint]) => {
      managed.turnThinkingOverride = thinkingOverride
      managed.turnSuggestionHint = suggestionHint
      return { thinkingOverride, suggestionHint }
    })
  }

  /**
   * The task context a task's own session sends with this turn: its spec from task.yaml, once and
   * again whenever the spec changes (`taskContextFingerprint`). The session has no messages until a
   * run's verification, so without it "do the task" reached an agent that had never seen the goal.
   * Subtask sessions get their prompt as their first message instead. An auth retry re-sends what
   * the rejected attempt carried. `null` = nothing to send.
   */
  private takeTaskSessionContext(managed: ManagedSession, authRetry?: boolean): string | null {
    if (authRetry) return managed.turnTaskContext ?? null
    managed.turnTaskContext = null
    if (!managed.taskSlug || managed.parentSessionId) return null
    const workspaceRoot = managed.workspace.rootPath
    let spec: TaskSpec | undefined
    try {
      spec = loadTaskSpec(workspaceRoot, managed.taskSlug)?.spec
    } catch (e) {
      sessionLog.warn(`[task-context] Could not read task "${managed.taskSlug}" for session ${managed.id}:`, e)
    }
    if (!spec) return null
    const context = buildTaskSessionContext(spec, taskYamlPath(workspaceRoot, managed.taskSlug))
    const fingerprint = createHash('sha256').update(context).digest('hex').slice(0, 16)
    if (managed.taskContextFingerprint === fingerprint) return null
    managed.taskContextFingerprint = fingerprint
    managed.turnTaskContext = context
    this.persistSession(managed)
    sessionLog.info(`[task-context] Sending task "${managed.taskSlug}" with this turn of session ${managed.id}`)
    return context
  }

  /**
   * What `get_session_info` reports about a session's task: the spec's path, the subtask (DAG
   * node) the session runs, and the task's content so another session can work on a backlog item.
   */
  private taskInfoForSession(session: ManagedSession): SessionTaskInfo | undefined {
    const slug = session.taskSlug
    if (!slug) return undefined
    const workspaceRoot = session.workspace.rootPath
    let spec: TaskSpec | undefined
    try {
      spec = loadTaskSpec(workspaceRoot, slug)?.spec
    } catch (e) {
      sessionLog.warn(`[task-context] Could not read task "${slug}" for session ${session.id}:`, e)
    }
    return {
      slug,
      specPath: taskYamlPath(workspaceRoot, slug),
      ...(session.parentSessionId && session.taskNodeId ? { nodeId: session.taskNodeId } : {}),
      ...(spec
        ? {
            title: spec.title,
            goal: spec.goal,
            ...(spec.acceptance_criteria ? { acceptanceCriteria: spec.acceptance_criteria } : {}),
            subtasks: taskSubtasks(spec),
          }
        : {}),
    }
  }

  /**
   * Centralized setter for session processing state.
   * Automatically notifies the power manager on transitions (true→false, false→true)
   * so callers don't need to remember to call onSessionStarted/onSessionStopped.
   */
  private setProcessing(managed: ManagedSession, processing: boolean): void {
    const was = managed.isProcessing
    managed.isProcessing = processing
    managed.lastRuntimeActivityAt = Date.now()
    if (!was && processing) {
      sessionRuntimeHooks.onSessionStarted()
    } else if (was && !processing) {
      sessionRuntimeHooks.onSessionStopped()
    }
  }

  /** Wait until the fast path of initialize() has completed (migrations, auth,
   *  config watchers). Sessions may still be loading from disk in the
   *  background — use waitForSessionsLoaded() when you need the session map.
   *  Resolves immediately once settled. */
  waitForInit(): Promise<void> {
    return this.initGate.wait()
  }

  /** Wait until the background disk load has populated the in-memory session
   *  map (or failed). List endpoints (getSessions, unread, badge) await this so
   *  they never return an empty list mid-startup. Resolves immediately once
   *  settled; rejects only if the fast-path init itself failed. */
  waitForSessionsLoaded(): Promise<void> {
    return this.sessionsGate.wait()
  }

  /**
   * Install the automation→topic binder. Wired by the messaging-gateway
   * bootstrap so SessionManager doesn't need to import the messaging
   * package (avoids a package-level circular dependency).
   */
  setAutomationBinder(
    fn: (input: { workspaceId: string; sessionId: string; topicName: string }) => Promise<void>,
  ): void {
    this.automationBinder = fn
  }

  private browserPaneManager: IBrowserPaneManager | null = null
  private enqueuePageThumbnailFn?: (req: { workspaceId: string; workspaceRootPath: string; slug: string }) => void
  private rpcServer: RpcServer | null = null
  private remoteBpms = new Map<string, RemoteBrowserPaneManager>()
  /** Pinned desktop client per session for `client:browser:invoke` routing. */
  private browserHostByCanvas = new Map<string, string>()
  private eventSink: EventSink | null = null

  setEventSink(sink: EventSink): void {
    this.eventSink = sink
  }

  setBrowserPaneManager(bpm: IBrowserPaneManager): void {
    this.browserPaneManager = bpm
    bpm.setSessionPathResolver((sessionId) => this.getSessionPath(sessionId))
  }

  /**
   * Inject the page thumbnail capturer (Electron main only — needs a
   * BrowserWindow). Headless/WebUI hosts never call this, so
   * {@link enqueuePageThumbnail} no-ops and tiles fall back to the placeholder.
   */
  setPageThumbnailer(fn: (req: { workspaceId: string; workspaceRootPath: string; slug: string }) => void): void {
    this.enqueuePageThumbnailFn = fn
  }

  /**
   * Request a (re)capture of a page's preview poster. Fire-and-forget: the
   * injected capturer queues it, writes thumbnail.jpg, and stamps page.json
   * (which broadcasts pages:changed). No-op when no capturer is injected.
   */
  enqueuePageThumbnail(workspaceId: string, workspaceRootPath: string, slug: string): void {
    this.enqueuePageThumbnailFn?.({ workspaceId, workspaceRootPath, slug })
  }

  /**
   * Provide the WS RPC server so remote clients can host browser tools.
   *
   * When called, the SM activates the remote-bridge code path: per-session
   * `RemoteBrowserPaneManager` instances are created lazily by
   * {@link getBrowserPaneManagerForSession}, and the browser-host client is
   * resolved via {@link getBrowserHostClient} with capability-aware fallback.
   *
   * Local Electron callers do not need to call this — they already
   * call `setBrowserPaneManager(bpm)` with the in-process BPM, which takes
   * precedence over the remote bridge in {@link getBrowserPaneManagerForSession}.
   */
  setRpcServer(server: RpcServer): void {
    this.rpcServer = server
    sessionLog.info('[browser-pane] setRpcServer called — remote browser bridge is now available')
  }

  /**
   * Resolve the {@link IBrowserPaneManager} that owns the user's local browser
   * for a given session. Returns:
   *
   * 1. The locally-injected `browserPaneManager` when present (Electron client co-located
   *    with the agent), regardless of session.
   * 2. A session-bound {@link RemoteBrowserPaneManager} when `rpcServer` is set.
   *    Cached in `remoteBpms` so repeat lookups don't allocate.
   * 3. `null` when there's neither a local BPM nor an RPC server.
   */
  getBrowserPaneManagerForSession(sid: string): IBrowserPaneManager | null {
    if (this.browserPaneManager) return this.browserPaneManager
    if (!this.rpcServer) return null

    const cached = this.remoteBpms.get(sid)
    if (cached) return cached

    const session = this.sessions.get(sid)
    if (!session) return null

    const bridge = new RemoteBrowserPaneManager({
      sessionId: sid,
      workspaceId: session.workspace.id,
      rpcServer: this.rpcServer,
      getHostClient: () => this.getBrowserHostClient(sid),
    })
    this.remoteBpms.set(sid, bridge)
    return bridge
  }

  /**
   * Record which desktop client should host this session's browser. Called
   * with `ctx.clientId` from the `sessions.sendMessage` RPC handler so the
   * agent's browser_* tools route back to the client that posted the message.
   *
   * No-op when `callerClientId` is undefined — preserves the existing pin
   * (lets reconnected clients continue holding the host role).
   */
  private setLastMessageClientId(sid: string, callerClientId: string | undefined): void {
    if (!callerClientId) return
    this.browserHostByCanvas.set(sid, callerClientId)
  }

  /**
   * Called by the transport bootstrap on `onClientDisconnected`. Drops any
   * pins held by `clientId` so the next browser tool call re-resolves via
   * {@link findClientsWithCapability} instead of trying to ship to a dead client.
   */
  onClientDisconnected(clientId: string): void {
    for (const [sid, pinned] of this.browserHostByCanvas) {
      if (pinned === clientId) this.browserHostByCanvas.delete(sid)
    }
  }

  /**
   * Pinned client first, with fallback to any connected client for the workspace
   * that advertises `client:browser:invoke`. The fallback handles reconnect-with-
   * new-clientId so the agent isn't stuck waiting for another user message.
   */
  private getBrowserHostClient(sid: string): string | null {
    if (!this.rpcServer) return null
    const pinned = this.browserHostByCanvas.get(sid)
    if (pinned && this.rpcServer.hasClientCapability(pinned, CLIENT_BROWSER_INVOKE)) {
      return pinned
    }
    const session = this.sessions.get(sid)
    if (!session) return null
    const candidates = this.rpcServer.findClientsWithCapability(
      CLIENT_BROWSER_INVOKE,
      { workspaceId: session.workspace.id },
    )
    const fallback = candidates[0]
    if (!fallback) return null
    this.browserHostByCanvas.set(sid, fallback)
    return fallback
  }

  /** Returns a strictly increasing timestamp (ms). When Date.now() collides with
   *  the previous value, increments by 1 to preserve event ordering. */
  private monotonic(): number {
    const now = Date.now()
    this.lastTimestamp = now > this.lastTimestamp ? now : this.lastTimestamp + 1
    return this.lastTimestamp
  }

  private getAdminRememberKey(sessionId: string, commandHash: string): string {
    return `${sessionId}:${commandHash}`
  }

  private hasActiveAdminRememberApproval(sessionId: string, commandHash: string): boolean {
    const key = this.getAdminRememberKey(sessionId, commandHash)
    const entry = this.adminRememberApprovals.get(key)
    if (!entry) {
      return false
    }

    if (Date.now() > entry.expiresAt) {
      this.adminRememberApprovals.delete(key)
      this.privilegedExecutionBroker.auditEvent('privileged_remember_window_expired', {
        sessionId,
        commandHash,
        sourceRequestId: entry.sourceRequestId,
        expiresAt: entry.expiresAt,
      })
      return false
    }

    return true
  }

  private storeAdminRememberApproval(sessionId: string, commandHash: string, sourceRequestId: string, rememberForMinutes: number): void {
    const boundedMinutes = Math.min(Math.max(Math.floor(rememberForMinutes), 1), MAX_ADMIN_REMEMBER_MINUTES)
    const now = Date.now()
    const expiresAt = now + boundedMinutes * 60 * 1000

    this.adminRememberApprovals.set(this.getAdminRememberKey(sessionId, commandHash), {
      createdAt: now,
      expiresAt,
      sourceRequestId,
    })

    this.privilegedExecutionBroker.auditEvent('privileged_remember_window_stored', {
      sessionId,
      commandHash,
      sourceRequestId,
      rememberForMinutes: boundedMinutes,
      createdAt: now,
      expiresAt,
    })
  }

  private clearAdminRememberApprovalsForSession(sessionId: string): void {
    const prefix = `${sessionId}:`
    for (const key of this.adminRememberApprovals.keys()) {
      if (key.startsWith(prefix)) {
        this.adminRememberApprovals.delete(key)
      }
    }
  }

  /**
   * Tell every client a permission prompt was answered, so the others (other windows, the WebUI,
   * chat bindings) drop it. Prompts dropped before they were shown, or with their session, need none.
   */
  private emitPermissionResolved(managed: ManagedSession, requestId: string, allowed: boolean): void {
    this.sendEvent({ type: 'permission_resolved', sessionId: managed.id, requestId, allowed }, managed.workspace.id)
  }

  private clearPendingPermissionRequestsForSession(sessionId: string): void {
    for (const [requestId, metadata] of this.pendingPermissionRequests.entries()) {
      if (metadata.sessionId === sessionId) {
        this.pendingPermissionRequests.delete(requestId)
      }
    }
  }

  /**
   * Apply external session header metadata to in-memory state and emit UI events.
   * Returns true if any in-memory metadata field changed.
   */
  private applyExternalSessionMetadata(managed: ManagedSession, header: SessionHeader): boolean {
    const sessionId = managed.id
    let changed = false

    // Labels (canonical form: a stale writer's `bug::Bug` must not resurface)
    const headerLabels = this.canonicalLabels(managed.workspace.rootPath, header.labels)
    const oldLabels = JSON.stringify(managed.labels ?? [])
    const newLabels = JSON.stringify(headerLabels ?? [])
    if (oldLabels !== newLabels) {
      managed.labels = headerLabels
      this.sendEvent({ type: 'labels_changed', sessionId, labels: headerLabels ?? [] }, managed.workspace.id)
      changed = true
    }

    // Flagged
    if ((managed.isFlagged ?? false) !== (header.isFlagged ?? false)) {
      managed.isFlagged = header.isFlagged ?? false
      this.sendEvent(
        { type: header.isFlagged ? 'session_flagged' : 'session_unflagged', sessionId },
        managed.workspace.id
      )
      changed = true
    }

    // Session status
    if (managed.sessionStatus !== header.sessionStatus) {
      managed.sessionStatus = header.sessionStatus
      this.sendEvent({ type: 'session_status_changed', sessionId, sessionStatus: header.sessionStatus ?? '' }, managed.workspace.id)
      changed = true
    }

    // Name
    if (managed.name !== header.name) {
      managed.name = header.name
      this.sendEvent({ type: 'name_changed', sessionId, name: header.name }, managed.workspace.id)
      changed = true
    }

    // Project binding (no dedicated event today — handled via metaChanged broadcast)
    if (managed.projectId !== header.projectId) {
      managed.projectId = header.projectId
      changed = true
    }

    if (managed.projectOverride !== header.projectOverride) {
      managed.projectOverride = header.projectOverride
      changed = true
    }

    // Kanban column (mutable via drag; reconcile external/multi-window changes)
    if (managed.kanbanColumn !== header.kanbanColumn) {
      managed.kanbanColumn = header.kanbanColumn
      changed = true
    }

    if (changed) {
      sessionLog.info(`External metadata change detected for session ${sessionId}`)

      // Prevent stale pending writes from reverting externally-updated metadata.
      sessionPersistenceQueue.cancel(sessionId)
      this.persistSession(managed)
    }

    return changed
  }

  /**
   * Set up ConfigWatcher for a workspace to broadcast live updates
   * (sources added/removed, guide.md changes, etc.)
   * Called eagerly at boot for all workspaces (automations/scheduler) and
   * on client connect (GET_WORKSPACE / SWITCH_WORKSPACE).
   * Idempotent — returns immediately if already watching.
   * workspaceId must be the global config ID (what the renderer knows).
   */
  setupConfigWatcher(workspaceRootPath: string, workspaceId: string): void {
    // Check if already watching this workspace
    if (this.configWatchers.has(workspaceRootPath)) {
      return // Already watching this workspace
    }

    sessionLog.info(`Setting up ConfigWatcher for workspace: ${workspaceId} (${workspaceRootPath})`)

    const callbacks: ConfigWatcherCallbacks = {
      onSourcesListChange: async (sources: LoadedSource[]) => {
        sessionLog.info(`Sources list changed in ${workspaceRootPath} (${sources.length} sources)`)
        this.broadcastSourcesChanged(workspaceId, sources)
        await this.reloadSourcesForWorkspace(workspaceRootPath)
      },
      onSourceChange: async (slug: string, source: LoadedSource | null) => {
        sessionLog.info(`Source '${slug}' changed:`, source ? 'updated' : 'deleted')
        const sources = loadWorkspaceSources(workspaceRootPath)
        this.broadcastSourcesChanged(workspaceId, sources)
        await this.reloadSourcesForWorkspace(workspaceRootPath)
      },
      onSourceGuideChange: (sourceSlug: string) => {
        sessionLog.info(`Source guide changed: ${sourceSlug}`)
        // Broadcast the updated sources list so sidebar picks up guide changes
        // Note: Guide changes don't require session source reload (no server changes)
        const sources = loadWorkspaceSources(workspaceRootPath)
        this.broadcastSourcesChanged(workspaceId, sources)
      },
      onStatusConfigChange: () => {
        sessionLog.info(`Status config changed in ${workspaceId}`)
        this.broadcastStatusesChanged(workspaceId)
      },
      onStatusIconChange: (_workspaceId: string, iconFilename: string) => {
        sessionLog.info(`Status icon changed: ${iconFilename} in ${workspaceId}`)
        this.broadcastStatusesChanged(workspaceId)
      },
      onLabelConfigChange: () => {
        sessionLog.info(`Label config changed in ${workspaceId}`)
        this.broadcastLabelsChanged(workspaceId)
        // Emit LabelConfigChange event via AutomationSystem
        const automationSystem = this.automationSystems.get(workspaceRootPath)
        if (automationSystem) {
          automationSystem.emitLabelConfigChange().catch((error) => {
            sessionLog.error(`[Automations] Failed to emit LabelConfigChange:`, error)
          })
        }
      },
      onAutomationsConfigChange: () => {
        sessionLog.info(`Automations config changed in ${workspaceId}`)
        // Reload automations config via AutomationSystem
        const automationSystem = this.automationSystems.get(workspaceRootPath)
        if (automationSystem) {
          const result = automationSystem.reloadConfig()
          if (!result.success) {
            sessionLog.error(`Failed to reload automations for workspace ${workspaceId}:`, result.errors)
          } else if (result.errors.length > 0) {
            // Loaded; only these entries were skipped (invalid) or will never fire.
            sessionLog.warn(`Reloaded ${result.automationCount} automations for workspace ${workspaceId}; some will not run:`, result.errors)
          } else {
            sessionLog.info(`Reloaded ${result.automationCount} automations for workspace ${workspaceId}`)
          }
        }
        // Notify renderer to re-read automations.json
        this.broadcastAutomationsChanged(workspaceId)
      },
      onPagesListChange: (pages) => {
        sessionLog.info(`Pages changed in ${workspaceId} (${pages.length} pages)`)
        // Rebuild the synthetic page-refresh cron matchers (page.json is the
        // completion marker, so this also fires after every refresh run)
        this.automationSystems.get(workspaceRootPath)?.reloadPageRefreshMatchers()
        this.broadcastPagesChanged(workspaceId, pages)
      },
      onPageGroupsChange: (groups) => {
        sessionLog.info(`Page groups changed in ${workspaceId} (${groups.length} groups)`)
        this.eventSink?.(RPC_CHANNELS.pages.GROUPS_CHANGED, { to: 'workspace', workspaceId }, workspaceId, groups)
      },
      onLlmConnectionsChange: () => {
        sessionLog.info(`LLM connections changed in ${workspaceId}`)
        this.broadcastLlmConnectionsChanged()
      },
      onAppThemeChange: (theme) => {
        sessionLog.info(`App theme changed`)
        this.broadcastAppThemeChanged(theme)
      },
      onDefaultPermissionsChange: () => {
        sessionLog.info('Default permissions changed')
        this.broadcastDefaultPermissionsChanged()
      },
      onSkillsListChange: async (skills) => {
        sessionLog.info(`Skills list changed in ${workspaceRootPath} (${skills.length} skills)`)
        this.broadcastSkillsChanged(workspaceId, skills)
      },
      onSkillChange: async (slug, skill) => {
        sessionLog.info(`Skill '${slug}' changed:`, skill ? 'updated' : 'deleted')
        // Broadcast updated list to UI
        const { loadAllSkills } = await import('@craft-agent/shared/skills')
        const skills = loadAllSkills(workspaceRootPath)
        this.broadcastSkillsChanged(workspaceId, skills)
      },

      // Session metadata changes (edits to session.jsonl headers).
      // Detects changes from both internal writes (self) and external sources
      // (other instances, scripts, manual edits).
      onSessionMetadataChange: (sessionId, header) => {
        const managed = this.sessions.get(sessionId)
        if (!managed) return

        // Check if this is our own write echoing back via fs.watch().
        // Self-writes don't need in-memory sync (already up to date), but
        // still need to notify the automation system for event matching.
        const incomingSignature = getHeaderMetadataSignature(header)
        const lastWrittenSignature = sessionPersistenceQueue.getLastWrittenSignature(sessionId)
        const isSelfWrite = !!(lastWrittenSignature && incomingSignature === lastWrittenSignature)

        // For external writes: sync in-memory state + emit UI events.
        // Skip for self-writes to avoid feedback loops (especially on Windows
        // where fs.watch fires aggressively: unlink + rename = 2+ events).
        if (!isSelfWrite) {
          // Defer external metadata application when:
          // 1. Session is actively processing (agent running), OR
          // 2. Session was just written programmatically (set_session_status/labels tool)
          //    — fs.watch fires during atomic write (unlink+rename) and can read stale data
          const hasWriteGuard = managed._metadataWriteGuardUntil && Date.now() < managed._metadataWriteGuardUntil
          if (managed.isProcessing || hasWriteGuard) {
            managed.pendingExternalMetadata = header
            if (hasWriteGuard) {
              sessionLog.info(`Deferred external metadata update for session ${sessionId} (recent programmatic write)`)
            } else {
              sessionLog.info(`Deferred external metadata update for session ${sessionId} (processing active)`)
            }
          } else {
            this.applyExternalSessionMetadata(managed, header)
          }
        }

        // Always notify automation system — it does its own diffing and needs
        // to see both self-writes and external changes for event matching.
        const automationSystem = this.automationSystems.get(managed.workspace.rootPath)
        if (automationSystem) {
          automationSystem.updateSessionMetadata(sessionId, {
            permissionMode: header.permissionMode,
            labels: this.canonicalLabels(managed.workspace.rootPath, header.labels),
            isFlagged: header.isFlagged,
            sessionStatus: header.sessionStatus,
            sessionName: header.name,
          }).catch((error) => {
            sessionLog.error(`[Automations] Failed to update session metadata:`, error)
          })
        }
      },
    }

    const watcher = new ConfigWatcher(workspaceRootPath, callbacks)
    watcher.start()
    this.configWatchers.set(workspaceRootPath, watcher)

    // Initialize AutomationSystem for this workspace (includes scheduler, handlers, and event logging)
    if (!this.automationSystems.has(workspaceRootPath)) {
      const automationSystem = new AutomationSystem({
        workspaceRootPath,
        workspaceId,
        enableScheduler: true,
        onPromptsReady: (readyPrompts) => this.runReadyPrompts(workspaceId, workspaceRootPath, readyPrompts),
        onError: (event, error) => {
          sessionLog.error(`Automation failed for ${event}:`, error.message)
        },
      })
      this.automationSystems.set(workspaceRootPath, automationSystem)
      sessionLog.info(`Initialized AutomationSystem for workspace ${workspaceId}`)
    }
  }

  /**
   * Manually notify the ConfigWatcher of a file change.
   * Workaround for Bun's fs.watch on Linux not detecting atomic renames.
   */
  notifyConfigFileChange(workspaceRootPath: string, relativePath: string): void {
    const watcher = this.configWatchers.get(workspaceRootPath)
    watcher?.notifyFileChange(relativePath)
  }

  /**
   * Reload sources for all sessions in a workspace, skipping those currently processing.
   */
  private async reloadSourcesForWorkspace(workspaceRootPath: string): Promise<void> {
    for (const [_, managed] of this.sessions) {
      if (managed.workspace.rootPath === workspaceRootPath) {
        if (managed.isProcessing) {
          sessionLog.info(`Skipping source reload for session ${managed.id} (processing)`)
          continue
        }
        await this.reloadSessionSources(managed)
      }
    }
  }

  private broadcastSourcesChanged(workspaceId: string, sources: LoadedSource[]): void {
    if (!this.eventSink) return
    this.eventSink(RPC_CHANNELS.sources.CHANGED, { to: 'workspace', workspaceId }, workspaceId, sources)
  }

  private broadcastStatusesChanged(workspaceId: string): void {
    if (!this.eventSink) return
    sessionLog.info(`Broadcasting statuses changed for ${workspaceId}`)
    this.eventSink(RPC_CHANNELS.statuses.CHANGED, { to: 'workspace', workspaceId }, workspaceId)
  }

  private broadcastLabelsChanged(workspaceId: string): void {
    if (!this.eventSink) return
    sessionLog.info(`Broadcasting labels changed for ${workspaceId}`)
    this.eventSink(RPC_CHANNELS.labels.CHANGED, { to: 'workspace', workspaceId }, workspaceId)
  }

  private broadcastAutomationsChanged(workspaceId: string): void {
    if (!this.eventSink) return
    sessionLog.info(`Broadcasting automations changed for ${workspaceId}`)
    this.eventSink(RPC_CHANNELS.automations.CHANGED, { to: 'workspace', workspaceId }, workspaceId)
  }

  private broadcastAppThemeChanged(theme: import('@craft-agent/shared/config').ThemeOverrides | null): void {
    if (!this.eventSink) return
    sessionLog.info(`Broadcasting app theme changed`)
    this.eventSink(RPC_CHANNELS.theme.APP_CHANGED, { to: 'all' }, theme)
  }

  private broadcastLlmConnectionsChanged(): void {
    if (!this.eventSink) return
    sessionLog.info('Broadcasting LLM connections changed')
    this.eventSink(RPC_CHANNELS.llmConnections.CHANGED, { to: 'all' })
  }

  private broadcastSkillsChanged(workspaceId: string, skills: import('@craft-agent/shared/skills').LoadedSkill[]): void {
    if (!this.eventSink) return
    sessionLog.info(`Broadcasting skills changed (${skills.length} skills)`)
    this.eventSink(RPC_CHANNELS.skills.CHANGED, { to: 'workspace', workspaceId }, workspaceId, skills)
  }

  private broadcastPagesChanged(workspaceId: string, pages: import('@craft-agent/shared/pages').LoadedPage[]): void {
    if (!this.eventSink) return
    sessionLog.info(`Broadcasting pages changed (${pages.length} pages)`)
    this.eventSink(RPC_CHANNELS.pages.CHANGED, { to: 'workspace', workspaceId }, workspaceId, pages)
  }

  private broadcastDefaultPermissionsChanged(): void {
    if (!this.eventSink) return
    sessionLog.info('Broadcasting default permissions changed')
    this.eventSink(RPC_CHANNELS.permissions.DEFAULTS_CHANGED, { to: 'all' }, null)
  }

  /**
   * Reload sources for a session with an active agent.
   * Called by ConfigWatcher when source files change on disk.
   * If agent is null (session hasn't sent any messages), skip - fresh build happens on next message.
   */
  private async reloadSessionSources(managed: ManagedSession): Promise<void> {
    if (!managed.agent) return  // No agent = nothing to update (fresh build on next message)

    const workspaceRootPath = managed.workspace.rootPath
    sessionLog.info(`Reloading sources for session ${managed.id}`)

    // Reload all sources from disk
    const allSources = loadAllSources(workspaceRootPath)
    managed.agent.setAllSources(allSources)

    // Rebuild MCP and API servers for session's enabled sources
    const enabledSlugs = managed.enabledSourceSlugs || []
    const enabledSources = allSources.filter(s =>
      enabledSlugs.includes(s.config.slug) && isSourceUsable(s)
    )
    // Pass session path so large API responses can be saved to session folder
    const sessionPath = getSessionStoragePath(workspaceRootPath, managed.id)
    const { mcpServers, apiServers } = await buildServersFromSources(enabledSources, sessionPath, managed.tokenRefreshManager, managed.agent?.getSummarizeCallback())
    const intendedSlugs = enabledSources.map(s => s.config.slug)

    await managed.agent.setSourceServers(mcpServers, apiServers, intendedSlugs)

    sessionLog.info(`Sources reloaded for session ${managed.id}: ${Object.keys(mcpServers).length} MCP, ${Object.keys(apiServers).length} API`)
  }

  /**
   * Pick up new credentials: at startup, and after onboarding or a settings change (SETUP passes
   * the slug of the connection whose credentials changed).
   *
   * Connection credentials never go into process.env, which every process the app starts
   * inherits (the Pi subprocess and the shell commands its agent runs among them). Each Claude
   * agent resolves its own connection's credentials in postInit and starts its CLIs with only
   * those (`buildClaudeSubprocessEnv`); a Pi agent sends its own to its subprocess.
   *
   * @param connectionSlug - The connection whose credentials changed, if any
   */
  async reinitializeAuth(connectionSlug?: string): Promise<void> {
    try {
      // Running agents on the connection keep what their postInit resolved, and a Claude agent's
      // CLIs start with that: resolve it again.
      if (connectionSlug) await this.reresolveAgentCredentials(connectionSlug)

      // The auth variables Craft manages back at the values the app started with, minus the
      // shell's Claude Bedrock-routing switches, which must never reach a Claude CLI.
      resetManagedAnthropicAuthEnvVars()
      resetSummarizationClient()
    } catch (error) {
      sessionLog.error('Failed to reinitialize auth:', error)
      throw error
    }
  }

  /**
   * Run postInit again for the running agents on a connection, so their next title, completion or
   * turn uses its new credentials. A keep-alive session's live CLI keeps the ones it started with
   * until it restarts (a revoked credential ends in the auth retry, which recreates the agent).
   */
  private async reresolveAgentCredentials(connectionSlug: string): Promise<void> {
    const agents = [...this.sessions.values()]
      .filter(managed => managed.llmConnection === connectionSlug && managed.agent)
      .map(managed => managed.agent!)
    await Promise.all(agents.map(agent => agent.postInit().catch(error => {
      sessionLog.warn(`Re-resolving credentials for ${connectionSlug} failed:`, error)
    })))
  }

  async initialize(): Promise<void> {
    this.startIdleAgentRelease()
    // Large tool results (decision model, toggle `largeResults`): the process-wide filter keeps the
    // parts the agent's intent needs instead of a summary; it no-ops while the toggle is off.
    setLargeResultFilter(buildLargeResultFilter({ log: (line) => sessionLog.info(line) }))
    // Guarded mode behaves as Ask while its risk check cannot run (decision layer or feature off).
    setGuardedModeActiveResolver(() => isDecisionFeatureActive('guardedMode'))
    // Idle sessions give back their CLI/subprocess and MCP connections (runtime-release.ts).
    if (!this.runtimeReleaseTimer) {
      this.runtimeReleaseTimer = setInterval(() => this.releaseIdleRuntimes(), RUNTIME_RELEASE_SWEEP_MS)
      this.runtimeReleaseTimer.unref?.()
    }

    try {
      // Backfill missing `models` arrays on existing LLM connections
      migrateLegacyLlmConnectionsConfig()

      // Fix defaultLlmConnection if it points to a non-existent connection
      migrateOrphanedDefaultConnections()

      // Migrate legacy credentials to LLM connection format (one-time migration)
      // This ensures credentials saved before LLM connections are available via the new system
      await migrateLegacyCredentials()

      // Auth variables at their startup values (agents resolve their own credentials in postInit)
      await this.reinitializeAuth()

      // Eagerly activate ConfigWatcher + AutomationSystem for every workspace so
      // the scheduler and event handlers start at boot — not lazily on first
      // client connect. This is critical for headless servers where no UI may
      // ever connect, yet scheduled/event-driven automations must still fire.
      const workspaces = getWorkspaces()
      for (const workspace of workspaces) {
        this.setupConfigWatcher(workspace.rootPath, workspace.id)
      }

      // Signal fast-path readiness so the first window can open immediately.
      // Session discovery (disk I/O that can block on cloud-evicted files) runs
      // in the background behind sessionsGate — see loadSessionsFromDiskAsync.
      this.initGate.markReady()

      // Load existing sessions from disk off the critical path. Fire-and-forget:
      // it settles sessionsGate (ready) on its own; list handlers await that.
      void this.loadSessionsFromDiskAsync()
    } catch (error) {
      this.initGate.markFailed(error)
      // The background load never starts on a fast-path failure, so settle its
      // gate here too — otherwise list handlers would hang forever.
      this.sessionsGate.markFailed(error)
      throw error
    }
  }

  /**
   * Load all existing sessions from disk into memory (metadata only — messages
   * are lazy-loaded). Runs off the critical path so a cloud-evicted session file
   * can't block the first window (craft-agents#1113): listStoredSessionsAsync
   * reads headers on the libuv threadpool and skips offloaded/unreadable files.
   * Settles sessionsGate in `finally` so list handlers (getSessions, unread,
   * badge) resolve against a populated map even if a workspace fails.
   */
  private async loadSessionsFromDiskAsync(): Promise<void> {
    try {
      const workspaces = getWorkspaces()
      let totalSessions = 0
      for (const workspace of workspaces) {
        totalSessions += this.ingestWorkspaceSessions(workspace, await listStoredSessionsAsync(workspace.rootPath))
      }
      sessionLog.info(`Loaded ${totalSessions} sessions from disk (metadata only, async)`)
    } catch (error) {
      sessionLog.error('Failed to load sessions from disk (async):', error)
    } finally {
      // Idempotent: no-op if initialize() already markFailed'd on a fast-path error.
      this.sessionsGate.markReady()
    }
  }

  /**
   * Hydrate in-memory ManagedSessions from one workspace's on-disk session
   * metadata. Called per workspace by loadSessionsFromDiskAsync. Returns the
   * number of sessions ingested.
   */
  private ingestWorkspaceSessions(workspace: Workspace, sessionMetadata: SessionMetadata[]): number {
    const workspaceRootPath = workspace.rootPath
    // Load workspace config once per workspace for default working directory
    const wsConfig = loadWorkspaceConfig(workspaceRootPath)
    const wsDefaultWorkingDir = wsConfig?.defaults?.workingDirectory
    // Label tree once per workspace: stored labels are read in canonical form (canonicalLabels)
    let labelTree: LabelConfig[] | undefined
    try { labelTree = listLabels(workspaceRootPath) } catch (e) { sessionLog.warn(`Could not read labels for ${workspaceRootPath}:`, e) }

    let count = 0
    for (const meta of sessionMetadata) {
      // Create managed session from metadata only (messages lazy-loaded on demand)
      // This dramatically reduces memory usage at startup - messages are loaded
      // when getSession() is called for a specific session
      const managed = createManagedSession(meta, workspace, {
        // The header carries the session's explicit source selection (persisted at
        // creation / by setSessionSources). Seed it now so the renderer's very first
        // session list shows the right chips — sessions without one hydrate any legacy
        // body value on message load (see hydrateMessagesForColdPersist).
        enabledSourceSlugs: meta.enabledSourceSlugs,
        workingDirectory: meta.workingDirectory ?? wsDefaultWorkingDir,
      })

      // Older auto-labelling stored values on plain labels (`bug::bug`, `bug::Bug`) and empty values
      // (`trip::`). Read them in canonical form before the automation snapshot below, so the cleanup
      // fires no label events; the canonical list reaches disk with the session's next save.
      if (labelTree) managed.labels = this.canonicalLabels(workspaceRootPath, managed.labels, labelTree)

      // Migration: clear orphaned llmConnection references (e.g., after connection was deleted)
      if (managed.llmConnection) {
        const conn = resolveSessionConnection(managed.llmConnection, undefined)
        if (!conn) {
          sessionLog.warn(`Session ${meta.id} has orphaned llmConnection "${managed.llmConnection}", clearing`)
          managed.llmConnection = undefined
          managed.connectionLocked = false
        }
      }

      // Initialize mode-manager state for restored sessions even before agent creation.
      // This keeps diagnostics/effective mode aligned with persisted session metadata.
      setPermissionMode(meta.id, managed.permissionMode ?? 'ask', { changedBy: 'restore' })
      if (managed.previousPermissionMode) {
        hydratePreviousPermissionMode(meta.id, managed.previousPermissionMode)
      }

      this.sessions.set(meta.id, managed)

      // Initialize session metadata in AutomationSystem for diffing
      const automationSystem = this.automationSystems.get(workspaceRootPath)
      if (automationSystem) {
        automationSystem.setInitialSessionMetadata(meta.id, {
          permissionMode: meta.permissionMode,
          labels: managed.labels,
          isFlagged: meta.isFlagged,
          sessionStatus: meta.sessionStatus,
          sessionName: managed.name,
        })
      }

      count++
    }
    return count
  }

  /**
   * A session's labels in canonical form for its workspace's label tree (canonicalizeSessionLabels):
   * how every label list read from disk or handed in by a writer is stored, so older auto-labelling's
   * `bug::bug` / `bug::Bug` / `trip::` read as `bug` / `trip` and duplicates never reach the UI,
   * automations or agents. Unchanged when the label config can't be read.
   */
  private canonicalLabels(workspaceRootPath: string, labels: string[] | undefined, labelTree?: LabelConfig[]): string[] | undefined {
    if (!labels?.length) return labels
    try {
      return canonicalizeSessionLabels(labels, labelTree ?? listLabels(workspaceRootPath))
    } catch (e) {
      sessionLog.warn('Could not canonicalize session labels:', e)
      return labels
    }
  }

  /** The session a branch was forked from: live in memory, else its header on disk. */
  private branchParent(managed: ManagedSession): BranchParent | null {
    if (!managed.branchFromSessionPath) return null
    const parentId = basename(managed.branchFromSessionPath)
    return this.sessions.get(parentId) ?? readSessionHeader(getSessionFilePath(managed.workspace.rootPath, parentId))
  }

  // Suppress fs.watch metadata-revert events for the window in which our own
  // atomic write completes. See onSessionMetadataChange.
  private setMetadataWriteGuard(managed: ManagedSession): void {
    managed._metadataWriteGuardUntil = Date.now() + METADATA_WRITE_GUARD_MS
  }

  /**
   * Persist a session to disk (async, with debouncing in the persistence queue).
   *
   * Cold-session path: if messages haven't been lazy-loaded yet, hydrate them
   * synchronously from the JSONL first — otherwise the snapshot we enqueue
   * would write `messages: []` over the real messages on disk. Hydration
   * deliberately does NOT touch persistent metadata fields (name, labels,
   * sessionStatus, llmConnection, ...) because the caller may have just
   * mutated them; the in-memory mutation must win over what's on disk.
   * `loadStoredSession` is synchronous (sync fs reads), so the entire path
   * stays sync — no microtask race window between the load and the enqueue.
   */
  private persistSession(managed: ManagedSession): void {
    if (!managed.messagesLoaded) {
      this.hydrateMessagesForColdPersist(managed)
    }
    this.enqueuePersist(managed)
  }

  // Cold-persist hydration. Mirrors the messages/queue-recovery half of
  // loadMessagesFromDisk but skips the metadata field syncs. Sets
  // messagesLoaded=true so subsequent persistSession calls take the fast path.
  // Subsequent ensureMessagesLoaded calls also short-circuit, which is fine —
  // queue recovery has already run here.
  private hydrateMessagesForColdPersist(managed: ManagedSession): void {
    sessionLog.debug(`Cold-load triggered for persistSession on ${managed.id}`)
    const stored = loadStoredSession(managed.workspace.rootPath, managed.id)
    if (stored) {
      managed.messages = (stored.messages || []).map(storedToMessage)
      managed.tokenUsage = stored.tokenUsage
      managed.pendingPlanExecution = stored.pendingPlanExecution
      // Deferred-load fields (intentionally undefined after startup, see
      // ingestWorkspaceSessions). Populate from disk only if not already set in
      // memory — a caller may have mutated them via setSessionSources etc.
      if (managed.enabledSourceSlugs === undefined) managed.enabledSourceSlugs = stored.enabledSourceSlugs
      if (managed.lastReadMessageId === undefined) managed.lastReadMessageId = stored.lastReadMessageId
      if (managed.hasUnread === undefined) managed.hasUnread = stored.hasUnread
      if (managed.sharedUrl === undefined) managed.sharedUrl = stored.sharedUrl
      if (managed.sharedId === undefined) managed.sharedId = stored.sharedId
      if (managed.transferredSessionSummary === undefined) managed.transferredSessionSummary = stored.transferredSessionSummary
      if (managed.transferredSessionSummaryApplied === undefined) managed.transferredSessionSummaryApplied = stored.transferredSessionSummaryApplied

      // Queue recovery: find orphaned queued messages from crash/restart and re-queue them.
      const orphanedQueued = managed.messages.filter(m =>
        m.role === 'user' && m.isQueued === true
      )
      if (orphanedQueued.length > 0) {
        sessionLog.info(`Recovering ${orphanedQueued.length} queued message(s) for session ${managed.id}`)
        for (const msg of orphanedQueued) {
          managed.messageQueue.push({
            message: msg.content,
            messageId: msg.id,
            attachments: undefined,
            storedAttachments: msg.attachments,
            options: undefined,
          })
        }
        if (!managed.isProcessing && managed.messageQueue.length > 0) {
          // Due now, so a send that triggered this load is queued behind the recovered messages
          const releaseReplay = this.reserveQueueReplay(managed)
          setImmediate(() => {
            this.processNextQueuedMessage(managed.id, releaseReplay)
          })
        }
      }
      sessionLog.debug(`Cold-hydrated ${managed.messages.length} messages for session ${managed.id}`)
    }
    managed.messagesLoaded = true
  }

  // Build the StoredSession snapshot and hand it to the persistence queue.
  // Caller must ensure `managed.messagesLoaded` is true.
  private enqueuePersist(managed: ManagedSession): void {
    try {
      // Filter out transient status messages (progress indicators like "Compacting...")
      // Error messages are now persisted with rich fields for diagnostics
      const persistableMessages = managed.messages.filter(m =>
        m.role !== 'status'
      )

      const storedSession: StoredSession = {
        ...pickSessionFields(managed),
        workspaceRootPath: managed.workspace.rootPath,
        createdAt: managed.createdAt ?? Date.now(),
        lastUsedAt: Date.now(),
        messages: persistableMessages.map(messageToStored),
        tokenUsage: managed.tokenUsage ?? DEFAULT_TOKEN_USAGE,
      } as StoredSession

      // Queue for async persistence with debouncing
      sessionPersistenceQueue.enqueue(storedSession)
    } catch (error) {
      sessionLog.error(`Failed to queue session ${managed.id} for persistence:`, error)
    }
  }

  // Flush a specific session immediately (call on session close/switch).
  // Cold-persist hydration is synchronous, so by the time we reach here the
  // queue already has an entry whenever persistSession was just called.
  async flushSession(sessionId: string): Promise<void> {
    await sessionPersistenceQueue.flush(sessionId)
  }

  // Flush all pending sessions (call on app quit).
  async flushAllSessions(): Promise<void> {
    await sessionPersistenceQueue.flushAll()
  }

  // ============================================
  // Unified Auth Request Helpers
  // ============================================

  /**
   * Get human-readable description for auth request
   */
  private getAuthRequestDescription(request: AuthRequest): string {
    switch (request.type) {
      case 'credential':
        return `Authentication required for ${request.sourceName}`
      case 'oauth':
        return `OAuth authentication for ${request.sourceName}`
      case 'oauth-google':
        return `Sign in with Google for ${request.sourceName}`
      case 'oauth-slack':
        return `Sign in with Slack for ${request.sourceName}`
      case 'oauth-microsoft':
        return `Sign in with Microsoft for ${request.sourceName}`
    }
  }

  /**
   * Format auth result message to send back to agent
   */
  private formatAuthResultMessage(result: AuthResult): string {
    if (result.success) {
      let msg = `Authentication completed for ${result.sourceSlug}.`
      if (result.email) msg += ` Signed in as ${result.email}.`
      if (result.workspace) msg += ` Connected to workspace: ${result.workspace}.`
      msg += ' Credentials have been saved.'
      return msg
    }
    if (result.cancelled) {
      return `Authentication cancelled for ${result.sourceSlug}.`
    }
    return `Authentication failed for ${result.sourceSlug}: ${result.error || 'Unknown error'}`
  }


  /**
   * Complete an auth request and send result back to agent
   * This updates the auth message status and sends a faked user message
   */
  async completeAuthRequest(sessionId: string, result: AuthResult): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot complete auth request - session ${sessionId} not found`)
      return
    }

    // Find and update the pending auth-request message
    const authMessage = managed.messages.find(m =>
      m.role === 'auth-request' &&
      m.authRequestId === result.requestId &&
      m.authStatus === 'pending'
    )

    if (authMessage) {
      authMessage.authStatus = result.success ? 'completed' :
                               result.cancelled ? 'cancelled' : 'failed'
      authMessage.authError = result.error
      authMessage.authEmail = result.email
      authMessage.authWorkspace = result.workspace
    }

    // Emit auth_completed event to update UI
    this.sendEvent({
      type: 'auth_completed',
      sessionId,
      requestId: result.requestId,
      success: result.success,
      cancelled: result.cancelled,
      error: result.error,
    }, managed.workspace.id)

    // Create faked user message with result
    const resultContent = this.formatAuthResultMessage(result)

    // Clear pending auth state
    managed.pendingAuthRequestId = undefined
    managed.pendingAuthRequest = undefined

    // Auto-enable the source in the session after successful auth
    if (result.success && result.sourceSlug) {
      const slugSet = new Set(managed.enabledSourceSlugs || [])
      if (!slugSet.has(result.sourceSlug)) {
        slugSet.add(result.sourceSlug)
        managed.enabledSourceSlugs = Array.from(slugSet)
        sessionLog.info(`Auto-enabled source ${result.sourceSlug} in session ${sessionId} after auth`)
      }

      // Clear any refresh cooldown so the source is immediately usable
      managed.tokenRefreshManager.clearCooldown(result.sourceSlug)
    }

    // Persist session with updated auth message and enabled sources
    this.persistSession(managed)

    // Send the result as a new message to resume conversation
    // Use empty arrays for attachments since this is a system-generated message
    await this.sendMessage(sessionId, resultContent, [], [], {})

    sessionLog.info(`Auth request completed for ${result.sourceSlug}: ${result.success ? 'success' : 'failed'}`)
  }

  /**
   * One OAuth sign-in serves every session paused on the source: complete each session's
   * pending OAuth request for it in this workspace and resume it. `boundRequests` (the cards
   * that started or joined the sign-in) also count when their session no longer holds the
   * request in memory — `pendingAuthRequest` is not persisted, so a restart forgets it.
   * Resumed turns run in the background so sessions don't wait on each other's turns.
   */
  completeAuthRequestsForSource(
    workspaceId: string,
    sourceSlug: string,
    result: { email?: string; workspace?: string },
    boundRequests: Array<{ sessionId: string; authRequestId: string }> = [],
  ): string[] {
    const bound = new Map(boundRequests.map(r => [r.sessionId, r.authRequestId]))
    const resumed: string[] = []
    for (const managed of this.sessions.values()) {
      if (managed.workspace.id !== workspaceId) continue
      // The fresh tokens void any refresh-failure cooldown, whether or not the session was waiting
      managed.tokenRefreshManager.clearCooldown(sourceSlug)

      let requestId: string | undefined
      const pending = managed.pendingAuthRequest
      if (pending) {
        // A session holds one request at a time; answer it only if it is this source's sign-in
        if (pending.type !== 'credential' && pending.sourceSlug === sourceSlug) requestId = pending.requestId
      } else {
        const boundId = bound.get(managed.id)
        if (boundId && managed.messages.some(m =>
          m.role === 'auth-request' && m.authRequestId === boundId && m.authStatus === 'pending')) {
          requestId = boundId
        }
      }
      if (!requestId) continue

      resumed.push(managed.id)
      this.completeAuthRequest(managed.id, { requestId, sourceSlug, success: true, ...result })
        .catch(error => sessionLog.error(`Failed to resume session ${managed.id} after ${sourceSlug} sign-in:`, error))
    }
    return resumed
  }

  /**
   * Handle credential input from the UI (for non-OAuth auth)
   * Called when user submits credentials via the inline form
   */
  async handleCredentialInput(
    sessionId: string,
    requestId: string,
    response: import('@craft-agent/shared/protocol').CredentialResponse
  ): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed?.pendingAuthRequest) {
      sessionLog.warn(`Cannot handle credential input - no pending auth request for session ${sessionId}`)
      return
    }

    const request = managed.pendingAuthRequest as CredentialAuthRequest
    if (request.requestId !== requestId) {
      sessionLog.warn(`Credential request ID mismatch: expected ${request.requestId}, got ${requestId}`)
      return
    }

    if (response.cancelled) {
      await this.completeAuthRequest(sessionId, {
        requestId,
        sourceSlug: request.sourceSlug,
        success: false,
        cancelled: true,
      })
      return
    }

    try {
      // Store credentials using existing workspace ID extraction pattern
      const credManager = getCredentialManager()
      // Extract workspace ID from root path (last segment of path)
      const wsId = basename(managed.workspace.rootPath) || managed.workspace.id

      if (request.mode === 'basic') {
        // Store value as JSON string {username, password} - credential-manager.ts parses it for basic auth
        await credManager.set(
          { type: 'source_basic', workspaceId: wsId, sourceId: request.sourceSlug },
          { value: JSON.stringify({ username: response.username, password: response.password }) }
        )
      } else if (request.mode === 'bearer') {
        await credManager.set(
          { type: 'source_bearer', workspaceId: wsId, sourceId: request.sourceSlug },
          { value: response.value! }
        )
      } else if (request.mode === 'multi-header') {
        // Store multi-header credentials as JSON { "DD-API-KEY": "...", "DD-APPLICATION-KEY": "..." }.
        // A single header matching the source's headerName is stored bare so it never
        // reaches the wire as a serialized object (#1067).
        await credManager.set(
          { type: 'source_apikey', workspaceId: wsId, sourceId: request.sourceSlug },
          { value: serializeHeaderCredential(response.headers ?? {}, request.headerName) }
        )
      } else {
        // header or query - both use API key storage
        await credManager.set(
          { type: 'source_apikey', workspaceId: wsId, sourceId: request.sourceSlug },
          { value: response.value! }
        )
      }

      // Update source config to mark as authenticated
      const { markSourceAuthenticated } = await import('@craft-agent/shared/sources')
      markSourceAuthenticated(managed.workspace.rootPath, request.sourceSlug)

      // Mark source as unseen so fresh guide is injected on next message
      if (managed.agent) {
        managed.agent.markSourceUnseen(request.sourceSlug)
      }

      await this.completeAuthRequest(sessionId, {
        requestId,
        sourceSlug: request.sourceSlug,
        success: true,
      })
    } catch (error) {
      sessionLog.error(`Failed to save credentials for ${request.sourceSlug}:`, error)
      await this.completeAuthRequest(sessionId, {
        requestId,
        sourceSlug: request.sourceSlug,
        success: false,
        error: error instanceof Error ? error.message : 'Failed to save credentials',
      })
    }
  }

  getWorkspaces(): Workspace[] {
    return getWorkspaces()
  }

  getWorkspacesInfo(): WorkspaceInfo[] {
    return getWorkspaces().map(({ rootPath, createdAt, ...info }) => info)
  }

  getActiveSessionCount(workspaceId?: string): number {
    let count = 0
    for (const managed of this.sessions.values()) {
      if (workspaceId && managed.workspace.id !== workspaceId) continue
      if (managed.isProcessing) count++
    }
    return count
  }

  getWorkspaceAutomationSummary(workspaceId: string): { automationCount: number; schedulerRunning: boolean } {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) return { automationCount: 0, schedulerRunning: false }

    const automationSystem = this.automationSystems.get(workspace.rootPath)
    if (!automationSystem) return { automationCount: 0, schedulerRunning: false }

    const config = automationSystem.getConfig()
    let automationCount = 0
    if (config) {
      for (const matchers of Object.values(config.automations)) {
        automationCount += matchers?.length ?? 0
      }
    }

    return {
      automationCount,
      // SchedulerService is running if the system was created with enableScheduler
      schedulerRunning: !automationSystem.isDisposed(),
    }
  }

  getActiveSessionsInfo(): ActiveSessionInfo[] {
    const result: ActiveSessionInfo[] = []
    for (const managed of this.sessions.values()) {
      if (!managed.isProcessing) continue

      let status: SessionProcessingStatus = 'processing'
      if (managed.stopRequested) status = 'idle'

      result.push({
        sessionId: managed.id,
        workspaceId: managed.workspace.id,
        workspaceName: managed.workspace.name,
        title: managed.name || undefined,
        status,
        triggeredBy: managed.triggeredBy
          ? { automationName: managed.triggeredBy.automationName ?? 'Unknown', timestamp: managed.triggeredBy.timestamp ?? 0 }
          : undefined,
        createdAt: managed.lastMessageAt,
      })
    }
    return result
  }

  getSessions(workspaceId?: string): Session[] {
    // Returns session metadata only - messages are NOT included to save memory
    // Use getSession(id) to load messages for a specific session
    let sessions = Array.from(this.sessions.values())

    // Filter by workspace if specified (used when switching workspaces)
    if (workspaceId) {
      sessions = sessions.filter(m => m.workspace.id === workspaceId)
    }

    return sessions
      .map(m => managedToSession(m))
      .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
  }

  /**
   * Aggregate unread state across all workspaces.
   * Excludes hidden and archived sessions from counts/indicators.
   */
  getUnreadSummary(): UnreadSummary {
    const byWorkspace: Record<string, number> = {}
    const hasUnreadByWorkspace: Record<string, boolean> = {}

    for (const workspace of getWorkspaces()) {
      byWorkspace[workspace.id] = 0
      hasUnreadByWorkspace[workspace.id] = false
    }

    for (const session of this.sessions.values()) {
      if (session.hidden || session.isArchived) continue
      if (!session.hasUnread) continue

      const workspaceId = session.workspace.id
      byWorkspace[workspaceId] = (byWorkspace[workspaceId] ?? 0) + 1
      hasUnreadByWorkspace[workspaceId] = true
    }

    const totalUnreadSessions = Object.values(byWorkspace).reduce((sum, count) => sum + count, 0)

    return {
      totalUnreadSessions,
      byWorkspace,
      hasUnreadByWorkspace,
    }
  }

  /**
   * Refresh badge count from current unread state.
   * Called by renderer on mount — ensures badge is set even if the initial
   * emitUnreadSummaryChanged() fired before the renderer was ready.
   */
  refreshBadge(): void {
    const summary = this.getUnreadSummary()
    sessionRuntimeHooks.updateBadgeCount(summary.totalUnreadSessions)
  }

  /**
   * Broadcast global unread summary to all workspace windows.
   */
  private emitUnreadSummaryChanged(): void {
    const summary = this.getUnreadSummary()

    // Update badge via runtime hook — host decides whether/how to render badges
    sessionRuntimeHooks.updateBadgeCount(summary.totalUnreadSessions)

    if (!this.eventSink) return

    // Broadcast to renderers for UI updates (session list dots, etc.)
    this.eventSink(RPC_CHANNELS.sessions.UNREAD_SUMMARY_CHANGED, { to: 'all' }, summary)
  }

  /**
   * Get a single session by ID with all messages loaded.
   * Used for lazy loading session messages when session is selected.
   * Messages are loaded from disk on first access to reduce memory usage.
   */
  async getSession(sessionId: string): Promise<Session | null> {
    const m = this.sessions.get(sessionId)
    if (!m) return null

    // Lazy-load messages from disk if not yet loaded
    await this.ensureMessagesLoaded(m)

    return managedToSession(m, { messages: m.messages })
  }

  /**
   * Ensure messages are loaded for a managed session.
   * Uses promise deduplication to prevent race conditions when multiple
   * concurrent calls (e.g., rapid session switches + message send) try
   * to load messages simultaneously.
   */
  private async ensureMessagesLoaded(managed: ManagedSession): Promise<void> {
    if (managed.messagesLoaded) return

    // Deduplicate concurrent loads - return existing promise if already loading
    const existingPromise = this.messageLoadingPromises.get(managed.id)
    if (existingPromise) {
      return existingPromise
    }

    const loadPromise = this.loadMessagesFromDisk(managed)
    this.messageLoadingPromises.set(managed.id, loadPromise)

    try {
      await loadPromise
    } finally {
      this.messageLoadingPromises.delete(managed.id)
    }
  }

  /**
   * Internal: Load messages from disk storage into the managed session.
   */
  private async loadMessagesFromDisk(managed: ManagedSession): Promise<void> {
    const storedSession = loadStoredSession(managed.workspace.rootPath, managed.id)
    if (storedSession) {
      managed.messages = (storedSession.messages || []).map(storedToMessage)
      managed.tokenUsage = storedSession.tokenUsage
      managed.pendingPlanExecution = storedSession.pendingPlanExecution
      managed.lastReadMessageId = storedSession.lastReadMessageId
      managed.hasUnread = storedSession.hasUnread  // Explicit unread flag for NEW badge state machine
      managed.enabledSourceSlugs = storedSession.enabledSourceSlugs
      managed.sharedUrl = storedSession.sharedUrl
      managed.sharedId = storedSession.sharedId
      // Sync name from disk - ensures title persistence across lazy loading
      managed.name = storedSession.name
      // Restore LLM connection state - ensures correct provider on resume
      if (storedSession.llmConnection) {
        managed.llmConnection = storedSession.llmConnection
      }
      if (storedSession.connectionLocked) {
        managed.connectionLocked = storedSession.connectionLocked
      }
      // Sync transferred session summary state from disk
      managed.transferredSessionSummary = storedSession.transferredSessionSummary
      managed.transferredSessionSummaryApplied = storedSession.transferredSessionSummaryApplied
      sessionLog.debug(`Lazy-loaded ${managed.messages.length} messages for session ${managed.id}`)

      // Queue recovery: find orphaned queued messages from crash/restart and re-queue them
      const orphanedQueued = managed.messages.filter(m =>
        m.role === 'user' && m.isQueued === true
      )
      if (orphanedQueued.length > 0) {
        sessionLog.info(`Recovering ${orphanedQueued.length} queued message(s) for session ${managed.id}`)
        for (const msg of orphanedQueued) {
          managed.messageQueue.push({
            message: msg.content,
            messageId: msg.id,
            attachments: undefined,  // Attachments already stored on disk
            storedAttachments: msg.attachments,
            options: undefined,
          })
        }
        // Process queue when session becomes active (will be triggered by first message or interaction)
        // Use setImmediate to avoid blocking the load and allow session state to settle. Due now, so
        // a send that triggered this load is queued behind the recovered messages.
        if (!managed.isProcessing && managed.messageQueue.length > 0) {
          const releaseReplay = this.reserveQueueReplay(managed)
          setImmediate(() => {
            this.processNextQueuedMessage(managed.id, releaseReplay)
          })
        }
      }
    }
    managed.messagesLoaded = true
  }

  /**
   * Get the filesystem path to a session's folder
   */
  getSessionPath(sessionId: string): string | null {
    const managed = this.sessions.get(sessionId)
    if (!managed) return null
    return getSessionStoragePath(managed.workspace.rootPath, sessionId)
  }

  async createSession(
    workspaceId: string,
    options?: import('@craft-agent/shared/protocol').CreateSessionOptions,
    // Transport concern, deliberately NOT on the wire DTO: by default every created session is
    // announced to the renderer (see notifySessionCreated). Callers that announce it themselves
    // pass `{ emitCreatedEvent: false }`: the `sessions:create` RPC tells every client but the
    // caller, which adds the session from the return value.
    internal?: { emitCreatedEvent?: boolean },
  ): Promise<Session> {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) {
      throw new Error(`Workspace ${workspaceId} not found`)
    }

    // Get new session defaults from workspace config (with global fallback)
    // Options.permissionMode overrides the workspace default (used by EditPopover for auto-execute)
    const workspaceRootPath = workspace.rootPath
    const wsConfig = loadWorkspaceConfig(workspaceRootPath)
    const globalDefaults = loadConfigDefaults()

    // Read permission mode from workspace config, fallback to global defaults
    // Callers may pass canonical names (`craft run --mode execute`); an unknown mode would
    // otherwise fall through to Explore's checks, so it is rejected.
    const requestedPermissionMode = options?.permissionMode ? parsePermissionMode(options.permissionMode) : undefined
    if (options?.permissionMode && !requestedPermissionMode) {
      throw new Error(`Invalid permission mode: ${String(options.permissionMode)}. Valid values: explore, ask, guarded, execute`)
    }
    const defaultPermissionMode = requestedPermissionMode
      ?? wsConfig?.defaults?.permissionMode
      ?? globalDefaults.workspaceDefaults.permissionMode

    const userDefaultWorkingDir = wsConfig?.defaults?.workingDirectory || undefined
    // Resolve thinking level with caller-first precedence, matching permissionMode above:
    //   caller override → workspace default → global default.
    // normalizeThinkingLevel() tolerates undefined/unknown inputs.
    const defaultThinkingLevel =
      normalizeThinkingLevel(options?.thinkingLevel)
      ?? normalizeThinkingLevel(wsConfig?.defaults?.thinkingLevel)
      ?? getDefaultThinkingLevel()
    // Get default model from workspace config (used when no session-specific model is set)
    const defaultModel = wsConfig?.defaults?.model
    // Get default enabled sources from workspace config
    const defaultEnabledSourceSlugs = options?.enabledSourceSlugs ?? wsConfig?.defaults?.enabledSourceSlugs

    // Resolve model tier hints ('fast' / 'default') to actual model IDs.
    // EditPopover uses tier hints instead of hardcoded Anthropic model names
    // so the right model is selected regardless of the active LLM provider.
    let resolvedModelOption = options?.model || defaultModel
    if (resolvedModelOption === 'fast' || resolvedModelOption === 'default') {
      const tierConnection = resolveSessionConnection(
        options?.llmConnection,
        wsConfig?.defaults?.defaultLlmConnection,
      )
      if (tierConnection) {
        resolvedModelOption = resolvedModelOption === 'fast'
          ? (getMiniModel(tierConnection) ?? tierConnection.defaultModel ?? defaultModel)
          : (tierConnection.defaultModel ?? defaultModel)
      } else {
        resolvedModelOption = defaultModel
      }
    }

    // Resolve backend target early for branching policy checks.
    const targetBackendContext = resolveBackendContext({
      sessionConnectionSlug: options?.llmConnection,
      workspaceDefaultConnectionSlug: wsConfig?.defaults?.defaultLlmConnection,
      managedModel: resolvedModelOption,
    })
    const targetProviderType = targetBackendContext.connection?.providerType
      ?? (targetBackendContext.provider === 'pi' ? 'pi' : 'anthropic')
    const targetPiAuthProvider = targetBackendContext.connection?.piAuthProvider

    // Resolve working directory from options:
    // - 'user_default' or undefined: Use workspace's configured default
    // - 'none': No working directory (empty string means session folder only)
    // - Absolute path: Use as-is
    let resolvedWorkingDir: string | undefined
    if (options?.workingDirectory === 'none') {
      resolvedWorkingDir = undefined  // No working directory
    } else if (options?.workingDirectory === 'user_default' || options?.workingDirectory === undefined) {
      resolvedWorkingDir = userDefaultWorkingDir
    } else {
      resolvedWorkingDir = options.workingDirectory
    }

    // Resolve project binding. When a projectId is provided and the project has a
    // workingDirectory configured, inherit it (only when the caller didn't pass an
    // explicit override). This lets "+ New session in {project}" reuse the project's
    // bound directory without duplicating logic on the renderer side.
    // Subtasks and branches inherit their parent's / source's project when the caller didn't
    // bind one explicitly — a child of a project-bound task belongs to that project (board
    // quick-add passes none), and so does a branch, so project-scoped filtering sees the whole
    // family.
    const inheritFromSessionId = options?.parentSessionId ?? options?.branchFromSessionId
    const inheritedProjectId = inheritFromSessionId
      ? this.sessions.get(inheritFromSessionId)?.projectId
      : undefined
    const requestedProjectId = options?.projectId ?? inheritedProjectId
    let resolvedProjectId: string | undefined
    if (requestedProjectId) {
      const { loadProjectById } = await import('@craft-agent/shared/projects')
      const project = loadProjectById(workspaceRootPath, requestedProjectId)
      if (!project) {
        // An EXPLICIT binding to a missing project is a caller bug; an inherited one
        // (parent's project deleted since) just no-ops rather than failing the child.
        if (options?.projectId) {
          throw new Error(`Project ${options.projectId} not found in workspace ${workspaceId}`)
        }
      } else {
        resolvedProjectId = project.config.id
        if (
          (options?.workingDirectory === undefined || options?.workingDirectory === 'user_default') &&
          project.config.workingDirectory
        ) {
          resolvedWorkingDir = project.config.workingDirectory
        }
      }
    }

    // Validate branch request up-front so branch metadata is only set for valid branches.
    // This prevents creating sessions that claim to be branched but don't have copied history.
    // A branch keeps its parent's coding mode: an SDK fork carries the parent's pinned system prompt.
    let branchSourceCodingMode: boolean | undefined
    let validatedBranch: {
      sourceSessionId: string
      sourceMessageId: string
      sourceSession: StoredSession
      branchIdx: number
      branchContextStrategy: 'sdk-fork' | 'seeded-fresh-session'
      branchFromSdkSessionId?: string
      branchFromSessionPath?: string
      branchFromSdkCwd?: string
      branchFromSdkTurnId?: string
      sourceProvider?: 'anthropic' | 'pi'
    } | undefined

    if (options?.branchFromSessionId || options?.branchFromMessageId) {
      if (!options.branchFromSessionId || !options.branchFromMessageId) {
        sessionLog.warn('Branch validation failed: missing branchFromSessionId or branchFromMessageId', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
          branchFromMessageId: options.branchFromMessageId,
        })
        throw new Error('Invalid branch request: both branchFromSessionId and branchFromMessageId are required')
      }

      const sourceManaged = this.sessions.get(options.branchFromSessionId)
      if (sourceManaged) {
        if (sourceManaged.workspace.rootPath !== workspaceRootPath) {
          sessionLog.warn('Branch validation failed: source session belongs to different workspace', {
            workspaceId,
            targetWorkspaceRootPath: workspaceRootPath,
            sourceWorkspaceRootPath: sourceManaged.workspace.rootPath,
            branchFromSessionId: options.branchFromSessionId,
          })
          throw new Error('Invalid branch request: source session belongs to a different workspace')
        }

        // Flush source session to disk to ensure latest message list is available for branch copy.
        this.persistSession(sourceManaged)
        await sessionPersistenceQueue.flush(sourceManaged.id)
      }

      const sourceSession = loadStoredSession(workspaceRootPath, options.branchFromSessionId)
      branchSourceCodingMode = sourceManaged?.codingMode ?? sourceSession?.codingMode
      if (!sourceSession) {
        sessionLog.warn('Branch validation failed: source session not found on disk', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
        })
        throw new Error(`Invalid branch request: source session ${options.branchFromSessionId} not found`)
      }

      const sourceBackendContext = resolveBackendContext({
        sessionConnectionSlug: sourceManaged?.llmConnection || sourceSession.llmConnection,
        workspaceDefaultConnectionSlug: wsConfig?.defaults?.defaultLlmConnection,
        managedModel: sourceManaged?.model || sourceSession.model,
      })
      const sourceProviderType = sourceBackendContext.connection?.providerType
        ?? (sourceBackendContext.provider === 'pi' ? 'pi' : 'anthropic')
      const sourcePiAuthProvider = sourceBackendContext.connection?.piAuthProvider

      const providerMismatch = sourceBackendContext.provider !== targetBackendContext.provider
      const providerTypeMismatch = sourceProviderType !== targetProviderType
      const piAuthProviderMismatch =
        sourceBackendContext.provider === 'pi' && sourcePiAuthProvider !== targetPiAuthProvider

      if (providerMismatch || providerTypeMismatch || piAuthProviderMismatch) {
        sessionLog.warn('Branch validation failed: source and target providers are incompatible', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
          sourceProvider: sourceBackendContext.provider,
          sourceProviderType,
          sourcePiAuthProvider,
          targetProvider: targetBackendContext.provider,
          targetProviderType,
          targetPiAuthProvider,
        })
        throw new Error('Branching is only supported within the same provider/backend. Switch this panel connection and try again.')
      }

      const branchIdx = sourceSession.messages.findIndex(m => m.id === options.branchFromMessageId)
      if (branchIdx === -1) {
        sessionLog.warn('Branch validation failed: message not found in source session', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
          branchFromMessageId: options.branchFromMessageId,
        })
        throw new Error(`Invalid branch request: message ${options.branchFromMessageId} not found in source session`)
      }

      // New branches always use strict provider-level SDK fork semantics.
      // Seeded mode remains only for legacy sessions created before strict fork was enforced.
      const branchContextStrategy: 'sdk-fork' | 'seeded-fresh-session' = 'sdk-fork'

      const branchFromSdkSessionId = branchContextStrategy === 'sdk-fork'
        ? (sourceManaged?.sdkSessionId || sourceSession.sdkSessionId)
        : undefined
      const branchFromSessionPath = branchContextStrategy === 'sdk-fork'
        ? getSessionStoragePath(workspaceRootPath, options.branchFromSessionId)
        : undefined
      // Capture parent's sdkCwd so the child SDK subprocess can find the parent's
      // session file (stored under ~/.claude/projects/{cwd-hash}/).
      const branchFromSdkCwd = branchContextStrategy === 'sdk-fork'
        ? (sourceManaged?.sdkCwd || sourceSession.sdkCwd)
        : undefined

      // Provider-native branch anchor at branch point.
      // - Claude: assistant message UUID (resumeSessionAt), but only when anchor lineage
      //   matches the parent SDK session being resumed.
      // - Pi: session entry ID loaded from sidecar (pi-turn-anchors.json)
      const branchMessage = sourceSession.messages[branchIdx]
      let branchFromSdkTurnId: string | undefined
      if (branchContextStrategy === 'sdk-fork') {
        if (sourceBackendContext.provider === 'pi') {
          if (branchFromSessionPath) {
            branchFromSdkTurnId = await getPiTurnAnchor(branchFromSessionPath, options.branchFromMessageId)
            if (!branchFromSdkTurnId) {
              sessionLog.warn('Pi branch anchor missing: falling back to full-history fork for this branch', {
                workspaceId,
                branchFromSessionId: options.branchFromSessionId,
                branchFromMessageId: options.branchFromMessageId,
              })
            }
          }
        } else if (sourceBackendContext.provider === 'anthropic') {
          if (branchFromSessionPath && branchFromSdkSessionId) {
            const anchor = await getClaudeTurnAnchor(branchFromSessionPath, options.branchFromMessageId)
            if (!anchor) {
              sessionLog.warn('Claude branch anchor missing: falling back to full-history fork for this branch', {
                workspaceId,
                branchFromSessionId: options.branchFromSessionId,
                branchFromMessageId: options.branchFromMessageId,
              })
            } else if (!anchor.sdkMessageUuid || !isClaudeMessageUuid(anchor.sdkMessageUuid)) {
              sessionLog.warn('Claude branch anchor malformed: falling back to full-history fork for this branch', {
                workspaceId,
                branchFromSessionId: options.branchFromSessionId,
                branchFromMessageId: options.branchFromMessageId,
                anchorSdkSessionId: anchor.sdkSessionId,
              })
            } else if (anchor.sdkSessionId !== branchFromSdkSessionId) {
              sessionLog.warn('Claude branch anchor lineage mismatch: falling back to full-history fork for this branch', {
                workspaceId,
                branchFromSessionId: options.branchFromSessionId,
                branchFromMessageId: options.branchFromMessageId,
                anchorSdkSessionId: anchor.sdkSessionId,
                parentSdkSessionId: branchFromSdkSessionId,
              })
            } else {
              branchFromSdkTurnId = anchor.sdkMessageUuid
            }
          }
        } else {
          branchFromSdkTurnId = branchMessage?.turnId
        }
      }

      if (branchContextStrategy === 'sdk-fork' && !branchFromSdkSessionId) {
        sessionLog.warn('Branch validation failed: sdk-fork requires parent SDK session ID', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
          sourceProvider: sourceBackendContext.provider,
          targetProvider: targetBackendContext.provider,
        })
        throw new Error('Cannot create branch yet: parent session SDK context is not initialized. Send one message in the parent session and try again.')
      }

      validatedBranch = {
        sourceSessionId: options.branchFromSessionId,
        sourceMessageId: options.branchFromMessageId,
        sourceSession,
        branchIdx,
        branchContextStrategy,
        branchFromSdkSessionId,
        branchFromSessionPath,
        branchFromSdkCwd,
        branchFromSdkTurnId,
        sourceProvider: sourceBackendContext.provider,
      }

      sessionLog.info('Branch validation succeeded', {
        workspaceId,
        branchFromSessionId: validatedBranch.sourceSessionId,
        branchFromMessageId: validatedBranch.sourceMessageId,
        branchContextStrategy: validatedBranch.branchContextStrategy,
        branchFromSdkSessionId: !!validatedBranch.branchFromSdkSessionId,
        copiedMessageCount: validatedBranch.branchIdx + 1,
      })
    }

    // Use storage layer to create and persist the session
    const storedSession = await createStoredSession(workspaceRootPath, {
      name: options?.name,
      permissionMode: defaultPermissionMode,
      workingDirectory: resolvedWorkingDir,
      hidden: options?.hidden,
      sessionStatus: options?.sessionStatus,
      // Automations, spawn_session and task flows hand in labels unvalidated: store them canonical
      labels: this.canonicalLabels(workspaceRootPath, options?.labels),
      isFlagged: options?.isFlagged,
      projectId: resolvedProjectId,
      // Only the caller knows a child's project was chosen apart from its parent's (a spawn_session
      // that names one); a project passed for any other reason (a task's own) doesn't make one.
      projectOverride: options?.projectOverride && inheritFromSessionId ? true : undefined,
      parentSessionId: options?.parentSessionId,
      taskSlug: options?.taskSlug,
      taskRunId: options?.taskRunId,
      taskNodeId: options?.taskNodeId,
      taskDraft: options?.taskDraft,
      // Persist only an EXPLICIT selection (e.g. a task's spec.sources on its subtasks).
      // The workspace-default fallback stays dynamic — freezing it into the header would
      // pin every ordinary session to the defaults as of its creation time.
      enabledSourceSlugs: options?.enabledSourceSlugs,
    })

    // Branch: copy messages from source session up to and including the branch point
    if (validatedBranch) {
      const branchedStored = loadStoredSession(workspaceRootPath, storedSession.id)
      if (!branchedStored) {
        throw new Error(`Failed to load newly created session ${storedSession.id} for branch copy`)
      }

      const sourceMessages = validatedBranch.sourceSession.messages.slice(0, validatedBranch.branchIdx + 1)

      // Re-map embedded paths: source messages were loaded with expandSessionPath(sourceDir),
      // so they contain absolute paths to the *source* session directory. When saved to the
      // branch session, makeSessionPathPortable uses the *branch* dir — which won't match.
      // Fix: replace source dir paths with branch dir paths so tokenization works on save.
      const sourceDir = normalizePath(getSessionStoragePath(workspaceRootPath, validatedBranch.sourceSessionId))
      const branchDir = normalizePath(getSessionStoragePath(workspaceRootPath, storedSession.id))
      if (sourceDir !== branchDir) {
        branchedStored.messages = sourceMessages.map(m => {
          const json = JSON.stringify(m)
          if (!json.includes(sourceDir)) return m
          return JSON.parse(json.replaceAll(sourceDir, branchDir)) as StoredMessage
        })
      } else {
        branchedStored.messages = sourceMessages
      }

      branchedStored.branchFromMessageId = validatedBranch.sourceMessageId
      if (validatedBranch.branchContextStrategy === 'sdk-fork') {
        branchedStored.branchFromSdkSessionId = validatedBranch.branchFromSdkSessionId
        branchedStored.branchFromSessionPath = validatedBranch.branchFromSessionPath
        branchedStored.branchFromSdkCwd = validatedBranch.branchFromSdkCwd
        branchedStored.branchFromSdkTurnId = validatedBranch.branchFromSdkTurnId
      } else {
        delete branchedStored.branchFromSdkSessionId
        delete branchedStored.branchFromSessionPath
        delete branchedStored.branchFromSdkCwd
        delete branchedStored.branchFromSdkTurnId
      }
      await saveStoredSession(branchedStored)

      // Propagate the Pi turn-anchor sidecar into the branch so a downstream
      // branch can still resolve anchors for messages copied here from the
      // source. Without this step, branch-of-branch silently falls back to
      // full-history fork — see craft-agents-oss#782.
      if (
        validatedBranch.branchContextStrategy === 'sdk-fork' &&
        validatedBranch.sourceProvider === 'pi'
      ) {
        try {
          await copyPiTurnAnchorsForBranch(
            sourceDir,
            branchDir,
            branchedStored.messages.map((m) => m.id),
          )
        } catch (err) {
          sessionLog.warn('Failed to copy Pi turn-anchors sidecar to branch', {
            err,
            sourceSessionId: validatedBranch.sourceSessionId,
            branchSessionId: storedSession.id,
          })
        }
      }
    }

    // Resolve connection/provider/auth/model using the provider-agnostic backend resolver.
    // Reuse precomputed target context so branch validation and session construction share the same target identity.
    const resolvedContext = targetBackendContext
    const resolvedModel = resolvedContext.resolvedModel

    // Log mini agent session creation
    if (options?.systemPromptPreset === 'mini' || options?.model) {
      sessionLog.info(`🤖 Creating mini agent session: model=${resolvedModel}, systemPromptPreset=${options?.systemPromptPreset}`)
    }

    const isBranch = !!validatedBranch

    const managed = createManagedSession(storedSession, workspace, {
      permissionMode: defaultPermissionMode,
      workingDirectory: resolvedWorkingDir,
      model: resolvedModel,
      llmConnection: options?.llmConnection,
      thinkingLevel: defaultThinkingLevel,
      // Coding mode: branch source → caller → workspace default. Stored only when on, so default sessions stay unchanged.
      codingMode: (validatedBranch ? branchSourceCodingMode : options?.codingMode ?? wsConfig?.defaults?.codingMode) || undefined,
      systemPromptPreset: options?.systemPromptPreset,
      enabledSourceSlugs: defaultEnabledSourceSlugs,
      branchFromMessageId: validatedBranch?.sourceMessageId,
      branchContextStrategy: validatedBranch?.branchContextStrategy,
      branchFromSdkSessionId: validatedBranch?.branchFromSdkSessionId,
      branchFromSessionPath: validatedBranch?.branchFromSessionPath,
      branchFromSdkCwd: validatedBranch?.branchFromSdkCwd,
      branchFromSdkTurnId: validatedBranch?.branchFromSdkTurnId,
      branchSeedApplied: validatedBranch ? validatedBranch.branchContextStrategy === 'sdk-fork' : undefined,
      messagesLoaded: !isBranch,  // Branched sessions: lazy-load messages from JSONL
    })
    if (options?.unattended) managed.unattended = true

    // Eagerly load messages for branched sessions so the renderer gets the full
    // conversation immediately (needed for scroll-to-bottom on panel open)
    if (isBranch) {
      await this.ensureMessagesLoaded(managed)

      const requiresBranchPreflight = managed.branchContextStrategy === 'sdk-fork'
      if (requiresBranchPreflight) {
        // Enforce branch correctness at creation time.
        // A branch is only valid if backend context can be established now,
        // not deferred to the first user message.
        try {
          await this.getOrCreateAgent(managed)
          await managed.agent!.ensureBranchReady()
        } catch (error) {
          sessionLog.warn('Branch creation failed during backend preflight handshake', {
            workspaceId,
            sessionId: storedSession.id,
            branchFromSessionId: validatedBranch?.sourceSessionId,
            branchFromMessageId: validatedBranch?.sourceMessageId,
            branchContextStrategy: managed.branchContextStrategy,
            error: error instanceof Error ? error.message : String(error),
          })

          await rollbackFailedBranchCreation({
            managed,
            workspaceRootPath,
            sessionId: storedSession.id,
            deleteFromRuntimeSessions: (id) => {
              const m = this.sessions.get(id)
              if (m?.autoRetryTimer) {
                clearTimeout(m.autoRetryTimer)
                m.autoRetryTimer = undefined
              }
              if (m) m.autoRetryPending = undefined
              this.sessions.delete(id)
            },
            deleteStoredSession,
          })

          throw new Error(
            `Could not create branch: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
    }

    // Initialize mode-manager state immediately to avoid UI/enforcement races
    // before the agent instance is lazily created.
    setPermissionMode(storedSession.id, managed.permissionMode ?? 'ask', { changedBy: 'restore' })
    if (managed.previousPermissionMode) {
      hydratePreviousPermissionMode(storedSession.id, managed.previousPermissionMode)
    }

    this.sessions.set(storedSession.id, managed)

    // Initialize session metadata in AutomationSystem for diffing
    const automationSystem = this.automationSystems.get(workspaceRootPath)
    if (automationSystem) {
      automationSystem.setInitialSessionMetadata(storedSession.id, {
        permissionMode: storedSession.permissionMode,
        labels: storedSession.labels,
        isFlagged: storedSession.isFlagged,
        sessionStatus: storedSession.sessionStatus,
        sessionName: managed.name,
      })
    }

    // Reserved "Task" label: task flows opt in so the tile (and its subtasks, which inherit the
    // parent's number) are filterable as tasks from the moment they exist. Applied before the
    // created-event so the renderer hydrates the label with the rest of the metadata. Fail-soft:
    // a label problem must never abort session creation.
    if (options?.applyTaskLabel) {
      try {
        await this.applyTaskLabel(storedSession.id, { parentSessionId: options?.parentSessionId })
      } catch (error) {
        sessionLog.warn('Failed to apply Task label to new session', {
          sessionId: storedSession.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // Announce by default so the renderer hydrates full metadata (name, parentSessionId, …)
    // instead of fabricating a titleless "New Chat" from the first streamed event. Emitted at
    // the very end so a thrown branch-preflight failure above never announces an orphan.
    if (internal?.emitCreatedEvent !== false) {
      this.notifySessionCreated(workspaceId, storedSession.id)
    }

    return managedToSession(managed, isBranch ? { messages: managed.messages } : undefined)
  }

  /**
   * Announce a session to the renderer so it hydrates full metadata (name, parentSessionId, …)
   * instead of fabricating a "New Chat" placeholder from the first streamed event.
   *
   * `createSession` calls this by default, so server-side creators get it for free. Use it
   * directly only for sessions built outside `createSession` (e.g. the SessionBundle import
   * path, which assembles a ManagedSession by hand) or to leave out the client that created it
   * (`exclude`, a client id: the `sessions:create` RPC). The renderer handler is idempotent.
   */
  notifySessionCreated(workspaceId: string, sessionId: string, options: { exclude?: string } = {}): void {
    this.sendEvent({ type: 'session_created', sessionId }, workspaceId, options.exclude)
  }

  /** Resolved working directory of a live session (used by the Tasks Conductor so child
   *  sessions inherit the orchestrator's cwd). Undefined if the session has none or is unknown. */
  getSessionWorkingDirectory(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.workingDirectory
  }

  /** Parent of a live sub-session (the Tasks Conductor refuses to run on one). Undefined if the
   *  session is top-level or unknown. */
  getSessionParentId(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.parentSessionId
  }

  private async disposeManagedAgentRuntime(managed: ManagedSession, reason: string): Promise<void> {
    const sessionId = managed.id
    this.recoverPendingSteers(managed)

    if (managed.agent) {
      // The next agent resumes the same conversation: keep what this one holds only in memory.
      try {
        managed.agentCarryOver = managed.agent.getCarryOverState?.() ?? managed.agentCarryOver
      } catch (error) {
        sessionLog.warn(`Failed to read carry-over state for ${sessionId} during ${reason}: ${error instanceof Error ? error.message : error}`)
      }
      try {
        if (managed.agent.disposeForRestart) {
          await managed.agent.disposeForRestart()
        } else {
          managed.agent.dispose()
        }
      } catch (error) {
        sessionLog.warn(`Failed to dispose agent for ${sessionId} during ${reason}: ${error instanceof Error ? error.message : error}`)
      }
    }

    if (managed.poolServer) {
      try {
        await managed.poolServer.stop()
      } catch (error) {
        sessionLog.warn(`Failed to stop pool server for ${sessionId} during ${reason}: ${error instanceof Error ? error.message : error}`)
      }
    }

    if (managed.mcpPool) {
      try {
        await managed.mcpPool.disconnectAll()
      } catch (error) {
        sessionLog.warn(`Failed to disconnect MCP pool for ${sessionId} during ${reason}: ${error instanceof Error ? error.message : error}`)
      }
    }

    managed.agent = null
    managed.poolServer = undefined
    managed.mcpPool = undefined
    managed.envOverrides = undefined
    managed.agentReady = undefined
    managed.agentReadyResolve = undefined
    managed.backendRuntimeSignature = undefined
    managed.backendRestartSignature = undefined
    unregisterSessionScopedToolCallbacks(sessionId)

    // The disposed agent's prompts can't be answered any more (e.g. one a Stop left open): withdraw
    // their cards instead of leaving them to fail with "not pending" when clicked.
    for (const [requestId, request] of this.pendingPermissionRequests) {
      if (request.sessionId !== sessionId) continue
      this.pendingPermissionRequests.delete(requestId)
      this.emitPermissionResolved(managed, requestId, false)
    }
  }

  /**
   * Release the runtime of every session idle past its threshold (runtime-release.ts). Run by the
   * sweep initialize() starts; `now` is a test seam.
   */
  releaseIdleRuntimes(now: number = Date.now()): void {
    for (const managed of this.sessions.values()) {
      if (!managed.agent) continue
      // An agent created on a path that stamps no activity: measure its idle time from now on
      managed.lastRuntimeActivityAt ??= now
      if (runtimeReleaseBlocker(this.runtimeReleaseState(managed, now))) continue
      void this.releaseIdleRuntime(managed, 'idle', now)
    }
  }

  /**
   * Release the session's runtime if it may still go, in the session's admission slot: a send
   * reserved before it (sendMessage reserves synchronously, a background task's wake-up included)
   * has claimed the session by then, so the check finds its turn and keeps the runtime. The next
   * message creates the runtime again (getOrCreateAgent) and resumes the SDK session.
   */
  private async releaseIdleRuntime(managed: ManagedSession, trigger: 'idle' | 'archived', now?: number): Promise<boolean> {
    let released = false
    try {
      await this.sendInSlot(this.reserveAdmission(managed.id), async () => {
        if (this.sessions.get(managed.id) !== managed) return
        const at = now ?? Date.now()
        // The send in flight is this release's own slot
        const blocker = runtimeReleaseBlocker({ ...this.runtimeReleaseState(managed, at), sendInFlight: false })
        if (blocker) {
          if (trigger === 'archived' && blocker !== 'no runtime') {
            sessionLog.info(`[runtime-release] Keeping the runtime of archived session ${managed.id} for now: ${blocker}`)
          }
          return
        }
        const idleSeconds = Math.round((at - (managed.lastRuntimeActivityAt ?? at)) / 1000)
        await this.disposeManagedAgentRuntime(managed, `idle runtime release (${trigger})`)
        released = true
        sessionLog.info(`[runtime-release] Released the runtime of session ${managed.id} (${trigger}, idle ${idleSeconds}s)`)
      })
    } catch (error) {
      sessionLog.warn(`[runtime-release] Failed to release the runtime of session ${managed.id}: ${error instanceof Error ? error.message : error}`)
    }
    return released
  }

  private beginTurnLoop(agent: AgentInstance): void {
    const loops = this.agentTurnLoops.get(agent)
    if (loops) loops.count++
    else this.agentTurnLoops.set(agent, { count: 1, waiters: [] })
  }

  private endTurnLoop(agent: AgentInstance): void {
    const loops = this.agentTurnLoops.get(agent)
    if (!loops || --loops.count > 0) return
    this.agentTurnLoops.delete(agent)
    for (const resolve of loops.waiters) resolve()
  }

  private hasTurnLoop(agent: AgentInstance | null): boolean {
    return !!agent && (this.agentTurnLoops.get(agent)?.count ?? 0) > 0
  }

  /** Resolves true once no turn loop iterates the agent, false if one still does after `timeoutMs`. */
  private whenTurnLoopsEnd(agent: AgentInstance, timeoutMs: number): Promise<boolean> {
    const loops = this.agentTurnLoops.get(agent)
    if (!loops) return Promise.resolve(true)
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), timeoutMs)
      timer.unref?.()
      loops.waiters.push(() => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  /** What runtimeReleaseBlocker reads from the session. */
  private runtimeReleaseState(managed: ManagedSession, now: number): RuntimeReleaseState {
    let runningBackgroundTasks = 0
    for (const task of managed.backgroundTaskRegistry.values()) {
      if (task.status === 'running') runningBackgroundTasks++
    }
    return {
      hasAgent: managed.agent != null,
      isProcessing: managed.isProcessing,
      turnLoopRunning: this.hasTurnLoop(managed.agent),
      isAsyncOperationOngoing: !!managed.isAsyncOperationOngoing,
      pendingActivationResend: managed.pendingActivationResend !== undefined,
      autoRetryPending: !!managed.autoRetryTimer,
      authRetryInProgress: !!managed.authRetryInProgress,
      queuedMessages: managed.messageQueue.length,
      pendingQueueReplays: managed.pendingQueueReplays ?? 0,
      pendingHandoffSummary: !!managed.pendingHandoffSummary,
      sendInFlight: this.admissionTails.has(managed.id),
      runtimeRefreshInFlight: this.agentRefreshLocks.has(managed.id),
      runningBackgroundTasks,
      archived: !!managed.isArchived,
      attended: isAttendedSession(managed),
      viewed: this.isSessionBeingViewed(managed.id, managed.workspace.id),
      lastActivityAt: managed.lastRuntimeActivityAt ?? now,
      now,
    }
  }

  /**
   * Refresh an existing agent's runtime config in place when the session's
   * resolved connection signature has drifted from what the agent was created
   * with. No-ops when the agent doesn't exist, when the signature still
   * matches, or when the agent is mid-stream (the gate is `agent.isProcessing()`
   * — `managed.isProcessing` is not used because `sendMessage` flips it before
   * calling `getOrCreateAgent`, which would make every send-path refresh dead
   * code).
   *
   * Concurrency: per-session serialization via `agentRefreshLocks`. A second
   * caller (e.g. `sendMessage` arriving mid-`SAVE`-refresh) awaits the
   * in-flight refresh, then re-evaluates from the post-refresh state — so the
   * subsequent `agent.chat()` is sent only after the subprocess has applied
   * the runtime update (or the agent has been disposed for recreation).
   *
   * The helper distinguishes two kinds of drift:
   *   - Restart-required (provider/auth/slug/piAuthProvider): goes straight
   *     to dispose + recreate because `update_runtime_config` cannot fully
   *     re-route credential/provider state in a live subprocess.
   *   - In-place safe (model/baseUrl/customEndpoint/customModels): attempts
   *     `agent.updateRuntimeConfig` and falls back to dispose if the backend
   *     can't apply the update.
   */
  private async tryRefreshAgentRuntime(managed: ManagedSession, reason: string): Promise<void> {
    // Serialize against any in-flight refresh on this session. The waiter
    // doesn't propagate the prior call's errors — those are logged at the
    // origin call site.
    const inflight = this.agentRefreshLocks.get(managed.id)
    if (inflight) {
      await inflight.catch(() => undefined)
    }

    if (!managed.agent) return

    const workspaceConfig = loadWorkspaceConfig(managed.workspace.rootPath)
    const backendContext = resolveBackendContext({
      sessionConnectionSlug: managed.llmConnection,
      workspaceDefaultConnectionSlug: workspaceConfig?.defaults?.defaultLlmConnection,
      managedModel: managed.model,
    })
    const connection = backendContext.connection
    const sigInput = {
      connection,
      provider: backendContext.provider,
      authType: backendContext.authType,
      resolvedModel: backendContext.resolvedModel,
    }
    const runtimeSignature = buildBackendRuntimeSignature(sigInput)
    const restartSignature = buildRestartRequiredSignature(sigInput)

    if (!managed.backendRuntimeSignature || !managed.backendRestartSignature) {
      managed.backendRuntimeSignature = runtimeSignature
      managed.backendRestartSignature = restartSignature
      return
    }

    const restartRequired = managed.backendRestartSignature !== restartSignature
    const runtimeChanged = managed.backendRuntimeSignature !== runtimeSignature

    if (!restartRequired && !runtimeChanged) return

    if (managed.agent.isProcessing()) {
      sessionLog.info(`Runtime config changed for ${managed.id}; deferring refresh until session is idle (${reason})`)
      return
    }

    const work = this.runAgentRuntimeRefresh(
      managed,
      backendContext,
      runtimeSignature,
      restartSignature,
      restartRequired,
      reason,
    )
    // Track the work so concurrent callers serialize. Swallow errors on the
    // tracked promise — the awaiter shouldn't get someone else's exception;
    // errors are logged inside `runAgentRuntimeRefresh`.
    const tracked = work.then(() => undefined, () => undefined)
    this.agentRefreshLocks.set(managed.id, tracked)
    try {
      await work
    } finally {
      // Concurrent callers awaited `tracked` before reaching this point and
      // each registered their own work serially, so the slot is always ours
      // to clear when our own work resolves.
      if (this.agentRefreshLocks.get(managed.id) === tracked) {
        this.agentRefreshLocks.delete(managed.id)
      }
    }
  }

  private async runAgentRuntimeRefresh(
    managed: ManagedSession,
    backendContext: ReturnType<typeof resolveBackendContext>,
    runtimeSignature: string,
    restartSignature: string,
    restartRequired: boolean,
    reason: string,
  ): Promise<void> {
    if (restartRequired) {
      sessionLog.info(`Restart-required field changed for session ${managed.id}; recreating backend runtime (${reason})`)
      await this.disposeManagedAgentRuntime(managed, 'restart-required runtime change')
      return
    }

    const connection = backendContext.connection
    let refreshed = false
    if (managed.agent?.updateRuntimeConfig) {
      try {
        refreshed = await managed.agent.updateRuntimeConfig({
          model: backendContext.resolvedModel,
          providerType: connection?.providerType,
          authType: backendContext.authType,
          runtime: connection ? {
            baseUrl: connection.baseUrl,
            piAuthProvider: connection.piAuthProvider,
            customEndpoint: connection.customEndpoint,
            customModels: connection.models?.map(model => {
              if (typeof model === 'string') return model
              const supportsImages = typeof model.supportsImages === 'boolean' ? model.supportsImages : undefined
              if (model.contextWindow || supportsImages !== undefined) {
                return {
                  id: model.id,
                  ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
                  ...(supportsImages !== undefined ? { supportsImages } : {}),
                }
              }
              return model.id
            }),
          } : undefined,
        })
      } catch (error) {
        sessionLog.warn(`Runtime config in-place refresh failed for ${managed.id}: ${error instanceof Error ? error.message : error}`)
      }
    }

    if (refreshed) {
      managed.backendRuntimeSignature = runtimeSignature
      managed.backendRestartSignature = restartSignature
      sessionLog.info(`Refreshed runtime config for session ${managed.id} (${reason})`)
    } else {
      sessionLog.info(`Recreating backend runtime for session ${managed.id} after config change (${reason})`)
      await this.disposeManagedAgentRuntime(managed, 'runtime config refresh')
    }
  }

  /**
   * Push a connection's runtime updates (e.g. `supportsImages` toggle) to every
   * active session that uses it. Called from the `llmConnections.SAVE` handler
   * so capability changes reach live Pi subprocesses immediately instead of
   * waiting for the next send to lazily notice the signature drift.
   */
  async refreshConnectionRuntime(connectionSlug: string): Promise<void> {
    for (const managed of this.sessions.values()) {
      if (managed.llmConnection !== connectionSlug) continue
      try {
        await this.tryRefreshAgentRuntime(managed, 'connection update')
      } catch (error) {
        sessionLog.warn(`refreshConnectionRuntime failed for ${managed.id}: ${error instanceof Error ? error.message : error}`)
      }
    }
  }

  /**
   * Get or create agent for a session (lazy loading)
   * Creates the appropriate backend agent based on LLM connection.
   *
   * Provider resolution order:
   * 1. session.llmConnection (locked after first message)
   * 2. workspace.defaults.defaultLlmConnection
   * 3. global defaultLlmConnection
   * 4. fallback: no connection configured
   */
  private async getOrCreateAgent(managed: ManagedSession): Promise<AgentInstance> {
    // Refresh runtime config in-place when the connection has drifted since
    // the agent was created. May null out `managed.agent` if the in-place
    // refresh fails, in which case the create branch below rebuilds it.
    await this.tryRefreshAgentRuntime(managed, 'send-path refresh')

    const workspaceConfig = loadWorkspaceConfig(managed.workspace.rootPath)
    const backendContext = resolveBackendContext({
      sessionConnectionSlug: managed.llmConnection,
      workspaceDefaultConnectionSlug: workspaceConfig?.defaults?.defaultLlmConnection,
      managedModel: managed.model,
    })
    const connection = backendContext.connection
    const sigInput = {
      connection,
      provider: backendContext.provider,
      authType: backendContext.authType,
      resolvedModel: backendContext.resolvedModel,
    }
    const runtimeSignature = buildBackendRuntimeSignature(sigInput)
    const restartSignature = buildRestartRequiredSignature(sigInput)

    if (!managed.agent) {
      const end = perf.start('agent.create', { sessionId: managed.id })

      // Lock the connection after first resolution
      // This ensures the session always uses the same provider
      if (connection && !managed.connectionLocked) {
        managed.llmConnection = connection.slug
        managed.connectionLocked = true
        sessionLog.info(`Locked session ${managed.id} to connection "${connection.slug}"`)
        this.persistSession(managed)

        // Keep renderer session capabilities in sync when auto-locking the connection.
        this.sendEvent({
          type: 'connection_changed',
          sessionId: managed.id,
          connectionSlug: connection.slug,
          supportsBranching: resolveSupportsBranching(managed),
        }, managed.workspace.id)
      }

      const provider = backendContext.provider
      if (connection) {
        sessionLog.info(`Using LLM connection "${connection.slug}" (${connection.providerType}) for session ${managed.id}`)
      } else {
        sessionLog.warn(`No LLM connection found for session ${managed.id}, using default anthropic provider`)
      }

      // Set session directory for tool metadata cross-process sharing.
      // The SDK subprocess reads CRAFT_SESSION_DIR to write tool-metadata.json;
      // the main process reads it via toolMetadataStore.setSessionDir().
      const sessionDirForMetadata = getSessionStoragePath(managed.workspace.rootPath, managed.id)
      process.env.CRAFT_SESSION_DIR = sessionDirForMetadata
      toolMetadataStore.setSessionDir(sessionDirForMetadata)

      // Set up agentReady promise so title generation can await agent creation
      managed.agentReady = new Promise<void>(r => { managed.agentReadyResolve = r })

      // ============================================================
      // Common setup: sources, MCP pool, session config
      // ============================================================

      const sessionPath = getSessionStoragePath(managed.workspace.rootPath, managed.id)
      const enabledSlugs = managed.enabledSourceSlugs || []
      const allSources = loadAllSources(managed.workspace.rootPath)
      const enabledSources = allSources.filter(s =>
        enabledSlugs.includes(s.config.slug) && isSourceUsable(s)
      )

      // Build server configs for enabled sources
      const { mcpServers, apiServers } = await buildServersFromSources(enabledSources, sessionPath, managed.tokenRefreshManager)

      // Create centralized MCP client pool (all backends use it)
      managed.mcpPool = new McpClientPool({ debug: (msg) => sessionLog.debug(msg), workspaceRootPath: managed.workspace.rootPath, sessionPath })

      // Backends that run as external subprocesses need an HTTP pool server
      let poolServerUrl: string | undefined
      if (backendContext.capabilities.needsHttpPoolServer) {
        managed.poolServer = new McpPoolServer(managed.mcpPool, { debug: (msg) => sessionLog.debug(msg) })
        managed.mcpPool.onToolsChanged = () => managed.poolServer?.notifyToolsChanged()
        poolServerUrl = await managed.poolServer.start()
        await managed.mcpPool.sync(mcpServers) // Ensure pool has tools before SDK connects
      }

      // Per-session env overrides
      const miniModel = connection ? (getMiniModel(connection) ?? connection.defaultModel) : undefined
      const envOverrides: Record<string, string> = {
        CRAFT_WORKSPACE_PATH: managed.workspace.rootPath,
        // Pass mini model to SDK subprocess so built-in tools like WebFetch
        // use the correct model for summarization (instead of hardcoded Haiku)
        ...(miniModel ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: miniModel } : {}),
      }
      managed.envOverrides = envOverrides

      // ============================================================
      // Common session + callback config (identical for all backends)
      // ============================================================

      const sessionConfig = {
        id: managed.id,
        workspaceRootPath: managed.workspace.rootPath,
        sdkSessionId: managed.sdkSessionId,
        branchFromSdkSessionId: managed.branchContextStrategy === 'sdk-fork' ? managed.branchFromSdkSessionId : undefined,
        branchFromSessionPath: managed.branchContextStrategy === 'sdk-fork' ? managed.branchFromSessionPath : undefined,
        branchFromSdkCwd: managed.branchContextStrategy === 'sdk-fork' ? managed.branchFromSdkCwd : undefined,
        branchFromSdkTurnId: managed.branchContextStrategy === 'sdk-fork' ? managed.branchFromSdkTurnId : undefined,
        branchFromMessageId: managed.branchFromMessageId,
        createdAt: managed.lastMessageAt,
        lastUsedAt: managed.lastMessageAt,
        workingDirectory: managed.workingDirectory,
        sdkCwd: managed.sdkCwd,
        model: managed.model,
        llmConnection: managed.llmConnection,
        permissionMode: managed.permissionMode,
        previousPermissionMode: managed.previousPermissionMode,
        projectId: managed.projectId,
      }

      const onSdkSessionIdUpdate = (sdkSessionId: string) => {
        managed.sdkSessionId = sdkSessionId
        // Retire branch-only fork metadata now that child session is established
        if (managed.branchFromSdkSessionId) {
          sessionLog.info(`Branch fork established for ${managed.id}: child=${sdkSessionId}, retiring parent fork metadata (parent=${managed.branchFromSdkSessionId})`)
          const startTotals = branchStartTotals(this.branchParent(managed), managed.branchFromSdkSessionId)
          if (startTotals) managed.tokenUsage = { ...(managed.tokenUsage ?? DEFAULT_TOKEN_USAGE), lastRunningTotals: startTotals }
          managed.branchFromSdkSessionId = undefined
          managed.branchFromSdkCwd = undefined
          managed.branchFromSdkTurnId = undefined
        } else {
          sessionLog.info(`SDK session ID captured for ${managed.id}: ${sdkSessionId}`)
        }
        this.persistSession(managed)
        sessionPersistenceQueue.flush(managed.id)
      }

      const onSdkSessionIdCleared = () => {
        managed.sdkSessionId = undefined
        sessionLog.info(`SDK session ID cleared for ${managed.id} (resume recovery)`)
        this.persistSession(managed)
        sessionPersistenceQueue.flush(managed.id)
      }

      const onBranchForkInvalidated = () => {
        managed.sdkSessionId = undefined
        managed.branchFromSdkSessionId = undefined
        managed.branchFromSdkCwd = undefined
        managed.branchFromSdkTurnId = undefined
        sessionLog.info(`Branch fork invalidated for ${managed.id}: cleared all fork metadata`)
        this.persistSession(managed)
        sessionPersistenceQueue.flush(managed.id)
      }

      const getRecoveryMessages = () => {
        const relevantMessages = managed.messages
          .filter(m => m.role === 'user' || m.role === 'assistant')
          .filter(m => !m.isIntermediate)
          .slice(-6)
        return relevantMessages.map(m => ({
          type: m.role as 'user' | 'assistant',
          content: m.content,
        }))
      }

      const getBranchFallbackMessages = () => {
        if (!managed.branchFromMessageId) return []
        return managed.messages
          .filter(m => m.role === 'user' || m.role === 'assistant')
          .filter(m => !m.isIntermediate)
          .map(m => ({
            type: m.role as 'user' | 'assistant',
            content: m.content,
          }))
      }

      const getBranchSeedMessages = () => {
        if (managed.branchContextStrategy !== 'seeded-fresh-session') return []
        if (managed.branchSeedApplied) return []

        const seedMessages = managed.messages
          .filter(m => m.role === 'user' || m.role === 'assistant')
          .filter(m => !m.isIntermediate)

        return seedMessages.map(m => ({
          type: m.role as 'user' | 'assistant',
          content: m.content,
        }))
      }

      const markBranchSeedApplied = () => {
        if (managed.branchContextStrategy !== 'seeded-fresh-session') return
        if (managed.branchSeedApplied) return
        managed.branchSeedApplied = true
        sessionLog.info('Branch seed context applied', {
          sessionId: managed.id,
          strategy: managed.branchContextStrategy,
        })
      }

      const getTransferredSessionSummary = () => {
        const summary = managed.transferredSessionSummaryApplied ? null : (managed.transferredSessionSummary ?? null)
        sessionLog.info(`[transfer-context] getTransferredSessionSummary for ${managed.id}: applied=${managed.transferredSessionSummaryApplied}, has_summary=${!!managed.transferredSessionSummary}, returning=${summary ? `${summary.length} chars` : 'null'}`)
        return summary
      }

      const markTransferredSessionSummaryApplied = () => {
        if (managed.transferredSessionSummaryApplied || !managed.transferredSessionSummary) return
        managed.transferredSessionSummaryApplied = true
        this.persistSession(managed)
        sessionLog.info('Transferred session summary applied', {
          sessionId: managed.id,
        })
      }

      // ============================================================
      // Construct backend via factory
      // ============================================================

      managed.agent = createBackendFromResolvedContext({
        context: backendContext,
        hostRuntime: buildBackendHostRuntimeContext(),
        coreConfig: {
        workspace: managed.workspace,
        miniModel,
        thinkingLevel: managed.thinkingLevel,
        session: sessionConfig,
        onSdkSessionIdUpdate,
        onSdkSessionIdCleared,
        onBranchForkInvalidated,
        getRecoveryMessages,
        getBranchFallbackMessages,
        getBranchSeedMessages,
        markBranchSeedApplied,
        getTransferredSessionSummary,
        markTransferredSessionSummaryApplied,
        mcpPool: managed.mcpPool,
        poolServerUrl,
        envOverrides,
        // Claude-specific
        isHeadless: !AGENT_FLAGS.defaultModesEnabled,
        skipConfigWatcher: true, // Server owns workspace-level ConfigWatcher — don't duplicate in agents
        automationSystem: this.automationSystems.get(managed.workspace.rootPath),
        systemPromptPreset: managed.systemPromptPreset,
        agentProfile: managed.codingMode ? 'coding' : undefined,
        debugMode: _platform?.isDebugMode ? { enabled: true, logFilePath: _platform.getLogFilePath?.() } : undefined,
        enable1MContext: await (async () => { const { getEnable1MContext } = await import('@craft-agent/shared/config/storage'); return getEnable1MContext(); })(),
        autoCompactWindow: await (async () => { const { getAutoCompactWindow } = await import('@craft-agent/shared/config/storage'); return getAutoCompactWindow(); })(),
        // Image resize callback — prevents oversized images from entering conversation history
        onImageResize: async (filePath: string, maxSizeBytes: number): Promise<string | null> => {
          try {
            const buffer = await readFile(filePath)
            const result = await resizeImageForAPI(buffer, { maxSizeBytes })
            if (!result) return null

            // Write to session tmp directory (cleaned up with session)
            const sessionTmpDir = join(sessionPath, 'tmp')
            await mkdir(sessionTmpDir, { recursive: true })
            const ext = result.format === 'jpeg' ? 'jpg' : 'png'
            const outPath = join(sessionTmpDir, `resized-${randomUUID()}.${ext}`)
            await writeFile(outPath, result.buffer)

            sessionLog.info(`Image resized for Read: ${(buffer.length / 1024 / 1024).toFixed(1)}MB → ${(result.buffer.length / 1024 / 1024).toFixed(1)}MB (→ ${result.width}×${result.height})`)
            return outPath
          } catch (err) {
            sessionLog.error('Image resize failed:', err)
            return null
          }
        },
        // Source configs for postInit() — backends set up their own bridge/config
        initialSources: {
          enabledSources,
          mcpServers,
          apiServers,
          enabledSlugs,
        },
        },
      }) as AgentInstance

      // A replaced agent's in-memory state ("Always Allow" answers, seen sources) still holds.
      if (managed.agentCarryOver) {
        managed.agent.restoreCarryOverState?.(managed.agentCarryOver)
        managed.agentCarryOver = undefined
      }
      managed.lastRuntimeActivityAt = Date.now()

      sessionLog.info(`Created ${provider} agent for session ${managed.id} (model: ${backendContext.resolvedModel})${managed.sdkSessionId ? ' (resuming)' : ''}`)

      // ============================================================
      // Post-construction: debug callback, auth callback, postInit()
      // ============================================================

      managed.agent.onDebug = (msg: string) => {
        const marker = '__PERMISSION_BLOCK__'
        if (msg.includes(marker)) {
          const idx = msg.indexOf(marker)
          const payloadRaw = msg.slice(idx + marker.length)
          try {
            const payload = JSON.parse(payloadRaw) as {
              sessionId: string
              toolName: string
              effectiveMode: string
              modeVersion: number
              changedBy: string
              changedAt: string
              reason: string
            }
            sessionLog.info('Tool blocked by permission mode', payload)
            return
          } catch {
            // fall through to plain logging when payload parsing fails
          }
        }

        sessionLog.info(msg)
      }

      // Unified auth callback — replaces per-backend onChatGptAuthRequired/onGithubAuthRequired
      managed.agent.onBackendAuthRequired = (reason: string) => {
        sessionLog.warn(`Backend auth required for session ${managed.id}: ${reason}`)
        this.sendEvent({
          type: 'info',
          sessionId: managed.id,
          message: `Authentication required: ${reason}`,
          level: 'error',
        }, managed.workspace.id)
      }

      // Run post-init (auth injection) — each backend handles its own
      const postInitResult = await managed.agent.postInit()
      if (postInitResult.authWarning) {
        sessionLog.warn(`Auth warning for session ${managed.id}: ${postInitResult.authWarning}`)
        this.sendEvent({
          type: 'info',
          sessionId: managed.id,
          message: postInitResult.authWarning,
          level: postInitResult.authWarningLevel || 'error',
        }, managed.workspace.id)
      }

      // Wire up large response handling in the MCP pool (all backends)
      if (managed.mcpPool && managed.agent) {
        managed.mcpPool.setSummarizeCallback(managed.agent.getSummarizeCallback())
      }

      // Wire up browser pane tools — merge BrowserPaneFns into session callbacks
      // so browser_* tools can delegate to BrowserPaneManager.
      //
      // Always register when EITHER a local BPM is set OR an RPC server is
      // available (which lets `getBrowserPaneManagerForSession` lazily build a
      // RemoteBrowserPaneManager). Calls fail per-method with
      // BROWSER_NO_CAPABLE_CLIENT if no desktop client is connected, instead
      // of "tool unavailable".
      sessionLog.info('[browser-pane] BPF gate check', {
        sessionId: managed.id,
        hasLocalBpm: !!this.browserPaneManager,
        hasRpcServer: !!this.rpcServer,
      })
      if (this.browserPaneManager || this.rpcServer) {
        const sid = managed.id
        const bpm = this.getBrowserPaneManagerForSession(sid)
        if (!bpm) {
          throw new Error('Browser pane manager unavailable despite passing the gate — this is a bug.')
        }
        sessionLog.info('[browser-pane] BPF block resolved BPM', {
          sessionId: sid,
          bpmKind: this.browserPaneManager === bpm ? 'local' : 'remote',
        })

        const workspaceId = managed.workspace.id
        const resolveSessionBrowserInstance = async (toolName: string, options?: { show?: boolean }): Promise<string> => {
          const instanceId = await bpm.createForSessionAsync(sid, {
            show: options?.show ?? false,
            workspaceId,
          })
          const info = await bpm.getInstanceAsync(instanceId)
          sessionLog.info(`[browser-pane] tool target resolved: ${toolName} session=${sid} instance=${instanceId} ownerType=${info?.ownerType ?? 'unknown'} ownerSessionId=${info?.ownerSessionId ?? 'none'} visible=${info?.isVisible ?? false}`)
          return instanceId
        }

        const resolveLifecycleWindowTarget = async (command: 'release' | 'close' | 'hide', requestedInstanceId?: string) => {
          const windows = await bpm.listInstancesAsync()

          if (windows.length === 0) {
            return { windows, reason: 'No browser windows are available. Use "open" first.' }
          }

          const validateTarget = (target: (typeof windows)[number] | undefined) => {
            if (!target) {
              return { ok: false as const, reason: `Browser window "${requestedInstanceId}" not found. Use "windows" to list available windows.` }
            }

            if (target.boundSessionId && target.boundSessionId !== sid) {
              return { ok: false as const, reason: `Browser window "${target.id}" is locked to session ${target.boundSessionId}.` }
            }

            if (!target.boundSessionId && target.ownerSessionId && target.ownerSessionId !== sid) {
              return { ok: false as const, reason: `Browser window "${target.id}" is currently owned by session ${target.ownerSessionId}.` }
            }

            return { ok: true as const, target }
          }

          if (requestedInstanceId) {
            const validated = validateTarget(windows.find((w) => w.id === requestedInstanceId))
            if (!validated.ok) {
              return { windows, reason: validated.reason }
            }
            return { windows, target: validated.target }
          }

          const fallbackTarget = windows.find((w) => w.boundSessionId === sid)
            ?? windows.find((w) => w.ownerSessionId === sid)

          if (!fallbackTarget) {
            return { windows, reason: `No ${command} target is currently associated with this session. Use "windows", then "${command} <id>".` }
          }

          const validated = validateTarget(fallbackTarget)
          if (!validated.ok) {
            return { windows, reason: validated.reason }
          }

          return { windows, target: validated.target }
        }

        sessionLog.info('[browser-pane] BPF registering browserPaneFns', { sessionId: sid })
        mergeSessionScopedToolCallbacks(sid, {
          browserPaneFns: {
            openPanel: async (options) => {
              const instanceId = options?.background
                ? await bpm.createForSessionAsync(sid, { show: false, workspaceId })
                : await bpm.focusBoundForSessionAsync(sid, { workspaceId })
              const info = await bpm.getInstanceAsync(instanceId)
              sessionLog.info(`[browser-pane] route decision: browser_open session=${sid} instance=${instanceId} background=${options?.background ?? false} ownerType=${info?.ownerType ?? 'unknown'} ownerSessionId=${info?.ownerSessionId ?? 'none'} visible=${info?.isVisible ?? false}`)
              return { instanceId }
            },
            navigate: async (url) => {
              const instanceId = await resolveSessionBrowserInstance('browser_navigate')
              return bpm.navigate(instanceId, url)
            },
            snapshot: async () => {
              const instanceId = await resolveSessionBrowserInstance('browser_snapshot')
              return bpm.getAccessibilitySnapshot(instanceId)
            },
            click: async (ref, options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_click')
              return bpm.clickElement(instanceId, ref, options)
            },
            clickAt: async (x, y) => {
              const instanceId = await resolveSessionBrowserInstance('browser_click_at')
              return bpm.clickAtCoordinates(instanceId, x, y)
            },
            drag: async (x1, y1, x2, y2) => {
              const instanceId = await resolveSessionBrowserInstance('browser_drag')
              return bpm.drag(instanceId, x1, y1, x2, y2)
            },
            fill: async (ref, value) => {
              const instanceId = await resolveSessionBrowserInstance('browser_fill')
              return bpm.fillElement(instanceId, ref, value)
            },
            type: async (text) => {
              const instanceId = await resolveSessionBrowserInstance('browser_type')
              return bpm.typeText(instanceId, text)
            },
            select: async (ref, value) => {
              const instanceId = await resolveSessionBrowserInstance('browser_select')
              return bpm.selectOption(instanceId, ref, value)
            },
            setClipboard: async (text) => {
              const instanceId = await resolveSessionBrowserInstance('browser_set_clipboard')
              return bpm.setClipboard(instanceId, text)
            },
            getClipboard: async () => {
              const instanceId = await resolveSessionBrowserInstance('browser_get_clipboard')
              return bpm.getClipboard(instanceId)
            },
            screenshot: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_screenshot')
              return bpm.screenshot(instanceId, options)
            },
            screenshotRegion: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_screenshot_region')
              return bpm.screenshotRegion(instanceId, options)
            },
            getConsoleLogs: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_console')
              return bpm.getConsoleLogs(instanceId, options)
            },
            windowResize: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_window_resize')
              return bpm.windowResize(instanceId, options.width, options.height)
            },
            getNetworkLogs: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_network')
              return bpm.getNetworkLogs(instanceId, options)
            },
            waitFor: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_wait')
              return bpm.waitFor(instanceId, options)
            },
            sendKey: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_key')
              return bpm.sendKey(instanceId, options)
            },
            getDownloads: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_downloads')
              return bpm.getDownloads(instanceId, options)
            },
            upload: async (ref, filePaths) => {
              const instanceId = await resolveSessionBrowserInstance('browser_upload')
              return bpm.uploadFile(instanceId, ref, filePaths).then(() => {})
            },
            scroll: async (direction, amount) => {
              const instanceId = await resolveSessionBrowserInstance('browser_scroll')
              return bpm.scroll(instanceId, direction, amount)
            },
            goBack: async () => {
              const instanceId = await resolveSessionBrowserInstance('browser_back')
              return bpm.goBack(instanceId)
            },
            goForward: async () => {
              const instanceId = await resolveSessionBrowserInstance('browser_forward')
              return bpm.goForward(instanceId)
            },
            evaluate: async (expression) => {
              const instanceId = await resolveSessionBrowserInstance('browser_evaluate')
              return bpm.evaluate(instanceId, expression)
            },
            focusWindow: async (targetInstanceId) => {
              const windows = await bpm.listInstancesAsync()
              if (windows.length === 0) {
                throw new Error('No browser windows available to focus. Use "open" first.')
              }

              const target = targetInstanceId
                ? windows.find(w => w.id === targetInstanceId)
                : windows.find(w => w.boundSessionId === sid || w.ownerSessionId === sid)

              if (!target) {
                if (targetInstanceId) {
                  throw new Error(`Browser window "${targetInstanceId}" not found. Use "windows" to list available windows.`)
                }
                throw new Error('No browser window is currently bound to this session. Use "open --foreground" to create or reuse one.')
              }

              const availableToSession = !target.boundSessionId || target.boundSessionId === sid
              if (!availableToSession) {
                throw new Error(`Browser window "${target.id}" is locked to session ${target.boundSessionId}.`)
              }

              if (!target.boundSessionId) {
                bpm.bindSession(target.id, sid, { workspaceId })
              }

              bpm.focus(target.id)
              const focused = await bpm.getInstanceAsync(target.id)
              return {
                instanceId: target.id,
                title: focused?.title ?? target.title,
                url: focused?.currentUrl ?? target.url,
              }
            },
            releaseControl: async (requestedInstanceId) => {
              if (requestedInstanceId === 'all') {
                const before = await bpm.listInstancesAsync()
                const beforeActive = before.filter((w) => !!w.agentControlActive).length
                bpm.clearAgentControl(sid)
                const after = await bpm.listInstancesAsync()
                const afterActive = after.filter((w) => !!w.agentControlActive).length
                const released = afterActive < beforeActive

                sessionLog.info(`[browser-pane] lifecycle release-all session=${sid} overlays=${beforeActive}->${afterActive}`)

                return {
                  action: released ? 'released' : 'noop',
                  requestedInstanceId,
                  affectedIds: released ? before.filter((w) => !!w.agentControlActive).map((w) => w.id) : [],
                  reason: released ? undefined : 'No active overlay was found for this session.',
                }
              }

              const resolution = await resolveLifecycleWindowTarget('release', requestedInstanceId)
              if (!resolution.target) {
                sessionLog.info(`[browser-pane] lifecycle release session=${sid} requested=${requestedInstanceId ?? 'auto'} result=noop reason=${resolution.reason}`)
                return {
                  action: 'noop',
                  requestedInstanceId,
                  affectedIds: [],
                  reason: resolution.reason,
                }
              }

              const result = bpm.clearAgentControlForInstance(resolution.target.id, sid)
              const action = result.released ? 'released' : 'noop'
              sessionLog.info(`[browser-pane] lifecycle release session=${sid} requested=${requestedInstanceId ?? 'auto'} resolved=${resolution.target.id} result=${action} reason=${result.reason ?? 'none'}`)

              return {
                action,
                requestedInstanceId,
                resolvedInstanceId: resolution.target.id,
                affectedIds: result.released ? [resolution.target.id] : [],
                reason: result.reason,
              }
            },
            closeWindow: async (requestedInstanceId) => {
              const resolution = await resolveLifecycleWindowTarget('close', requestedInstanceId)
              if (!resolution.target) {
                sessionLog.info(`[browser-pane] lifecycle close session=${sid} requested=${requestedInstanceId ?? 'auto'} result=noop reason=${resolution.reason}`)
                return {
                  action: 'noop',
                  requestedInstanceId,
                  affectedIds: [],
                  reason: resolution.reason,
                }
              }

              bpm.destroyInstance(resolution.target.id)
              sessionLog.info(`[browser-pane] lifecycle close session=${sid} requested=${requestedInstanceId ?? 'auto'} resolved=${resolution.target.id} result=closed`)

              return {
                action: 'closed',
                requestedInstanceId,
                resolvedInstanceId: resolution.target.id,
                affectedIds: [resolution.target.id],
              }
            },
            hideWindow: async (requestedInstanceId) => {
              const resolution = await resolveLifecycleWindowTarget('hide', requestedInstanceId)
              if (!resolution.target) {
                sessionLog.info(`[browser-pane] lifecycle hide session=${sid} requested=${requestedInstanceId ?? 'auto'} result=noop reason=${resolution.reason}`)
                return {
                  action: 'noop',
                  requestedInstanceId,
                  affectedIds: [],
                  reason: resolution.reason,
                }
              }

              bpm.hide(resolution.target.id)
              sessionLog.info(`[browser-pane] lifecycle hide session=${sid} requested=${requestedInstanceId ?? 'auto'} resolved=${resolution.target.id} result=hidden`)

              return {
                action: 'hidden',
                requestedInstanceId,
                resolvedInstanceId: resolution.target.id,
                affectedIds: [resolution.target.id],
              }
            },
            listWindows: async () => {
              return bpm.listInstancesAsync()
            },
            detectChallenge: async () => {
              const instanceId = await resolveSessionBrowserInstance('browser_detect_challenge')
              return bpm.detectSecurityChallenge(instanceId)
            },
          } satisfies BrowserPaneFns,
        })
      }

      // Signal that the agent instance is ready (unblocks title generation)
      managed.agentReadyResolve?.()

      // Set up permission handler to forward requests to renderer
      // Guarded-mode risk check (decision model, toggle `guardedMode`), used only while the
      // session is in Guarded mode. Only sessions with someone to answer a prompt are checked:
      // automations, task runs and hidden/mini sessions run unattended, so they run as Execute.
      managed.agent.guardedModeCheck = buildGuardedModeCheck({
        sessionId: managed.id,
        log: (line) => sessionLog.info(line),
        isInteractive: () => isAttendedSession(managed),
      })
      // Subagent model choice (decision model, toggle `subagentModels`): the Claude agent asks it
      // for Agent calls that name no model; no answer leaves the Settings default in charge.
      managed.agent.subagentModelPicker = buildSubagentModelPicker({
        sessionId: managed.id,
        log: (line) => sessionLog.info(line),
      })

      managed.agent.onPermissionRequest = (request: {
        requestId: string;
        toolName: string;
        command?: string;
        description: string;
        type?: 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval';
        appName?: string;
        reason?: string;
        impact?: string;
        requiresSystemPrompt?: boolean;
        rememberForMinutes?: number;
        commandHash?: string;
        approvalTtlSeconds?: number;
        canRemember?: boolean;
      }) => {
        sessionLog.info(`Permission request for session ${managed.id}:`, request.command)
        let brokerMetadata: {
          commandHash?: string
          approvalTtlSeconds?: number
        } = {}

        if (request.type === 'admin_approval' && request.command) {
          const brokerRequest = this.privilegedExecutionBroker.createRequest({
            requestId: request.requestId,
            sessionId: managed.id,
            command: request.command,
            reason: request.reason,
            impact: request.impact,
            approvalTtlSeconds: request.approvalTtlSeconds,
          })

          brokerMetadata = {
            commandHash: brokerRequest.commandHash,
            approvalTtlSeconds: brokerRequest.approvalTtlSeconds,
          }
        }

        const effectiveCommandHash = brokerMetadata.commandHash ?? request.commandHash

        this.pendingPermissionRequests.set(request.requestId, {
          sessionId: managed.id,
          type: request.type,
          commandHash: effectiveCommandHash,
        })

        if (request.type === 'admin_approval' && effectiveCommandHash && this.hasActiveAdminRememberApproval(managed.id, effectiveCommandHash)) {
          const brokerResult = this.privilegedExecutionBroker.resolveApproval(request.requestId, true, {
            expectedCommandHash: effectiveCommandHash,
          })

          this.pendingPermissionRequests.delete(request.requestId)

          if (brokerResult.ok) {
            this.privilegedExecutionBroker.auditEvent('privileged_auto_approved_remember_window', {
              sessionId: managed.id,
              requestId: request.requestId,
              commandHash: effectiveCommandHash,
            })
            const liveAgent = managed.agent
            if (liveAgent) {
              liveAgent.respondToPermission(request.requestId, true, false)
              return
            }
          }

          sessionLog.warn(`Remember-window auto-approval skipped for ${request.requestId}: ${brokerResult.reason}`)
        }

        const emitPrompt = (risks?: PermissionRisk[] | null) => {
          this.sendEvent({
            type: 'permission_request',
            sessionId: managed.id,
            request: {
              ...request,
              ...brokerMetadata,
              ...(risks && risks.length > 0 ? { risks } : {}),
              sessionId: managed.id,
            }
          }, managed.workspace.id)
        }

        // Admin prompts already explain reason and impact; everything else may get risk badges
        // from the decision model (toggle `riskBadges`). The prompt waits for them (bounded by the
        // background deadline). It is dropped if, meanwhile, the request was answered, the session
        // was stopped or deleted, or the agent was rebuilt; the agent side is then denied so nothing
        // waits on it. A new turn alone does not drop it: keep-alive background agents still wait.
        if (request.type === 'admin_approval' || !this.decisionFeatureActive('riskBadges')) {
          emitPrompt()
        } else {
          const askedIn = { agent: managed.agent, stopEpoch: managed.stopEpoch ?? 0 }
          void assessPermissionRisks(
            { toolName: request.toolName, description: request.description, command: request.command },
            { sessionId: managed.id, log: (line) => sessionLog.info(line) },
          ).catch(() => null).then((risks) => {
            if (!this.pendingPermissionRequests.has(request.requestId)) return
            const stale = managed.agent !== askedIn.agent || (managed.stopEpoch ?? 0) !== askedIn.stopEpoch
              || this.sessions.get(managed.id) !== managed
            if (stale) {
              this.pendingPermissionRequests.delete(request.requestId)
              try {
                askedIn.agent?.respondToPermission(request.requestId, false, false)
              } catch (e) {
                sessionLog.warn(`Denying dropped permission request ${request.requestId} failed:`, e)
              }
              sessionLog.info(`Permission request ${request.requestId} dropped: stopped or rebuilt while risk badges were computed`)
              return
            }
            emitPrompt(risks)
          })
        }
      }

      // Note: Credential requests now flow through onAuthRequest (unified auth flow)
      // The legacy onCredentialRequest callback has been removed from CraftAgent
      // Auth refresh for mid-session token expiry is handled by the error handler in sendMessage
      // which destroys/recreates the agent to get fresh credentials

      // Set up mode change handlers
      managed.agent.onPermissionModeChange = (mode) => {
        if (managed.permissionMode === mode) {
          return
        }

        managed.permissionMode = mode
        const diagnostics = getPermissionModeDiagnostics(managed.id)
        managed.previousPermissionMode = diagnostics.previousPermissionMode
        sessionLog.info('Permission mode changed (agent callback)', {
          sessionId: managed.id,
          permissionMode: mode,
          modeVersion: diagnostics.modeVersion,
          changedBy: diagnostics.lastChangedBy,
          changedAt: diagnostics.lastChangedAt,
        })
        this.sendEvent({
          type: 'permission_mode_changed',
          sessionId: managed.id,
          permissionMode: managed.permissionMode,
          modeVersion: diagnostics.modeVersion,
          changedBy: diagnostics.lastChangedBy,
          changedAt: diagnostics.lastChangedAt,
          previousPermissionMode: diagnostics.previousPermissionMode,
          transitionDisplay: diagnostics.transitionDisplay,
        }, managed.workspace.id)
      }

      // Wire up onPlanSubmitted to add plan message to conversation
      managed.agent.onPlanSubmitted = async (planPath) => {
        sessionLog.info(`Plan submitted for session ${managed.id}:`, planPath)
        try {
          // Read the plan file content
          const planContent = await readFile(planPath, 'utf-8')

          // Mark the SubmitPlan tool message as completed (it won't get a tool_result due to forceAbort)
          const submitPlanMsg = managed.messages.find(
            m => m.toolName?.includes('SubmitPlan') && m.toolStatus === 'executing'
          )
          if (submitPlanMsg) {
            submitPlanMsg.toolStatus = 'completed'
            submitPlanMsg.content = 'Plan submitted for review'
            submitPlanMsg.toolResult = 'Plan submitted for review'
          }

          // Create a plan message
          const planMessage = {
            id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            role: 'plan' as const,
            content: planContent,
            timestamp: this.monotonic(),
            planPath,
          }

          // Add to session messages
          managed.messages.push(planMessage)

          // Update lastMessageRole for badge display
          managed.lastMessageRole = 'plan'

          // Send event to renderer
          this.sendEvent({
            type: 'plan_submitted',
            sessionId: managed.id,
            message: planMessage,
          }, managed.workspace.id)

          // Interrupt execution - plan presentation is a stopping point
          // The user needs to review and respond before continuing
          if (managed.isProcessing && managed.agent) {
            sessionLog.info(`Interrupting for plan submission in session ${managed.id}`)
            managed.agent.interruptForHandoff(AbortReason.PlanSubmitted)
            this.recoverPendingSteers(managed)
            this.setProcessing(managed, false)

            // Release browser overlay + session binding because the agent is no longer running.
            // Plan submission pauses execution until user review, so browser ownership should not remain locked.
            await releaseBrowserOwnershipOnForcedStop(
              (sid) => this.getBrowserPaneManagerForSession(sid),
              managed.id,
            )

            // Send complete event so renderer knows processing stopped (include tokenUsage for real-time updates)
            this.sendEvent({ type: 'complete', sessionId: managed.id, tokenUsage: managed.tokenUsage, backgroundTasksAlive: this.keepBackgroundTasksAlive }, managed.workspace.id)

            // Persist session state
            this.persistSession(managed)
          }
        } catch (error) {
          sessionLog.error(`Failed to read plan file:`, error)
        }
      }

      // Wire up onAuthRequest to add auth message to conversation and pause execution
      managed.agent.onAuthRequest = (request) => {
        sessionLog.info(`Auth request for session ${managed.id}:`, request.type, request.sourceSlug)

        // Create auth-request message
        const authMessage: Message = {
          id: generateMessageId(),
          role: 'auth-request',
          content: this.getAuthRequestDescription(request),
          timestamp: this.monotonic(),
          authRequestId: request.requestId,
          authRequestType: request.type,
          authSourceSlug: request.sourceSlug,
          authSourceName: request.sourceName,
          authStatus: 'pending',
          // Copy type-specific fields for credentials
          ...(request.type === 'credential' && {
            authCredentialMode: request.mode,
            authLabels: request.labels,
            authDescription: request.description,
            authHint: request.hint,
            authHeaderName: request.headerName,
            authHeaderNames: request.headerNames,
            authSourceUrl: request.sourceUrl,
            authPasswordRequired: request.passwordRequired,
          }),
        }

        // Add to session messages
        managed.messages.push(authMessage)

        // Store pending auth request for later resolution
        managed.pendingAuthRequestId = request.requestId
        managed.pendingAuthRequest = request

        // Interrupt execution (like SubmitPlan)
        if (managed.isProcessing && managed.agent) {
          sessionLog.info(`Interrupting for auth request in session ${managed.id}`)
          managed.agent.interruptForHandoff(AbortReason.AuthRequest)
          this.recoverPendingSteers(managed)
          this.setProcessing(managed, false)

          // Release browser overlay + session binding because the agent is paused awaiting user auth.
          void releaseBrowserOwnershipOnForcedStop(
            (sid) => this.getBrowserPaneManagerForSession(sid),
            managed.id,
          )

          // Send complete event so renderer knows processing stopped (include tokenUsage for real-time updates)
          this.sendEvent({ type: 'complete', sessionId: managed.id, tokenUsage: managed.tokenUsage, backgroundTasksAlive: this.keepBackgroundTasksAlive }, managed.workspace.id)
        }

        // Emit auth_request event to renderer
        this.sendEvent({
          type: 'auth_request',
          sessionId: managed.id,
          message: authMessage,
          request: request,
        }, managed.workspace.id)

        // Persist session state
        this.persistSession(managed)

        // OAuth flow is client-driven via performOAuth() (preload).
        // The UI calls window.electronAPI.performOAuth() when user clicks "Sign in".
      }

      // Wire up onSpawnSession to create independent sessions from agent tool calls
      managed.agent.onSpawnSession = async (request) => {
        sessionLog.info(`Spawn session request from session ${managed.id}:`, request.name || '(unnamed)')

        // The model picks the child's mode; it may be as strict as it likes but never looser
        // than this session's effective mode, or an Ask session could spawn an Execute child
        // without a prompt.
        const parentMode = getPermissionMode(managed.id)
        const permissionMode = clampPermissionMode(request.permissionMode, parentMode)
        if (request.permissionMode && permissionMode !== request.permissionMode) {
          sessionLog.warn(`Spawn session: lowered requested mode ${request.permissionMode} to ${permissionMode} (parent ${managed.id} runs in ${parentMode})`)
        }

        const invalid = await spawnRequestError(request, (dir) => runGit(dir, ['rev-parse', '--show-toplevel']))
        if (invalid) throw new Error(invalid)

        const session = await this.createSession(managed.workspace.id, {
          ...spawnedSessionOptions(request, managed),
          permissionMode,
          // Nobody watches a session an automation, task or CLI run spawns either.
          unattended: !isAttendedSession(managed) || undefined,
        })

        // Build FileAttachment[] from paths (if any)
        let fileAttachments: FileAttachment[] | undefined
        if (request.attachments?.length) {
          const attachments: FileAttachment[] = []
          for (const a of request.attachments) {
            try {
              const extraDirs = getWorkspaceAllowedDirs(managed.workspace.id)
              const childFolder = request.worktreePath ?? request.workingDirectory
              if (childFolder) extraDirs.push(childFolder)
              const safePath = await validateFilePath(a.path, extraDirs)
              const attachment = readFileAttachment(safePath)
              if (attachment) {
                if (a.name) attachment.name = a.name
                attachments.push(attachment)
              } else {
                sessionLog.warn(`Spawn session: attachment not found: ${a.path}`)
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              sessionLog.warn(`Spawn session: blocked attachment path ${a.path}: ${message}`)
            }
          }
          if (attachments.length > 0) fileAttachments = attachments
        }

        // (session_created is emitted by createSession above.)

        // Fire and forget — send the message but don't await completion
        this.sendMessage(session.id, request.prompt, fileAttachments).catch(err => {
          sessionLog.error(`Failed to send message to spawned session ${session.id}:`, err)
        })

        return {
          sessionId: session.id,
          name: session.name || request.name || session.id,
          status: 'started' as const,
          connection: session.llmConnection,
          model: session.model,
          workingDirectory: session.workingDirectory,
          codingMode: session.codingMode === true,
        }
      }

      // Wire up session self-management tools (set_session_labels, set_session_status, etc.)
      mergeSessionScopedToolCallbacks(managed.id, {
        setSessionLabelsFn: async (sessionId: string | undefined, labels: string[]) => {
          await this.setSessionLabels(sessionId ?? managed.id, labels)
        },
        setSessionStatusFn: async (sessionId: string | undefined, status: string) => {
          await this.setSessionStatus(sessionId ?? managed.id, status as SessionStatus)
        },
        // archive_session — archive/unarchive ANOTHER session by ID. Scoped to the
        // invoking session's workspace and blocked mid-turn (guard logic lives in
        // archive-guards.ts so it is unit-testable); delegates to the existing
        // archive/unarchive methods (which persist + emit events).
        archiveSessionFn: async (sessionId: string, archived: boolean) => {
          const target = this.sessions.get(sessionId)
          const guardError = validateArchiveTarget(
            target ? { workspaceId: target.workspace.id, isProcessing: target.isProcessing } : undefined,
            managed.workspace.id,
            sessionId,
            archived
          )
          if (guardError) throw new Error(guardError)
          if (archived) {
            await this.archiveSession(sessionId)
          } else {
            await this.unarchiveSession(sessionId)
          }
        },
        // create_task — create a Task (board card + task.yaml + orchestrator session)
        // WITHOUT running it. Spec building happens here (not in session-tools-core,
        // which must stay dependency-free of @craft-agent/shared); the creation flow
        // itself is createTaskFromSpec, shared verbatim with the tasks:create RPC.
        createTaskFn: async (input) => {
          const ws = managed.workspace
          // Match spawn_session: an explicit project wins, otherwise keep newly
          // captured work in the project that owns the invoking session.
          const projectId = resolveCreateTaskProjectId(input.projectId, managed.projectId)
          // Slug is derived from the title and must never overwrite an existing task
          // (unlike the TaskEditor, where re-saving the same slug is the edit flow).
          const slug = uniqueTaskSlug(input.title, new Set(listTaskSlugs(ws.rootPath)))

          // Fail-soft reference checks: unknown slugs warn, they don't block creation
          // (matching the finish() philosophy in the tasks:create handler).
          const warnings: string[] = []
          if (input.sources?.length) {
            const available = new Set(loadWorkspaceSources(ws.rootPath).map(s => s.config.slug))
            const missing = input.sources.filter(s => !available.has(s))
            if (missing.length) warnings.push(`Unknown sources (kept in the spec, but they don't exist in this workspace): ${missing.join(', ')}`)
          }
          if (input.skills?.length) {
            // loadAllSkills matches dispatch-time [skill:slug] resolution (global + workspace).
            const available = new Set(loadAllSkills(ws.rootPath).map(s => s.slug))
            const missing = input.skills.filter(s => !available.has(s))
            if (missing.length) warnings.push(`Unknown skills (kept in the spec, but they don't exist in this workspace): ${missing.join(', ')}`)
          }

          // A spec requires ≥1 node; synthesize the single executable node from the
          // description. Multi-node DAG authoring stays with the TaskEditor/generate flow.
          const parsed = parseTaskSpec({
            id: slug,
            title: input.title,
            goal: input.description,
            ...(input.acceptanceCriteria ? { acceptance_criteria: input.acceptanceCriteria } : {}),
            ...(projectId ? { project: projectId } : {}),
            ...(input.workingDirectory ? { cwd: input.workingDirectory } : {}),
            ...(input.sources?.length ? { sources: input.sources } : {}),
            ...(input.skills?.length ? { skills: input.skills } : {}),
            ...(input.model || input.llmConnection
              ? { defaults: { ...(input.model ? { model: input.model } : {}), ...(input.llmConnection ? { llmConnection: input.llmConnection } : {}) } }
              : {}),
            nodes: [{ id: 'main', title: input.title, prompt: input.description }],
          })
          if (!parsed.success) {
            throw new Error(`Invalid task spec: ${parsed.error.issues.map(i => i.message).join('; ')}`)
          }

          const created = await createTaskFromSpec(this, ws.id, ws.rootPath, parsed.data)
          return { ...created, warnings: [...warnings, ...created.warnings] }
        },
        // project_memory_append — one O_APPEND write per note, so sessions sharing a
        // project never drop each other's notes (rewriting MEMORY.md from a
        // session-start snapshot did). The project is read at call time.
        appendProjectMemoryFn: async (input) => {
          if (!managed.projectId) throw new Error('This session is not bound to a project.')
          const { loadProjectById, appendProjectMemoryEntry } = await import('@craft-agent/shared/projects')
          const project = loadProjectById(managed.workspace.rootPath, managed.projectId)
          if (!project) throw new Error(`Project ${managed.projectId} not found.`)
          const who = (managed.name || managed.id).replace(/\s+/g, ' ').trim()
          return appendProjectMemoryEntry(managed.workspace.rootPath, project.config.slug, `${new Date().toISOString()} — ${who}`, input.note)
        },
        // Pages tools (list_pages/get_page/create_page/update_page/
        // write_page_data/delete_page) — grouped callbacks bound to the
        // invoking session's workspace. Storage flows are shared with the
        // pages RPC handlers; after each mutation we poke the watcher (Linux
        // atomic-rename workaround) and broadcast pages:changed, exactly like
        // those handlers do.
        pages: buildPagesToolCallbacks({
          workspaceId: managed.workspace.id,
          workspaceRootPath: managed.workspace.rootPath,
          log: (message: string) => sessionLog.info(message),
          onPagesMutated: async (pageSlug: string) => {
            this.notifyConfigFileChange(managed.workspace.rootPath, `pages/${pageSlug}/page.json`)
            const { loadWorkspacePages } = await import('@craft-agent/shared/pages')
            this.broadcastPagesChanged(managed.workspace.id, loadWorkspacePages(managed.workspace.rootPath))
          },
          onContentChanged: (pageSlug: string) => {
            this.enqueuePageThumbnail(managed.workspace.id, managed.workspace.rootPath, pageSlug)
          },
        }),
        // MCP source resources & prompts (source_list_resources/source_read_resource/
        // source_list_prompts/source_get_prompt). Pool and enabled sources are read
        // at call time: getOrCreateAgent replaces the pool when it recreates the agent.
        mcpSources: buildMcpSourceToolCallbacks({
          getPool: () => managed.mcpPool,
          getEnabledSourceSlugs: () => managed.enabledSourceSlugs,
        }),
        // Decision model (`decide`) — always wired; the callback re-checks the
        // Settings switch, the feature toggle and the key on every call, so an
        // agent that still advertises the tool after the user disabled it gets
        // a clear "not enabled" answer instead of a stale client.
        decide: buildDecisionToolCallbacks({
          sessionId: managed.id,
          log: (message: string) => sessionLog.info(message),
        }),
        // PR watcher tools (pr_status/pr_bind/pr_unbind/pr_set_auto_merge) — Coding mode. Bound to the
        // invoking session; the registry (handlers/rpc/pr-watch) owns the GitHub credentials and the
        // watcher, so tokens never reach the agent. getRegistry resolves the current instance at call
        // time (it is recreated when the RPC handlers re-register).
        prWatch: buildPrWatchToolCallbacks({
          sessionId: managed.id,
          sessionManager: this,
          getRegistry: getPrWatchRegistry,
          getAutoFixMonitor: getPrAutoFixMonitor,
        }),
        getSessionInfoFn: (sessionId?: string) => {
          const targetId = sessionId ?? managed.id
          const session = this.sessions.get(targetId)
          if (!session) return null
          return {
            id: session.id,
            name: session.name ?? session.id,
            labels: session.labels ?? [],
            status: session.sessionStatus ?? 'todo',
            permissionMode: session.permissionMode ?? 'ask',
            createdAt: session.createdAt ?? 0,
            workingDirectory: session.workingDirectory,
            projectId: session.projectId,
            parentSessionId: session.parentSessionId,
            llmConnection: session.llmConnection,
            model: session.model,
            isActive: session.agent != null,
            ...(session.isArchived ? { archived: true } : {}),
            task: this.taskInfoForSession(session),
          }
        },
        listSessionsFn: (options) => listSessionsPage(this.getSessions(managed.workspace.id), options),
        listBackgroundTasksFn: (sessionId?: string) => {
          const targetId = sessionId ?? managed.id
          const now = Date.now()
          return this.listBackgroundTasks(targetId).map((t) => {
            // No known start (someone else's task, or an unseen launch): report that instead of "0 s".
            if (t.untracked || t.startUnknown) {
              return {
                taskId: t.taskId,
                ...(t.intent ? { intent: t.intent } : {}),
                ...(t.kind ? { kind: t.kind } : {}),
                status: t.status,
                completedAt: t.completedAt,
                ...(t.untracked ? { untracked: true } : {}),
              }
            }
            // Prefer wall-clock elapsed; running tasks tick off startTime, terminal
            // tasks freeze at completion. Fall back to the last progress value.
            const anchorEnd = t.status === 'running' ? now : (t.completedAt ?? now)
            const wallElapsed = Math.max(0, Math.round((anchorEnd - t.startTime) / 1000))
            return {
              taskId: t.taskId,
              intent: t.intent,
              ...(t.kind ? { kind: t.kind } : {}),
              status: t.status,
              startTime: t.startTime,
              elapsedSeconds: t.elapsedSeconds ?? wallElapsed,
              completedAt: t.completedAt,
            }
          })
        },
        resolveLabelsFn: (labels: string[]) => {
          const labelConfig = loadLabelConfig(managed.workspace.rootPath)
          return resolveSessionLabels(labels, labelConfig.labels)
        },
        resolveStatusFn: (status: string) => {
          const statusConfig = loadStatusConfig(managed.workspace.rootPath)
          const allStatuses = statusConfig.statuses
          const available = allStatuses.map(s => s.id)

          // Exact ID match
          const byId = allStatuses.find(s => s.id === status)
          if (byId) return { resolved: byId.id, available, category: byId.category }
          // Case-insensitive label → ID
          const byLabel = allStatuses.find(s => s.label.toLowerCase() === status.toLowerCase())
          if (byLabel) return { resolved: byLabel.id, available, category: byLabel.category }

          return { resolved: null, available }
        },
        sendAgentMessageFn: (sessionId: string, message: string, attachments?: Array<{ path: string; name?: string }>) =>
          this.deliverAgentMessage(managed, sessionId, message, attachments),
        activateSourceInSessionFn: async (sourceSlug: string) => {
          const cb = managed.agent?.onSourceActivationRequest
          if (!cb) {
            return { ok: false, reason: 'Agent has no activation callback wired' }
          }
          const ok = await cb(sourceSlug)
          if (!ok) {
            return {
              ok: false,
              reason: 'Activation failed — source may be unusable (disabled/unauthenticated) or server build failed. Check session logs.',
            }
          }
          // Both backends show new tools from the next turn on: Claude sets each turn's
          // MCP servers on its keep-alive query at turn start (a per-turn query gets them
          // at creation); Pi picks up new proxy tool defs on the next handlePrompt
          // (`toolsChanged` flag in pi-agent-server). Mark a pending restart on the agent —
          // ClaudeAgent/PiAgent consume it after the next tool_result, yield
          // source_activated, and end the turn (Claude's keep-alive query is stopped like
          // a user Stop, so its background agents survive). The `source_activated` handler
          // in this class then schedules a server-side resend of the original user message
          // with a "[{slug} activated]" suffix — a new turn with the tools live
          // (craft-agents-oss#804).
          const userMessage = managed.agent?.getCurrentTurnUserMessage?.() ?? ''
          if (userMessage) {
            managed.agent?.setPendingSourceActivationRestart({ sourceSlug, userMessage })
          }
          return { ok: true, availability: 'next-turn' as const }
        },
      })

      // WS2 keep-alive: forward background task events that arrive BETWEEN turns
      // (idle — no chat() generator consuming) into the normal event pipeline, so
      // the running-task registry + renderer chips reflect a completion even when
      // it lands while the session is idle. During a turn these events flow through
      // the chat() generator as usual; this only covers the idle gap. No-op unless
      // the backend supports a persistent cross-turn query (Claude keep-alive).
      managed.agent.setBackgroundEventSink?.((event: AgentEvent) => {
        void this.processEvent(managed, event)
      })

      // Wire up onSourceActivationRequest to auto-enable sources when agent tries to use them
      managed.agent.onSourceActivationRequest = async (sourceSlug: string): Promise<boolean> => {
        sessionLog.info(`Source activation request for session ${managed.id}:`, sourceSlug)

        const workspaceRootPath = managed.workspace.rootPath

        // Check if source is already enabled
        if (managed.enabledSourceSlugs?.includes(sourceSlug)) {
          sessionLog.info(`Source ${sourceSlug} already in enabledSourceSlugs, checking server status`)
          // Source is in the list but server might not be active (e.g., build failed previously)
        }

        // Load the source to check if it exists and is ready
        const sources = getSourcesBySlugs(workspaceRootPath, [sourceSlug])
        if (sources.length === 0) {
          sessionLog.warn(`Source ${sourceSlug} not found in workspace`)
          return false
        }

        const source = sources[0]

        // Check if source is usable (enabled and authenticated if auth is required)
        if (!isSourceUsable(source)) {
          sessionLog.warn(`Source ${sourceSlug} is not usable (disabled or requires authentication)`)
          return false
        }

        // Track whether we added this slug (for rollback on failure)
        const slugSet = new Set(managed.enabledSourceSlugs || [])
        const wasAlreadyEnabled = slugSet.has(sourceSlug)

        // Add to enabled sources if not already there
        if (!wasAlreadyEnabled) {
          slugSet.add(sourceSlug)
          managed.enabledSourceSlugs = Array.from(slugSet)
          sessionLog.info(`Added source ${sourceSlug} to session enabled sources`)
        }

        // Build server configs for all enabled sources
        const allEnabledSources = getSourcesBySlugs(workspaceRootPath, managed.enabledSourceSlugs || [])
        // Pass session path so large API responses can be saved to session folder
        const sessionPath = getSessionStoragePath(workspaceRootPath, managed.id)
        const { mcpServers, apiServers, errors } = await buildServersFromSources(allEnabledSources, sessionPath, managed.tokenRefreshManager, managed.agent?.getSummarizeCallback())

        if (errors.length > 0) {
          sessionLog.warn(`Source build errors during auto-enable:`, errors)
        }

        // Check if our target source was built successfully
        const sourceBuilt = sourceSlug in mcpServers || sourceSlug in apiServers
        if (!sourceBuilt) {
          sessionLog.warn(`Source ${sourceSlug} failed to build`)
          // Only remove if WE added it (not if it was already there)
          if (!wasAlreadyEnabled) {
            slugSet.delete(sourceSlug)
            managed.enabledSourceSlugs = Array.from(slugSet)
          }
          return false
        }

        // Apply source servers to the agent
        const intendedSlugs = allEnabledSources
          .filter(isSourceUsable)
          .map(s => s.config.slug)

        await managed.agent!.setSourceServers(mcpServers, apiServers, intendedSlugs)

        sessionLog.info(`Auto-enabled source ${sourceSlug} for session ${managed.id}`)

        // Persist session with updated enabled sources
        this.persistSession(managed)

        // Notify renderer of source change
        this.sendEvent({
          type: 'sources_changed',
          sessionId: managed.id,
          enabledSourceSlugs: managed.enabledSourceSlugs || [],
        }, managed.workspace.id)

        return true
      }

      // NOTE: Source reloading is now handled by ConfigWatcher callbacks
      // which detect filesystem changes and update all affected sessions.
      // See setupConfigWatcher() for the full reload logic.

      // Apply session-scoped permission mode to the newly created agent
      // This ensures the UI toggle state is reflected in the agent before first message
      if (managed.permissionMode) {
        setPermissionMode(managed.id, managed.permissionMode, { changedBy: 'restore' })
        if (managed.previousPermissionMode) {
          hydratePreviousPermissionMode(managed.id, managed.previousPermissionMode)
        }
        managed.agent!.setPermissionMode(managed.permissionMode)
        const diagnostics = getPermissionModeDiagnostics(managed.id)
        sessionLog.info('Applied permission mode to agent', {
          sessionId: managed.id,
          permissionMode: managed.permissionMode,
          modeVersion: diagnostics.modeVersion,
          changedBy: diagnostics.lastChangedBy,
          changedAt: diagnostics.lastChangedAt,
        })
      }
      managed.backendRuntimeSignature = runtimeSignature
      managed.backendRestartSignature = restartSignature
      end()
    }
    return managed.agent
  }

  async flagSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.isFlagged = true
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_flagged', sessionId }, managed.workspace.id)
      // Workaround: Bun's fs.watch({ recursive: true }) on Linux doesn't track
      // directories created after the watcher started.
      // https://github.com/oven-sh/bun/issues/15939
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  async unflagSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.isFlagged = false
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_unflagged', sessionId }, managed.workspace.id)
      // Workaround: Bun's fs.watch({ recursive: true }) on Linux doesn't track
      // directories created after the watcher started.
      // https://github.com/oven-sh/bun/issues/15939
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  /**
   * Archive a session and release its idle runtime at once (its running background work keeps the
   * runtime until it ends). Archiving an archived session changes nothing: no write, no event.
   */
  async archiveSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`archiveSession: unknown session ${sessionId} — no-op`)
      return
    }
    if (!managed.isArchived) {
      managed.isArchived = true
      managed.archivedAt = Date.now()
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_archived', sessionId }, managed.workspace.id)
      this.emitUnreadSummaryChanged()
    }
    if (managed.agent) void this.releaseIdleRuntime(managed, 'archived')
  }

  /** Unarchive a session. Unarchiving a session that isn't archived changes nothing. */
  async unarchiveSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`unarchiveSession: unknown session ${sessionId} — no-op`)
      return
    }
    if (!managed.isArchived) return
    managed.isArchived = false
    managed.archivedAt = undefined
    // Persist in-memory state directly to avoid race with pending queue writes
    this.persistSession(managed)
    await this.flushSession(managed.id)
    // Notify all windows for this workspace
    this.sendEvent({ type: 'session_unarchived', sessionId }, managed.workspace.id)
    this.emitUnreadSummaryChanged()
  }

  async setSessionStatus(sessionId: string, sessionStatus: SessionStatus): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.sessionStatus = sessionStatus
      this.setMetadataWriteGuard(managed)
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_status_changed', sessionId, sessionStatus }, managed.workspace.id)
      // Workaround: Bun's fs.watch({ recursive: true }) on Linux doesn't track
      // directories created after the watcher started.
      // https://github.com/oven-sh/bun/issues/15939
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  /**
   * Set the LLM connection for a session. Any connection can be chosen before the first
   * message; after it the connection is locked, except for an explicit `switchAccount` to
   * another Claude subscription account that can continue the chat (OSS #1155).
   */
  async setSessionConnection(sessionId: string, connectionSlug: string, switchAccount = false): Promise<void> {
    if (switchAccount) return this.switchClaudeAccount(sessionId, connectionSlug)

    // Serialized with sends, so a first message can't be admitted while the connection changes.
    await this.sendInSlot(this.reserveAdmission(sessionId), async () => {
      const managed = this.sessions.get(sessionId)
      if (!managed) {
        sessionLog.warn(`setSessionConnection: session ${sessionId} not found`)
        throw new Error(`Session ${sessionId} not found`)
      }

      // Messages load lazily: a started session whose messages aren't loaded would look empty.
      await this.ensureMessagesLoaded(managed)
      if (managed.messages.length > 0 || hasConversationStarted(managed)) {
        sessionLog.warn(`setSessionConnection: cannot change connection after session has started (${sessionId})`)
        throw new Error('Cannot change connection after session has started')
      }

      const connection = getLlmConnection(connectionSlug)
      if (!connection) {
        sessionLog.warn(`setSessionConnection: connection "${connectionSlug}" not found`)
        throw new Error(`LLM connection "${connectionSlug}" not found`)
      }

      managed.llmConnection = connectionSlug
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      sessionLog.info(`Set LLM connection for session ${sessionId} to ${connectionSlug}`)

      // Notify UI that connection changed (triggers capabilities refresh)
      this.sendEvent({
        type: 'connection_changed',
        sessionId,
        connectionSlug,
        supportsBranching: resolveSupportsBranching(managed),
      }, managed.workspace.id)
    })
  }

  /**
   * Move a started chat to another Claude subscription account (OSS #1155), e.g. when the
   * current one hit its usage limit. The transcript (SDK session id), model and draft stay;
   * the next turn runs on the new account. Refused while the chat has work in flight, or
   * when the account can't continue it (`canSwitchClaudeAccount`).
   */
  private async switchClaudeAccount(sessionId: string, connectionSlug: string): Promise<void> {
    const target = getLlmConnection(connectionSlug)
    if (!target) throw new Error(`LLM connection "${connectionSlug}" not found`)
    if (this.sessions.get(sessionId)?.llmConnection === connectionSlug) return

    // Before taking the admission slot: this may refresh the token over the network, and
    // the user's sends would wait on a slot held meanwhile. It reads the connection's own
    // sign-in, including the legacy slot a default connection may run on.
    const token = await this.getClaudeAccountToken(connectionSlug)
    if (!token.accessToken) {
      throw new Error(token.transientRefreshError
        ? `Couldn't refresh the sign-in of ${target.name}: ${token.transientRefreshError}`
        : `${target.name} is not signed in`)
    }

    await this.sendInSlot(this.reserveAdmission(sessionId), async () => {
      const managed = this.sessions.get(sessionId)
      if (!managed) throw new Error(`Session ${sessionId} not found`)
      if (managed.llmConnection === connectionSlug) return

      const busy = this.accountSwitchBlocker(managed)
      if (busy) {
        sessionLog.info(`switchClaudeAccount: refused for ${sessionId}: ${busy}`)
        throw new Error(busy)
      }

      // The model the chat runs now (normalized, else its connection's default), so the new
      // account continues with it instead of switching to its own default.
      const workspaceConfig = loadWorkspaceConfig(managed.workspace.rootPath)
      const { connection: current, resolvedModel } = resolveBackendContext({
        sessionConnectionSlug: managed.llmConnection,
        workspaceDefaultConnectionSlug: workspaceConfig?.defaults?.defaultLlmConnection,
        managedModel: managed.model,
      })
      if (!canSwitchClaudeAccount(current, target, resolvedModel)) {
        throw new Error(`${target.name} can't continue this chat`)
      }

      // A keep-alive agent keeps its CLI, started with the old account's credentials, open
      // between turns and reports isProcessing() all along, so tryRefreshAgentRuntime would
      // never restart it. Dispose it: the next turn starts a CLI with the new account and
      // resumes the same SDK session (transcripts don't depend on the account).
      if (managed.agent) await this.disposeManagedAgentRuntime(managed, 'Claude account switch')

      const previousSlug = managed.llmConnection
      const modelChanged = managed.model !== resolvedModel
      managed.llmConnection = connectionSlug
      managed.model = resolvedModel
      this.persistSession(managed)
      await this.flushSession(managed.id)
      sessionLog.info(`Switched session ${sessionId} from connection ${previousSlug} to ${connectionSlug} (model ${resolvedModel})`)

      this.sendEvent({
        type: 'connection_changed',
        sessionId,
        connectionSlug,
        supportsBranching: resolveSupportsBranching(managed),
      }, managed.workspace.id)
      if (modelChanged) {
        this.sendEvent({ type: 'session_model_changed', sessionId, model: resolvedModel }, managed.workspace.id)
      }
    })
  }

  /** Why the chat can't switch accounts now, or null: a switch replaces the agent, which would cut off work in flight. */
  private accountSwitchBlocker(managed: ManagedSession): string | null {
    if (managed.isProcessing || managed.isAsyncOperationOngoing || managed.pendingActivationResend || managed.autoRetryTimer) {
      return 'Wait for the chat to finish before switching accounts'
    }
    if (managed.messageQueue.length > 0 || managed.pendingQueueReplays) {
      return 'Wait for the queued messages to be sent before switching accounts'
    }
    if (managed.pendingHandoffSummary) {
      return 'Wait for the handoff summary before switching accounts'
    }
    if (this.keepBackgroundTasksAlive && [...managed.backgroundTaskRegistry.values()].some(task => task.status === 'running')) {
      return 'Stop the running background tasks before switching accounts'
    }
    return null
  }

  /** The connection's own Claude sign-in, refreshed when expired (a test seam). */
  private async getClaudeAccountToken(connectionSlug: string): Promise<{ accessToken: string | null; transientRefreshError?: string }> {
    const { getValidClaudeOAuthToken } = await import('@craft-agent/shared/auth')
    return getValidClaudeOAuthToken(connectionSlug)
  }

  // ============================================
  // Pending Plan Execution (Accept & Compact)
  // ============================================

  /**
   * Set pending plan execution state.
   * Called when user clicks "Accept & Compact" to persist the plan path
   * so execution can resume after compaction (even if page reloads).
   */
  async setPendingPlanExecution(sessionId: string, planPath: string, draftInputSnapshot?: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.pendingPlanExecution = {
        planPath,
        draftInputSnapshot,
        awaitingCompaction: true,
        executionDispatched: false,
      }
      await setStoredPendingPlanExecution(managed.workspace.rootPath, sessionId, planPath, draftInputSnapshot)
      sessionLog.info(`Session ${sessionId}: set pending plan execution for ${planPath}`)
    }
  }

  /**
   * Mark compaction as complete for pending plan execution.
   * Called when compaction_complete event fires - allows reload recovery
   * to know that compaction finished and plan can be executed.
   */
  async markCompactionComplete(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      if (managed.pendingPlanExecution) managed.pendingPlanExecution.awaitingCompaction = false
      await markStoredCompactionComplete(managed.workspace.rootPath, sessionId)
      sessionLog.info(`Session ${sessionId}: compaction marked complete for pending plan`)
    }
  }

  /**
   * Mark pending plan execution as already dispatched from the UI.
   * This prevents reload recovery from double-submitting the same plan if
   * sending succeeded but cleanup failed due a reconnect/disconnect.
   */
  async markPendingPlanExecutionDispatched(sessionId: string): Promise<boolean> {
    const managed = this.sessions.get(sessionId)
    if (!managed || managed.isProcessing) {
      sessionLog.info(`Session ${sessionId}: pending plan dispatch claim rejected (missing or busy)`)
      return false
    }
    const claimed = await markStoredPendingPlanExecutionDispatched(managed.workspace.rootPath, sessionId)
    if (claimed && managed.pendingPlanExecution) managed.pendingPlanExecution.executionDispatched = true
    sessionLog.info(`Session ${sessionId}: pending plan execution dispatch claim ${claimed ? 'accepted' : 'rejected'}`)
    return claimed
  }

  /**
   * Clear pending plan execution state.
   * Called after plan execution is triggered, on new user message,
   * or when the pending execution is no longer relevant.
   */
  async clearPendingPlanExecution(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      delete managed.pendingPlanExecution
      await clearStoredPendingPlanExecution(managed.workspace.rootPath, sessionId)
      sessionLog.info(`Session ${sessionId}: cleared pending plan execution`)
    }
  }

  /**
   * Get pending plan execution state for a session.
   * Used on reload/init to check if we need to resume plan execution.
   */
  getPendingPlanExecution(sessionId: string): { planPath: string; draftInputSnapshot?: string; awaitingCompaction: boolean; executionDispatched: boolean } | null {
    const managed = this.sessions.get(sessionId)
    if (!managed) return null
    if (managed.pendingPlanExecution) {
      return {
        ...managed.pendingPlanExecution,
        executionDispatched: managed.pendingPlanExecution.executionDispatched === true,
      }
    }
    return getStoredPendingPlanExecution(managed.workspace.rootPath, sessionId)
  }

  /**
   * `send_agent_message` from the `sender` session: hands the message to the target session and
   * reports how it was admitted, without waiting for the target's turn (see admitMessage).
   */
  private async deliverAgentMessage(
    sender: ManagedSession,
    sessionId: string,
    message: string,
    attachments?: Array<{ path: string; name?: string }>,
  ): Promise<{ delivery: MessageAdmission }> {
    // Build FileAttachment[] from paths (same pattern as spawn_session)
    let fileAttachments: FileAttachment[] | undefined
    if (attachments?.length) {
      const builtAttachments: FileAttachment[] = []
      for (const a of attachments) {
        try {
          const extraDirs = getWorkspaceAllowedDirs(sender.workspace.id)
          const safePath = await validateFilePath(a.path, extraDirs)
          const attachment = readFileAttachment(safePath)
          if (attachment) {
            if (a.name) attachment.name = a.name
            builtAttachments.push(attachment)
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          sessionLog.warn(`send_agent_message: blocked attachment path ${a.path}: ${msg}`)
        }
      }
      if (builtAttachments.length > 0) fileAttachments = builtAttachments
    }

    // Resolves once the target has admitted the message (started a turn for it, or queued or
    // steered it into the running one), never after the target's turn: the sender's own turn
    // must not wait for it (craft-agents-oss#1132). An unknown session rejects, which
    // propagates to the tool handler's catch.
    const { outcome } = await this.admitMessage(sessionId, message, fileAttachments)
    return { delivery: outcome }
  }

  /**
   * Dispatch a plan approval for a session, equivalent to the desktop
   * "Accept plan" button. Switches the session out of Explore mode (safe)
   * into allow-all (or back to Guarded, see `planExecutionMode`) if needed so the plan can execute without per-tool
   * prompts, then sends the approval message. Resolves once the message is admitted, not after the
   * plan has run (the messaging gateway's button handler awaits this, craft-agents-oss#1130).
   */
  async acceptPlan(sessionId: string, _planPath?: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`acceptPlan: session ${sessionId} not found`)
      return
    }

    if (managed.permissionMode === 'safe') {
      this.setSessionPermissionMode(sessionId, planExecutionMode(managed.previousPermissionMode))
    }

    await this.admitMessage(sessionId, PLAN_APPROVAL_MESSAGE)
  }

  // ============================================
  // Session Sharing
  // ============================================

  /**
   * Share session to the web viewer
   * Uploads session data and returns shareable URL
   */
  async shareToViewer(sessionId: string): Promise<import('@craft-agent/shared/protocol').ShareResult> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      return { success: false, error: 'Session not found' }
    }

    // Signal async operation start for shimmer effect
    managed.isAsyncOperationOngoing = true
    this.sendEvent({ type: 'async_operation', sessionId, isOngoing: true }, managed.workspace.id)

    try {
      // Load session directly from disk (already in correct format)
      const storedSession = loadStoredSession(managed.workspace.rootPath, sessionId)
      if (!storedSession) {
        return { success: false, error: 'Session file not found' }
      }

      const { VIEWER_URL } = await import('@craft-agent/shared/branding')
      const response = await fetch(`${VIEWER_URL}/s/api`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(storedSession)
      })

      if (!response.ok) {
        sessionLog.error(`Share failed with status ${response.status}`)
        if (response.status === 413) {
          return { success: false, error: 'Session file is too large to share' }
        }
        return { success: false, error: 'Failed to upload session' }
      }

      const data = await response.json() as { id: string; url: string }

      // Store shared info in session
      managed.sharedUrl = data.url
      managed.sharedId = data.id
      const workspaceRootPath = managed.workspace.rootPath
      await updateSessionMetadata(workspaceRootPath, sessionId, {
        sharedUrl: data.url,
        sharedId: data.id,
      })

      sessionLog.info(`Session ${sessionId} shared at ${data.url}`)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_shared', sessionId, sharedUrl: data.url }, managed.workspace.id)
      return { success: true, url: data.url }
    } catch (error) {
      sessionLog.error('Share error:', error)
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    } finally {
      // Signal async operation end
      managed.isAsyncOperationOngoing = false
      this.sendEvent({ type: 'async_operation', sessionId, isOngoing: false }, managed.workspace.id)
    }
  }

  /**
   * Update an existing shared session
   * Re-uploads session data to the same URL
   */
  async updateShare(sessionId: string): Promise<import('@craft-agent/shared/protocol').ShareResult> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      return { success: false, error: 'Session not found' }
    }
    if (!managed.sharedId) {
      return { success: false, error: 'Session not shared' }
    }

    // Signal async operation start for shimmer effect
    managed.isAsyncOperationOngoing = true
    this.sendEvent({ type: 'async_operation', sessionId, isOngoing: true }, managed.workspace.id)

    try {
      // Load session directly from disk (already in correct format)
      const storedSession = loadStoredSession(managed.workspace.rootPath, sessionId)
      if (!storedSession) {
        return { success: false, error: 'Session file not found' }
      }

      const { VIEWER_URL } = await import('@craft-agent/shared/branding')
      const response = await fetch(`${VIEWER_URL}/s/api/${managed.sharedId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(storedSession)
      })

      if (!response.ok) {
        sessionLog.error(`Update share failed with status ${response.status}`)
        if (response.status === 413) {
          return { success: false, error: 'Session file is too large to share' }
        }
        return { success: false, error: 'Failed to update shared session' }
      }

      sessionLog.info(`Session ${sessionId} share updated at ${managed.sharedUrl}`)
      return { success: true, url: managed.sharedUrl }
    } catch (error) {
      sessionLog.error('Update share error:', error)
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    } finally {
      // Signal async operation end
      managed.isAsyncOperationOngoing = false
      this.sendEvent({ type: 'async_operation', sessionId, isOngoing: false }, managed.workspace.id)
    }
  }

  /**
   * Revoke a shared session
   * Deletes from viewer and clears local shared state
   */
  async revokeShare(sessionId: string): Promise<import('@craft-agent/shared/protocol').ShareResult> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      return { success: false, error: 'Session not found' }
    }
    if (!managed.sharedId) {
      return { success: false, error: 'Session not shared' }
    }

    // Signal async operation start for shimmer effect
    managed.isAsyncOperationOngoing = true
    this.sendEvent({ type: 'async_operation', sessionId, isOngoing: true }, managed.workspace.id)

    try {
      const { VIEWER_URL } = await import('@craft-agent/shared/branding')
      const response = await fetch(
        `${VIEWER_URL}/s/api/${managed.sharedId}`,
        { method: 'DELETE' }
      )

      if (!response.ok) {
        sessionLog.error(`Revoke failed with status ${response.status}`)
        return { success: false, error: 'Failed to revoke share' }
      }

      // Clear shared info
      delete managed.sharedUrl
      delete managed.sharedId
      const workspaceRootPath = managed.workspace.rootPath
      await updateSessionMetadata(workspaceRootPath, sessionId, {
        sharedUrl: undefined,
        sharedId: undefined,
      })

      sessionLog.info(`Session ${sessionId} share revoked`)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_unshared', sessionId }, managed.workspace.id)
      return { success: true }
    } catch (error) {
      sessionLog.error('Revoke error:', error)
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    } finally {
      // Signal async operation end
      managed.isAsyncOperationOngoing = false
      this.sendEvent({ type: 'async_operation', sessionId, isOngoing: false }, managed.workspace.id)
    }
  }

  // ============================================
  // Session Sources
  // ============================================

  /**
   * Update session's enabled sources
   * If agent exists, builds and applies servers immediately.
   * Otherwise, servers will be built fresh on next message.
   */
  async setSessionSources(sessionId: string, sourceSlugs: string[]): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      throw new Error(`Session not found: ${sessionId}`)
    }

    const workspaceRootPath = managed.workspace.rootPath
    sessionLog.info(`Setting sources for session ${sessionId}:`, sourceSlugs)

    // Clean up credential cache for sources being disabled (security)
    // This removes decrypted tokens from disk when sources are no longer active
    const previousSlugs = new Set(managed.enabledSourceSlugs || [])
    const newSlugs = new Set(sourceSlugs)
    const disabledSlugs = [...previousSlugs].filter(prevSlug => !newSlugs.has(prevSlug))
    if (disabledSlugs.length > 0) {
      try {
        await cleanupSourceRuntimeArtifacts(workspaceRootPath, disabledSlugs)
      } catch (err) {
        sessionLog.warn(`Failed to clean up source runtime artifacts: ${err}`)
      }
    }

    // Store the selection
    managed.enabledSourceSlugs = sourceSlugs

    // If agent exists, build and apply servers immediately
    if (managed.agent) {
      const sources = getSourcesBySlugs(workspaceRootPath, sourceSlugs)
      // Pass session path so large API responses can be saved to session folder
      const sessionPath = getSessionStoragePath(workspaceRootPath, sessionId)
      const { mcpServers, apiServers, errors } = await buildServersFromSources(sources, sessionPath, managed.tokenRefreshManager, managed.agent.getSummarizeCallback())
      if (errors.length > 0) {
        sessionLog.warn(`Source build errors:`, errors)
      }

      // Set all sources for context (agent sees full list with descriptions, including built-ins)
      const allSources = loadAllSources(workspaceRootPath)
      managed.agent.setAllSources(allSources)

      // Set active source servers (tools are only available from these)
      const intendedSlugs = sources.filter(isSourceUsable).map(s => s.config.slug)

      await managed.agent.setSourceServers(mcpServers, apiServers, intendedSlugs)

      sessionLog.info(`Applied ${Object.keys(mcpServers).length} MCP + ${Object.keys(apiServers).length} API sources to active agent (${allSources.length} total)`)
    }

    // Persist the session with updated sources
    this.persistSession(managed)

    // Notify renderer of the source change
    this.sendEvent({
      type: 'sources_changed',
      sessionId,
      enabledSourceSlugs: sourceSlugs,
    }, managed.workspace.id)

    sessionLog.info(`Session ${sessionId} sources updated: ${sourceSlugs.length} sources`)
  }

  /**
   * Get the enabled source slugs for a session
   */
  getSessionSources(sessionId: string): string[] {
    const managed = this.sessions.get(sessionId)
    return managed?.enabledSourceSlugs ?? []
  }

  /**
   * Get the last final assistant message ID from a list of messages
   * A "final" message is one where:
   * - role === 'assistant' AND
   * - isIntermediate !== true (not commentary between tool calls)
   * Returns undefined if no final assistant message exists
   */
  private getLastFinalAssistantMessageId(messages: Message[]): string | undefined {
    // Iterate backwards to find the most recent final assistant message
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (msg.role === 'assistant' && !msg.isIntermediate) {
        return msg.id
      }
    }
    return undefined
  }

  /**
   * Set which session the user is actively viewing.
   * Called when user navigates to a session. Used to determine whether to mark
   * new messages as unread - if user is viewing, don't mark unread.
   */
  setActiveViewingSession(sessionId: string | null, workspaceId: string): void {
    if (sessionId) {
      this.activeViewingSession.set(workspaceId, sessionId)
      // When user starts viewing a session that's not processing, clear unread
      const managed = this.sessions.get(sessionId)
      if (managed && !managed.isProcessing && managed.hasUnread) {
        this.markSessionRead(sessionId)
      }
    } else {
      this.activeViewingSession.delete(workspaceId)
    }
  }

  /**
   * Clear active viewing session for a workspace.
   * Called when all windows leave a workspace to ensure read/unread state is correct.
   */
  clearActiveViewingSession(workspaceId: string): void {
    this.activeViewingSession.delete(workspaceId)
  }

  /**
   * Check if a session is currently being viewed by the user
   */
  private isSessionBeingViewed(sessionId: string, workspaceId: string): boolean {
    return this.activeViewingSession.get(workspaceId) === sessionId
  }

  /**
   * Mark a session as read by setting lastReadMessageId and clearing hasUnread.
   * Called when user navigates to a session (and it's not processing).
   */
  async markSessionRead(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) return

    // Only mark as read if not currently processing
    // (user is viewing but we want to wait for processing to complete)
    if (managed.isProcessing) return

    let needsPersist = false
    const updates: { lastReadMessageId?: string; hasUnread?: boolean } = {}

    // Update lastReadMessageId for legacy/manual unread functionality
    if (managed.messages.length > 0) {
      const lastFinalId = this.getLastFinalAssistantMessageId(managed.messages)
      if (lastFinalId && managed.lastReadMessageId !== lastFinalId) {
        managed.lastReadMessageId = lastFinalId
        updates.lastReadMessageId = lastFinalId
        needsPersist = true
      }
    }

    // Clear hasUnread flag (primary source of truth for NEW badge)
    if (managed.hasUnread) {
      managed.hasUnread = false
      updates.hasUnread = false
      needsPersist = true
    }

    // Persist changes
    if (needsPersist) {
      const workspaceRootPath = managed.workspace.rootPath
      await updateSessionMetadata(workspaceRootPath, sessionId, updates)
      this.emitUnreadSummaryChanged()
    }
  }

  /**
   * Mark a session as unread by setting hasUnread flag.
   * Called when user manually marks a session as unread via context menu.
   */
  async markSessionUnread(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.hasUnread = true
      managed.lastReadMessageId = undefined
      // Persist to disk
      const workspaceRootPath = managed.workspace.rootPath
      await updateSessionMetadata(workspaceRootPath, sessionId, { hasUnread: true, lastReadMessageId: undefined })
      this.emitUnreadSummaryChanged()
    }
  }

  /**
   * Mark all non-hidden, non-archived sessions in a workspace as read.
   * Called from "Mark All Read" context menu on "All Sessions".
   */
  async markAllSessionsRead(workspaceId: string): Promise<void> {
    const updates: Promise<void>[] = []
    for (const managed of this.sessions.values()) {
      if (managed.workspace.id !== workspaceId) continue
      if (managed.hidden || managed.isArchived) continue
      if (managed.isProcessing) continue
      if (!managed.hasUnread) continue
      managed.hasUnread = false
      updates.push(
        updateSessionMetadata(managed.workspace.rootPath, managed.id, { hasUnread: false })
      )
    }
    if (updates.length > 0) {
      await Promise.all(updates)
      this.emitUnreadSummaryChanged()
    }
  }

  async renameSession(sessionId: string, name: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.name = name
      this.persistSession(managed)
      // Notify renderer of the name change
      this.sendEvent({ type: 'title_generated', sessionId, title: name }, managed.workspace.id)
      // Workaround: Bun's fs.watch({ recursive: true }) on Linux doesn't track
      // directories created after the watcher started.
      // https://github.com/oven-sh/bun/issues/15939
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  /**
   * Regenerate the session title based on recent messages.
   * Uses the last few user messages to capture what the session has evolved into.
   * Automatically uses the same provider as the session (Claude or OpenAI).
   */
  /**
   * Regenerate the session title. `onlyIfName` (automatic refreshes) keeps a title the user set
   * while the new one was being generated.
   */
  async refreshTitle(sessionId: string, options?: { onlyIfName?: string }): Promise<{ success: boolean; title?: string; error?: string }> {
    sessionLog.info(`refreshTitle called for session ${sessionId}`)
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`refreshTitle: Session ${sessionId} not found`)
      return { success: false, error: 'Session not found' }
    }

    // Ensure messages are loaded from disk (lazy loading support)
    await this.ensureMessagesLoaded(managed)

    // Select a spread of user messages (first, middle, last) to capture the session's purpose
    const allUserContents = managed.messages
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
    const userMessages = selectSpreadMessages(allUserContents)

    sessionLog.info(`refreshTitle: Selected ${userMessages.length} spread messages from ${allUserContents.length} total`)

    if (userMessages.length === 0) {
      sessionLog.warn(`refreshTitle: No user messages found`)
      return { success: false, error: 'No user messages to generate title from' }
    }

    // Get the most recent assistant response
    const lastAssistantMsg = managed.messages
      .filter((m) => m.role === 'assistant' && !m.isIntermediate)
      .slice(-1)[0]

    const assistantResponse = lastAssistantMsg?.content ?? ''

    // Resolve title language from the explicitly persisted UI language (disk-backed,
    // race-free vs. main-process i18n async hydration); undefined => auto-detect (#885).
    const titleLanguage = resolveTitleLanguageName()
    const titleOptions = { language: titleLanguage }
    sessionLog.info(`[refreshTitle] language at call time`, {
      sessionId,
      persistedUiLanguage: getPersistedUiLanguage() ?? null,
      resolvedLanguage: i18n.resolvedLanguage ?? null,
      titleLanguage: titleLanguage ?? null,
    })

    // Use existing agent or create temporary one
    let agent: AgentInstance | null = managed.agent
    let isTemporary = false

    if (!agent && managed.llmConnection) {
      try {
        const connection = getLlmConnection(managed.llmConnection)
        const resolvedMiniModel = connection ? (getMiniModel(connection) ?? connection.defaultModel) : undefined

        agent = createBackendFromConnection(managed.llmConnection, {
          workspace: managed.workspace,
          // Preserve the selected model as a fallback if the account rejects its mini model.
          model: managed.model,
          miniModel: resolvedMiniModel,
          session: {
            id: `title-${managed.id}`,
            workspaceRootPath: managed.workspace.rootPath,
            llmConnection: managed.llmConnection,
            createdAt: Date.now(),
            lastUsedAt: Date.now(),
          },
          isHeadless: true,
        }, buildBackendHostRuntimeContext()) as AgentInstance
        await agent.postInit()
        isTemporary = true
        sessionLog.info(`refreshTitle: Created temporary agent for session ${sessionId}`)
      } catch (error) {
        sessionLog.error(`refreshTitle: Failed to create temporary agent:`, error)
        return { success: false, error: 'Failed to create agent for title generation' }
      }
    }

    if (!agent) {
      sessionLog.warn(`refreshTitle: No agent and no connection for session ${sessionId}`)
      return { success: false, error: 'No agent available' }
    }

    sessionLog.info(`refreshTitle: Calling agent.regenerateTitle...`)


    // Notify renderer that title regeneration has started (for shimmer effect)
    managed.isAsyncOperationOngoing = true
    this.sendEvent({ type: 'async_operation', sessionId, isOngoing: true }, managed.workspace.id)
    // Keep legacy event for backward compatibility
    this.sendEvent({ type: 'title_regenerating', sessionId, isRegenerating: true }, managed.workspace.id)

    try {
      const title = await agent.regenerateTitle(userMessages, assistantResponse, titleOptions)
      sessionLog.info(`refreshTitle: regenerateTitle returned: ${title ? `"${title}"` : 'null'}`)
      if (title && options?.onlyIfName !== undefined && managed.name !== options.onlyIfName) {
        sessionLog.info(`refreshTitle: session ${sessionId} was renamed meanwhile, keeping "${managed.name}"`)
        this.sendEvent({ type: 'title_regenerating', sessionId, isRegenerating: false }, managed.workspace.id)
        return { success: false, error: 'Renamed meanwhile' }
      }
      if (title) {
        managed.name = title
        managed.autoTitle = title
        this.persistSession(managed)
        // title_generated will also clear isRegeneratingTitle via the event handler
        this.sendEvent({ type: 'title_generated', sessionId, title }, managed.workspace.id)
        sessionLog.info(`Refreshed title for session ${sessionId}: "${title}"`)
        return { success: true, title }
      }
      // Failed to generate - clear regenerating state
      this.sendEvent({ type: 'title_regenerating', sessionId, isRegenerating: false }, managed.workspace.id)
      return { success: false, error: 'Failed to generate title' }
    } catch (error) {
      // Error occurred - clear regenerating state
      this.sendEvent({ type: 'title_regenerating', sessionId, isRegenerating: false }, managed.workspace.id)
      const message = error instanceof Error ? error.message : 'Unknown error'
      sessionLog.error(`Failed to refresh title for session ${sessionId}:`, error)
      return { success: false, error: message }
    } finally {
      // Clean up temporary agent
      if (isTemporary && agent) {
        agent.destroy()
      }
      // Signal async operation end
      managed.isAsyncOperationOngoing = false
      this.sendEvent({ type: 'async_operation', sessionId, isOngoing: false }, managed.workspace.id)
    }
  }

  /**
   * Update the working directory for a session.
   *
   * If no messages have been sent yet (no SDK interaction), also updates sdkCwd
   * so the SDK will use the new path for transcript storage. This prevents the
   * confusing "bash shell runs from a different directory" warning when the user
   * changes the working directory before their first message.
   */
  updateWorkingDirectory(sessionId: string, path: string): void {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      const validation = isValidWorkingDirectory(path)
      if (!validation.valid) {
        sessionLog.warn(`Session ${sessionId}: rejected working directory "${path}" — ${validation.reason}`)
        this.sendEvent({
          type: 'working_directory_error',
          sessionId,
          error: validation.reason!,
        }, managed.workspace.id)
        return
      }

      managed.workingDirectory = path

      // Invalidate filesystem caches that depend on working directory
      invalidateContextFileCache(path)
      invalidateSkillsCache()

      // Check if we can also update sdkCwd (safe if no SDK interaction yet)
      // Conditions: no messages sent AND no agent created yet (no SDK session)
      const shouldUpdateSdkCwd =
        managed.messages.length === 0 &&
        !managed.sdkSessionId &&
        !managed.agent

      if (shouldUpdateSdkCwd) {
        managed.sdkCwd = path
        sessionLog.info(`Session ${sessionId}: sdkCwd updated to ${path} (no prior interaction)`)
      }

      // Also update the agent's session config if agent exists
      if (managed.agent) {
        managed.agent.updateWorkingDirectory(path)
        // If agent exists but conditions still allow sdkCwd update (edge case),
        // update the agent's sdkCwd as well
        if (shouldUpdateSdkCwd) {
          managed.agent.updateSdkCwd(path)
        }
      }

      this.persistSession(managed)
      // Notify renderer of the working directory change
      this.sendEvent({ type: 'working_directory_changed', sessionId, workingDirectory: path }, managed.workspace.id)
    }
  }

  /**
   * Update the model for a session
   * Pass null to clear the session-specific model (will use global config)
   * @param connection - Optional LLM connection slug (only applied if not already locked)
   */
  async updateSessionModel(sessionId: string, workspaceId: string, model: string | null, connection?: string): Promise<void> {
    sessionLog.info(`[updateSessionModel] sessionId=${sessionId}, model=${model}, connection=${connection}`)
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.model = model ?? undefined
      // Also update connection if provided and not already locked
      if (connection && !managed.connectionLocked) {
        managed.llmConnection = connection
      }
      // Persist to disk (include connection if it was updated)
      const updates: { model?: string; llmConnection?: string } = { model: model ?? undefined }
      if (connection && !managed.connectionLocked) {
        updates.llmConnection = connection
      }
      await updateSessionMetadata(managed.workspace.rootPath, sessionId, updates)
      // Update agent model if it already exists (takes effect on next query)
      if (managed.agent) {
        // Fallback chain: session model > workspace default > connection default
        const wsConfig = loadWorkspaceConfig(managed.workspace.rootPath)
        const sessionConn = resolveSessionConnection(managed.llmConnection, wsConfig?.defaults?.defaultLlmConnection)
        const effectiveModel = model ?? wsConfig?.defaults?.model ?? sessionConn?.defaultModel!
        sessionLog.info(`[updateSessionModel] Calling agent.setModel(${effectiveModel}) [agent exists=${!!managed.agent}, connectionLocked=${managed.connectionLocked}]`)
        managed.agent.setModel(effectiveModel)
      } else {
        sessionLog.info(`[updateSessionModel] No agent yet, model will apply on next agent creation`)
      }
      // Notify renderer of the model change
      this.sendEvent({ type: 'session_model_changed', sessionId, model }, managed.workspace.id)
      sessionLog.info(`Session ${sessionId} model updated to: ${model ?? '(global config)'}`)
    }
  }

  /**
   * Update the content of a specific message in a session
   * Used by preview window to save edited content back to the original message
   */
  updateMessageContent(sessionId: string, messageId: string, content: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot update message: session ${sessionId} not found`)
      return
    }

    const message = managed.messages.find(m => m.id === messageId)
    if (!message) {
      sessionLog.warn(`Cannot update message: message ${messageId} not found in session ${sessionId}`)
      return
    }

    // Update the message content
    message.content = content
    // Persist the updated session
    this.persistSession(managed)
    sessionLog.info(`Updated message ${messageId} content in session ${sessionId}`)
  }

  /**
   * Add an annotation to a message and persist the session.
   */
  addMessageAnnotation(sessionId: string, messageId: string, annotation: NonNullable<Message['annotations']>[number]): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot add annotation: session ${sessionId} not found`)
      return
    }

    const message = managed.messages.find(m => m.id === messageId)
    if (!message) {
      sessionLog.warn(`Cannot add annotation: message ${messageId} not found in session ${sessionId}`)
      return
    }

    if (!annotation?.id || !annotation?.target?.selectors?.length) {
      sessionLog.warn(`Cannot add annotation: invalid annotation payload for message ${messageId}`)
      return
    }

    if (annotation.target.source.messageId !== messageId) {
      sessionLog.warn(`Cannot add annotation: target source.messageId mismatch (${annotation.target.source.messageId} !== ${messageId})`)
      return
    }

    const safeAnnotation: NonNullable<Message['annotations']>[number] = {
      ...annotation,
      schemaVersion: 1,
      target: {
        ...annotation.target,
        source: {
          ...annotation.target.source,
          sessionId,
          messageId,
        },
      },
    }

    const annotationBytes = Buffer.byteLength(JSON.stringify(safeAnnotation), 'utf8')
    if (annotationBytes > MAX_ANNOTATION_JSON_BYTES) {
      sessionLog.warn(`Cannot add annotation: payload too large (${annotationBytes} bytes > ${MAX_ANNOTATION_JSON_BYTES}) on message ${messageId}`)
      return
    }

    const existing = message.annotations ?? []
    if (existing.some(a => a.id === safeAnnotation.id)) {
      sessionLog.warn(`Cannot add annotation: duplicate annotation id ${safeAnnotation.id} on message ${messageId}`)
      return
    }

    if (existing.length >= MAX_ANNOTATIONS_PER_MESSAGE) {
      sessionLog.warn(`Cannot add annotation: per-message limit reached (${MAX_ANNOTATIONS_PER_MESSAGE}) on message ${messageId}`)
      return
    }

    message.annotations = [...existing, safeAnnotation]
    this.persistSession(managed)
    this.sendEvent({ type: 'message_annotations_updated', sessionId, messageId, annotations: message.annotations }, managed.workspace.id)
  }

  /**
   * Patch an existing annotation on a message.
   */
  updateMessageAnnotation(
    sessionId: string,
    messageId: string,
    annotationId: string,
    patch: Partial<NonNullable<Message['annotations']>[number]>
  ): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot update annotation: session ${sessionId} not found`)
      return
    }

    const message = managed.messages.find(m => m.id === messageId)
    if (!message) {
      sessionLog.warn(`Cannot update annotation: message ${messageId} not found in session ${sessionId}`)
      return
    }

    const existing = message.annotations ?? []
    const idx = existing.findIndex(a => a.id === annotationId)
    if (idx === -1) {
      sessionLog.warn(`Cannot update annotation: annotation ${annotationId} not found on message ${messageId}`)
      return
    }

    if (patch.target?.source?.messageId && patch.target.source.messageId !== messageId) {
      sessionLog.warn(`Cannot update annotation: target source.messageId mismatch in patch (${patch.target.source.messageId} !== ${messageId})`)
      return
    }

    if (patch.target?.selectors && patch.target.selectors.length === 0) {
      sessionLog.warn(`Cannot update annotation: empty selectors patch for annotation ${annotationId} on message ${messageId}`)
      return
    }

    const current = existing[idx]!
    const updated = {
      ...current,
      ...patch,
      id: current.id,
      schemaVersion: current.schemaVersion,
      target: patch.target
        ? {
            ...current.target,
            ...patch.target,
            source: {
              ...current.target.source,
              ...(patch.target.source ?? {}),
              sessionId,
              messageId,
            },
          }
        : {
            ...current.target,
            source: {
              ...current.target.source,
              sessionId,
              messageId,
            },
          },
      updatedAt: Date.now(),
    }

    const updatedBytes = Buffer.byteLength(JSON.stringify(updated), 'utf8')
    if (updatedBytes > MAX_ANNOTATION_JSON_BYTES) {
      sessionLog.warn(`Cannot update annotation: payload too large (${updatedBytes} bytes > ${MAX_ANNOTATION_JSON_BYTES}) for annotation ${annotationId} on message ${messageId}`)
      return
    }

    const next = [...existing]
    next[idx] = updated
    message.annotations = next
    this.persistSession(managed)
    this.sendEvent({ type: 'message_annotations_updated', sessionId, messageId, annotations: message.annotations }, managed.workspace.id)
  }

  /**
   * Remove an annotation from a message and persist the session.
   */
  removeMessageAnnotation(sessionId: string, messageId: string, annotationId: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot remove annotation: session ${sessionId} not found`)
      return
    }

    const message = managed.messages.find(m => m.id === messageId)
    if (!message) {
      sessionLog.warn(`Cannot remove annotation: message ${messageId} not found in session ${sessionId}`)
      return
    }

    const existing = message.annotations ?? []
    if (!existing.some(a => a.id === annotationId)) {
      sessionLog.warn(`Cannot remove annotation: annotation ${annotationId} not found on message ${messageId}`)
      return
    }

    message.annotations = existing.filter(a => a.id !== annotationId)
    this.persistSession(managed)
    this.sendEvent({ type: 'message_annotations_updated', sessionId, messageId, annotations: message.annotations }, managed.workspace.id)
  }

  async deleteSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot delete session: ${sessionId} not found`)
      return
    }

    // Get workspace slug before deleting
    const workspaceRootPath = managed.workspace.rootPath

    // If processing is in progress, force-abort via Query.close() and wait for cleanup
    if (managed.isProcessing && managed.agent) {
      managed.agent.forceAbort(AbortReason.UserStop)
      // Brief wait for the query to finish tearing down before we delete session files.
      // Prevents file corruption from overlapping writes during rapid delete operations.
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    // Revoke share if session was shared (prevent orphaned viewer copies)
    if (managed.sharedId) {
      try {
        const { VIEWER_URL } = await import('@craft-agent/shared/branding')
        const response = await fetch(
          `${VIEWER_URL}/s/api/${managed.sharedId}`,
          { method: 'DELETE', signal: AbortSignal.timeout(5000) }
        )
        if (!response.ok) {
          sessionLog.warn(`Failed to revoke share for ${sessionId}: HTTP ${response.status}`)
        } else {
          sessionLog.info(`Revoked share for deleted session ${sessionId}`)
        }
      } catch (error) {
        sessionLog.warn(`Failed to revoke share for ${sessionId}:`, error)
      }
    }

    // Clean up delta flush timers to prevent orphaned timers
    const timer = this.deltaFlushTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.deltaFlushTimers.delete(sessionId)
    }
    this.pendingDeltas.delete(sessionId)
    this.clearAdminRememberApprovalsForSession(sessionId)
    this.clearPendingPermissionRequestsForSession(sessionId)

    // Cancel any pending persistence write (session is being deleted, no need to save)
    sessionPersistenceQueue.cancel(sessionId)

    // Clean up session-scoped tool callbacks to prevent memory accumulation
    unregisterSessionScopedToolCallbacks(sessionId)

    // Destroy browser instances bound to this session
    const sessionBpm = this.getBrowserPaneManagerForSession(sessionId)
    if (sessionBpm) {
      sessionBpm.destroyForSession(sessionId)
    }
    // Drop the per-session remote bridge + host-client pin on destroy.
    this.remoteBpms.delete(sessionId)
    this.browserHostByCanvas.delete(sessionId)

    // Dispose agent to clean up ConfigWatchers, event listeners, MCP connections
    if (managed.agent) {
      managed.agent.dispose()
    }

    // Stop pool server (HTTP MCP server for external SDK subprocesses)
    if (managed.poolServer) {
      managed.poolServer.stop().catch(err => {
        sessionLog.warn(`Failed to stop pool server for ${sessionId}: ${err instanceof Error ? err.message : err}`)
      })
    }

    // Cancel any pending source-activation auto-retry timer (craft-agents-oss#804).
    if (managed.autoRetryTimer) {
      clearTimeout(managed.autoRetryTimer)
      managed.autoRetryTimer = undefined
    }
    managed.autoRetryPending = undefined

    this.sessions.delete(sessionId)

    // Clean up session metadata in AutomationSystem (prevents memory leak)
    const automationSystem = this.automationSystems.get(workspaceRootPath)
    if (automationSystem) {
      automationSystem.removeSessionMetadata(sessionId)
    }

    // Delete from disk too
    deleteStoredSession(workspaceRootPath, sessionId)

    // Notify all windows for this workspace that the session was deleted
    this.sendEvent({ type: 'session_deleted', sessionId }, managed.workspace.id)
    this.emitUnreadSummaryChanged()

    // Clean up attachments directory (handled by deleteStoredSession for workspace-scoped storage)
    sessionLog.info(`Deleted session ${sessionId}`)
  }

  /**
   * Send a message to a session. For an idle session this returns only after the whole turn;
   * callers that must not wait for the turn use {@link admitMessage}.
   *
   * Sends to one session are admitted one at a time: each runs from entry until its message is
   * queued, steered, or its turn has claimed the session (`isProcessing` + a new
   * `processingGeneration`). Agent setup and the turn itself run after admission. Without it, two
   * sends to an idle session both passed the busy check (reached after awaits) and both started a
   * turn, the later one superseding the earlier. When the turn before queued messages ends, their
   * replay is due at once (reserveQueueReplay): a message sent before the replay starts its turn is
   * queued behind them, not run ahead of them.
   */
  async sendMessage(
    sessionId: string,
    message: string,
    attachments?: FileAttachment[],
    storedAttachments?: StoredAttachment[],
    options?: SendMessageOptions,
    existingMessageId?: string,
    _isAuthRetry?: boolean,
    /**
     * Internal hook fired once the user message is persisted to disk and admitted: queued or
     * steered into the running turn, or, for an idle session, after its turn has claimed the
     * session and before agent setup and model streaming. The RPC handler uses this to send a
     * synchronous "accepted" ack to the client so a crash mid-stream doesn't lose the user
     * message (#616). Errors before the ack still reject the outer promise as before.
     */
    onAck?: (messageId: string, outcome: MessageAdmission) => void,
    /**
     * Optional transport context. The `sessions.sendMessage` RPC handler passes
     * `{ callerClientId: ctx.clientId }` so the SM can pin the desktop client
     * that should host this session's browser tools. Pass undefined when calling
     * directly (tests, intra-server flows) to leave the existing pin in place.
     */
    rpcContext?: { callerClientId?: string },
  ): Promise<void> {
    await this.sendInSlot(this.reserveAdmission(sessionId), endAdmission =>
      this.sendAdmittedMessage(endAdmission, sessionId, message, attachments, storedAttachments, options, existingMessageId, _isAuthRetry, onAck, rpcContext))
  }

  /**
   * Hand a message to a session without waiting for its turn (see ISessionManager.admitMessage).
   * A failure in a turn it started, its setup included, ends that turn inside sendMessage. Anything
   * still thrown after admission is reported here, and the turn ended if the session still runs it.
   */
  admitMessage(
    sessionId: string,
    message: string,
    attachments?: FileAttachment[],
    storedAttachments?: StoredAttachment[],
    options?: SendMessageOptions,
  ): Promise<AdmittedMessage> {
    return new Promise<AdmittedMessage>((resolve, reject) => {
      let admitted: { outcome: MessageAdmission; generation: number } | undefined
      const onAck = (messageId: string, outcome: MessageAdmission) => {
        if (admitted) return
        admitted = { outcome, generation: this.sessions.get(sessionId)?.processingGeneration ?? -1 }
        resolve({ messageId, outcome })
      }
      this.sendMessage(sessionId, message, attachments, storedAttachments, options, undefined, undefined, onAck)
        .then(() => {
          // e.g. a duplicate source-activation retry, dropped before it created a message
          if (!admitted) reject(new Error(`Message to session ${sessionId} was not admitted`))
        })
        .catch(err => {
          if (!admitted) {
            reject(err)
            return
          }
          const errorMessage = err instanceof Error ? err.message : String(err)
          sessionLog.error(`Admitted message failed for session ${sessionId}: ${errorMessage}`)
          const managed = this.sessions.get(sessionId)
          if (!managed) return
          this.sendEvent({ type: 'error', sessionId, error: errorMessage }, managed.workspace.id)
          if (admitted.outcome === 'started' && managed.isProcessing && managed.processingGeneration === admitted.generation) {
            this.onProcessingStopped(sessionId, 'error')
          }
        })
    })
  }

  /** Takes the session's next admission slot now, synchronously: a send reserved later waits for it. */
  private reserveAdmission(sessionId: string): AdmissionSlot {
    const ready = this.admissionTails.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const released = new Promise<void>(resolve => { release = resolve })
    // Settles only after the earlier slots too, so releasing a slot early can't let a later send
    // in ahead of them.
    const tail: Promise<void> = Promise.all([ready, released]).then(() => {
      if (this.admissionTails.get(sessionId) === tail) this.admissionTails.delete(sessionId)
    })
    this.admissionTails.set(sessionId, tail)
    return { ready, release }
  }

  /**
   * Marks a replay of the queue as due, synchronously: from now on a send to the idle session is
   * queued behind the queued messages (see sendAdmittedMessage) until the returned release runs,
   * when the replay has claimed the session or found nothing to replay. Release is idempotent.
   */
  private reserveQueueReplay(managed: ManagedSession): () => void {
    managed.pendingQueueReplays = (managed.pendingQueueReplays ?? 0) + 1
    let released = false
    return () => {
      if (released) return
      released = true
      managed.pendingQueueReplays = Math.max(0, (managed.pendingQueueReplays ?? 1) - 1)
    }
  }

  /** Runs a send in its slot once the slot is ready; the slot is released when the send ends, if not before. */
  private async sendInSlot(slot: AdmissionSlot, send: (endAdmission: () => void) => Promise<void>): Promise<void> {
    try {
      await slot.ready
      await send(slot.release)
    } finally {
      slot.release()
    }
  }

  /**
   * Sets up a turn's agent: fresh tokens for the enabled sources, every source for context, and the
   * enabled sources' servers. Waits for a handoff summary the first turn carries.
   */
  private async setUpTurnAgent(managed: ManagedSession, sendSpan: ReturnType<typeof perf.span>): Promise<AgentInstance> {
    const sessionId = managed.id
    const workspaceRootPath = managed.workspace.rootPath
    const enabledSlugs = managed.enabledSourceSlugs ?? []
    const hasSources = enabledSlugs.length > 0

    // Load enabled sources up-front so we can refresh tokens BEFORE getOrCreateAgent
    // runs its internal cold-session build. Otherwise that build sees stale tokens
    // and emits AUTH_REQUIRED, causing a brief "needs_auth" UI flicker before the
    // post-build refresh restores state (#710).
    const sources: LoadedSource[] = hasSources
      ? getSourcesBySlugs(workspaceRootPath, enabledSlugs)
      : []

    if (hasSources && managed.tokenRefreshManager) {
      const refreshResult = await refreshExpiredCredentials(sources, managed.tokenRefreshManager)
      if (refreshResult.failedSources.length > 0) {
        sessionLog.warn('[OAuth] Some sources failed token refresh:', refreshResult.failedSources.map(f => f.slug))
      }
      if (refreshResult.refreshedCount > 0) {
        sendSpan.mark('oauth.refreshed')
      }
    }

    // Get or create the agent (lazy loading). Its internal cold-session build at
    // ~L2956 now sees fresh tokens (or correctly-needs_auth failed sources, since
    // ensureFreshToken mirrors the disk write to source.config in-memory).
    const agent = await this.getOrCreateAgent(managed)
    sendSpan.mark('agent.ready')

    // Always set all sources for context (even if none are enabled), including built-ins
    const allSources = loadAllSources(workspaceRootPath)
    agent.setAllSources(allSources)
    sendSpan.mark('sources.loaded')

    // Apply source servers if any are enabled
    if (hasSources) {
      const sessionPath = getSessionStoragePath(workspaceRootPath, sessionId)
      // Single fresh build — tokens already refreshed above.
      const { mcpServers, apiServers, errors } = await buildServersFromSources(sources, sessionPath, managed.tokenRefreshManager, agent.getSummarizeCallback())
      if (errors.length > 0) {
        sessionLog.warn(`Source build errors:`, errors)
      }

      const mcpCount = Object.keys(mcpServers).length
      const apiCount = Object.keys(apiServers).length
      if (mcpCount > 0 || apiCount > 0 || enabledSlugs.length > 0) {
        const usableSources = sources.filter(isSourceUsable)
        const intendedSlugs = usableSources.map(s => s.config.slug)
        await agent.setSourceServers(mcpServers, apiServers, intendedSlugs)
        sessionLog.info(`Applied ${mcpCount} MCP + ${apiCount} API sources to session ${sessionId} (${allSources.length} total)`)
      }
      sendSpan.mark('servers.applied')
    }

    // Continued from another session: the summary this first turn carries may still be generating
    // (the agent above was set up meanwhile)
    if (managed.pendingHandoffSummary) await this.waitForHandoffSummary(managed)
    return agent
  }

  /** `sendMessage` once admitted; calls `endAdmission` as soon as the message is admitted. */
  private async sendAdmittedMessage(
    endAdmission: () => void,
    sessionId: string,
    message: string,
    attachments?: FileAttachment[],
    storedAttachments?: StoredAttachment[],
    options?: SendMessageOptions,
    existingMessageId?: string,
    _isAuthRetry?: boolean,
    onAck?: (messageId: string, outcome: MessageAdmission) => void,
    rpcContext?: { callerClientId?: string },
  ): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      throw new Error(`Session ${sessionId} not found`)
    }
    this.setLastMessageClientId(sessionId, rpcContext?.callerClientId)

    // Source-activation auto-retry dedup (craft-agents-oss#804). When the server
    // has just scheduled or committed a "[<slug> activated]" retry, drop a matching
    // duplicate that arrives from a legacy renderer still running the client-side
    // auto_retry. The first matching caller wins (server timer or legacy RPC,
    // whichever arrives first), subsequent matching calls within the deadline drop.
    // The server's own retry may carry steered corrections, so a legacy renderer's plain copy no
    // longer equals it: it claims the slot directly (that copy is then dropped as a duplicate).
    const activationResend = managed.pendingActivationResend !== undefined && managed.pendingActivationResend === message
    if (activationResend) {
      managed.pendingActivationResend = undefined
      if (managed.autoRetryPending) managed.autoRetryPending.committed = true
    }
    if (!activationResend && claimAutoRetryPending(managed, message) === 'drop') {
      sessionLog.info(`sendMessage: dropped duplicate source-activation retry for ${sessionId}`)
      return
    }
    if (!activationResend && !_isAuthRetry) managed.turnFromUser = !options?.hidden

    // Clear any pending plan execution state when a new user message is sent.
    // The explicit /compact turn immediately after "Accept & Compact" is the
    // one exception: that command is what transitions the pending record from
    // awaiting → ready. Any other message remains a safety valve that cancels it.
    const isCompactCommand = /^\/compact(\s|$)/i.test(message.trim())
    if (!isCompactCommand) {
      delete managed.pendingPlanExecution
      await clearStoredPendingPlanExecution(managed.workspace.rootPath, sessionId)
    }

    // Ensure messages are loaded before we try to add new ones
    await this.ensureMessagesLoaded(managed)

    // If currently processing, behavior depends on the connection's
    // `midStreamBehavior` (resolved via {@link resolveMidStreamBehavior},
    // defaults to provider-appropriate value):
    //
    // - 'steer': try to deliver into the in-flight turn. Pi steers natively;
    //   Claude emulates via PreToolUse hook. While the agent isn't streaming
    //   the turn (its setup or end) the message is queued as in 'queue' (see
    //   shouldAttemptMidStreamSteer). If `redirect()` returns false anyway, the
    //   backend has already called forceAbort(Redirect) and we queue for replay.
    // - 'queue': hold the message untouched; the current turn keeps running
    //   to natural completion; replay as a new turn afterwards. NO call to
    //   `agent.redirect()`, NO forceAbort, NO interruption.
    //
    // Between turns, queued messages whose replay is due hold the session for them
    // (reserveQueueReplay): a message sent before the replay starts its turn is queued behind them,
    // with no turn to steer into. Not the replay itself, nor an auth retry of the running request.
    const behindQueuedMessages = !managed.isProcessing && !existingMessageId && !_isAuthRetry
      && (managed.pendingQueueReplays ?? 0) > 0
    if (managed.isProcessing || behindQueuedMessages) {
      if (existingMessageId) {
        // A replay checks for an idle session in its admission slot (processNextQueuedMessage), and
        // only a send holding the slot claims the session.
        throw new Error(`Replay of ${existingMessageId} found session ${sessionId} busy`)
      }
      const connection = resolveSessionConnection(managed.llmConnection, undefined)
      // Fallback to 'steer' when no connection is resolvable — preserves
      // today's exact behavior (call redirect, take whatever it returns).
      const configured = connection ? resolveMidStreamBehavior(connection) : 'steer'
      // Mid-turn messages (decision model, toggle `midTurnMessages`): a text message is recorded as
      // queued right away, like any queued message, and the model decides in the background whether
      // it corrects the running work and should be steered in (steerQueuedIfDecided). Recording
      // first keeps send order and leaves the queue the single source of truth.
      const decideDelivery = canSteerTextPayload(attachments, storedAttachments, options) && this.decisionFeatureActive('midTurnMessages')
      const behavior = decideDelivery ? 'queue' : configured

      // Create user message for UI
      const userMessage: Message = {
        id: generateMessageId(),
        role: 'user',
        content: message,
        timestamp: this.monotonic(),
        attachments: storedAttachments,
        badges: options?.badges,
        // Hidden system-generated messages reach the model but never render as a
        // transcript bubble (e.g. background-task-completion nudge).
        ...(options?.hidden ? { hidden: true } : {}),
      }
      managed.messages.push(userMessage)

      const agent = managed.agent
      // Redirect is text-only. Any semantic options/attachments use the normal
      // host queue, without aborting the current turn or dropping the payload.
      const textOnly = canSteerTextPayload(attachments, storedAttachments, options)
      // A manual compaction owns the turn: nothing consumes steers, so queue for
      // replay after `complete` instead of steering (OSS #1058). Not an interruption.
      const compactionInFlight = agent?.isCompactionInFlight?.() === true
      const attemptedSteer = !behindQueuedMessages && shouldAttemptMidStreamSteer(behavior, textOnly, agent)
      const steered = attemptedSteer && agent
        ? agent.redirect(message, { messageId: userMessage.id })
        : false
      const payload: ManagedSession['messageQueue'][number] = { message, attachments, storedAttachments, options, messageId: userMessage.id, optimisticMessageId: options?.optimisticMessageId }
      if (steered && agent?.takePendingSteers) {
        (managed.acceptedSteers ??= new Map()).set(userMessage.id, payload)
      }
      if (steered) (managed.turnSteers ??= []).push(message)
      sessionLog.info('mid-stream send', { sessionId, behavior, steered, textOnly, compactionInFlight, behindQueuedMessages, queueLengthBefore: managed.messageQueue.length })

      const delivery = resolveMidStreamDeliveryOutcome(attemptedSteer ? 'steer' : 'queue', steered)
      userMessage.isQueued = delivery.shouldQueue

      // Emit to UI — 'accepted' iff a steer succeeded; 'queued' otherwise
      // (covers both queue-direct and queue-after-abort paths).
      this.sendEvent({
        type: 'user_message',
        sessionId,
        message: userMessage,
        status: delivery.shouldQueue ? 'queued' : 'accepted',
        optimisticMessageId: options?.optimisticMessageId
      }, managed.workspace.id)

      if (delivery.shouldQueue) {
        // Push for FIFO replay on next onProcessingStopped tick. Same shape
        // for both queue-direct (current turn still running) and
        // queue-after-abort (backend already aborted) — the replay path in
        // processNextQueuedMessage is identical.
        managed.messageQueue.push(payload)
        if (this.decisionFeatureActive('midTurnMessages')) payload.continuationCheck = this.markQueuedContinuation(managed, payload)
        if (decideDelivery) void this.steerQueuedIfDecided(managed, payload, userMessage, configured)
        // Only claim interruption when a steer attempt actually aborted the
        // in-flight turn. In 'queue' mode the current turn runs to natural
        // completion, so the replayed turn must NOT inject the "previous response
        // was interrupted" reminder (it would falsely tell the model its own
        // complete answer was cut off → confusion).
        if (delivery.wasInterrupted) managed.wasInterrupted = true
      }

      this.persistSession(managed)
      // Force a synchronous flush so the user message is genuinely on disk
      // before we tell the renderer "accepted" — `persistSession` only
      // enqueues with a 500ms debounce. (#616 reliability fix.)
      await this.flushSession(managed.id)
      endAdmission()
      onAck?.(userMessage.id, delivery.shouldQueue ? 'queued' : 'steered')
      return
    }

    // Add user message with stored attachments for persistence
    // Skip if existingMessageId is provided (message was already created when queued)
    let userMessage: Message
    if (existingMessageId) {
      // Find existing message (already added when queued)
      userMessage = managed.messages.find(m => m.id === existingMessageId)!
      if (!userMessage) {
        throw new Error(`Existing message ${existingMessageId} not found`)
      }
    } else {
      // Create new message
      userMessage = {
        id: generateMessageId(),
        role: 'user',
        content: message,
        timestamp: this.monotonic(),
        attachments: storedAttachments, // Include for persistence (has thumbnailBase64)
        badges: options?.badges,  // Include content badges (sources, skills with embedded icons)
        // Hidden system-generated messages reach the model but never render as a
        // transcript bubble (e.g. background-task-completion nudge).
        ...(options?.hidden ? { hidden: true } : {}),
      }
      managed.messages.push(userMessage)

      // Update lastMessageRole for badge display. Skip for hidden messages so the
      // session-list preview isn't briefly driven by an invisible system nudge.
      if (!options?.hidden) {
        managed.lastMessageRole = 'user'
      }

      // Persist + flush before announcing — the user message must be
      // genuinely on disk before we tell the renderer "accepted", and
      // `persistSession` is debounced (500ms). #616. The ack itself waits for the claim below.
      this.persistSession(managed)
      await this.flushSession(managed.id)

      // Emit user_message event so UI can confirm the optimistic message
      this.sendEvent({
        type: 'user_message',
        sessionId,
        message: userMessage,
        status: 'accepted',
        optimisticMessageId: options?.optimisticMessageId
      }, managed.workspace.id)

      // If this is the first user message and no title exists, set one immediately
      // AI generation will enhance it later, but we always have a title from the start
      // Automation sessions (triggeredBy set) already have a title and skip AI generation entirely
      const isFirstUserMessage = managed.messages.filter(m => m.role === 'user').length === 1
      // Smart titles: the first message was small talk; title this one if the name is still automatic.
      const titlesDeferredMessage = !isFirstUserMessage && !options?.hidden && managed.titleDeferred && managed.name === managed.autoTitle
      if ((isFirstUserMessage && !managed.name && !managed.triggeredBy) || titlesDeferredMessage) {
        managed.titleDeferred = false
        // Replace bracket mentions with their display labels (e.g. [skill:ws:commit] -> "Commit")
        // so titles show human-readable names instead of raw IDs
        let titleSource = message
        if (options?.badges) {
          for (const badge of options.badges) {
            if (badge.rawText && badge.label) {
              titleSource = titleSource.replace(badge.rawText, badge.label)
            }
          }
        }
        // Sanitize: strip any remaining bracket mentions, XML blocks, tags
        const sanitized = sanitizeForTitle(titleSource)
        const initialTitle = sanitized.slice(0, 50) + (sanitized.length > 50 ? '…' : '')
        managed.name = initialTitle
        managed.autoTitle = initialTitle
        this.persistSession(managed)
        // Flush immediately so disk is authoritative before notifying renderer
        await this.flushSession(managed.id)
        this.sendEvent({
          type: 'title_generated',
          sessionId,
          title: initialTitle,
        }, managed.workspace.id)

        // Generate AI title asynchronously using agent's SDK
        // (waits briefly for agent creation if needed)
        void this.generateTitleUnlessSmallTalk(managed, message)
      }
    }

    // Evaluate auto-label rules against the user message (common path for both
    // fresh and queued messages). Regex rules run synchronously here; semantic
    // rules (decision model) run fire-and-forget so they never delay the turn,
    // and merge their matches when they arrive.
    // Hidden messages (auto-retries, system nudges) are not user-authored: they label nothing.
    if (!options?.hidden) {
      try {
        const labelTree = listLabels(managed.workspace.rootPath)
        this.applyAutoLabelMatches(managed, evaluateAutoLabels(message, labelTree, managed.labels ?? []), labelTree)
        void this.applySemanticAutoLabels(managed, message, labelTree)
      } catch (e) {
        sessionLog.warn(`Auto-label evaluation failed for session ${sessionId}:`, e)
      }
    }

    managed.lastMessageAt = Date.now()
    this.setProcessing(managed, true)
    managed.streamingText = ''
    managed.streamingTurnId = undefined
    managed.processingGeneration++
    managed.turnStartFinalMessageId = this.getLastFinalAssistantMessageId(managed.messages)
    // A new turn: an auto-retry of this one already carries the earlier turn's steers.
    managed.turnSteers = []

    // Reset auth retry flag for this new message (allows one retry per message)
    // IMPORTANT: Skip reset if this is an auth retry call - the flag is already true
    // and resetting it would allow infinite retry loops
    // Note: authRetryInProgress is NOT reset here - it's managed by the retry logic
    if (!_isAuthRetry) {
      managed.authRetryAttempted = false
    }

    // Store message/attachments for potential retry after auth refresh
    // (SDK subprocess caches token at startup, so if it expires mid-session,
    // we need to recreate the agent and retry the message)
    managed.lastSentMessage = message
    managed.lastSentAttachments = attachments
    managed.lastSentStoredAttachments = storedAttachments
    managed.lastSentOptions = options
    const replayedIds = existingMessageId ? managed.replayMergedIds?.get(existingMessageId) : undefined
    if (existingMessageId) managed.replayMergedIds?.delete(existingMessageId)
    managed.lastSentMessageIds = replayedIds ?? [userMessage.id]

    // Capture the generation to detect if a new request supersedes this one.
    // This prevents the finally block from clobbering state when a follow-up message arrives.
    const myGeneration = managed.processingGeneration
    // A Stop from now on (not a stale stopRequested flag) keeps this turn from starting.
    const turnStopEpoch = managed.stopEpoch ?? 0

    // The turn has claimed the session: a later send now sees it busy and is queued or steered.
    // Acking only here means a caller resolved by the ack never finds the session idle.
    endAdmission()
    onAck?.(userMessage.id, 'started')

    // Pre-enable sources required by invoked skills (Issue #249)
    // This eliminates the two-turn penalty where the agent discovers missing sources at runtime.
    // Uses targeted loadSkillBySlug() instead of loadAllSkills() to avoid O(N) filesystem scans.
    if (options?.skillSlugs?.length) {
      try {
        const workspaceRoot = managed.workspace.rootPath

        const requiredSources = new Set<string>()
        for (const slug of options.skillSlugs) {
          const skill = loadSkillBySlug(workspaceRoot, slug, managed.workingDirectory)
          if (skill?.metadata.requiredSources) {
            for (const src of skill.metadata.requiredSources) {
              requiredSources.add(src)
            }
          }
        }

        if (requiredSources.size > 0) {
          const currentSlugs = new Set(managed.enabledSourceSlugs || [])
          const toEnable: string[] = []
          const skipped: string[] = []
          const candidateSlugs = Array.from(requiredSources)
          const loadedSources = getSourcesBySlugs(workspaceRoot, candidateSlugs)
          const usableSources = new Set(
            loadedSources
              .filter(isSourceUsable)
              .map(source => source.config.slug)
          )

          for (const srcSlug of candidateSlugs) {
            if (currentSlugs.has(srcSlug)) continue
            if (usableSources.has(srcSlug)) {
              toEnable.push(srcSlug)
            } else {
              skipped.push(srcSlug)
            }
          }

          if (skipped.length > 0) {
            sessionLog.warn(`Skill requires sources that are not usable (missing or unauthenticated): ${skipped.join(', ')}`)
          }

          if (toEnable.length > 0) {
            managed.enabledSourceSlugs = [...(managed.enabledSourceSlugs || []), ...toEnable]
            sessionLog.info(`Pre-enabled sources for skill invocation: ${toEnable.join(', ')}`)
            this.persistSession(managed)
            this.sendEvent({
              type: 'sources_changed',
              sessionId,
              enabledSourceSlugs: managed.enabledSourceSlugs,
            }, managed.workspace.id)
          }
        }
      } catch (e) {
        sessionLog.warn(`Failed to pre-enable skill sources for session ${sessionId}:`, e)
      }
    }

    // Decision-model checks for this turn run while the agent is set up below.
    const preTurnDecisions = this.startPreTurnDecisions(managed, message, options, { activationResend, authRetry: _isAuthRetry, attachments })

    // Start perf span for entire sendMessage flow
    const sendSpan = perf.span('session.sendMessage', { sessionId })

    const workspaceRootPath = managed.workspace.rootPath
    // The agent whose chat() this turn iterates, from the call on (beginTurnLoop/endTurnLoop)
    let turnLoopAgent: AgentInstance | undefined

    try {
      // A failure here (a backend that can't start, a source build) ends the turn like any turn
      // error below: otherwise the session stayed processing and its queued messages never ran.
      const agent = await this.setUpTurnAgent(managed, sendSpan)

      sessionLog.info('Starting chat for session:', sessionId)
      sessionLog.info('Workspace:', JSON.stringify(managed.workspace, null, 2))
      sessionLog.info('Message:', message)
      sessionLog.info('Agent model:', agent.getModel())
      sessionLog.info('process.cwd():', process.cwd())

      // Process the message through the agent
      sessionLog.info('Calling agent.chat()...')
      if (attachments?.length) {
        sessionLog.info('Attachments:', attachments.length)
      }

      // Skills mentioned via @mentions are resolved by the UI layer (extractBadges
      // in mentions.ts), which injects fully-qualified names in the rawText.
      // No transformation needed here.

      // Ensure main process reads tool metadata from the correct session directory.
      // This must be set before each chat() call since multiple sessions share the process.
      const chatSessionDir = getSessionStoragePath(workspaceRootPath, sessionId)
      toolMetadataStore.setSessionDir(chatSessionDir)

      // Transient guidance for this turn (interruption notice, decision-model suggestion) travels
      // as `turnContext`: the model sees it after the message, in <system-reminder> tags, but it
      // is not part of the stored message nor of the resend after a source activation.
      const turnContext: string[] = []
      // A /compact turn takes no turn context, so the notice waits for the next real turn.
      if (managed.wasInterrupted && !isCompactCommand) {
        turnContext.push('<system-reminder>The previous assistant response was interrupted by the user and may be incomplete. Do not repeat or continue the interrupted response unless asked. Focus on the new message above.</system-reminder>')
        managed.wasInterrupted = false
      }

      const messageBackendContext = resolveBackendContext({
        sessionConnectionSlug: managed.llmConnection,
        workspaceDefaultConnectionSlug: loadWorkspaceConfig(workspaceRootPath)?.defaults?.defaultLlmConnection,
        managedModel: managed.model,
      })
      const modelInputAttachments = filterAttachmentsForModelInput(
        attachments,
        messageBackendContext.connection,
        messageBackendContext.resolvedModel,
      )
      if (modelInputAttachments.omittedImages.length > 0) {
        const omittedNames = modelInputAttachments.omittedImages.map(a => a.name).join(', ')
        sessionLog.info(`Omitting ${modelInputAttachments.omittedImages.length} image attachment(s) from model input for ${messageBackendContext.resolvedModel}: ${omittedNames}`)
        this.sendEvent({
          type: 'info',
          sessionId,
          message: `Image attachment${modelInputAttachments.omittedImages.length === 1 ? '' : 's'} not sent because image input is disabled for ${messageBackendContext.resolvedModel}.`,
          level: 'warning',
        }, managed.workspace.id)
      }

      const { thinkingOverride, suggestionHint } = preTurnDecisions ? await preTurnDecisions : { thinkingOverride: null, suggestionHint: null }
      // Stopped, superseded or deleted while the agent was set up or the pre-turn checks ran: do not
      // start the turn.
      const stoppedMeanwhile = (managed.stopEpoch ?? 0) !== turnStopEpoch
      const superseded = managed.processingGeneration !== myGeneration
      const deleted = this.sessions.get(sessionId) !== managed
      if (stoppedMeanwhile || superseded || deleted) {
        sessionLog.info(`Turn for session ${sessionId} not started: ${deleted ? 'deleted' : superseded ? 'superseded' : 'stopped'} before it began`)
        sendSpan.mark('chat.not_started')
        if (deleted) return  // the finally block below cleans up
        sendSpan.end()
        if (!superseded) this.onProcessingStopped(sessionId, 'interrupted')
        return
      }
      if (suggestionHint) turnContext.push(suggestionHint)
      // A /compact turn takes no context: text around it would become compaction instructions (a
      // task's spec then goes with the next turn).
      const sessionContext = isCompactCommand ? null : this.takeTaskSessionContext(managed, _isAuthRetry)
      const chatOptions: ChatOptions = {
        ...(thinkingOverride ? { thinkingOverride } : {}),
        ...(sessionContext ? { sessionContext } : {}),
        ...(turnContext.length > 0 && !isCompactCommand ? { turnContext: turnContext.join('\n\n') } : {}),
      }

      sendSpan.mark('chat.starting')
      turnLoopAgent = agent
      this.beginTurnLoop(agent)
      const chatIterator = agent.chat(message, modelInputAttachments.attachments, Object.keys(chatOptions).length > 0 ? chatOptions : undefined)
      sessionLog.info('Got chat iterator, starting iteration...')

      for await (const event of chatIterator) {
        // Handoff may start a new turn before the old SDK iterator settles.
        // Pending steers were transferred synchronously at the handoff boundary;
        // trailing old events must not complete or mutate the replacement turn.
        if (managed.processingGeneration !== myGeneration) {
          sendSpan.mark('chat.superseded')
          sendSpan.end()
          return
        }
        // Log events (skip noisy text_delta)
        if (event.type !== 'text_delta') {
          if (event.type === 'tool_start') {
            sessionLog.info(`tool_start: ${event.toolName} (${event.toolUseId})`)
          } else if (event.type === 'tool_result') {
            sessionLog.info(`tool_result: ${event.toolUseId} isError=${event.isError}`)
          } else {
            sessionLog.info('Got event:', event.type)
          }
        }

        // Process the event first
        await this.processEvent(managed, event)

        // Fallback: Capture SDK session ID if the onSdkSessionIdUpdate callback didn't fire.
        // Primary capture happens in getOrCreateAgent() via onSdkSessionIdUpdate callback,
        // which immediately flushes to disk. This fallback handles edge cases where the
        // callback might not fire (e.g., SDK version mismatch, callback not supported).
        if (!managed.sdkSessionId) {
          const sdkId = agent.getSessionId()
          if (sdkId) {
            managed.sdkSessionId = sdkId
            sessionLog.info(`Captured SDK session ID via fallback: ${sdkId}`)
            // Also flush here since we're in fallback mode
            this.persistSession(managed)
            sessionPersistenceQueue.flush(managed.id)
          }
        }

        // Handle complete event - SDK always sends this (even after interrupt)
        // This is the central place where processing ends
        if (event.type === 'complete') {
          // Skip normal completion handling if auth retry is in progress
          // The retry will handle its own completion
          if (managed.authRetryInProgress) {
            sessionLog.info('Chat completed but auth retry is in progress, skipping normal completion handling')
            sendSpan.mark('chat.complete.auth_retry_pending')
            sendSpan.end()
            return  // Exit function - retry will handle completion
          }

          // Auth/plan handoff paths already stopped processing and emitted a complete
          // event to the renderer. Ignore the backend's trailing complete to avoid
          // double cleanup and duplicate UI completion events.
          if (!managed.isProcessing) {
            sessionLog.info('Chat completed after explicit handoff/stop; skipping normal completion handling')
            sendSpan.mark('chat.complete.already_stopped')
            sendSpan.end()
            return
          }

          sessionLog.info('Chat completed via complete event')

          // Check if we got an assistant response in this turn
          // If not, the SDK may have hit context limits or other issues
          const lastAssistantMsg = [...managed.messages].reverse().find(m =>
            m.role === 'assistant' && !m.isIntermediate
          )
          const lastUserMsg = [...managed.messages].reverse().find(m => m.role === 'user')

          // If the last user message is newer than any assistant response, we got no reply
          // This can happen due to context overflow or API issues
          if (lastUserMsg && (!lastAssistantMsg || lastUserMsg.timestamp > lastAssistantMsg.timestamp)) {
            sessionLog.warn(`Session ${sessionId} completed without assistant response - possible context overflow or API issue`)

            // Check if there's a captured API error that explains the silent failure.
            // Pass explicit session path to avoid reading from the wrong session
            // (_sessionDir singleton can be clobbered by concurrent sessions).
            const sessionErrorPath = getSessionStoragePath(managed.workspace.rootPath, managed.id)
            const apiError = getLastApiError(sessionErrorPath)

            if (apiError && apiError.status === 400) {
              const isImageError = apiError.message?.includes('image exceeds')

              const errorMessage: Message = {
                id: generateMessageId(),
                role: 'error',
                content: isImageError
                  ? `Image Too Large: ${apiError.message}`
                  : `Request Error: ${apiError.message}`,
                timestamp: this.monotonic(),
                errorCode: isImageError ? 'image_too_large' : 'invalid_request',
                errorTitle: isImageError ? 'Image Too Large' : 'Invalid Request',
                errorDetails: isImageError
                  ? ['An image in the conversation exceeds the 5 MB API limit.',
                     'This session cannot recover — the image is embedded in the history.',
                     'Please start a new session to continue.']
                  : [apiError.message],
                errorCanRetry: false,
              }
              managed.messages.push(errorMessage)
              this.sendEvent({
                type: 'typed_error',
                sessionId,
                error: {
                  code: isImageError ? 'image_too_large' as const : 'invalid_request' as const,
                  title: errorMessage.errorTitle!,
                  message: apiError.message,
                  actions: [],
                  canRetry: false,
                  details: errorMessage.errorDetails,
                },
              }, managed.workspace.id)
            }
          }

          sendSpan.mark('chat.complete')
          sendSpan.end()
          // The backend also ends a turn the user stopped with `complete`. Reporting that as a
          // completion marked a stopped task step done with no output (found 2026-10-11).
          const stoppedDuringTurn = (managed.stopEpoch ?? 0) !== turnStopEpoch
          this.onProcessingStopped(sessionId, stoppedDuringTurn ? 'interrupted' : 'complete')
          return  // Exit function, skip finally block (onProcessingStopped handles cleanup)
        }

        // NOTE: We no longer break early on !isProcessing or stopRequested.
        // After soft interrupt (forceAbort), the backend sets turnComplete=true which causes
        // the generator to yield remaining queued events and then complete naturally.
        // This ensures we don't lose in-flight messages.
      }

      if (managed.processingGeneration !== myGeneration) {
        sendSpan.mark('chat.superseded')
        sendSpan.end()
        return
      }
      // Loop exited - either via complete event (normal) or generator ended after soft interrupt
      if (!managed.isProcessing) {
        sessionLog.info('Chat loop exited after explicit handoff/stop')
        sendSpan.mark('chat.exit.already_stopped')
        sendSpan.end()
      } else if (managed.stopRequested) {
        sessionLog.info('Chat loop completed after stop request - events drained successfully')
        this.onProcessingStopped(sessionId, 'interrupted')
      } else {
        sessionLog.info('Chat loop exited unexpectedly')
      }
    } catch (error) {
      if (managed.processingGeneration !== myGeneration) {
        sendSpan.mark('chat.superseded')
        sendSpan.end()
        return
      }
      // Check if this is an abort error (expected when interrupted)
      const isAbortError = error instanceof Error && (
        error.name === 'AbortError' ||
        error.message === 'Request was aborted.' ||
        error.message.includes('aborted')
      )

      if (isAbortError) {
        // Extract abort reason if available (safety net for unexpected abort propagation)
        const reason = (error as DOMException).cause as AbortReason | undefined

        sessionLog.info(`Chat aborted (reason: ${reason || 'unknown'})`)
        sendSpan.mark('chat.aborted')
        sendSpan.setMetadata('abort_reason', reason || 'unknown')
        sendSpan.end()

        // UI handoff paths (plan submission, auth request) handle their own cleanup
        // by setting isProcessing = false directly. All other abort reasons route
        // through onProcessingStopped for queue draining.
        if (reason === AbortReason.UserStop || reason === AbortReason.Redirect || reason === undefined) {
          this.onProcessingStopped(sessionId, 'interrupted')
        }
      } else {
        sessionLog.error('Error in chat:', error)
        sessionLog.error('Error message:', error instanceof Error ? error.message : String(error))
        sessionLog.error('Error stack:', error instanceof Error ? error.stack : 'No stack')

        // Report chat/SDK errors via runtime hooks (Electron can forward to Sentry)
        sessionRuntimeHooks.captureException(error, { errorSource: 'chat', sessionId })

        sendSpan.mark('chat.error')
        sendSpan.setMetadata('error', error instanceof Error ? error.message : String(error))
        sendSpan.end()
        this.sendEvent({
          type: 'error',
          sessionId,
          error: error instanceof Error ? error.message : 'Unknown error'
        }, managed.workspace.id)
        // Handle error via centralized handler
        this.onProcessingStopped(sessionId, 'error')
      }
    } finally {
      // Only handle cleanup for unexpected exits (loop break without complete event)
      // Normal completion returns early after calling onProcessingStopped
      // Errors are handled in catch block
      if (managed.isProcessing && managed.processingGeneration === myGeneration) {
        sessionLog.info('Finally block cleanup - unexpected exit')
        sendSpan.mark('chat.unexpected_exit')
        sendSpan.end()
        this.onProcessingStopped(sessionId, 'interrupted')
      }
      if (turnLoopAgent) this.endTurnLoop(turnLoopAgent)
    }
  }

  async cancelProcessing(sessionId: string, silent = false): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed?.isProcessing) {
      return // Not processing, nothing to cancel
    }

    sessionLog.info('Cancelling processing for session:', sessionId, silent ? '(silent)' : '')

    // A hard Stop visibly cancels undelivered accepted steers just like queued
    // sends. Transfer first so the existing input-restoration path includes them.
    this.recoverPendingSteers(managed)

    // Collect queued message text for input restoration before clearing
    const queuedTexts = managed.messageQueue.map(q => q.message)

    // Collect queued message IDs so we can remove them from the messages array
    // (they were added when sendMessage was called during processing)
    const queuedMessageIds = new Set(
      managed.messageQueue.map(q => q.messageId).filter((id): id is string => !!id)
    )

    // Clear queue - user explicitly stopped, don't process queued messages
    managed.messageQueue = []

    // Remove queued user messages from the persisted messages array
    if (queuedMessageIds.size > 0) {
      managed.messages = managed.messages.filter(m => !queuedMessageIds.has(m.id))
    }

    // Signal intent to stop - let the event loop drain remaining events before clearing isProcessing
    // This prevents losing in-flight messages after soft interrupt
    managed.stopRequested = true
    // Prompts of the stopped turn can no longer be answered, and a turn still being prepared must
    // not start (see the risk-badge path and sendMessage).
    managed.stopEpoch = (managed.stopEpoch ?? 0) + 1

    // Track interruption so the next user message gets a context note
    // telling the LLM the previous response was cut short
    managed.wasInterrupted = true

    // Stop the turn, keeping background agents alive where the backend can (Claude keep-alive);
    // otherwise hard-abort.
    if (managed.agent && !managed.agent.stopTurn?.()) {
      managed.agent.forceAbort(AbortReason.UserStop)
    }

    // Only show "Response interrupted" message when user explicitly clicked Stop
    // Silent mode is used when redirecting (sending new message while processing)
    if (!silent) {
      const interruptedMessage: Message = {
        id: generateMessageId(),
        role: 'info',
        content: 'Response interrupted',
        timestamp: this.monotonic(),
      }
      managed.messages.push(interruptedMessage)
      this.sendEvent({
        type: 'interrupted',
        sessionId,
        message: interruptedMessage,
        // Include queued texts so the UI can restore them to the input field
        ...(queuedTexts.length > 0 ? { queuedMessages: queuedTexts } : {}),
      }, managed.workspace.id)
    } else {
      // Still send interrupted event but without the message (for UI state update)
      this.sendEvent({
        type: 'interrupted',
        sessionId,
        // Include queued texts so the UI can restore them to the input field
        ...(queuedTexts.length > 0 ? { queuedMessages: queuedTexts } : {}),
      }, managed.workspace.id)
    }

    // Safety timeout: if event loop doesn't complete within 5 seconds, force cleanup
    // This handles cases where the generator gets stuck
    setTimeout(() => {
      if (managed.stopRequested && managed.isProcessing) {
        sessionLog.warn('Generator did not complete after stop request, forcing cleanup')
        this.onProcessingStopped(sessionId, 'timeout')
      }
    }, 5000)

    // NOTE: We don't clear isProcessing or send complete event here anymore.
    // The event loop will drain remaining events and call onProcessingStopped when done.
  }

  /**
   * Attempt auth retry: refresh token, destroy agent, resend last message.
   * Shared by both typed_error and plain error auth-retry paths.
   * Returns true if retry was initiated, false if conditions not met.
   */
  private attemptAuthRetry(
    sessionId: string,
    managed: ManagedSession,
    workspaceId: string,
    failureErrorCode?: string,
  ): boolean {
    if (managed.authRetryAttempted || !managed.lastSentMessage) return false

    sessionLog.info(`Auth error detected, attempting token refresh and retry for session ${sessionId}`)
    managed.authRetryAttempted = true
    managed.authRetryInProgress = true

    // Emit lightweight info so the user sees progress instead of a scary red error
    this.sendEvent({
      type: 'info',
      sessionId,
      message: 'Token expired, refreshing session…',
      timestamp: this.monotonic(),
    }, workspaceId)

    setImmediate(async () => {
      try {
        // 1. Reset summarization client so it picks up fresh credentials
        sessionLog.info(`[auth-retry] Resetting summarization client for session ${sessionId}`)
        resetSummarizationClient()

        // 2. Dispose the agent: the retry's new agent refreshes auth in postInit(). Dropping only the
        //    reference leaked its CLI, MCP pool and pool server (getOrCreateAgent builds a new pool).
        //    Not while the failed turn's loop still drains it (see agentTurnLoops); if that loop
        //    hangs, the agent is only dropped, as before, because a late destroy() would clear
        //    session-keyed state (tool callbacks, permission mode) that the new agent owns by then.
        const failedAgent = managed.agent
        if (failedAgent && await this.whenTurnLoopsEnd(failedAgent, AUTH_RETRY_TURN_DRAIN_MS)) {
          if (managed.agent === failedAgent) {
            sessionLog.info(`[auth-retry] Disposing agent for session ${sessionId}`)
            await this.disposeManagedAgentRuntime(managed, 'auth retry')
          }
        } else if (failedAgent) {
          sessionLog.warn(`[auth-retry] The failed turn of session ${sessionId} did not end; dropping its agent without disposing it`)
          this.recoverPendingSteers(managed)
          managed.agent = null
        }

        // 3. Retry the message
        const retryMessage = managed.lastSentMessage
        const retryAttachments = managed.lastSentAttachments
        const retryStoredAttachments = managed.lastSentStoredAttachments
        const retryOptions = managed.lastSentOptions

        if (retryMessage) {
          sessionLog.info(`[auth-retry] Retrying message for session ${sessionId}`)
          this.setProcessing(managed, false)

          // Remove the user message(s) that were added for this failed attempt
          // so we don't get duplicate messages when retrying (a merged replay has several)
          const failedIds = new Set(managed.lastSentMessageIds ?? [])
          if (failedIds.size > 0 && managed.messages.some(m => failedIds.has(m.id))) {
            managed.messages = managed.messages.filter(m => !failedIds.has(m.id))
          } else {
            const lastUserMsgIndex = managed.messages.findLastIndex(m => m.role === 'user')
            if (lastUserMsgIndex !== -1) {
              managed.messages.splice(lastUserMsgIndex, 1)
            }
          }

          managed.authRetryInProgress = false

          await this.sendMessage(
            sessionId,
            retryMessage,
            retryAttachments,
            retryStoredAttachments,
            retryOptions,
            undefined,  // existingMessageId
            true        // _isAuthRetry - prevents infinite retry loop
          )
          sessionLog.info(`[auth-retry] Retry completed for session ${sessionId}`)
        } else {
          managed.authRetryInProgress = false
        }
      } catch (retryError) {
        managed.authRetryInProgress = false
        sessionLog.error(`[auth-retry] Failed to retry after auth refresh for session ${sessionId}:`, retryError)
        sessionRuntimeHooks.captureException(retryError, { errorSource: 'auth-retry', sessionId })
        const failedMessage: Message = {
          id: generateMessageId(),
          role: 'error',
          content: 'Authentication failed. Please check your credentials.',
          timestamp: this.monotonic(),
          errorCode: failureErrorCode,
        }
        managed.messages.push(failedMessage)
        this.sendEvent({
          type: 'error',
          sessionId,
          error: 'Authentication failed. Please check your credentials.',
          timestamp: failedMessage.timestamp,
        }, workspaceId)
        this.onProcessingStopped(sessionId, 'error')
      }
    })

    return true
  }

  /**
   * Listeners for the in-process session-completion seam (see SessionCompletionEvent).
   * Used by the Tasks Conductor; empty until something subscribes, so zero overhead otherwise.
   */
  private sessionCompletionListeners = new Set<(evt: SessionCompletionEvent) => void>()
  private readonly sessionActivityListeners = new Map<string, Set<() => void>>()

  /**
   * Subscribe to in-process session completion (Tasks Conductor seam).
   * Returns an unsubscribe function. Not a renderer event; not agent-facing.
   */
  onSessionComplete(listener: (evt: SessionCompletionEvent) => void): () => void {
    this.sessionCompletionListeners.add(listener)
    return () => {
      this.sessionCompletionListeners.delete(listener)
    }
  }

  /**
   * Subscribe to a session's activity: called for every event its agent emits (text, thinking,
   * tool calls, status). Lets a caller time out only a turn that has stalled, not one that is
   * slow but working. In-process only. Returns an unsubscribe function.
   */
  onSessionActivity(sessionId: string, listener: () => void): () => void {
    let listeners = this.sessionActivityListeners.get(sessionId)
    if (!listeners) {
      listeners = new Set()
      this.sessionActivityListeners.set(sessionId, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.sessionActivityListeners.get(sessionId)
      current?.delete(listener)
      if (current?.size === 0) this.sessionActivityListeners.delete(sessionId)
    }
  }

  private notifySessionActivity(sessionId: string): void {
    const listeners = this.sessionActivityListeners.get(sessionId)
    if (!listeners) return
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (err) {
        sessionLog.error(`onSessionActivity listener threw for session ${sessionId}:`, err)
      }
    }
  }

  private emitSessionComplete(evt: SessionCompletionEvent): void {
    if (this.sessionCompletionListeners.size === 0) return
    // Iterate a snapshot: a listener that re-subscribes synchronously while handling this event
    // (the Conductor re-attaches its one-shot verdict listener before re-asking the orchestrator)
    // must see the NEXT completion, not be re-entered by this one. Live-Set iteration visits
    // entries added mid-loop, which re-asked the same reply up to MAX_UNPARSED_REASKS+1 times and
    // failed runs before the orchestrator could answer.
    for (const listener of [...this.sessionCompletionListeners]) {
      try {
        listener(evt)
      } catch (err) {
        sessionLog.error(`onSessionComplete listener threw for session ${evt.sessionId}:`, err)
      }
    }
  }

  /** Reconcile an accepted steer with its original bubble and full host payload. */
  private recoverUndeliveredSteer(managed: ManagedSession, steer: { message: string; messageId?: string }): void {
    const payload = steer.messageId ? managed.acceptedSteers?.get(steer.messageId) : { message: steer.message }
    // Identity-bearing events are idempotent, including trailing events after Stop.
    if (!payload) return
    if (steer.messageId) managed.acceptedSteers?.delete(steer.messageId)
    const existing = payload.messageId ? managed.messages.find(m => m.id === payload.messageId) : undefined
    if (existing) {
      existing.isQueued = true
      this.sendEvent({ type: 'user_message', sessionId: managed.id, message: existing,
        status: 'queued', optimisticMessageId: payload.optimisticMessageId }, managed.workspace.id)
    }
    // Recover into original arrival order, including attachment sends that were
    // already queued while this text steer was pending inside the backend.
    const index = existing ? managed.messages.indexOf(existing) : -1
    const before = index < 0 ? -1 : managed.messageQueue.findIndex(item => {
      const queuedIndex = managed.messages.findIndex(m => m.id === item.messageId)
      return queuedIndex > index
    })
    if (before < 0) managed.messageQueue.push(payload)
    else managed.messageQueue.splice(before, 0, payload)
    this.persistSession(managed)
  }

  /** Synchronous ownership transfer before a backend is paused or disposed. */
  private recoverPendingSteers(managed: ManagedSession): void {
    for (const steer of managed.agent?.takePendingSteers?.() ?? []) {
      this.recoverUndeliveredSteer(managed, steer)
    }
    managed.acceptedSteers?.clear()
  }

  /**
   * Central handler for when processing stops (any reason).
   * Single source of truth for cleanup and queue processing.
   *
   * @param sessionId - The session that stopped processing
   * @param reason - Why processing stopped ('complete' | 'interrupted' | 'error')
   */
  private async onProcessingStopped(
    sessionId: string,
    reason: 'complete' | 'interrupted' | 'error' | 'timeout'
  ): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) return

    sessionLog.info(`Processing stopped for session ${sessionId}: ${reason}`)

    // Backend recovery events precede complete; discard payloads already delivered.
    managed.acceptedSteers?.clear()

    // 1. Cleanup state
    // Queued messages replay before anything sent from here on: their replay is due before the
    // session reads as idle, so a message sent while the steps below run is queued behind them.
    // The replay starts in step 5.
    let releaseReplay = managed.messageQueue.length > 0 ? this.reserveQueueReplay(managed) : undefined
    try {
      this.setProcessing(managed, false)
      managed.stopRequested = false  // Reset for next turn
      // The request is over unless a source activation is about to re-send it.
      if (!managed.autoRetryTimer && managed.pendingActivationResend === undefined) {
        this.finishSuggestionTrace(managed)
        finishLargeResultExcerpts(managed.id)
      }

      // 1b. Orphan backstop: with the default per-turn subprocess model, any
      // background sub-agent still marked `running` dies when this turn's
      // subprocess is torn down. Flip those registry entries to `orphaned` so a
      // later "status?" query never reports a dead task as running. Suppressed
      // when WS2 keep-alive keeps the query alive across turns.
      this.markOrphanedBackgroundTasks(sessionId)

      const turnStartFinalMessageId = managed.turnStartFinalMessageId
      managed.turnStartFinalMessageId = undefined

      // Clear agent control overlay between turns. The session keeps browser
      // ownership (boundSessionId) — only the visual overlay is removed.
      // Full unbind happens below when the queue is empty (session truly done).
      const turnBpm = this.getBrowserPaneManagerForSession(sessionId)
      if (turnBpm) {
        // Same guard as the queue-empty teardown below: a remote BPM throw on a
        // headless server must not abort processing-stop handling.
        try {
          await turnBpm.clearVisualsForSession(sessionId)
        } catch (err) {
          sessionLog.warn(`Browser-pane visual clear failed for ${sessionId} (continuing):`, err)
        }
      }

      // 2. Handle unread state based on whether user is viewing this session
      //    This is the explicit state machine for NEW badge:
      //    - If user is viewing: mark as read (they saw it complete)
      //    - If user is NOT viewing: mark as unread (they have new content)
      //    IMPORTANT: only apply this when the turn produced a NEW final assistant message.
      const isViewing = this.isSessionBeingViewed(sessionId, managed.workspace.id)
      const currentFinalMessageId = this.getLastFinalAssistantMessageId(managed.messages)
      const didReceiveNewFinalMessage = !!currentFinalMessageId && currentFinalMessageId !== turnStartFinalMessageId

      if (reason === 'complete' && didReceiveNewFinalMessage) {
        if (isViewing) {
          // User is watching - mark as read immediately
          await this.markSessionRead(sessionId)
        } else {
          // User is not watching - mark as unread for NEW badge
          if (!managed.hasUnread) {
            managed.hasUnread = true
            await updateSessionMetadata(managed.workspace.rootPath, sessionId, { hasUnread: true })
            this.emitUnreadSummaryChanged()
          }
        }
      }

      // 3. Auto-complete mini agent sessions to avoid session list clutter
      //    Mini agents are spawned from EditPopovers for quick config edits
      //    and should automatically move to 'done' when finished
      if (reason === 'complete' && managed.systemPromptPreset === 'mini' && managed.sessionStatus !== 'done') {
        sessionLog.info(`Auto-completing mini agent session ${sessionId}`)
        await this.setSessionStatus(sessionId, 'done')
      }

      // 4. Apply deferred external metadata updates captured while processing.
      if (managed.pendingExternalMetadata) {
        const pendingHeader = managed.pendingExternalMetadata
        managed.pendingExternalMetadata = undefined
        sessionLog.info(`Applying deferred external metadata for session ${sessionId} after processing stop`)
        this.applyExternalSessionMetadata(managed, pendingHeader)
      }

      // 5. Check queue and process or complete
      if (managed.messageQueue.length > 0) {
        // Has queued messages - process next
        this.processNextQueuedMessage(sessionId, releaseReplay)
        releaseReplay = undefined
      } else if (managed.isProcessing) {
        // A turn started while the steps above ran (a message sent when none was queued, or this
        // turn's end reported twice): the session isn't done, and that turn's own end completes it.
        sessionLog.info(`Session ${sessionId} is running another turn; not reporting completion`)
      } else {
        // Session is truly done — release browser ownership.
        // The window stays alive (hidden) and becomes reusable by future sessions.
        // On the next turn, getOrCreateForSession() will re-bind it.
        const doneBpm = this.getBrowserPaneManagerForSession(sessionId)
        if (doneBpm) {
          // Teardown must never block completion. On a headless/WebUI server the BPM is
          // remote and these calls throw (BROWSER_NO_CAPABLE_CLIENT) when no desktop
          // browser client is connected — which previously aborted onProcessingStopped
          // before emitSessionComplete, hanging the Tasks Conductor completion seam.
          try {
            await doneBpm.clearVisualsForSession(sessionId)
            doneBpm.unbindAllForSession(sessionId)
          } catch (err) {
            sessionLog.warn(`Browser-pane teardown failed for ${sessionId} (continuing to completion):`, err)
          }
        }

        // No queue - emit complete to UI (include tokenUsage and hasUnread for state updates)
        this.sendEvent({
          type: 'complete',
          sessionId,
          tokenUsage: managed.tokenUsage,
          hasUnread: managed.hasUnread,  // Propagate unread state to renderer
          // WS2: when keep-alive keeps the persistent query open across turns, the
          // turn ending does NOT kill background sub-agents. Tell the renderer so its
          // chip orphan-backstop does not falsely flip live tasks to `orphaned`; a
          // real `task_completed` will arrive when the agent actually finishes.
          backgroundTasksAlive: this.keepBackgroundTasksAlive,
        }, managed.workspace.id)

        // Tasks Conductor seam: signal true completion (queue empty) with the stop
        // reason + this turn's final assistant message, so the Conductor can advance
        // the corresponding node. In-process only; never sent to the renderer/agents.
        const turnFinalMessageId = didReceiveNewFinalMessage ? currentFinalMessageId : undefined
        this.emitSessionComplete({
          sessionId,
          workspaceId: managed.workspace.id,
          reason,
          finalMessageId: turnFinalMessageId,
          finalText: turnFinalMessageId
            ? managed.messages.find(m => m.id === turnFinalMessageId)?.content
            : undefined,
          backgroundWorkRunning: this.countRunningBackgroundWork(managed),
          fromUser: managed.turnFromUser !== false,
          tokenUsage: managed.tokenUsage,
        })

        // Hidden/mini sessions have no status worth changing; task sessions are the Conductor's.
        if (reason === 'complete' && didReceiveNewFinalMessage && currentFinalMessageId
            && !managed.hidden && managed.systemPromptPreset !== 'mini' && !managed.taskRunId && !managed.taskSlug) {
          void this.applyTurnOutcome(managed, currentFinalMessageId)
          if (!managed.triggeredBy) void this.refreshTitleIfDrifted(managed)
        }
      }

      // 6. Always persist
      this.persistSession(managed)
    } finally {
      // Not handed to a replay: the queue emptied meanwhile, or a step above threw.
      releaseReplay?.()
    }
  }

  /**
   * Replay the queue's next message, with the continuations merged into it, as a new turn.
   * Called when the turn before it ends (onProcessingStopped) or queued messages are recovered from
   * disk, with the replay reserved there (reserveQueueReplay). Nothing leaves the queue until the
   * replay holds the session's admission slot and finds the session idle: when another turn holds
   * the session instead, that turn's end replays the queue, which still has every entry.
   */
  private processNextQueuedMessage(sessionId: string, reservedReplay?: () => void): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      reservedReplay?.()
      return
    }
    const releaseReplay = reservedReplay ?? this.reserveQueueReplay(managed)
    let next: ManagedSession['messageQueue'][number] | undefined
    let claimed = false

    // Process message (use setImmediate to allow current stack to clear)
    setImmediate(() => {
      this.sendInSlot(this.reserveAdmission(sessionId), async endAdmission => {
        if (this.sessions.get(sessionId) !== managed || managed.isProcessing || managed.messageQueue.length === 0) {
          sessionLog.info('replay not started', { sessionId, busy: managed.isProcessing, queueLength: managed.messageQueue.length })
          releaseReplay()
          return
        }
        next = this.takeQueuedTurn(managed)
        await this.sendAdmittedMessage(
          () => {
            claimed = true
            releaseReplay()
            endAdmission()
          },
          sessionId,
          next.message,
          next.attachments,
          next.storedAttachments,
          next.options,
          next.messageId,
        )
      }).catch(err => {
        sessionLog.error('replay failed', {
          sessionId,
          messageId: next?.messageId,
          error: err instanceof Error ? err.message : String(err),
        })
        // Report queued message failures via runtime hooks
        sessionRuntimeHooks.captureException(err, { errorSource: 'chat-queue', sessionId })
        // Surface a typed error so the UI can show a clear, actionable banner
        // instead of a generic "Unknown error" (#616).
        this.sendEvent({
          type: 'typed_error',
          sessionId,
          error: {
            code: 'queued_message_replay_failed',
            title: 'Queued message could not be sent',
            message: 'A message you sent while the agent was running could not be re-sent automatically. Tap retry to send it now.',
            actions: [{ key: 'r', label: 'Retry', action: 'retry' }],
            canRetry: true,
            originalError: err instanceof Error ? err.message : String(err),
          },
        }, managed.workspace.id)
        // Ends the replay's own turn, or finishes what the turn before it left (the next queued
        // message, or the session's completion); never another turn that holds the session.
        if (claimed || !managed.isProcessing) this.onProcessingStopped(sessionId, 'error')
      }).finally(releaseReplay)
    })
  }

  /**
   * Takes the queue's next message off the queue, with the continuations judged to belong to it
   * (`mergeWith`), and shows it as processing. Only for a replay that holds the admission slot of an
   * idle session (see processNextQueuedMessage), so the turn it starts is the session's next one.
   */
  private takeQueuedTurn(managed: ManagedSession): ManagedSession['messageQueue'][number] {
    const sessionId = managed.id
    const first = managed.messageQueue.shift()!
    // Mid-turn messages: entries judged to continue this one are replayed with it as one turn.
    const merged: typeof managed.messageQueue = []
    let last: object = first
    while (managed.messageQueue[0]?.mergeWith === last) {
      last = managed.messageQueue.shift()!
      merged.push(last as typeof first)
    }
    const next = merged.length > 0
      ? { ...first, message: [first, ...merged].map(entry => entry.message).join('\n\n') }
      : first
    if (merged.length > 0 && first.messageId) {
      const ids = [first, ...merged].map(entry => entry.messageId).filter((id): id is string => !!id)
      ;(managed.replayMergedIds ??= new Map()).set(first.messageId, ids)
    }
    sessionLog.info('replay queued', {
      sessionId,
      messageId: next.messageId,
      mergedMessageIds: merged.length > 0 ? merged.map(entry => entry.messageId) : undefined,
      queueLengthAfterShift: managed.messageQueue.length,
    })

    // Update UI: queued → processing (merged continuations are delivered in the same turn)
    for (const entry of [first, ...merged]) {
      if (!entry.messageId) continue
      const existingMessage = managed.messages.find(m => m.id === entry.messageId)
      if (existingMessage) {
        // Clear isQueued flag and persist - prevents re-queueing if crash during processing
        existingMessage.isQueued = false
        // Re-stamp so this replayed message sorts AFTER the previous turn's
        // finalized assistant reply. It was created mid-stream (an earlier
        // timestamp) while queued; groupMessagesByTurn sorts by timestamp, so
        // without this the prior turn's completed response would render BELOW it.
        existingMessage.timestamp = this.monotonic()
        this.persistSession(managed)

        this.sendEvent({
          type: 'user_message',
          sessionId,
          message: existingMessage,
          status: 'processing',
          optimisticMessageId: entry.optimisticMessageId
        }, managed.workspace.id)
      }
    }
    return next
  }

  /**
   * Stop one background task (shell, agent or workflow) through the session's live agent (SDK
   * `stop_task`). The stopped status arrives as a task_completed event, which resolves the chip.
   * Without a live query the task cannot still be running: it ended with the subprocess that ran it.
   * (This replaced a `pgrep -f <command>` + SIGTERM that also killed same-command processes of other
   * sessions and projects.)
   */
  async stopBackgroundTask(sessionId: string, taskId: string): Promise<StopBackgroundTaskResult> {
    const managed = this.sessions.get(sessionId)
    if (!managed) return { success: false, error: 'Session not found' }
    const entry = managed.backgroundTaskRegistry.get(taskId)
    // Nothing alive to stop: record it, so status queries agree with the chip
    const notRunning = (): StopBackgroundTaskResult => {
      if (entry?.status === 'running') {
        entry.status = 'stopped'
        entry.completedAt = Date.now()
      }
      return { success: false, error: 'not-running' }
    }
    if (entry && entry.status !== 'running') return { success: false, error: 'not-running' }
    const stop = managed.agent?.stopBackgroundTask
    if (!stop) return notRunning()
    if (entry) entry.stopRequestedAt = Date.now()
    try {
      const stopped = await stop.call(managed.agent, taskId)
      sessionLog.info(`[bg-lifecycle] stop requested`, { sessionId, taskId, delivered: stopped })
      return stopped ? { success: true } : notRunning()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // The CLI no longer knows the task (it finished, or died with an earlier subprocess), or the
      // query is gone: the task is not running — not a failure to report.
      if (/no task found|is not running|query closed|not running/i.test(message)) return notRunning()
      if (entry) entry.stopRequestedAt = undefined
      sessionLog.warn(`[bg-lifecycle] stop failed for task ${taskId}:`, error)
      return { success: false, error: 'failed' }
    }
  }

  /**
   * What a background task of the session has written so far, digested for the chip's card: a
   * shell's output tail, or an agent's latest message and recent steps. The file is the one the SDK
   * reported on completion, else the `<taskId>.output` named in the launching tool call's result
   * (see launchOutputFile). Null when there is nothing to read yet.
   */
  async getBackgroundTaskOutput(sessionId: string, taskId: string, kind?: 'agent' | 'shell' | 'workflow'): Promise<BackgroundTaskOutput | null> {
    const managed = this.sessions.get(sessionId)
    if (!managed) return null
    const path = this.backgroundTaskOutputFile(managed, taskId)
    if (!path) return null
    try {
      return await readBackgroundTaskOutput(path, kind)
    } catch (error) {
      sessionLog.debug(`[bg-lifecycle] no readable output for task ${taskId} (${path}):`, error)
      return null
    }
  }

  private backgroundTaskOutputFile(managed: ManagedSession, taskId: string): string | undefined {
    const reported = managed.backgroundTaskOutputs.get(taskId)?.outputFile
    if (reported) return reported
    const toolUseId = managed.backgroundTaskRegistry.get(taskId)?.toolUseId
    if (!toolUseId) return undefined
    const launch = managed.messages.find(message => message.toolUseId === toolUseId && message.toolResult)
    return launch?.toolResult ? launchOutputFile(launch.toolResult, taskId) : undefined
  }

  /**
   * Evict stale entries from both background-task maps to bound memory.
   * - backgroundTaskOutputs: completed outputs older than 1h (existing behavior).
   * - backgroundTaskRegistry: terminal/orphaned entries older than 1h. Running
   *   entries are never evicted here (they are resolved on completion or orphaned
   *   at turn end).
   */
  private evictStaleBackgroundTasks(managed: ManagedSession): void {
    const ONE_HOUR = 3_600_000
    const now = Date.now()
    for (const [tid, info] of managed.backgroundTaskOutputs) {
      if (now - info.completedAt > ONE_HOUR) {
        managed.backgroundTaskOutputs.delete(tid)
      }
    }
    for (const [tid, info] of managed.backgroundTaskRegistry) {
      if (info.status !== 'running' && info.completedAt && now - info.completedAt > ONE_HOUR) {
        managed.backgroundTaskRegistry.delete(tid)
      }
    }
  }

  /**
   * Mark still-running background tasks for a session as `orphaned`.
   *
   * Called when a turn finishes (onProcessingStopped). With the default per-turn
   * subprocess model, background sub-agents die when the query/subprocess is torn
   * down at turn end, but their terminal notifications may never arrive (or arrive
   * only on a later turn's subprocess). Marking them `orphaned` here keeps a
   * "status?" query truthful — it must never report a dead task as "running".
   *
   * No-op once WS2 keep-alive is enabled: with a persistent query the tasks
   * genuinely outlive the turn, so `keepBackgroundTasksAlive` short-circuits this.
   */
  private markOrphanedBackgroundTasks(sessionId: string): void {
    if (this.keepBackgroundTasksAlive) return
    const managed = this.sessions.get(sessionId)
    if (!managed) return
    const now = Date.now()
    let orphaned = 0
    for (const info of managed.backgroundTaskRegistry.values()) {
      if (info.status === 'running') {
        info.status = 'orphaned'
        info.completedAt = now
        orphaned++
      }
    }
    if (orphaned > 0) {
      sessionLog.info(`[bg-lifecycle] turn ended — orphaned ${orphaned} still-running background task(s)`, {
        sessionId,
      })
    }
  }

  /**
   * Background agents and Workflows the session's own agent launched that are still running.
   * Only keep-alive lets them outlive the turn (otherwise they were just marked orphaned), and
   * their completion wakes the idle session. Shells and other tasks are left out: a dev server or
   * a watcher may never end, and a task step must not wait for it.
   */
  private countRunningBackgroundWork(managed: ManagedSession): number {
    if (!this.keepBackgroundTasksAlive) return 0
    let running = 0
    for (const task of managed.backgroundTaskRegistry.values()) {
      if (task.status === 'running' && !task.untracked && (task.kind === 'agent' || task.kind === 'workflow')) running++
    }
    return running
  }

  /**
   * Enumerate background tasks for a session for a "status?" query.
   * Returns the main-process registry snapshot — the real source of truth across
   * subprocess boundaries (the SDK's in-subprocess task tools cannot see tasks
   * from a prior, torn-down subprocess).
   */
  listBackgroundTasks(sessionId: string): RunningBackgroundTask[] {
    const managed = this.sessions.get(sessionId)
    if (!managed) return []
    return Array.from(managed.backgroundTaskRegistry.values())
      .map((t) => ({ ...t }))
      .sort((a, b) => b.startTime - a.startTime)
  }

  /**
   * Respond to a pending permission request.
   * Returns true if the response was delivered; false if the request isn't pending (already
   * answered from another window, the WebUI or a chat binding) or the agent/session is gone.
   * Every client is told the request was answered (`permission_resolved`) so it drops the prompt.
   */
  respondToPermission(
    sessionId: string,
    requestId: string,
    allowed: boolean,
    alwaysAllow: boolean,
    options?: import('@craft-agent/shared/protocol').PermissionResponseOptions,
  ): boolean {
    const managed = this.sessions.get(sessionId)
    if (managed?.agent) {
      const requestMeta = this.pendingPermissionRequests.get(requestId)
      if (requestMeta?.sessionId !== sessionId) {
        sessionLog.info(`Permission response for ${requestId} ignored: not pending in session ${sessionId}`)
        return false
      }
      this.pendingPermissionRequests.delete(requestId)

      if (requestMeta.type === 'admin_approval') {
        const brokerResult = this.privilegedExecutionBroker.resolveApproval(requestId, allowed, {
          expectedCommandHash: requestMeta.commandHash,
        })
        if (!brokerResult.ok) {
          sessionLog.warn(`Admin approval rejected by broker for ${requestId}: ${brokerResult.reason}`)
          // Broker rejection should fail closed.
          managed.agent.respondToPermission(requestId, false, false)
          this.emitPermissionResolved(managed, requestId, false)
          return false
        }

        if (allowed && requestMeta.commandHash && options?.rememberForMinutes) {
          this.storeAdminRememberApproval(sessionId, requestMeta.commandHash, requestId, options.rememberForMinutes)
        }
      }

      sessionLog.info(`Permission response for ${requestId}: allowed=${allowed}, alwaysAllow=${alwaysAllow}`)
      managed.agent.respondToPermission(requestId, allowed, alwaysAllow)
      this.emitPermissionResolved(managed, requestId, allowed)
      return true
    } else {
      sessionLog.warn(`Cannot respond to permission - no agent for session ${sessionId}`)
      return false
    }
  }

  /**
   * Respond to a pending credential request
   * Returns true if the response was delivered, false if no pending request found
   *
   * Supports both:
   * - New unified auth flow (via handleCredentialInput)
   * - Legacy callback flow (via pendingCredentialResolvers)
   */
  async respondToCredential(sessionId: string, requestId: string, response: import('@craft-agent/shared/protocol').CredentialResponse): Promise<boolean> {
    // First, check if this is a new unified auth flow request
    const managed = this.sessions.get(sessionId)
    if (managed?.pendingAuthRequest && managed.pendingAuthRequest.requestId === requestId) {
      sessionLog.info(`Credential response (unified flow) for ${requestId}: cancelled=${response.cancelled}`)
      await this.handleCredentialInput(sessionId, requestId, response)
      return true
    }

    // Fall back to legacy callback flow
    const resolver = this.pendingCredentialResolvers.get(requestId)
    if (resolver) {
      sessionLog.info(`Credential response (legacy flow) for ${requestId}: cancelled=${response.cancelled}`)
      resolver(response)
      this.pendingCredentialResolvers.delete(requestId)
      return true
    } else {
      sessionLog.warn(`Cannot respond to credential - no pending request for ${requestId}`)
      return false
    }
  }

  /**
   * Set the permission mode for a session ('safe', 'ask', 'guarded', 'allow-all')
   */
  setSessionPermissionMode(sessionId: string, mode: PermissionMode): void {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      const previousManagedMode = managed.permissionMode ?? 'ask'
      const diagnosticsBefore = getPermissionModeDiagnostics(sessionId)
      const previousEffectiveMode = diagnosticsBefore.permissionMode

      // No-op only when BOTH managed state and mode-manager state already match.
      // If managed state matches but diagnostics drifted, heal authoritative mode state.
      if (previousManagedMode === mode && previousEffectiveMode === mode) {
        return
      }

      if (previousManagedMode === mode && previousEffectiveMode !== mode) {
        sessionLog.warn('Permission mode drift detected on same-mode update; reconciling authoritative mode state', {
          sessionId,
          managedMode: previousManagedMode,
          diagnosticsMode: previousEffectiveMode,
          targetMode: mode,
          modeVersion: diagnosticsBefore.modeVersion,
          changedBy: diagnosticsBefore.lastChangedBy,
        })
      }

      // Update in-memory managed mode first
      managed.permissionMode = mode

      // Reconcile mode-manager state for this specific session.
      if (previousEffectiveMode !== mode) {
        const changedBy = previousManagedMode === mode ? 'restore' : 'user'
        setPermissionMode(sessionId, mode, { changedBy })
      }

      const diagnostics = getPermissionModeDiagnostics(sessionId)
      managed.previousPermissionMode = diagnostics.previousPermissionMode
      sessionLog.info('Permission mode changed', {
        sessionId,
        permissionMode: mode,
        modeVersion: diagnostics.modeVersion,
        changedBy: diagnostics.lastChangedBy,
        changedAt: diagnostics.lastChangedAt,
      })

      // Forward to the agent instance so backends can propagate mode changes downstream.
      if (managed.agent) {
        managed.agent.setPermissionMode(mode)
      }

      this.sendEvent({
        type: 'permission_mode_changed',
        sessionId: managed.id,
        permissionMode: mode,
        modeVersion: diagnostics.modeVersion,
        changedBy: diagnostics.lastChangedBy,
        changedAt: diagnostics.lastChangedAt,
        previousPermissionMode: diagnostics.previousPermissionMode,
        transitionDisplay: diagnostics.transitionDisplay,
      }, managed.workspace.id)
      // Persist to disk
      this.persistSession(managed)
    }
  }

  /**
   * Get authoritative permission mode diagnostics for a session.
   * Used by renderer to reconcile optimistic/stale mode state.
   */
  getSessionPermissionModeState(sessionId: string): {
    permissionMode: PermissionMode
    previousPermissionMode?: PermissionMode
    transitionDisplay?: string
    modeVersion: number
    changedAt: string
    changedBy: 'user' | 'system' | 'restore' | 'automation' | 'unknown'
  } | null {
    const managed = this.sessions.get(sessionId)
    if (!managed) return null

    let diagnostics = getPermissionModeDiagnostics(sessionId)

    // Hydrate persisted transition context when mode-manager has been reset (e.g. app restart).
    if (managed.previousPermissionMode && !diagnostics.previousPermissionMode) {
      hydratePreviousPermissionMode(sessionId, managed.previousPermissionMode)
      diagnostics = getPermissionModeDiagnostics(sessionId)
    }

    // Heal restore races where mode-manager still has default state while
    // session metadata already has a persisted non-default mode.
    if (managed.permissionMode && diagnostics.permissionMode !== managed.permissionMode) {
      sessionLog.warn('Permission mode diagnostics mismatch, reconciling to managed session mode', {
        sessionId,
        managedMode: managed.permissionMode,
        diagnosticsMode: diagnostics.permissionMode,
        modeVersion: diagnostics.modeVersion,
        changedBy: diagnostics.lastChangedBy,
      })
      setPermissionMode(sessionId, managed.permissionMode, { changedBy: 'restore' })
      if (managed.previousPermissionMode) {
        hydratePreviousPermissionMode(sessionId, managed.previousPermissionMode)
      }
      diagnostics = getPermissionModeDiagnostics(sessionId)
    }

    managed.previousPermissionMode = diagnostics.previousPermissionMode

    return {
      permissionMode: diagnostics.permissionMode,
      previousPermissionMode: diagnostics.previousPermissionMode,
      transitionDisplay: diagnostics.transitionDisplay,
      modeVersion: diagnostics.modeVersion,
      changedAt: diagnostics.lastChangedAt,
      changedBy: diagnostics.lastChangedBy,
    }
  }

  /**
   * Set labels for a session (additive tags, many-per-session).
   * Labels are IDs referencing workspace labels/config.json.
   */
  async setSessionLabels(sessionId: string, labels: string[]): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.labels = this.canonicalLabels(managed.workspace.rootPath, labels) ?? []
      this.setMetadataWriteGuard(managed)

      this.sendEvent({
        type: 'labels_changed',
        sessionId: managed.id,
        labels: managed.labels,
      }, managed.workspace.id)
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Workaround: Bun's fs.watch({ recursive: true }) on Linux doesn't track
      // directories created after the watcher started.
      // https://github.com/oven-sh/bun/issues/15939
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  /**
   * Apply the reserved Task labeling to a session. Every task gets its own ITEM label —
   * a child of the root "Task" label named `TASK-<slug>-<N>` (plain boolean, no value) —
   * and the task's whole family carries that same item label, so one label filters one
   * task. Top-level sessions mint a fresh item label from their name; a session with
   * `parentSessionId` inherits the parent's item label — and a parent that lacks one (a
   * plain chat gaining its first subtask) is labeled in the same pass, so "becoming a
   * task" holds by construction. Idempotent: a session already carrying an item label
   * keeps it. Returns the resolved ITEM label id — slugs can collide-shift, so callers
   * MUST use it rather than deriving ids themselves.
   */
  async applyTaskLabel(
    sessionId: string,
    opts?: { parentSessionId?: string },
  ): Promise<{ labelId: string } | undefined> {
    const managed = this.sessions.get(sessionId)
    if (!managed) return undefined
    const rootPath = managed.workspace.rootPath

    const itemOf = (labels: string[] | undefined): string | undefined =>
      findTaskItemLabelId(labels, loadLabelConfig(rootPath).labels)
    const withItemEntry = (labels: string[] | undefined, itemId: string): string[] => [
      ...(labels ?? []).filter(entry => extractLabelId(entry) !== itemId),
      itemId,
    ]

    const existing = itemOf(managed.labels)
    if (existing) return { labelId: existing }

    let itemId: string
    const parent = opts?.parentSessionId ? this.sessions.get(opts.parentSessionId) : undefined
    if (parent) {
      const parentItem = itemOf(parent.labels)
      if (parentItem) {
        itemId = parentItem
      } else {
        itemId = ensureTaskItemLabel(rootPath, parent.name || 'task').itemId
        await this.setSessionLabels(parent.id, withItemEntry(parent.labels, itemId))
      }
    } else {
      itemId = ensureTaskItemLabel(rootPath, managed.name || 'task').itemId
    }

    await this.setSessionLabels(sessionId, withItemEntry(managed.labels, itemId))
    return { labelId: itemId }
  }

  /**
   * Move chats to a project (`null` = no project): `sessionId` plus `additionalSessionIds`, as
   * checked by the RPC handler (`projectMoveSelection`). The first of them this server knows picks
   * the workspace; unknown ids and chats of other workspaces are ignored. The chats nested under
   * them in the list (spawned, task steps, branches) follow, except one that keeps its own project
   * (`planProjectMove`, which also sets the `projectOverride` marker). Working directories and
   * transcripts stay as they are. Returns the chats that changed, with what they had before (Undo).
   */
  async setSessionProjectId(
    sessionId: string,
    projectId: string | null,
    additionalSessionIds: readonly string[] = [],
  ): Promise<ProjectMoveResult> {
    const selected = [sessionId, ...additionalSessionIds]
    const root = selected.map(id => this.sessions.get(id)).find(session => session !== undefined)
    if (!root) return { moved: [] }
    const { workspace } = root
    if (projectId !== null) {
      const { loadProjectById } = await import('@craft-agent/shared/projects')
      if (!loadProjectById(workspace.rootPath, projectId)) {
        throw new Error(`Project ${projectId} not found in workspace ${workspace.id}`)
      }
    }

    const nodes: ProjectMoveNode[] = []
    for (const session of this.sessions.values()) {
      if (session.workspace.id !== workspace.id) continue
      nodes.push({
        id: session.id,
        // The relation the session list nests by (renderer utils/session-tree.ts listParentId)
        listParentId: session.parentSessionId
          ?? (session.branchFromSessionPath ? basename(session.branchFromSessionPath) : undefined),
        projectId: session.projectId,
        projectOverride: session.projectOverride,
      })
    }
    const changes = planProjectMove(nodes, selected, projectId ?? undefined)
    return { moved: await this.applyProjectChanges(workspace, changes) }
  }

  /**
   * Put chats back as a project move found them (Undo of `setSessionProjectId`): exactly the
   * given chats get the given project and marker, nothing nested follows. Chats of another
   * workspace than `sessionId`'s are ignored; a project deleted since leaves its chats without
   * one, as deleting it does.
   */
  async restoreSessionProjects(sessionId: string, states: readonly SessionProjectState[]): Promise<ProjectMoveResult> {
    const root = this.sessions.get(sessionId) ?? states.map(state => this.sessions.get(state.id)).find(session => session !== undefined)
    if (!root) return { moved: [] }
    const { workspace } = root
    const { loadProjectById } = await import('@craft-agent/shared/projects')
    const existing = new Map<string, boolean>()
    const projectExists = (id: string) => {
      if (!existing.has(id)) existing.set(id, !!loadProjectById(workspace.rootPath, id))
      return existing.get(id)!
    }

    const changes = new Map<string, ProjectChange>()
    for (const state of states) {
      const managed = this.sessions.get(state.id)
      if (!managed || managed.workspace.id !== workspace.id) continue
      const deleted = state.projectId !== null && !projectExists(state.projectId)
      const projectId = deleted ? undefined : state.projectId ?? undefined
      const projectOverride = !deleted && state.projectOverride ? true : undefined
      if (managed.projectId === projectId && managed.projectOverride === projectOverride) {
        changes.delete(state.id)
        continue
      }
      changes.set(state.id, { id: state.id, projectId, projectOverride })
    }
    return { moved: await this.applyProjectChanges(workspace, [...changes.values()]) }
  }

  /**
   * Apply project bindings: set them in memory, tell clients (one `project_id_changed` per chat,
   * which the renderer applies as one batch), then save them. A chat with its messages loaded goes
   * through the persistence queue; any other only gets its header patched, so a move never reads,
   * parses or keeps the transcript of a chat nobody opened.
   */
  private async applyProjectChanges(workspace: Workspace, changes: readonly ProjectChange[]): Promise<ProjectMoveEntry[]> {
    const moved: ProjectMoveEntry[] = []
    const touched: ManagedSession[] = []
    for (const change of changes) {
      const managed = this.sessions.get(change.id)
      if (!managed) continue
      moved.push({ id: managed.id, previousProjectId: managed.projectId ?? null, previousOverride: managed.projectOverride === true })
      managed.projectId = change.projectId
      managed.projectOverride = change.projectOverride
      this.setMetadataWriteGuard(managed)
      touched.push(managed)
      this.sendEvent({ type: 'project_id_changed', sessionId: managed.id, projectId: managed.projectId ?? null }, workspace.id)
    }

    const watcher = this.configWatchers.get(workspace.rootPath)
    await mapWithConcurrency(touched, PROJECT_MOVE_WRITE_CONCURRENCY, async (managed) => {
      if (managed.messagesLoaded) {
        this.persistSession(managed)
        await this.flushSession(managed.id)
      } else {
        // Read when the patch runs, so a later change to the same chat can't be overwritten
        await sessionPersistenceQueue.patchHeader(workspace.rootPath, managed.id, () => ({
          projectId: managed.projectId,
          projectOverride: managed.projectOverride,
        }))
      }
      watcher?.notifyFileChange(`sessions/${managed.id}/session.jsonl`)
    })
    return moved
  }

  /**
   * Set the kanban board column for a session ('todo' | 'in-progress' | 'done').
   * Pass `null` to clear (board falls back to the default column). Independent of sessionStatus.
   */
  async setKanbanColumn(sessionId: string, column: string | null): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.kanbanColumn = column ?? undefined
      this.setMetadataWriteGuard(managed)

      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Self-writes don't re-emit through the file watcher (kanbanColumn isn't in the header
      // signature), so push a live metadata event for the board to consume.
      this.sendEvent({ type: 'session_metadata_changed', sessionId, changes: { kanbanColumn: column ?? undefined } }, managed.workspace.id)
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  /**
   * Record the total DAG node count on a Conductor orchestrator session. The board uses this as a
   * stable progress denominator so it doesn't grow as child sessions are spawned lazily at dispatch.
   */
  async setTaskNodeCount(sessionId: string, count: number): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.taskNodeCount = count
      this.setMetadataWriteGuard(managed)

      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Self-writes don't re-emit through the file watcher (taskNodeCount isn't in the header
      // signature), so push a live metadata event so the progress denominator updates immediately.
      this.sendEvent({ type: 'session_metadata_changed', sessionId, changes: { taskNodeCount: count } }, managed.workspace.id)
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  /**
   * Promote a hidden generate-time orchestrator (`taskDraft`) into the real, board-visible
   * orchestrator for `taskSlug`. This is the single narrow path that lets "Generate → Create & Run"
   * reuse the draft session instead of minting a second top-level tile (#bug1).
   *
   * Returns `true` on success (including an idempotent re-adopt of the same slug). Returns `false`
   * — leaving the session untouched — when the session is missing, isn't a draft, or is already
   * bound to a *different* slug. Callers fall back to `createSession` on `false`.
   *
   * Deliberately does NOT touch tools/sources/capabilities: the orchestrator keeps everything it
   * was created with so it can still author/verify the run.
   */
  async adoptGeneratedTaskOrchestrator(
    sessionId: string,
    taskSlug: string,
    reconcile?: { name?: string; projectId?: string; workingDirectory?: string; model?: string; llmConnection?: string; permissionMode?: PermissionMode },
  ): Promise<boolean> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn('adoptGeneratedTaskOrchestrator: session not found', { sessionId, taskSlug })
      return false
    }
    // Idempotency: already bound to this slug → no-op success. Bound to a different slug → refuse,
    // so a stale draft ref can't hijack an unrelated orchestrator.
    if (managed.taskSlug) {
      if (managed.taskSlug === taskSlug) return true
      sessionLog.warn('adoptGeneratedTaskOrchestrator: slug mismatch, refusing to rebind', {
        sessionId, existing: managed.taskSlug, requested: taskSlug,
      })
      return false
    }
    // Only hidden generate-time drafts are eligible. A non-draft session without a slug isn't a
    // generate orchestrator and must not be silently captured.
    if (!managed.taskDraft) {
      sessionLog.warn('adoptGeneratedTaskOrchestrator: session is not a task draft', { sessionId, taskSlug })
      return false
    }

    // What actually changes — so we fire canonical live-updates (agent + caches + per-field events)
    // only when needed. With generate now seeding model/connection/mode, these are usually all false.
    const modelChanged = Boolean(reconcile?.model && reconcile.model !== managed.model)
    const connectionChanged = Boolean(
      reconcile?.llmConnection && !managed.connectionLocked && reconcile.llmConnection !== managed.llmConnection,
    )
    const cwdChanged = Boolean(reconcile?.workingDirectory && reconcile.workingDirectory !== managed.workingDirectory)
    const modeChanged = Boolean(reconcile?.permissionMode && reconcile.permissionMode !== managed.permissionMode)

    // Promote task metadata (no canonical mutator for these). Connection is set directly because
    // setSessionConnection() refuses a session that has already sent messages (a generate draft has);
    // the connection_changed event below keeps the renderer in sync.
    managed.taskSlug = taskSlug
    managed.taskDraft = false
    await this.moveTaskToProject(managed, reconcile?.projectId)
    if (connectionChanged) managed.llmConnection = reconcile!.llmConnection
    const renamed = Boolean(reconcile?.name && reconcile.name !== managed.name)
    if (renamed) managed.name = reconcile!.name!

    // Route model / cwd / permission mode through the canonical mutators so the LIVE agent, caches,
    // and per-field events stay consistent — not just the on-disk metadata (the split-brain the
    // follow-up review flagged). Each targets only the changed field; persist below captures the mode.
    if (modelChanged) await this.updateSessionModel(sessionId, managed.workspace.id, reconcile!.model!)
    if (cwdChanged) this.updateWorkingDirectory(sessionId, reconcile!.workingDirectory!)
    if (modeChanged) this.setSessionPermissionMode(sessionId, reconcile!.permissionMode!)

    this.setMetadataWriteGuard(managed)
    this.persistSession(managed)
    await this.flushSession(managed.id)

    // One-shot board promotion: clearing taskDraft (sent as `false`, never `undefined` — undefined
    // is dropped over the JSON wire) reveals the already-announced tile; taskSlug reconciles its
    // metadata (a project change went out as project_id_changed). `false` is falsy for the board's
    // `if (meta.taskDraft)` skip.
    this.sendEvent({ type: 'session_metadata_changed', sessionId, changes: { taskDraft: false, taskSlug } }, managed.workspace.id)
    if (renamed) {
      this.sendEvent({ type: 'name_changed', sessionId, name: managed.name }, managed.workspace.id)
    }
    if (connectionChanged) {
      this.sendEvent({
        type: 'connection_changed',
        sessionId,
        connectionSlug: managed.llmConnection!,
        supportsBranching: resolveSupportsBranching(managed),
      }, managed.workspace.id)
    }
    const watcher = this.configWatchers.get(managed.workspace.rootPath)
    watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    sessionLog.info('adoptGeneratedTaskOrchestrator: promoted draft', { sessionId, taskSlug, renamed, modelChanged, connectionChanged, cwdChanged, modeChanged })
    return true
  }

  /**
   * User-initiated bind of an *existing, visible* session (e.g. a quick-add tile) to a task slug.
   *
   * This is distinct from {@link adoptGeneratedTaskOrchestrator}, which is the narrow draft-only
   * promotion path. A quick-add tile is a normal non-draft session with no `taskSlug`; the draft
   * guard there correctly refuses it, so the editor's "save this spec onto this tile" flow needs
   * its own path. The guard in the adopt method stays untouched.
   *
   * Returns `true` on success (including an idempotent re-bind of the same slug). Returns `false`
   * — leaving the session untouched — when the session is missing, is a sub-session, or is already
   * bound to a *different* slug. Callers MUST treat `false` as a hard error and must NOT fall back
   * to creating a fresh orchestrator (that would mint a duplicate tile).
   *
   * Unlike adopt, this reconciles `llmConnection` too (a fresh create sets it; adopt skips it) so
   * the bound tile doesn't render a stale backend.
   */
  async bindExistingSessionToTask(
    sessionId: string,
    taskSlug: string,
    reconcile?: { name?: string; projectId?: string; workingDirectory?: string; model?: string; llmConnection?: string; permissionMode?: PermissionMode },
  ): Promise<boolean> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn('bindExistingSessionToTask: session not found', { sessionId, taskSlug })
      return false
    }
    // Tasks are one level deep, so a sub-session can't orchestrate. Checked before the slug: the
    // Conductor's children carry their task's slug, which the idempotent re-bind would accept.
    if (managed.parentSessionId) {
      sessionLog.warn('bindExistingSessionToTask: refusing a sub-session', {
        sessionId, taskSlug, parentSessionId: managed.parentSessionId,
      })
      return false
    }
    if (managed.taskSlug) {
      if (managed.taskSlug === taskSlug) return true
      sessionLog.warn('bindExistingSessionToTask: slug mismatch, refusing to rebind', {
        sessionId, existing: managed.taskSlug, requested: taskSlug,
      })
      return false
    }

    // What actually changes — so we fire canonical live-updates (agent + caches + per-field events)
    // only when needed. A quick-add tile is already live, so these keep its running agent in step.
    const modelChanged = Boolean(reconcile?.model && reconcile.model !== managed.model)
    const connectionChanged = Boolean(
      reconcile?.llmConnection && !managed.connectionLocked && reconcile.llmConnection !== managed.llmConnection,
    )
    const cwdChanged = Boolean(reconcile?.workingDirectory && reconcile.workingDirectory !== managed.workingDirectory)
    const modeChanged = Boolean(reconcile?.permissionMode && reconcile.permissionMode !== managed.permissionMode)

    // Promote task metadata (no canonical mutator for these). Connection is set directly because
    // setSessionConnection() refuses a session that has already sent messages (a quick-add tile has);
    // the connection_changed event below keeps the renderer in sync.
    managed.taskSlug = taskSlug
    managed.taskDraft = false
    // The tile's quick-add subtasks move with it
    await this.moveTaskToProject(managed, reconcile?.projectId)
    if (connectionChanged) managed.llmConnection = reconcile!.llmConnection
    const renamed = Boolean(reconcile?.name && reconcile.name !== managed.name)
    if (renamed) managed.name = reconcile!.name!

    // Route model / cwd / permission mode through the canonical mutators so the LIVE agent, caches,
    // and per-field events stay consistent — not just the on-disk metadata (the split-brain the
    // follow-up review flagged). updateSessionModel emits session_model_changed itself.
    if (modelChanged) await this.updateSessionModel(sessionId, managed.workspace.id, reconcile!.model!)
    if (cwdChanged) this.updateWorkingDirectory(sessionId, reconcile!.workingDirectory!)
    if (modeChanged) this.setSessionPermissionMode(sessionId, reconcile!.permissionMode!)

    this.setMetadataWriteGuard(managed)
    this.persistSession(managed)
    await this.flushSession(managed.id)

    // A project change went out as project_id_changed (one per chat that moved)
    this.sendEvent({ type: 'session_metadata_changed', sessionId, changes: { taskDraft: false, taskSlug } }, managed.workspace.id)
    if (renamed) {
      this.sendEvent({ type: 'name_changed', sessionId, name: managed.name }, managed.workspace.id)
    }
    if (connectionChanged) {
      this.sendEvent({
        type: 'connection_changed',
        sessionId,
        connectionSlug: managed.llmConnection!,
        supportsBranching: resolveSupportsBranching(managed),
      }, managed.workspace.id)
    }
    const watcher = this.configWatchers.get(managed.workspace.rootPath)
    watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    sessionLog.info('bindExistingSessionToTask: bound existing session', { sessionId, taskSlug, renamed, modelChanged, connectionChanged, cwdChanged, modeChanged })
    return true
  }

  /**
   * Put a task's orchestrator in the task's project (`undefined` = leave it) through the project
   * move, so the chats nested under it (subtasks added on the board) come along. A project that
   * doesn't exist is skipped with a warning rather than bound or failing the task.
   */
  private async moveTaskToProject(managed: ManagedSession, projectId: string | undefined): Promise<void> {
    if (projectId === undefined || projectId === managed.projectId) return
    const { loadProjectById } = await import('@craft-agent/shared/projects')
    if (!loadProjectById(managed.workspace.rootPath, projectId)) {
      sessionLog.warn('Task project not found, the orchestrator keeps its project', { sessionId: managed.id, projectId })
      return
    }
    await this.setSessionProjectId(managed.id, projectId)
  }

  /**
   * Set the thinking level for a session. See {@link ThinkingLevel} for valid values.
   * This is sticky and persisted across messages.
   */
  setSessionThinkingLevel(sessionId: string, level: ThinkingLevel): void {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      // Update thinking level in managed session
      managed.thinkingLevel = level

      // Update the agent's thinking level if it exists
      if (managed.agent) {
        managed.agent.setThinkingLevel(level)
      }

      sessionLog.info(`Session ${sessionId}: thinking level set to ${level}`)
      // Persist to disk
      this.persistSession(managed)
    }
  }

  /**
   * Turn coding mode on or off: the lean coding system prompt and session-tool profile.
   * Only before the conversation starts (see {@link hasConversationStarted}); after that the UI
   * offers to continue in a new session instead, so this throws.
   */
  setSessionCodingMode(sessionId: string, enabled: boolean): void {
    const managed = this.sessions.get(sessionId)
    if (!managed || !!managed.codingMode === enabled) return
    if (hasConversationStarted(managed)) {
      throw new Error('Coding mode is fixed once a session has messages. Continue in a new session to switch it.')
    }

    // Stored only when on, so sessions that never use it keep an unchanged header
    managed.codingMode = enabled || undefined
    managed.agent?.setAgentProfile(enabled ? 'coding' : 'default')

    sessionLog.info(`Session ${sessionId}: coding mode ${enabled ? 'on' : 'off'}`)
    this.persistSession(managed)
    this.sendEvent({ type: 'coding_mode_changed', sessionId, codingMode: enabled }, managed.workspace.id)
  }

  /**
   * Continue a started session in a new one with coding mode set to `codingMode` (coding mode is
   * fixed once a conversation starts, see {@link setSessionCodingMode}). The new session keeps the
   * working directory, model, connection, thinking level, permission mode, sources and project, and
   * gets a summary of this conversation as one-shot hidden context on its first turn (the same
   * handoff remote transfers use). The source session is left untouched.
   *
   * The summary is a model call that takes seconds, so the new session is returned at once and the
   * summary is attached in the background (`attachHandoffSummary`); a first message sent before it
   * is ready waits for it in `sendMessage`.
   */
  async continueSessionInNewSession(sessionId: string, codingMode: boolean): Promise<{ sessionId: string }> {
    const managed = this.sessions.get(sessionId)
    if (!managed) throw new Error(`Session ${sessionId} not found`)

    const session = await this.createSession(managed.workspace.id, {
      permissionMode: managed.permissionMode,
      thinkingLevel: managed.thinkingLevel,
      workingDirectory: managed.workingDirectory ?? 'none',
      model: managed.model,
      llmConnection: managed.llmConnection,
      enabledSourceSlugs: managed.enabledSourceSlugs,
      projectId: managed.projectId,
      codingMode,
    })

    const created = this.sessions.get(session.id)
    if (created) {
      const pending: Promise<void> = this.attachHandoffSummary(managed, created).finally(() => {
        if (created.pendingHandoffSummary === pending) created.pendingHandoffSummary = undefined
      })
      created.pendingHandoffSummary = pending
    }
    sessionLog.info(`Session ${sessionId}: continued in ${session.id} with coding mode ${codingMode ? 'on' : 'off'}; summarizing the conversation in the background`)
    return { sessionId: session.id }
  }

  /** Wait for a continued session's handoff summary, at most `handoffSummaryWaitMs`. */
  private async waitForHandoffSummary(managed: ManagedSession): Promise<void> {
    const pending = managed.pendingHandoffSummary
    if (!pending) return
    const startedAt = Date.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    const ready = await Promise.race([
      pending.then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), this.handoffSummaryWaitMs) }),
    ])
    clearTimeout(timer)
    sessionLog.info(`Session ${managed.id}: first turn waited ${Date.now() - startedAt} ms for the previous session's summary${ready ? '' : ', starting without it'}`)
  }

  /**
   * Summarize `source`'s conversation and give it to `target` as one-shot hidden context for its
   * first turn (`transferredSessionSummary`). Never throws: without a summary the new session just
   * starts without the earlier context.
   */
  private async attachHandoffSummary(source: ManagedSession, target: ManagedSession): Promise<void> {
    const startedAt = Date.now()
    try {
      const summary = await this.generateSessionHandoffSummary(source)
      // Deleted while the summary was generated
      if (this.sessions.get(target.id) !== target) return
      if (summary) {
        target.transferredSessionSummary = summary
        target.transferredSessionSummaryApplied = false
        this.persistSession(target)
        await sessionPersistenceQueue.flush(target.id)
      }
      sessionLog.info(`Session ${target.id}: summary of ${source.id} ${summary ? `ready (${summary.length} chars)` : 'empty'} after ${Date.now() - startedAt} ms`)
    } catch (error) {
      sessionLog.warn(`Session ${target.id}: summary of ${source.id} failed after ${Date.now() - startedAt} ms:`, error)
    }
  }

  /** Coding mode: PRs pinned to a session (chat-header PR carousel), in addedAt order. */
  getSessionBoundPrs(sessionId: string): BoundPr[] {
    return this.sessions.get(sessionId)?.boundPrs ?? []
  }

  /**
   * Pin a PR to a session (pr_bind). Deduped by host/owner/repo#number — re-binding an existing PR
   * refreshes its position — then persisted. Returns the new list (addedAt order).
   */
  bindPrToSession(sessionId: string, pr: BoundPr): BoundPr[] {
    const managed = this.sessions.get(sessionId)
    if (!managed) throw new Error(`Session ${sessionId} not found`)
    const next = [...(managed.boundPrs ?? []).filter(p => !sameBoundPr(p, pr)), pr].sort((a, b) => a.addedAt - b.addedAt)
    managed.boundPrs = next
    sessionLog.info(`Session ${sessionId}: bound PR ${pr.owner}/${pr.repo}#${pr.number} (${next.length} total)`)
    this.persistSession(managed)
    return next
  }

  /** Remove a pinned PR from a session (pr_unbind); persists and returns the new list. */
  unbindPrFromSession(sessionId: string, pr: { host: string; owner: string; repo: string; number: number }): BoundPr[] {
    const managed = this.sessions.get(sessionId)
    if (!managed) throw new Error(`Session ${sessionId} not found`)
    const next = (managed.boundPrs ?? []).filter(p => !sameBoundPr(p, pr))
    // Stored only when non-empty, so sessions that never bind keep an unchanged header (like codingMode)
    managed.boundPrs = next.length ? next : undefined
    // An unbound PR's auto-fix goes with it
    const monitorId = prEntryId(pr)
    if (managed.prMonitors?.[monitorId]) {
      const { [monitorId]: _dropped, ...rest } = managed.prMonitors
      managed.prMonitors = Object.keys(rest).length ? rest : undefined
    }
    sessionLog.info(`Session ${sessionId}: unbound PR ${pr.owner}/${pr.repo}#${pr.number} (${next.length} left)`)
    this.persistSession(managed)
    return next
  }

  /** Coding mode: per-PR monitor state (auto-fix), keyed by PR id. */
  getSessionPrMonitors(sessionId: string): Record<string, PrMonitorState> {
    return this.sessions.get(sessionId)?.prMonitors ?? {}
  }

  /**
   * Turn auto-fix (the PR card's Fix toggle) on or off for one PR of a session; persists and returns
   * the monitors. Turning it off keeps what the last run acted on, so turning it back on only fixes
   * feedback that is new since then.
   */
  setSessionPrAutoFix(sessionId: string, prId: string, enabled: boolean): Record<string, PrMonitorState> {
    const managed = this.sessions.get(sessionId)
    if (!managed) throw new Error(`Session ${sessionId} not found`)
    const monitors = { ...(managed.prMonitors ?? {}) }
    const entry: PrMonitorState = { ...(monitors[prId] ?? {}), autoFix: enabled || undefined }
    if (entry.autoFix || entry.lastFixAt) monitors[prId] = entry
    else delete monitors[prId]
    managed.prMonitors = Object.keys(monitors).length ? monitors : undefined
    sessionLog.info(`Session ${sessionId}: auto-fix ${enabled ? 'on' : 'off'} for ${prId}`)
    this.persistSession(managed)
    return managed.prMonitors ?? {}
  }

  /** Record an auto-fix run: when, and the review feedback (signature) it acted on. */
  recordPrAutoFixRun(sessionId: string, prId: string, signature: string[], at: number): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) return
    managed.prMonitors = { ...(managed.prMonitors ?? {}), [prId]: { ...(managed.prMonitors?.[prId] ?? {}), lastFixAt: at, lastFixSignature: signature } }
    this.persistSession(managed)
  }

  /** A session's metadata without loading its messages (cheap, unlike getSession). */
  getSessionSnapshot(sessionId: string): Session | null {
    const managed = this.sessions.get(sessionId)
    return managed ? managedToSession(managed) : null
  }

  /**
   * Start a turn in an idle session with an app-generated notice: hidden (never a transcript bubble)
   * and labelled as sent by Craft Agents, not the user — the same path background-task completions
   * use. Returns false, sending nothing, when the session is missing or busy, so the caller can retry.
   */
  wakeIdleSessionWithNotice(sessionId: string, text: string): boolean {
    const managed = this.sessions.get(sessionId)
    if (!managed || managed.isProcessing) return false
    void this.sendMessage(sessionId, labelSystemNotice(text), [], [], { hidden: true }).catch((err) => {
      sessionLog.error(`Session ${sessionId}: failed to start a system-notice turn:`, err)
    })
    return true
  }

  /**
   * Generate an AI title for a session from the user's first message.
   * Uses the agent's generateTitle() method which handles provider-specific SDK calls.
   * If no agent exists, creates a temporary one using the session's connection.
   */
  private async generateTitle(managed: ManagedSession, userMessage: string): Promise<void> {
    sessionLog.info(`[generateTitle] Starting for session ${managed.id}`)

    // Use existing agent or create temporary one
    let agent: AgentInstance | null = managed.agent
    let isTemporary = false

    // Wait briefly for agent to be created (it's created concurrently)
    if (!agent) {
      let attempts = 0
      while (!managed.agent && attempts < 10) {
        await new Promise(resolve => setTimeout(resolve, 100))
        attempts++
      }
      agent = managed.agent
    }

    // If still no agent, create a temporary one using the session's connection
    if (!agent && managed.llmConnection) {
      try {
        const connection = getLlmConnection(managed.llmConnection)

        agent = createBackendFromConnection(managed.llmConnection, {
          workspace: managed.workspace,
          model: managed.model,
          miniModel: connection ? (getMiniModel(connection) ?? connection.defaultModel) : undefined,
          session: {
            id: `title-${managed.id}`,
            workspaceRootPath: managed.workspace.rootPath,
            llmConnection: managed.llmConnection,
            createdAt: Date.now(),
            lastUsedAt: Date.now(),
          },
          isHeadless: true,
        }, buildBackendHostRuntimeContext()) as AgentInstance
        await agent.postInit()
        isTemporary = true
        sessionLog.info(`[generateTitle] Created temporary agent for session ${managed.id}`)
      } catch (error) {
        sessionLog.error(`[generateTitle] Failed to create temporary agent:`, error)
        return
      }
    }

    if (!agent) {
      sessionLog.warn(`[generateTitle] No agent and no connection for session ${managed.id}`)
      return
    }

    try {
      // Race-free language resolution from persisted UI language; undefined => auto-detect (#885).
      const titleLanguage = resolveTitleLanguageName()
      sessionLog.info(`[generateTitle] language at call time`, {
        sessionId: managed.id,
        persistedUiLanguage: getPersistedUiLanguage() ?? null,
        resolvedLanguage: i18n.resolvedLanguage ?? null,
        titleLanguage: titleLanguage ?? null,
      })
      const title = await agent.generateTitle(userMessage, { language: titleLanguage })
      if (title && managed.autoTitle !== undefined && managed.name !== managed.autoTitle) {
        // Renamed while the title was generating: the user's (or an external) name wins.
        sessionLog.info(`[generateTitle] Session ${managed.id} was renamed meanwhile, keeping "${managed.name}"`)
      } else if (title) {
        managed.name = title
        managed.autoTitle = title
        this.persistSession(managed)
        // Flush immediately to ensure disk is up-to-date before notifying renderer.
        // This prevents race condition where lazy loading reads stale disk data
        // (the persistence queue has a 500ms debounce).
        await this.flushSession(managed.id)
        // Now safe to notify renderer - disk is authoritative
        this.sendEvent({ type: 'title_generated', sessionId: managed.id, title }, managed.workspace.id)
        sessionLog.info(`Generated title for session ${managed.id}: "${title}"`)
      } else {
        sessionLog.warn(`Title generation returned null for session ${managed.id}`)
      }
    } catch (error) {
      sessionLog.error(`Failed to generate title for session ${managed.id}:`, error)

      // Surface quota/auth errors to the user — these indicate the main chat call will also fail
      const errorMsg = error instanceof Error ? error.message : String(error)
      if (errorMsg.includes('quota') || errorMsg.includes('429') || errorMsg.includes('401') || errorMsg.includes('insufficient')) {
        this.sendEvent({
          type: 'typed_error',
          sessionId: managed.id,
          error: {
            code: 'provider_error',
            title: 'API Error',
            message: `API error: ${errorMsg.slice(0, 200)}`,
            actions: [{ key: 'r', label: 'Retry', action: 'retry' }],
            canRetry: true,
          }
        }, managed.workspace.id)
      }
    } finally {
      // Clean up temporary agent
      if (isTemporary && agent) {
        agent.destroy()
      }
    }
  }

  private async processEvent(managed: ManagedSession, event: AgentEvent): Promise<void> {
    const sessionId = managed.id
    const workspaceId = managed.workspace.id
    this.notifySessionActivity(sessionId)
    managed.lastRuntimeActivityAt = Date.now()

    switch (event.type) {
      case 'text_delta':
        managed.streamingText += event.text
        managed.streamingTurnId = event.turnId
        // Queue delta for batched sending (performance: reduces IPC from 50+/sec to ~20/sec)
        this.queueDelta(sessionId, workspaceId, event.text, event.turnId)
        break

      case 'text_discard':
        // Discard, NEVER flush, the failed attempt's batch before announcing
        // backoff. Otherwise a delayed failed token can arrive after retry start.
        this.discardDelta(sessionId, event.turnId)
        if (managed.streamingTurnId === event.turnId) {
          managed.streamingText = ''
          managed.streamingTurnId = undefined
        }
        this.sendEvent({ ...event, sessionId }, workspaceId)
        break

      case 'messages_retracted': {
        // A reply the backend took back (Claude: one the model's safeguards stopped, which a fallback
        // model answers instead). Unfinished text went with a text_discard just before.
        for (const turnId of event.turnIds) this.discardDelta(sessionId, turnId)
        if (managed.streamingTurnId && event.turnIds.includes(managed.streamingTurnId)) {
          managed.streamingText = ''
          managed.streamingTurnId = undefined
        }
        const kept = withoutRetractedMessages(managed.messages, event)
        if (kept.length !== managed.messages.length) {
          managed.messages = kept
          if (managed.lastFinalMessageId && !kept.some(m => m.id === managed.lastFinalMessageId)) {
            managed.lastFinalMessageId = kept.findLast(m => m.role === 'assistant' && !m.isIntermediate)?.id
          }
          this.persistSession(managed)
        }
        this.sendEvent({ type: 'messages_retracted', sessionId, turnIds: event.turnIds, toolUseIds: event.toolUseIds }, workspaceId)
        break
      }

      case 'model_refusal': {
        // The model's safeguards stopped a reply: say so where it happened, and when the backend goes
        // on with another model, make that the session's model (the model picker shows it, and picking
        // the old one again switches back)
        const notice: Message = {
          id: generateMessageId(),
          role: 'info',
          content: event.message,
          timestamp: this.monotonic(),
          infoLevel: 'warning',
        }
        managed.messages.push(notice)
        this.persistSession(managed)
        this.sendEvent({ type: 'info', sessionId, message: event.message, level: 'warning', timestamp: notice.timestamp }, workspaceId)
        if (event.fallbackModel && event.fallbackModel !== managed.model) {
          sessionLog.info(`Session ${sessionId}: the model's safeguards stopped a reply; continuing on ${event.fallbackModel}`)
          await this.updateSessionModel(sessionId, workspaceId, event.fallbackModel)
        }
        break
      }

      case 'retry':
        // Retry progress is transient; do not persist it as transcript history.
        this.sendEvent({ ...event, sessionId }, workspaceId)
        break

      case 'text_complete': {
        // Flush any pending deltas before sending complete (ensures renderer has all content)
        this.flushDelta(sessionId, workspaceId)

        const assistantMessage: Message = {
          id: generateMessageId(),
          role: 'assistant',
          content: event.text,
          timestamp: this.monotonic(),
          isIntermediate: event.isIntermediate,
          turnId: event.turnId,
          parentToolUseId: event.parentToolUseId,
        }
        managed.messages.push(assistantMessage)
        managed.streamingText = ''
        managed.streamingTurnId = undefined

        // Update lastMessageRole and lastFinalMessageId for badge/unread display (only for final messages)
        if (!event.isIntermediate) {
          managed.lastMessageRole = 'assistant'
          managed.lastFinalMessageId = assistantMessage.id

          const sessionPath = getSessionStoragePath(managed.workspace.rootPath, sessionId)

          // Claude branch-cutoff support: persist message UUID + SDK session lineage in sidecar.
          // Used to guard resumeSessionAt so we only send anchors valid for the parent SDK session.
          if (event.turnId && managed.sdkSessionId && isClaudeMessageUuid(event.turnId)) {
            try {
              await saveClaudeTurnAnchor(sessionPath, assistantMessage.id, managed.sdkSessionId, event.turnId)
            } catch (error) {
              sessionLog.warn(`Failed to persist Claude turn anchor for session ${sessionId}:`, error)
            }
          }

          // Pi branch-cutoff support: remember the SDK message id → Craft
          // assistant message id mapping. The actual anchor arrives as a
          // separate `pi_turn_anchor` event one microtask later — the SDK
          // updates its leaf only AFTER firing message_end (see #782).
          if (event.sdkMessageId) {
            let cache = managed.piSdkMessageToCraftMessage
            if (!cache) {
              cache = new Map()
              managed.piSdkMessageToCraftMessage = cache
            }
            cache.set(event.sdkMessageId, assistantMessage.id)
            // Prune oldest entries when over the cap. Map preserves insertion
            // order, so the first key is the oldest.
            if (cache.size > PI_SDK_MESSAGE_ID_CACHE_LIMIT) {
              const oldest = cache.keys().next().value
              if (oldest !== undefined) cache.delete(oldest)
            }
          }
        }

        this.sendEvent({ type: 'text_complete', sessionId, text: event.text, isIntermediate: event.isIntermediate, turnId: event.turnId, parentToolUseId: event.parentToolUseId, timestamp: assistantMessage.timestamp, messageId: assistantMessage.id }, workspaceId)

        // Persist session after complete message to prevent data loss on quit
        this.persistSession(managed)
        break
      }

      case 'pi_turn_anchor': {
        // Follow-up to a `text_complete` from the Pi backend, carrying the
        // correct leaf id captured AFTER the SDK appended its assistant entry
        // (the synchronous `message_end` listener could not see it — #782).
        // Look up the Craft assistant message id by SDK message id and
        // persist the anchor to the sidecar.
        const cache = managed.piSdkMessageToCraftMessage
        const craftMessageId = cache?.get(event.sdkMessageId)
        if (!craftMessageId) {
          sessionLog.debug(`pi_turn_anchor for unknown sdkMessageId=${event.sdkMessageId}; ignoring`)
          break
        }
        const sessionPath = getSessionStoragePath(managed.workspace.rootPath, sessionId)
        try {
          await savePiTurnAnchor(sessionPath, craftMessageId, event.sdkTurnAnchor)
        } catch (error) {
          sessionLog.warn(`Failed to persist Pi turn anchor for session ${sessionId}:`, error)
        }
        break
      }

      case 'tool_start': {
        this.noteSuggestionUse(managed, { toolName: event.toolName, input: event.input })
        noteLargeResultFileUse(managed.id, event.input)
        // Format tool input paths to relative for better readability
        const formattedToolInput = formatToolInputPaths(event.input, managed.workingDirectory)

        // Resolve call_llm model for TurnCard badge display.
        // Resolve call_llm model short names to full IDs for display.
        // Note: Pi sessions override the model in PiEventAdapter (call_llm always uses miniModel).
        if (event.toolName === 'mcp__session__call_llm' && formattedToolInput?.model) {
          const shortName = String(formattedToolInput.model)
          const modelDef = MODEL_REGISTRY.find(m => m.id === shortName)
            || MODEL_REGISTRY.find(m => m.shortName.toLowerCase() === shortName.toLowerCase())
            || MODEL_REGISTRY.find(m => m.name.toLowerCase() === shortName.toLowerCase())
          if (modelDef) {
            formattedToolInput.model = modelDef.id
          }
        }

        // Resolve tool display metadata (icon, displayName) for skills/sources
        // Only resolve when we have input (second event for SDK dual-event pattern)
        const workspaceRootPath = managed.workspace.rootPath
        let toolDisplayMeta: ToolDisplayMeta | undefined
        if (formattedToolInput && Object.keys(formattedToolInput).length > 0) {
          const allSources = loadAllSources(workspaceRootPath)
          toolDisplayMeta = await resolveToolDisplayMeta(event.toolName, formattedToolInput, workspaceRootPath, allSources)
        }

        // Check if a message with this toolUseId already exists FIRST
        // SDK sends two events per tool: first from stream_event (empty input),
        // second from assistant message (complete input)
        const existingStartMsg = managed.messages.find(m => m.toolUseId === event.toolUseId)
        const isDuplicateEvent = !!existingStartMsg

        // Use parentToolUseId directly from the event — CraftAgent resolves this
        // from SDK's parent_tool_use_id (authoritative, handles parallel Tasks correctly).
        // No stack or map needed; the event carries the correct parent from the start.
        const parentToolUseId = event.parentToolUseId

        // Track if we need to send an event to the renderer
        // Send on: first occurrence OR when we have new input data to update
        let shouldSendEvent = !isDuplicateEvent

        if (existingStartMsg) {
          // Update existing message with complete input (second event has full input)
          if (formattedToolInput && Object.keys(formattedToolInput).length > 0) {
            const hadInputBefore = existingStartMsg.toolInput && Object.keys(existingStartMsg.toolInput).length > 0
            existingStartMsg.toolInput = formattedToolInput
            // Send update event if we're adding input that wasn't there before
            if (!hadInputBefore) {
              shouldSendEvent = true
            }
          }
          // Also set parent if not already set
          if (parentToolUseId && !existingStartMsg.parentToolUseId) {
            existingStartMsg.parentToolUseId = parentToolUseId
          }
          // Set toolDisplayMeta if not already set (has base64 icon for viewer)
          if (toolDisplayMeta && !existingStartMsg.toolDisplayMeta) {
            existingStartMsg.toolDisplayMeta = toolDisplayMeta
          }
          // Update toolIntent if not already set (second event has intent from complete input)
          if (event.intent && !existingStartMsg.toolIntent) {
            existingStartMsg.toolIntent = event.intent
          }
          // Update toolDisplayName if not already set
          if (event.displayName && !existingStartMsg.toolDisplayName) {
            existingStartMsg.toolDisplayName = event.displayName
          }
        } else {
          // Add tool message immediately (will be updated on tool_result)
          // This ensures tool calls are persisted even if they don't complete
          const toolStartMessage: Message = {
            id: generateMessageId(),
            role: 'tool',
            content: `Running ${event.toolName}...`,
            timestamp: this.monotonic(),
            toolName: event.toolName,
            toolUseId: event.toolUseId,
            toolInput: formattedToolInput,
            toolStatus: 'executing',
            toolIntent: event.intent,
            toolDisplayName: event.displayName,
            toolDisplayMeta,  // Includes base64 icon for viewer compatibility
            turnId: event.turnId,
            parentToolUseId,
          }
          managed.messages.push(toolStartMessage)
        }

        // Activate browser agent control overlay on actionable browser tool starts.
        // Skip browser_tool help/release commands to avoid pointless overlay flashes.
        const shouldActivateOverlay = shouldActivateBrowserOverlay(
          event.toolName,
          formattedToolInput,
        )

        const overlayBpm = this.getBrowserPaneManagerForSession(sessionId)
        if (overlayBpm && shouldActivateOverlay) {
          // Ensure first browser action in a turn gets an instance before overlay activation.
          overlayBpm.getOrCreateForSession(sessionId, { workspaceId })

          const resolvedDisplayName = toolDisplayMeta?.displayName
            ?? event.displayName
            ?? event.toolName
          overlayBpm.setAgentControl(
            sessionId,
            { displayName: resolvedDisplayName, intent: event.intent },
            { workspaceId },
          )
        }

        // Send event to renderer on first occurrence OR when input data is updated
        if (shouldSendEvent) {
          const timestamp = existingStartMsg?.timestamp ?? this.monotonic()
          this.sendEvent({
            type: 'tool_start',
            sessionId,
            toolName: event.toolName,
            toolUseId: event.toolUseId,
            toolInput: formattedToolInput ?? {},
            toolIntent: event.intent,
            toolDisplayName: event.displayName,
            toolDisplayMeta,  // Includes base64 icon for viewer compatibility
            turnId: event.turnId,
            parentToolUseId,
            timestamp,
          }, workspaceId)
        }
        break
      }

      case 'tool_result': {
        // toolName comes directly from CraftAgent (resolved via ToolIndex)
        const toolName = event.toolName || 'unknown'

        // Format absolute paths to relative paths for better readability
        const rawFormattedResult = event.result ? formatPathsToRelative(event.result, managed.workingDirectory) : ''

        // Safety net: prevent massive tool results from bloating session JSONL (protects all backends)
        const MAX_PERSISTED_RESULT_CHARS = 200_000 // ~50K tokens
        const formattedResult = rawFormattedResult.length > MAX_PERSISTED_RESULT_CHARS
          ? rawFormattedResult.slice(0, MAX_PERSISTED_RESULT_CHARS) +
            `\n\n[Truncated for storage: ${rawFormattedResult.length.toLocaleString()} chars total]`
          : rawFormattedResult

        // Some backends omit explicit isError but still prefix with [ERROR].
        const inferredError = event.isError === true || /^\s*(\[ERROR\]|Error:|error:)/.test(formattedResult)

        // Update existing tool message (created on tool_start) instead of creating new one
        const existingToolMsg = managed.messages.find(m => m.toolUseId === event.toolUseId)
        // Track if already completed to avoid sending duplicate events
        const wasAlreadyComplete = existingToolMsg?.toolStatus === 'completed'

        sessionLog.info(`RESULT MATCH: toolUseId=${event.toolUseId}, found=${!!existingToolMsg}, toolName=${existingToolMsg?.toolName || toolName}, wasComplete=${wasAlreadyComplete}`)

        // parentToolUseId comes from CraftAgent (SDK-authoritative) or existing message
        const parentToolUseId = existingToolMsg?.parentToolUseId || event.parentToolUseId

        // A browser_tool fill's input still holds the typed value; once the result says the
        // field was a password, keep the value out of the transcript (stored, shown, shared).
        const redactedToolInput = existingToolMsg
          ? redactBrowserPasswordFills(existingToolMsg.toolName || toolName, existingToolMsg.toolInput, event.result)
          : undefined

        if (existingToolMsg) {
          // Keep lightweight status text in `content` and store full payload in `toolResult` only.
          existingToolMsg.toolResult = formattedResult
          existingToolMsg.toolStatus = inferredError ? 'error' : 'completed'
          existingToolMsg.isError = inferredError
          if (redactedToolInput) existingToolMsg.toolInput = redactedToolInput
          // If message doesn't have parent set, use event's parentToolUseId
          if (!existingToolMsg.parentToolUseId && event.parentToolUseId) {
            existingToolMsg.parentToolUseId = event.parentToolUseId
          }
        } else {
          // No matching tool_start found — create message from result.
          // This is normal for background subagent child tools where tool_result arrives
          // without a prior tool_start. If tool_start arrives later, findToolMessage will
          // locate this message by toolUseId and update it with input/intent/displayMeta.
          sessionLog.info(`RESULT WITHOUT START: toolUseId=${event.toolUseId}, toolName=${toolName} (creating message from result)`)
          const fallbackWorkspaceRootPath = managed.workspace.rootPath
          const fallbackSources = loadAllSources(fallbackWorkspaceRootPath)
          const fallbackToolDisplayMeta = await resolveToolDisplayMeta(toolName, undefined, fallbackWorkspaceRootPath, fallbackSources)

          const toolMessage: Message = {
            id: generateMessageId(),
            role: 'tool',
            content: '',
            timestamp: this.monotonic(),
            toolName: toolName,
            toolUseId: event.toolUseId,
            toolResult: formattedResult,
            toolStatus: inferredError ? 'error' : 'completed',
            toolDisplayMeta: fallbackToolDisplayMeta,
            parentToolUseId,
            isError: inferredError,
          }
          managed.messages.push(toolMessage)
        }

        // Send event to renderer if: (a) first completion, (b) result content changed
        // (e.g., safety net auto-completed with empty result, then real result arrived later),
        // or (c) the input was redacted, so the renderer replaces its copy from tool_start
        const resultChanged = wasAlreadyComplete && formattedResult && existingToolMsg?.toolResult !== formattedResult
        if (!wasAlreadyComplete || resultChanged || redactedToolInput) {
          // Use existing tool message timestamp, or fallback message timestamp for ordering
          const toolResultTimestamp = existingToolMsg?.timestamp ?? (managed.messages.find(m => m.toolUseId === event.toolUseId)?.timestamp)
          this.sendEvent({
            type: 'tool_result',
            sessionId,
            toolUseId: event.toolUseId,
            toolName: toolName,
            result: formattedResult,
            turnId: event.turnId,
            parentToolUseId,
            isError: inferredError,
            timestamp: toolResultTimestamp,
            ...(redactedToolInput ? { toolInput: redactedToolInput } : {}),
          }, workspaceId)
        }

        // Safety net: when a parent Task completes, mark all its still-pending child tools as completed.
        // This handles the case where child tool_result events never arrive (e.g., subagent internal tools
        // whose results aren't surfaced through the parent stream).
        if (isParentTaskTool(toolName) || toolName === 'TaskOutput') {
          const pendingChildren = managed.messages.filter(
            m => m.parentToolUseId === event.toolUseId
              && m.toolStatus !== 'completed'
              && m.toolStatus !== 'error'
          )
          for (const child of pendingChildren) {
            child.toolStatus = 'completed'
            child.toolResult = child.toolResult || ''
            sessionLog.info(`CHILD AUTO-COMPLETED: toolUseId=${child.toolUseId}, toolName=${child.toolName} (parent ${toolName} completed)`)
            this.sendEvent({
              type: 'tool_result',
              sessionId,
              toolUseId: child.toolUseId!,
              toolName: child.toolName || 'unknown',
              result: child.toolResult || '',
              turnId: child.turnId,
              parentToolUseId: event.toolUseId,
            }, workspaceId)
          }
        }

        // Persist session after tool completes to prevent data loss on quit
        this.persistSession(managed)
        break
      }

      case 'status':
        // A stopped turn already shows "Response interrupted"; a late backend status (e.g. the
        // agent's own "Interrupted") would only leave a stray streaming row behind.
        if (managed?.stopRequested) break
        this.sendEvent({
          type: 'status',
          sessionId,
          message: event.message,
          statusType: event.message.includes('Compacting') ? 'compacting' : undefined
        }, workspaceId)
        break

      case 'info': {
        const isCompactionComplete = event.message.startsWith('Compacted')
        const isManualCompactionComplete = isCompactionComplete && event.compactionTrigger === 'manual'
        const infoTimestamp = this.monotonic()

        // Persist compaction messages so they survive reload. Only a manual
        // command-correlated success marks Accept & Compact ready; automatic
        // compaction and SDK false-success command results must not execute a plan.
        if (isCompactionComplete) {
          const compactionMessage: Message = {
            id: generateMessageId(),
            role: 'info',
            content: event.message,
            timestamp: infoTimestamp,
            statusType: 'compaction_complete',
          }
          managed.messages.push(compactionMessage)

          if (isManualCompactionComplete) {
            if (managed.pendingPlanExecution) managed.pendingPlanExecution.awaitingCompaction = false
            await markStoredCompactionComplete(managed.workspace.rootPath, sessionId)
            sessionLog.info(`Session ${sessionId}: manual compaction complete, marked pending plan ready`)
          }
        }

        this.sendEvent({
          type: 'info',
          sessionId,
          message: event.message,
          statusType: isCompactionComplete ? 'compaction_complete' : undefined,
          timestamp: infoTimestamp,
        }, workspaceId)
        break
      }

      case 'error': {
        // Skip errors after handoff (plan submission, auth request) — the SDK may emit
        // an error from the interrupted query after we've already stopped processing.
        if (!managed.isProcessing) {
          sessionLog.info('Skipping error event after handoff/stop:', event.message)
          break
        }

        // Skip abort errors - these are expected when force-aborting via Query.close()
        if (event.message.includes('aborted') || event.message.includes('AbortError')) {
          sessionLog.info('Skipping abort error event (expected during interrupt)')
          break
        }

        // Defensive: detect auth-expiry text in plain errors that weren't classified
        // as typed_error (e.g. Pi SDK error path or future provider changes).
        const lowerErr = event.message.toLowerCase()
        const isPlainAuthError =
          lowerErr.includes('token is expired') ||
          lowerErr.includes('authentication token is expired') ||
          lowerErr.includes('please try signing in again') ||
          (lowerErr.includes('401') && (lowerErr.includes('unauthorized') || lowerErr.includes('auth')))

        if (isPlainAuthError && this.attemptAuthRetry(sessionId, managed, workspaceId)) {
          break
        }

        // AgentEvent uses `message` not `error`
        const errorMessage: Message = {
          id: generateMessageId(),
          role: 'error',
          content: event.message,
          timestamp: this.monotonic()
        }
        managed.messages.push(errorMessage)
        this.sendEvent({ type: 'error', sessionId, error: event.message, timestamp: errorMessage.timestamp }, workspaceId)
        break
      }

      case 'typed_error':
        // Skip errors after handoff (plan submission, auth request)
        if (!managed.isProcessing) {
          sessionLog.info('Skipping typed_error event after handoff/stop:', event.error.message || event.error.title)
          break
        }

        // Skip abort errors - these are expected when force-aborting via Query.close()
        const typedErrorMsg = event.error.message || event.error.title || ''
        if (typedErrorMsg.includes('aborted') || typedErrorMsg.includes('AbortError')) {
          sessionLog.info('Skipping typed abort error event (expected during interrupt)')
          break
        }
        // Typed errors have structured information - send both formats for compatibility
        sessionLog.info('typed_error:', JSON.stringify(event.error, null, 2))

        // Check for auth errors that can be retried by refreshing the token
        // The SDK subprocess caches the token at startup, so if it expires mid-session,
        // we get invalid_api_key errors. We can fix this by:
        // 1. Resetting the summarization client cache
        // 2. Destroying the agent (new agent's postInit() refreshes the token)
        // 3. Retrying the message
        const isAuthError = event.error.code === 'invalid_api_key' ||
          event.error.code === 'expired_oauth_token'

        if (isAuthError && this.attemptAuthRetry(sessionId, managed, workspaceId, event.error.code)) {
          // Don't add error message or send to renderer - we're handling it via retry
          break
        }

        // Build rich error message with all diagnostic fields for persistence and UI display
        const typedErrorMessage: Message = {
          id: generateMessageId(),
          role: 'error',
          // Combine title and message for content display (handles undefined gracefully)
          content: [event.error.title, event.error.message].filter(Boolean).join(': ') || 'An error occurred',
          timestamp: this.monotonic(),
          // Rich error fields for diagnostics and retry functionality
          errorCode: event.error.code,
          errorTitle: event.error.title,
          errorDetails: event.error.details,
          errorOriginal: event.error.originalError,
          errorCanRetry: event.error.canRetry,
        }
        managed.messages.push(typedErrorMessage)
        // Send typed_error event with full structure for renderer to handle
        this.sendEvent({
          type: 'typed_error',
          sessionId,
          error: {
            code: event.error.code,
            title: event.error.title,
            message: event.error.message,
            actions: event.error.actions,
            canRetry: event.error.canRetry,
            details: event.error.details,
            originalError: event.error.originalError,
          },
          timestamp: typedErrorMessage.timestamp,
        }, workspaceId)
        break

      case 'task_backgrounded':
        // Record in the running-task registry so a cross-subprocess "status?"
        // query can enumerate live tasks (WS3). The renderer still shows the
        // chip via its own atom; this is the main-process source of truth.
        if (managed) {
          managed.backgroundTaskRegistry.set(event.taskId, {
            taskId: event.taskId,
            toolUseId: event.toolUseId,
            intent: event.intent,
            startTime: Date.now(),
            status: 'running',
            turnId: event.turnId,
            kind: event.kind === 'workflow' ? 'workflow' : event.kind === 'task' ? 'task' : 'agent',
            // Workflow launches carry a wf_ id + a live sub-agent completion count.
            ...(event.workflowId ? { workflowId: event.workflowId } : {}),
            ...(event.kind === 'workflow' ? { agentsCompleted: 0 } : {}),
          })
          sessionLog.info(`[bg-lifecycle] task backgrounded`, {
            sessionId,
            taskId: event.taskId,
            intent: event.intent,
            turnId: event.turnId,
          })
        }
        // Forward background task event directly to renderer
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)
        break

      case 'workflow_agent_completed':
        // One sub-agent of a running Workflow finished (SubagentStop, attributed
        // by wf_ id). Bump the owning workflow chip's completed count so the user
        // sees live fan-out progress. Lightweight: registry counter + renderer
        // forward, no persistence (this can fire dozens of times per workflow).
        if (managed) {
          for (const info of managed.backgroundTaskRegistry.values()) {
            if (info.workflowId && info.workflowId === event.workflowId) {
              info.agentsCompleted = (info.agentsCompleted ?? 0) + 1
              break
            }
          }
        }
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)
        break

      case 'task_activity': {
        // What a running background task is doing (the chip card's live line). Only tasks with a chip
        // (registered launches) are forwarded: a foreground subagent reports progress too.
        const info = managed?.backgroundTaskRegistry.get(event.taskId)
        if (!info || info.untracked) break
        info.lastProgressAt = Date.now()
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)
        break
      }

      case 'task_progress':
        // Update elapsed/last-progress on the registry entry (best-effort — the
        // async-by-default path may not emit progress; the renderer derives
        // elapsed from startTime as a fallback).
        if (managed) {
          // task_progress is keyed by toolUseId, not taskId — find the entry.
          for (const info of managed.backgroundTaskRegistry.values()) {
            if (info.toolUseId && info.toolUseId === event.toolUseId) {
              info.elapsedSeconds = event.elapsedSeconds
              info.lastProgressAt = Date.now()
              break
            }
          }
        }
        // Forward background task event directly to renderer
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)
        break

      case 'task_completed': {
        // Capture whether we'd already recorded a terminal result for this task
        // BEFORE mutating state below, so the idle auto-surface (further down)
        // fires at most once even if a duplicate terminal notification arrives.
        // A Workflow's completion notification may key on either the returned
        // Task ID (the registry key) or the wf_ run id, so fall back to a
        // workflowId match before giving up.
        const priorEntry = managed
          ? (managed.backgroundTaskRegistry.get(event.taskId)
            ?? [...managed.backgroundTaskRegistry.values()].find(t => t.workflowId === event.taskId))
          : undefined
        // Only the session's own tasks may wake it below: one registered at launch and still
        // running, or (launch unseen) one whose starting tool call was the agent's own. A
        // completion for anything else (a subagent's task) is recorded, never surfaced.
        const launchedHereAndRunning = priorEntry
          ? priorEntry.status === 'running' && !priorEntry.untracked
          : event.launchedHere === true

        // Store the output file for the chip's card (getBackgroundTaskOutput) and the wake-up nudge
        if (managed) {
          managed.backgroundTaskOutputs.set(event.taskId, {
            outputFile: event.outputFile || '',
            summary: event.summary || '',
            status: event.status,
            completedAt: Date.now(),
          })

          // Resolve the running-task registry entry to its terminal status so a
          // later "status?" query reflects reality instead of a stale "running".
          // Match by taskId, or by workflowId (a workflow may complete under its
          // wf_ run id rather than the returned Task ID).
          const running = managed.backgroundTaskRegistry.get(event.taskId)
            ?? [...managed.backgroundTaskRegistry.values()].find(t => t.workflowId === event.taskId)
          if (running) {
            running.status = event.status
            running.completedAt = Date.now()
          } else {
            // Terminal notification for a task whose launch this session never registered: a
            // subagent's own background task (untracked), or the agent's own task whose launch went
            // unseen. Record it so status queries stay truthful, without inventing a start time.
            const now = Date.now()
            managed.backgroundTaskRegistry.set(event.taskId, {
              taskId: event.taskId,
              ...(event.toolUseId ? { toolUseId: event.toolUseId } : {}),
              startTime: now,
              status: event.status,
              completedAt: now,
              ...(event.launchedHere ? { startUnknown: true } : { untracked: true }),
            })
          }
          sessionLog.info(`[bg-lifecycle] task completed`, {
            sessionId,
            taskId: event.taskId,
            status: event.status,
          })

          this.evictStaleBackgroundTasks(managed)
        }
        // Forward to renderer for UI update
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)

        // WS2 keep-alive: when a background agent finishes while the session is
        // IDLE, nobody is consuming its result — the main agent already ended its
        // turn, so the completion only updates the registry/chip and the findings
        // never make it back into the conversation ("the agent never returned the
        // result"). Wake the session with a system-generated follow-up so the agent
        // reads the output and presents it. During an active turn (isProcessing)
        // the terminal notification reaches the agent through the live stream, so
        // we skip then. Gated on keep-alive because only that mode delivers this
        // event between turns; guarded against duplicate notifications.
        // A stop the user asked for from the chip is not news to report back: it wakes nothing. A task
        // step still wakes, since its run waits for the turn that follows its background work.
        const stoppedByUser = event.status === 'stopped' && !!priorEntry?.stopRequestedAt && !managed?.taskRunId
        if (managed && this.keepBackgroundTasksAlive && !managed.isProcessing && launchedHereAndRunning && !stoppedByUser) {
          const taskIntent = priorEntry?.intent
          const outputFile = event.outputFile || managed.backgroundTaskOutputs.get(event.taskId)?.outputFile
          const label = taskIntent ? `"${taskIntent}"` : `task ${event.taskId}`
          const kind = priorEntry?.kind
          const what = kind === 'shell' ? 'background command' : kind === 'task' ? 'background task' : 'background agent'
          const nudge = kind === 'shell' || kind === 'task'
            ? (event.status === 'completed'
              ? [
                  `[background-task-completed] The ${what} you started (${label}) has finished.`,
                  outputFile ? `Its output is saved at: ${outputFile}` : '',
                  `Read that output and report the result to the user now. Do NOT start it again.`,
                ].filter(Boolean).join('\n')
              : [
                  `[background-task-${event.status}] The ${what} you started (${label}) ended with status "${event.status}".`,
                  outputFile ? `Any partial output is at: ${outputFile}.` : '',
                  `Briefly let the user know it did not complete successfully.`,
                ].filter(Boolean).join('\n'))
            : event.status === 'completed'
            // An agent's output file is its whole transcript (JSONL): reading it floods the context, and
            // the SDK's task notification already carries the result.
            ? [
                `[background-task-completed] The background agent you launched (${label}) has finished.`,
                `Its result is in the task notification. Present it to the user now, inline. Do NOT spawn another background agent.`,
                outputFile ? `Its output file (${outputFile}) is the agent's full transcript: do not read it whole; if the notification lacks something, read only its end.` : '',
              ].filter(Boolean).join('\n')
            : [
                `[background-task-${event.status}] The background agent you launched (${label}) ended with status "${event.status}".`,
                outputFile ? `Any partial output is at: ${outputFile}.` : '',
                `Briefly let the user know it did not complete successfully. Do NOT spawn another background agent.`,
              ].filter(Boolean).join('\n')
          sessionLog.info(`[bg-lifecycle] surfacing completed background task to idle session`, {
            sessionId,
            taskId: event.taskId,
            status: event.status,
          })
          // Ride the normal turn machinery (resume + persistence). `hidden: true`
          // keeps the nudge out of the transcript — the agent's response (the
          // presented result) renders as a normal assistant turn.
          // It rides in as a user message, so say plainly that nobody typed it: agents took
          // these for the user speaking, mid-task (found 2026-10-11).
          const framed = labelSystemNotice(nudge)
          void this.sendMessage(sessionId, framed, [], [], { hidden: true }).catch((err) => {
            sessionLog.error(`[bg-lifecycle] failed to surface completed task ${event.taskId}:`, err)
          })
        }
        break
      }

      case 'shell_backgrounded':
        // Track the agent's background command like a background agent (its shell id is the task
        // id its completion notification carries): real start time and intent in status queries,
        // and its completion can wake an idle session.
        if (managed) {
          const known = managed.backgroundTaskRegistry.get(event.shellId)
          const intent = event.intent ?? event.command?.slice(0, 120)
          if (known) {
            // It already finished (fast command): keep the terminal status, fill in what we know.
            // It is the agent's own after all, but its real start time was not seen.
            known.kind = 'shell'
            known.toolUseId ??= event.toolUseId
            known.intent ??= intent
            if (known.untracked) {
              known.untracked = false
              known.startUnknown = true
            }
          } else {
            managed.backgroundTaskRegistry.set(event.shellId, {
              taskId: event.shellId,
              toolUseId: event.toolUseId,
              ...(intent ? { intent } : {}),
              startTime: Date.now(),
              status: 'running',
              turnId: event.turnId,
              kind: 'shell',
            })
          }
        }
        // Forward to renderer
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)
        break

      case 'source_activated': {
        // A source was auto-activated mid-turn. The server schedules a re-send of the
        // original message with a "[<slug> activated]" suffix so headless deployments
        // (WebUI, docker server) chain activations the same way the renderer used to.
        // The renderer still receives the event to render activation feedback, but no
        // longer fires its own auto_retry (see processor.ts).
        sessionLog.info(`Source "${event.sourceSlug}" activated for session ${sessionId}, scheduling auto-retry`)

        this.sendEvent({
          type: 'source_activated',
          sessionId,
          sourceSlug: event.sourceSlug,
          originalMessage: event.originalMessage,
        }, workspaceId)

        if (!managed) break
        this.noteSuggestionUse(managed, { activatedSource: event.sourceSlug })

        // The captured original message can be empty — an empty/attachment-only turn,
        // or a per-turn capture that raced turn teardown. Fall back to the last
        // persisted user message so an activation that ended the turn still
        // continues; skip only when there is genuinely nothing to resend (preserves
        // the "no bogus empty resend" intent). See bugfix/session-continuation.
        const capturedMessage = event.originalMessage ?? ''
        const resendMessage = capturedMessage.trim()
          ? capturedMessage
          : lastUserMessageContent(managed.messages)
        if (!resendMessage.trim()) {
          sessionLog.warn(`Source "${event.sourceSlug}" activated for session ${sessionId}, but no message to resend (empty capture, no prior user message); skipping auto-retry`)
          break
        }

        const { plain: messageWithSuffix, retry: retryMessage } = buildActivationRetryMessage(resendMessage, managed.turnSteers ?? [], event.sourceSlug)
        const messageCountAtSchedule = managed.messages.length

        // Stash the retry payload so a duplicate sendMessage from a legacy renderer
        // (mixed-version rollout: new server + v0.9.5 Electron client) gets deduped.
        // 2s window covers WS latency tail on flaky mobile / proxy links.
        managed.autoRetryPending = {
          content: messageWithSuffix,
          deadlineMs: Date.now() + 2000,
          committed: false,
        }

        if (managed.autoRetryTimer) clearTimeout(managed.autoRetryTimer)
        managed.autoRetryTimer = setTimeout(() => {
          const current = this.sessions.get(sessionId)
          if (!current) return
          current.autoRetryTimer = undefined

          // If a user follow-up arrived in the 100ms window, skip — they preempted us.
          if (current.messages.length > messageCountAtSchedule) {
            sessionLog.info(`Auto-retry skipped for ${sessionId}: follow-up message arrived first`)
            current.autoRetryPending = undefined
            return
          }

          // Note: do NOT clear autoRetryPending here — sendMessage() needs to see it
          // so a legacy renderer's duplicate RPC arriving ~50ms later gets dropped.
          // The pending slot is cleared by the deadline check in sendMessage, by the
          // next matching sendMessage that drops as a duplicate, or by session deletion.
          // Hidden: the user already sees their message and the activation; the retry only
          // restarts the turn with the new tools (and runs no per-message decision points).
          current.pendingActivationResend = retryMessage
          this.sendMessage(sessionId, retryMessage, undefined, undefined, { hidden: true }).catch(err => {
            if (current.pendingActivationResend === retryMessage) current.pendingActivationResend = undefined
            sessionLog.error(`Auto-retry sendMessage failed for ${sessionId}:`, err)
          })
        }, 100)
        break
      }

      case 'context_usage': {
        if (!managed.tokenUsage) {
          managed.tokenUsage = {
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            contextTokens: 0,
            costUsd: 0,
          }
        }
        managed.tokenUsage.contextUsage = event.contextUsage
        this.sendEvent({
          type: 'usage_update',
          sessionId: managed.id,
          tokenUsage: {
            inputTokens: managed.tokenUsage.inputTokens,
            contextWindow: managed.tokenUsage.contextWindow,
            contextUsage: event.contextUsage,
          },
        }, workspaceId)
        this.persistSession(managed)
        break
      }

      case 'compaction_failed':
        delete managed.pendingPlanExecution
        await clearStoredPendingPlanExecution(managed.workspace.rootPath, sessionId)
        sessionLog.info(`Session ${sessionId}: compaction failed, cleared pending plan execution`)
        break

      case 'complete':
        // Complete event from CraftAgent - accumulate usage from this turn
        // Actual 'complete' sent to renderer comes from the finally block in sendMessage
        if (event.usage) {
          // Initialize tokenUsage if not set
          if (!managed.tokenUsage) {
            managed.tokenUsage = {
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              contextTokens: 0,
              costUsd: 0,
            }
          }
          // inputTokens = current context size (full conversation sent this turn), NOT accumulated
          // Each API call sends the full conversation history, so we use the latest value
          managed.tokenUsage.inputTokens = event.usage.inputTokens
          // outputTokens and costUsd are accumulated across all turns (total session usage)
          addTurnUsage(managed.tokenUsage, event.usage)
          managed.tokenUsage.totalTokens = managed.tokenUsage.inputTokens + managed.tokenUsage.outputTokens
          // Cache tokens reflect current state, not accumulated
          managed.tokenUsage.cacheReadTokens = event.usage.cacheReadTokens ?? 0
          managed.tokenUsage.cacheCreationTokens = event.usage.cacheCreationTokens ?? 0
          // Update context window (use latest value - may change if model switches)
          if (event.usage.contextWindow) {
            managed.tokenUsage.contextWindow = event.usage.contextWindow
          }
        }
        break

      case 'usage_update':
        // Real-time usage update for context display during processing
        // Update managed session's tokenUsage with latest context size
        if (event.usage) {
          if (!managed.tokenUsage) {
            managed.tokenUsage = {
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              contextTokens: 0,
              costUsd: 0,
            }
          }
          // Update only inputTokens (current context size) - other fields accumulate on complete
          managed.tokenUsage.inputTokens = event.usage.inputTokens
          if (event.usage.contextWindow) {
            managed.tokenUsage.contextWindow = event.usage.contextWindow
          }

          // Send to renderer for immediate UI update
          this.sendEvent({
            type: 'usage_update',
            sessionId: managed.id,
            tokenUsage: {
              inputTokens: event.usage.inputTokens,
              contextWindow: event.usage.contextWindow,
              contextUsage: managed.tokenUsage.contextUsage,
            },
          }, workspaceId)
        }
        break

      case 'steer_undelivered':
        this.recoverUndeliveredSteer(managed, event)
        break

      // Note: working_directory_changed is user-initiated only (via updateWorkingDirectory),
      // the agent no longer has a change_working_directory tool
    }
  }

  private readonly turnCompleteListeners = new Set<(sessionId: string) => void>()

  onTurnComplete(listener: (sessionId: string) => void): () => void {
    this.turnCompleteListeners.add(listener)
    return () => this.turnCompleteListeners.delete(listener)
  }

  /** `exclude`: a client id that doesn't get it. */
  private sendEvent(event: SessionEvent, workspaceId?: string, exclude?: string): void {
    if (event.type === 'complete') {
      for (const listener of this.turnCompleteListeners) {
        try {
          listener(event.sessionId)
        } catch (error) {
          sessionLog.warn('turn-complete listener failed:', error)
        }
      }
    }
    if (!this.eventSink) {
      sessionLog.warn('Cannot send event - no event sink')
      return
    }

    if (!workspaceId) {
      sessionLog.warn(`Cannot send ${event.type} event - no workspaceId`)
      return
    }

    this.eventSink(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId, ...(exclude && { exclude }) }, event)
  }

  /**
   * Queue a text delta for batched sending (performance optimization)
   * Instead of sending 50+ IPC events per second, batches deltas and flushes every 50ms
   */
  private queueDelta(sessionId: string, workspaceId: string, delta: string, turnId?: string): void {
    const existing = this.pendingDeltas.get(sessionId)
    if (existing) {
      // Append to existing batch
      existing.delta += delta
      // Keep the latest turnId (should be the same, but just in case)
      if (turnId) existing.turnId = turnId
    } else {
      // Start new batch
      this.pendingDeltas.set(sessionId, { delta, turnId })
    }

    // Schedule flush if not already scheduled
    if (!this.deltaFlushTimers.has(sessionId)) {
      const timer = setTimeout(() => {
        this.flushDelta(sessionId, workspaceId)
      }, DELTA_BATCH_INTERVAL_MS)
      this.deltaFlushTimers.set(sessionId, timer)
    }
  }

  /** Remove a failed assistant's unsent batch without affecting another stream. */
  private discardDelta(sessionId: string, turnId: string): void {
    if (this.pendingDeltas.get(sessionId)?.turnId !== turnId) return
    const timer = this.deltaFlushTimers.get(sessionId)
    if (timer) clearTimeout(timer)
    this.deltaFlushTimers.delete(sessionId)
    this.pendingDeltas.delete(sessionId)
  }

  /**
   * Flush any pending deltas for a session (sends batched IPC event)
   * Called on timer or when streaming ends (text_complete)
   */
  private flushDelta(sessionId: string, workspaceId: string): void {
    // Clear the timer
    const timer = this.deltaFlushTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.deltaFlushTimers.delete(sessionId)
    }

    // Send batched delta if any
    const pending = this.pendingDeltas.get(sessionId)
    if (pending && pending.delta) {
      this.sendEvent({
        type: 'text_delta',
        sessionId,
        delta: pending.delta,
        turnId: pending.turnId
      }, workspaceId)
      this.pendingDeltas.delete(sessionId)
    }
  }

  /**
   * Execute a prompt automation by creating a new session and sending the prompt.
   *
   * The options-object form replaced the previous positional-args signature
   * once the param list outgrew readability — `thinkingLevel` was the trigger.
   * When `thinkingLevel` is omitted, `createSession` falls back to the
   * workspace default (then DEFAULT_THINKING_LEVEL).
   */
  async executePromptAutomation(
    input: ExecutePromptAutomationInput,
  ): Promise<{ sessionId: string }> {
    const {
      workspaceId,
      workspaceRootPath,
      prompt,
      labels,
      projectId,
      permissionMode,
      mentions,
      llmConnection,
      model,
      thinkingLevel,
      automationName,
      automationId,
      triggerEvent,
      chainDepth,
      telegramTopic,
      waitForCompletion,
    } = input

    // Warn if llmConnection was specified but doesn't resolve
    if (llmConnection) {
      const connection = resolveSessionConnection(llmConnection)
      if (!connection) {
        sessionLog.warn(`[Automations] llmConnection "${llmConnection}" not found, using default`)
      }
    }

    // The automation's project, if it still exists: createSession throws for an explicit
    // project it can't find, and a deleted project shouldn't stop the automation.
    let resolvedProjectId: string | undefined
    if (projectId) {
      const { loadProjectById } = await import('@craft-agent/shared/projects')
      if (loadProjectById(workspaceRootPath, projectId)) {
        resolvedProjectId = projectId
      } else {
        sessionLog.warn(`[Automations] project "${projectId}" of ${automationName ?? 'automation'} not found, creating the session without a project`)
      }
    }

    // Resolve @mentions to source/skill slugs
    const resolved = mentions ? this.resolveAutomationMentions(workspaceRootPath, mentions) : undefined

    // Ensure labels exist in workspace config before assigning to session
    const resolvedLabels = labels?.length
      ? ensureLabelsExist(workspaceRootPath, labels)
      : labels

    // Use automation name if provided, otherwise fall back to prompt snippet
    const fallback = `Automation: ${prompt.slice(0, 50)}${prompt.length > 50 ? '...' : ''}`
    const sessionName = automationName || fallback

    // Create a new session for this automation (in the project's working directory, if any)
    const session = await this.createSession(workspaceId, {
      name: sessionName,
      labels: resolvedLabels,
      permissionMode: permissionMode || 'safe',
      enabledSourceSlugs: resolved?.sourceSlugs,
      llmConnection,
      model,
      thinkingLevel,
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
    })

    // Populate triggeredBy metadata so title generation is explicitly skipped
    // and the session is identifiable as automation-initiated after reload
    const managed = this.sessions.get(session.id)
    if (managed) {
      managed.triggeredBy = { automationName, automationId, event: triggerEvent, depth: chainDepth ?? 1, timestamp: Date.now() }
      this.persistSession(managed)
    }

    // (session_created is emitted by createSession above; triggeredBy is set synchronously
    // before the renderer's hydrate round-trip resolves, so it is observed.)

    // Bind the new session to its Telegram forum topic if the matcher
    // declared `telegramTopic`. Done before `sendMessage` so the first
    // assistant tokens already route through the bound topic. Failure
    // is logged inside the binder; the session continues unbound.
    if (this.automationBinder && telegramTopic && telegramTopic.trim().length > 0) {
      try {
        await this.automationBinder({
          workspaceId,
          sessionId: session.id,
          topicName: telegramTopic.trim(),
        })
      } catch (err) {
        sessionLog.warn('[Automations] automation binder threw', {
          sessionId: session.id,
          telegramTopic,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // Send the prompt.
    // Test runs pass `waitForCompletion: false` so we return as soon as the
    // session exists and the prompt is dispatched — otherwise the RPC blocks
    // until the entire turn (including tool calls) finishes and trips the 30s
    // client timeout (craft-agents-oss#943). The session streams live either
    // way; a background failure surfaces in the session UI and is logged here.
    if (waitForCompletion === false) {
      void this.sendMessage(session.id, prompt, undefined, undefined, {
        skillSlugs: resolved?.skillSlugs,
      }).catch((err) => {
        sessionLog.error('[Automations] background sendMessage failed for test run', {
          sessionId: session.id,
          error: err instanceof Error ? err.message : String(err),
        })
      })
      return { sessionId: session.id }
    }

    await this.sendMessage(session.id, prompt, undefined, undefined, {
      skillSlugs: resolved?.skillSlugs,
    })

    return { sessionId: session.id }
  }

  /**
   * Resolve @mentions in automation prompts to source and skill slugs
   */
  private resolveAutomationMentions(workspaceRootPath: string, mentions: string[]): { sourceSlugs: string[]; skillSlugs: string[] } | undefined {
    const sources = loadWorkspaceSources(workspaceRootPath)
    const skills = loadAllSkills(workspaceRootPath)
    const sourceSlugs: string[] = []
    const skillSlugs: string[] = []

    for (const mention of mentions) {
      if (sources.some(s => s.config.slug === mention)) {
        sourceSlugs.push(mention)
      } else if (skills.some(s => s.slug === mention)) {
        skillSlugs.push(mention)
      } else {
        sessionLog.warn(`[Automations] Unknown mention: @${mention}`)
      }
    }

    return (sourceSlugs.length > 0 || skillSlugs.length > 0) ? { sourceSlugs, skillSlugs } : undefined
  }

  // ============================================
  // Export / Import / Dispatch
  // ============================================

  /**
   * Summarize a session's conversation for a handoff into a fresh session: remote transfer and
   * "continue in a new session" (coding mode switch). Null when there is nothing to summarize.
   */
  private async generateSessionHandoffSummary(managed: ManagedSession): Promise<string | null> {
    await this.ensureMessagesLoaded(managed)

    const messages = managed.messages
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .filter(m => !m.isIntermediate)
      .map(m => ({
        type: m.role as 'user' | 'assistant',
        content: m.content,
      }))

    if (messages.length === 0) return null

    const agent = this.createUtilityAgent(managed.workspace, {
      id: `${managed.id}-remote-transfer-summary`,
      llmConnection: managed.llmConnection,
      model: managed.model,
      managed,
    })
    try {
      // On the session's own connection or not at all: without postInit the CLI started from
      // process.env, which holds another session's credentials, or none (the user's own login).
      const { authInjected, authWarning } = await agent.postInit()
      if (!authInjected) {
        sessionLog.warn(`[handoff] No summary for ${managed.id}: ${authWarning ?? 'no credentials'}`)
        return null
      }
      return await generateConversationSummary(messages, agent.runMiniCompletion.bind(agent))
    } finally {
      agent.destroy()
    }
  }

  /**
   * One completion outside any session, for Crafty's Rewrite and Translate: a throwaway agent on
   * the given connection (else the workspace's default) and its mini model, with no tools,
   * destroyed after. Nothing is stored, and no session appears in the list.
   */
  async runUtilityCompletion(
    workspaceId: string,
    prompt: string,
    options: { llmConnection?: string; model?: string } = {},
  ): Promise<string> {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace ${workspaceId} not found`)
    const agent = this.createUtilityAgent(workspace, { id: `utility-${randomUUID()}`, ...options })
    try {
      // As for handoff summaries: without postInit the CLI would run on process.env's credentials
      const { authInjected, authWarning } = await agent.postInit()
      if (!authInjected) throw new Error(authWarning ?? 'This connection has no credentials.')
      const text = await agent.runMiniCompletion(prompt)
      if (!text) throw new Error('The model returned no text.')
      return text
    } finally {
      agent.destroy()
    }
  }

  /**
   * A throwaway agent for one completion (a handoff summary, Crafty's one-shots): the connection
   * resolved as for a session, its mini model, headless. `managed` is the session it works for,
   * if any (its folders and permission mode). The caller runs `postInit()` and destroys it.
   */
  private createUtilityAgent(
    workspace: ManagedSession['workspace'],
    options: { id: string; llmConnection?: string; model?: string; managed?: ManagedSession },
  ): AgentInstance {
    const workspaceRootPath = workspace.rootPath
    const wsConfig = loadWorkspaceConfig(workspaceRootPath)
    const backendContext = resolveBackendContext({
      sessionConnectionSlug: options.llmConnection,
      workspaceDefaultConnectionSlug: wsConfig?.defaults?.defaultLlmConnection,
      managedModel: options.model || wsConfig?.defaults?.model,
    })

    const miniModel = backendContext.connection
      ? (getMiniModel(backendContext.connection) ?? backendContext.connection.defaultModel ?? getDefaultSummarizationModel())
      : getDefaultSummarizationModel()

    const envOverrides: Record<string, string> = {
      CRAFT_WORKSPACE_PATH: workspaceRootPath,
      ...(miniModel ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: miniModel } : {}),
    }

    const managed = options.managed
    return createBackendFromResolvedContext({
      context: backendContext,
      hostRuntime: buildBackendHostRuntimeContext(),
      coreConfig: {
        workspace,
        session: {
          id: options.id,
          workspaceRootPath,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          workingDirectory: managed?.workingDirectory,
          sdkCwd: managed?.sdkCwd,
          model: options.model,
          llmConnection: options.llmConnection,
          permissionMode: managed?.permissionMode,
          previousPermissionMode: managed?.previousPermissionMode,
        },
        miniModel,
        envOverrides,
        isHeadless: true,
      },
      providerOptions: { piAuthProvider: backendContext.connection?.piAuthProvider },
    })
  }

  async exportRemoteSessionTransfer(sessionId: string, workspaceId: string): Promise<RemoteSessionTransferPayload | null> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`[dispatch] Cannot export remote transfer: ${sessionId} not found`)
      return null
    }

    if (managed.workspace.id !== workspaceId) {
      sessionLog.warn(`[dispatch] Session ${sessionId} does not belong to workspace ${workspaceId}`)
      return null
    }

    if (managed.isProcessing) {
      sessionLog.warn(`[dispatch] Cannot export remote transfer ${sessionId}: still processing`)
      return null
    }

    this.persistSession(managed)
    await sessionPersistenceQueue.flush(sessionId)

    const summary = await this.generateSessionHandoffSummary(managed)
    if (!summary) {
      sessionLog.warn(`[dispatch] Failed to generate remote transfer summary for ${sessionId}`)
      return null
    }

    return {
      sourceSessionId: managed.id,
      name: managed.name,
      sessionStatus: managed.sessionStatus,
      labels: managed.labels,
      permissionMode: managed.permissionMode,
      summary,
    }
  }

  async importRemoteSessionTransfer(
    workspaceId: string,
    payload: RemoteSessionTransferPayload,
  ): Promise<ImportRemoteSessionTransferResult> {
    if (!payload || typeof payload !== 'object' || typeof payload.summary !== 'string' || !payload.summary.trim()) {
      throw new Error('Invalid remote session transfer payload')
    }

    const session = await this.createSession(workspaceId, {
      name: payload.name,
      permissionMode: payload.permissionMode,
      sessionStatus: payload.sessionStatus,
      labels: payload.labels,
    })

    const managed = this.sessions.get(session.id)
    if (!managed) {
      throw new Error(`Transferred session ${session.id} was not created`)
    }

    managed.transferredSessionSummary = payload.summary.trim()
    managed.transferredSessionSummaryApplied = false
    this.persistSession(managed)
    await sessionPersistenceQueue.flush(session.id)

    return { sessionId: session.id }
  }

  /**
   * Export a session as a portable SessionBundle.
   *
   * Steps:
   * 1. Validate session exists and resolve its workspace
   * 2. If session is processing, refuse (caller must stop it first)
   * 3. Flush pending persistence writes
   * 4. Serialize session directory into a bundle
   */
  async exportSession(sessionId: string, workspaceId: string): Promise<SessionBundle | null> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`[dispatch] Cannot export session: ${sessionId} not found`)
      return null
    }

    if (managed.workspace.id !== workspaceId) {
      sessionLog.warn(`[dispatch] Session ${sessionId} does not belong to workspace ${workspaceId}`)
      return null
    }

    if (managed.isProcessing) {
      sessionLog.warn(`[dispatch] Cannot export session ${sessionId}: still processing`)
      return null
    }

    // Flush pending writes to ensure JSONL is up to date
    this.persistSession(managed)
    await sessionPersistenceQueue.flush(sessionId)

    const bundle = serializeSession(managed.workspace.rootPath, sessionId)
    if (!bundle) {
      sessionLog.error(`[dispatch] Failed to serialize session ${sessionId}`)
      return null
    }

    return bundle
  }

  /**
   * Import a session bundle into a target workspace.
   *
   * Steps:
   * 1. Validate bundle structure and target workspace
   * 2. Generate new session ID (fork) or use original (move)
   * 3. Create session directory and write JSONL + files
   * 4. Register session in-memory
   * 5. Emit session_created event
   * 6. Return new session ID and compatibility warnings
   */
  async importSession(
    workspaceId: string,
    bundle: SessionBundle,
    mode: DispatchMode,
  ): Promise<{ sessionId: string; warnings?: string[] }> {
    sessionLog.info(`[import] Starting import: workspaceId=${workspaceId}, mode=${mode}, bundleSessionId=${bundle?.session?.header?.id ?? 'unknown'}, files=${bundle?.files?.length ?? 0}`)

    if (!validateBundle(bundle)) {
      throw new Error('Invalid session bundle')
    }

    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) {
      throw new Error(`Workspace ${workspaceId} not found`)
    }

    sessionLog.info(`[import] Target workspace: "${workspace.name}" at ${workspace.rootPath}`)

    const warnings: string[] = []
    const workspaceRootPath = workspace.rootPath

    // Determine session ID
    const sessionId = mode === 'move'
      ? bundle.session.header.id
      : generateSessionId(workspaceRootPath)

    // Check for ID collision on move
    if (mode === 'move' && this.sessions.has(sessionId)) {
      throw new Error(`Session ${sessionId} already exists in target workspace`)
    }

    // Create session directory with all subdirectories
    const sessionDir = ensureSessionDir(workspaceRootPath, sessionId)

    // Build the stored session from bundle data
    const header = bundle.session.header
    const storedSession: StoredSession = {
      id: sessionId,
      workspaceRootPath,
      sdkSessionId: header.sdkSessionId, // Preserved initially; fork logic below may clear it
      // Always regenerate sdkCwd for the target workspace.
      // The source sdkCwd points to a path on the originating server
      // which doesn't exist here (cross-server transfer).
      sdkCwd: getSessionStoragePath(workspaceRootPath, sessionId),
      name: header.name,
      createdAt: header.createdAt,
      lastUsedAt: Date.now(),
      lastMessageAt: header.lastMessageAt,
      isFlagged: header.isFlagged,
      permissionMode: header.permissionMode,
      previousPermissionMode: header.previousPermissionMode,
      sessionStatus: header.sessionStatus,
      labels: this.canonicalLabels(workspaceRootPath, header.labels),
      enabledSourceSlugs: header.enabledSourceSlugs,
      workingDirectory: header.workingDirectory,
      model: header.model,
      llmConnection: header.llmConnection,
      connectionLocked: header.connectionLocked,
      thinkingLevel: header.thinkingLevel,
      // Keeps the SDK session (and its pinned prompt/tool profile) when not forked, so the mode travels with it
      codingMode: header.codingMode,
      hidden: header.hidden,
      transferredSessionSummary: header.transferredSessionSummary,
      transferredSessionSummaryApplied: header.transferredSessionSummaryApplied,
      messages: bundle.session.messages,
      tokenUsage: header.tokenUsage ?? DEFAULT_TOKEN_USAGE,
    }

    // Fork-specific: set up SDK branching if branchInfo provided
    if (mode === 'fork' && bundle.branchInfo) {
      storedSession.branchFromSdkSessionId = bundle.branchInfo.sdkSessionId
      storedSession.branchFromSdkTurnId = bundle.branchInfo.sdkTurnId
      storedSession.branchFromSdkCwd = bundle.branchInfo.sdkCwd
    }

    // Fork-specific: clear sharing state and attempt resume-first strategy
    if (mode === 'fork') {
      storedSession.sharedUrl = undefined
      storedSession.sharedId = undefined

      // Resume-first: try to find a compatible LLM connection on the target workspace.
      // If found and the session has an sdkSessionId, preserve it for API-level resume.
      // If not, clear SDK state and fall back to transferred session summary.
      const sourceProviderType = header.llmConnection
        ? getLlmConnection(header.llmConnection)?.providerType
        : undefined
      const compatibleConnection = sourceProviderType
        ? this.findCompatibleLlmConnection(workspaceRootPath, sourceProviderType)
        : null

      if (compatibleConnection && storedSession.sdkSessionId) {
        // Resume path: compatible credentials exist — preserve SDK session ID
        sessionLog.info(`[import] Fork: compatible ${sourceProviderType} connection "${compatibleConnection}" found — preserving sdkSessionId for resume`)
        storedSession.llmConnection = compatibleConnection
        storedSession.connectionLocked = false
      } else {
        // Summary path: no compatible connection or no SDK session — clear for fresh start
        if (storedSession.llmConnection) {
          sessionLog.info(`[import] Fork: no compatible ${sourceProviderType ?? 'unknown'} connection — clearing, will use summary context`)
        }
        storedSession.sdkSessionId = undefined
        storedSession.llmConnection = undefined
        storedSession.connectionLocked = false
      }
      // Clear thinking level so the session inherits the workspace default
      storedSession.thinkingLevel = undefined
      // Clear working directory — the source path won't exist on a different server.
      // The user can set a new cwd after the session is transferred.
      storedSession.workingDirectory = undefined
    }

    // Check source compatibility (before writing JSONL so fixes are persisted)
    if (storedSession.enabledSourceSlugs?.length) {
      const availableSources = loadWorkspaceSources(workspaceRootPath)
      const availableSlugs = new Set(availableSources.map(s => s.config.slug))
      const missingSources = storedSession.enabledSourceSlugs.filter(s => !availableSlugs.has(s))
      if (missingSources.length > 0) {
        sessionLog.warn(`[import] Sources not available: ${missingSources.join(', ')}`)
        warnings.push(`Sources not available in target workspace: ${missingSources.join(', ')}`)
      }
    }

    // Check LLM connection compatibility for move mode (fork already cleared above)
    if (mode === 'move' && storedSession.llmConnection) {
      sessionLog.info(`[import] Checking LLM connection: "${storedSession.llmConnection}"`)
      const conn = resolveSessionConnection(storedSession.llmConnection, undefined)
      if (!conn) {
        sessionLog.warn(`[import] LLM connection "${storedSession.llmConnection}" not found — clearing to use default`)
        warnings.push(`LLM connection "${storedSession.llmConnection}" not found in target — session will use default`)
        storedSession.llmConnection = undefined
        storedSession.connectionLocked = false
      } else {
        sessionLog.info(`[import] LLM connection "${storedSession.llmConnection}" resolved OK`)
      }
    } else if (mode === 'move' && !storedSession.llmConnection) {
      sessionLog.info('[import] No LLM connection in bundle — will use default')
    }

    // Write JSONL file (after compatibility checks so remapped values are persisted)
    const sessionFile = getSessionFilePath(workspaceRootPath, sessionId)
    sessionLog.info(`[import] Writing JSONL: ${sessionFile} (llmConnection=${storedSession.llmConnection ?? 'default'}, messages=${storedSession.messages.length})`)
    writeSessionJsonl(sessionFile, storedSession)

    // Write all bundle files (attachments, plans, data, downloads, etc.)
    // Uses restoreFiles() for path traversal, size, and base64 validation.
    restoreFiles(sessionDir, bundle.files)

    // Register in-memory — pass session metadata without messages to avoid
    // StoredMessage[] vs Message[] type mismatch, then convert messages separately
    const { messages: bundleMessages, ...sessionMeta } = storedSession
    const managed = createManagedSession(sessionMeta, workspace, {
      messagesLoaded: true,
      workingDirectory: storedSession.workingDirectory,
    })
    managed.messages = bundleMessages.map(storedToMessage)

    setPermissionMode(sessionId, managed.permissionMode ?? 'ask', { changedBy: 'restore' })
    if (managed.previousPermissionMode) {
      hydratePreviousPermissionMode(sessionId, managed.previousPermissionMode)
    }

    this.sessions.set(sessionId, managed)

    // Initialize automation metadata
    const automationSystem = this.automationSystems.get(workspaceRootPath)
    if (automationSystem) {
      automationSystem.setInitialSessionMetadata(sessionId, {
        permissionMode: storedSession.permissionMode,
        labels: storedSession.labels,
        isFlagged: storedSession.isFlagged,
        sessionStatus: storedSession.sessionStatus,
        sessionName: managed.name,
      })
    }

    // Built by hand (not via createSession), so announce it explicitly.
    this.notifySessionCreated(workspaceId, sessionId)

    sessionLog.info(`[import] Complete: sessionId=${sessionId}, transferredSummary=${managed.transferredSessionSummary ? `${managed.transferredSessionSummary.length} chars` : 'none'}, applied=${managed.transferredSessionSummaryApplied}, warnings=${warnings.length > 0 ? warnings.join('; ') : 'none'}`)
    return { sessionId, warnings: warnings.length > 0 ? warnings : undefined }
  }

  /**
   * Find an LLM connection on this server that matches the given provider type.
   * Checks workspace default first, then falls back to any matching connection.
   */
  private findCompatibleLlmConnection(workspaceRootPath: string, providerType: string): string | null {
    const wsConfig = loadWorkspaceConfig(workspaceRootPath)
    const defaultSlug = wsConfig?.defaults?.defaultLlmConnection
    if (defaultSlug) {
      const conn = getLlmConnection(defaultSlug)
      if (conn?.providerType === providerType) return defaultSlug
    }
    // Fall back: any connection with matching provider type
    const connections = getLlmConnections()
    const match = connections.find(c => c.providerType === providerType)
    return match?.slug ?? null
  }

  /**
   * Clean up all resources held by the SessionManager.
   * Should be called on app shutdown to prevent resource leaks.
   */
  /**
   * Release the agent runtime (CLI subprocess, MCP pool) of sessions idle for longer than
   * CRAFT_IDLE_AGENT_RELEASE_MIN minutes. With the keep-alive default each session keeps its
   * subprocess for its whole life; on a long-running server they accumulate (we measured
   * 38 subprocesses, about 150 MB each). Off unless the variable is set to a positive number.
   * The agent is recreated lazily on the next message and resumes from its SDK session, exactly
   * like after a server restart.
   */
  private startIdleAgentRelease(): void {
    const minutes = Number(process.env.CRAFT_IDLE_AGENT_RELEASE_MIN ?? '0')
    if (!Number.isFinite(minutes) || minutes <= 0 || this.idleReleaseTimer) return
    const thresholdMs = minutes * 60_000
    const sweepMs = Math.min(5 * 60_000, thresholdMs)
    this.idleReleaseTimer = setInterval(() => {
      void this.releaseIdleAgents(thresholdMs).catch(err =>
        sessionLog.warn(`[idle-release] sweep failed: ${err instanceof Error ? err.message : err}`))
    }, sweepMs)
    this.idleReleaseTimer.unref?.()
    sessionLog.info(`[idle-release] enabled: agent runtime released after ${minutes} min without activity`)
  }

  /** One sweep of the idle release. A session is skipped while anything could still need its runtime. */
  private async releaseIdleAgents(thresholdMs: number): Promise<number> {
    const now = Date.now()
    let released = 0
    for (const managed of this.sessions.values()) {
      if (!managed.agent) { this.idleBusySeenAt.delete(managed.id); continue }
      const busy =
        managed.isProcessing ||
        managed.agent.isProcessing?.() === true ||
        (managed.agent as { isCompactionInFlight?: () => boolean }).isCompactionInFlight?.() === true ||
        managed.messageQueue.length > 0 ||
        (managed.pendingQueueReplays ?? 0) > 0 ||
        this.agentRefreshLocks.has(managed.id) ||
        [...managed.backgroundTaskRegistry.values()].some(t => t.status === 'running')
      if (busy) { this.idleBusySeenAt.set(managed.id, now); continue }
      const lastActive = Math.max(managed.lastMessageAt ?? 0, this.idleBusySeenAt.get(managed.id) ?? 0)
      if (now - lastActive < thresholdMs) continue
      await this.disposeManagedAgentRuntime(managed, 'idle-release')
      this.idleBusySeenAt.delete(managed.id)
      released++
      sessionLog.info(`[idle-release] released agent runtime for ${managed.id} (idle ${Math.round((now - lastActive) / 60_000)} min)`)
    }
    if (released) sessionLog.info(`[idle-release] ${released} agent runtime(s) released`)
    return released
  }

  cleanup(): void {
    sessionLog.info('Cleaning up resources...')
    if (this.idleReleaseTimer) { clearInterval(this.idleReleaseTimer); this.idleReleaseTimer = null }

    if (this.runtimeReleaseTimer) {
      clearInterval(this.runtimeReleaseTimer)
      this.runtimeReleaseTimer = null
    }

    // Stop all ConfigWatchers (file system watchers)
    for (const [path, watcher] of this.configWatchers) {
      watcher.stop()
      sessionLog.info(`Stopped config watcher for ${path}`)
    }
    this.configWatchers.clear()

    // Dispose all AutomationSystems (includes scheduler, handlers, and event loggers)
    for (const [workspacePath, automationSystem] of this.automationSystems) {
      try {
        automationSystem.dispose()
        sessionLog.info(`Disposed AutomationSystem for ${workspacePath}`)
      } catch (error) {
        sessionLog.error(`Failed to dispose AutomationSystem for ${workspacePath}:`, error)
      }
    }
    this.automationSystems.clear()

    // Clear all pending delta flush timers
    for (const [sessionId, timer] of this.deltaFlushTimers) {
      clearTimeout(timer)
    }
    this.deltaFlushTimers.clear()
    this.pendingDeltas.clear()

    // Clear pending credential resolvers (they won't be resolved, but prevents memory leak)
    this.pendingCredentialResolvers.clear()
    this.pendingPermissionRequests.clear()
    this.adminRememberApprovals.clear()

    // Clean up session-scoped tool callbacks for all sessions
    for (const sessionId of this.sessions.keys()) {
      unregisterSessionScopedToolCallbacks(sessionId)
    }

    sessionLog.info('Cleanup complete')
  }
}
