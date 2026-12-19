import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Workspace } from '@craft-agent/shared/config'
import type { AgentCarryOverState } from '@craft-agent/shared/agent'
import { loadSession } from '@craft-agent/shared/sessions'
import * as backendFactory from '../../../shared/src/agent/backend/factory.ts'
import { createManagedSession, SessionManager } from './SessionManager'
import { ATTENDED_RUNTIME_IDLE_MS, UNATTENDED_RUNTIME_IDLE_MS } from './runtime-release'

type ManagedSession = ReturnType<typeof createManagedSession>
type SentEvent = { type: string } & Record<string, unknown>
type Internals = {
  sessions: Map<string, ManagedSession>
  reserveAdmission: (id: string) => { ready: Promise<void>; release: () => void }
  sendEvent: (event: SentEvent, workspaceId?: string) => void
  emitUnreadSummaryChanged: () => void
  activeViewingSession: Map<string, string>
  pendingPermissionRequests: Map<string, { sessionId: string }>
  beginTurnLoop: (agent: unknown) => void
  endTurnLoop: (agent: unknown) => void
  hasTurnLoop: (agent: unknown) => boolean
  releaseIdleRuntime: (managed: ManagedSession, trigger: 'idle' | 'archived', now?: number) => Promise<boolean>
  attemptAuthRetry: (sessionId: string, managed: ManagedSession, workspaceId: string) => boolean
  sendMessage: (...args: unknown[]) => Promise<void>
}

const automation = { triggeredBy: { automationName: 'Reply guard', automationId: 'reply-guard' } }
const day = 24 * 60 * 60_000
const carryOver: AgentCarryOverState = {
  alwaysAllowedCommands: ['git status'],
  alwaysAllowedDomains: ['example.com'],
  seenSources: { known: ['github'], featuresShown: [] },
}

/** Like ClaudeAgent with keep-alive: its CLI stays up between turns, and it reports processing all along. */
function keepAliveAgent() {
  const agent = {
    disposed: 0,
    isProcessing: () => true,
    dispose: () => { agent.disposed++ },
    getCarryOverState: () => carryOver,
  }
  return agent
}

function fixture(rootPath: string, overrides: Partial<ManagedSession> = {}) {
  const sm = new SessionManager()
  const internals = sm as unknown as Internals
  const workspace: Workspace = { id: 'ws-idle', slug: 'idle', name: 'Idle', rootPath, createdAt: Date.now() }
  const managed = createManagedSession(
    { id: `idle-${Math.random().toString(36).slice(2, 8)}`, sdkSessionId: 'sdk-transcript' },
    workspace,
    { messages: [], messagesLoaded: true, ...overrides },
  )
  internals.sessions.set(managed.id, managed)
  const events: SentEvent[] = []
  internals.sendEvent = event => { events.push(event) }
  internals.emitUnreadSummaryChanged = () => {}

  const agent = keepAliveAgent()
  const pool = { disconnected: 0, disconnectAll: async () => { pool.disconnected++ } }
  const poolServer = { stopped: 0, stop: async () => { poolServer.stopped++ } }
  managed.agent = agent as unknown as ManagedSession['agent']
  managed.mcpPool = pool as unknown as ManagedSession['mcpPool']
  managed.poolServer = poolServer as unknown as ManagedSession['poolServer']
  const lastTurnEnd = Date.now()
  managed.lastRuntimeActivityAt = lastTurnEnd
  return { sm, internals, managed, agent, pool, poolServer, events, lastTurnEnd }
}

/** Lets the releases a sweep or an archive started run: each waits for its admission slot. */
const settle = () => new Promise(resolve => setTimeout(resolve, 5))

describe('release idle agent runtimes', () => {
  let rootPath: string

  beforeEach(() => {
    rootPath = mkdtempSync(join(tmpdir(), 'craft-idle-runtime-'))
  })
  afterEach(() => {
    rmSync(rootPath, { recursive: true, force: true })
  })

  it('releases an automation run\'s CLI, MCP pool and pool server a few minutes after the run', async () => {
    const { sm, managed, agent, pool, poolServer, lastTurnEnd } = fixture(rootPath, automation)

    sm.releaseIdleRuntimes(lastTurnEnd + UNATTENDED_RUNTIME_IDLE_MS - 1)
    await settle()
    expect(agent.disposed).toBe(0)

    sm.releaseIdleRuntimes(lastTurnEnd + UNATTENDED_RUNTIME_IDLE_MS)
    await settle()
    expect(agent.disposed).toBe(1)
    expect(pool.disconnected).toBe(1)
    expect(poolServer.stopped).toBe(1)
    expect(managed.agent).toBeNull()
    expect(managed.mcpPool).toBeUndefined()
    expect(managed.poolServer).toBeUndefined()
    // The session's next agent takes over what this one held in memory
    expect(managed.agentCarryOver).toEqual(carryOver)
  })

  it('gives chats, and automation sessions someone is viewing, half an hour', async () => {
    const chat = fixture(rootPath)
    chat.sm.releaseIdleRuntimes(chat.lastTurnEnd + UNATTENDED_RUNTIME_IDLE_MS)
    await settle()
    expect(chat.agent.disposed).toBe(0)
    chat.sm.releaseIdleRuntimes(chat.lastTurnEnd + ATTENDED_RUNTIME_IDLE_MS)
    await settle()
    expect(chat.agent.disposed).toBe(1)

    const viewed = fixture(rootPath, automation)
    viewed.internals.activeViewingSession.set(viewed.managed.workspace.id, viewed.managed.id)
    viewed.sm.releaseIdleRuntimes(viewed.lastTurnEnd + UNATTENDED_RUNTIME_IDLE_MS)
    await settle()
    expect(viewed.agent.disposed).toBe(0)
  })

  it('keeps the runtime while background work or a draining turn needs it', async () => {
    const background = fixture(rootPath, automation)
    background.managed.backgroundTaskRegistry.set('shell-1', { taskId: 'shell-1', status: 'running', kind: 'shell', startTime: 0 })
    const draining = fixture(rootPath, automation)
    draining.internals.beginTurnLoop(draining.agent)

    for (const { sm, lastTurnEnd } of [background, draining]) sm.releaseIdleRuntimes(lastTurnEnd + day)
    await settle()
    for (const { agent } of [background, draining]) expect(agent.disposed).toBe(0)

    // Once they are done, the sessions go like any other
    background.managed.backgroundTaskRegistry.get('shell-1')!.status = 'completed'
    draining.internals.endTurnLoop(draining.agent)
    for (const { sm, lastTurnEnd } of [background, draining]) sm.releaseIdleRuntimes(lastTurnEnd + day)
    await settle()
    expect(background.agent.disposed).toBe(1)
    expect(draining.agent.disposed).toBe(1)
  })

  it('does not keep the runtime for a prompt a Stop left open, and withdraws its card', async () => {
    const { sm, internals, managed, agent, events, lastTurnEnd } = fixture(rootPath)
    internals.pendingPermissionRequests.set('perm-left-open', { sessionId: managed.id })
    internals.pendingPermissionRequests.set('perm-other-session', { sessionId: 'another-session' })

    sm.releaseIdleRuntimes(lastTurnEnd + ATTENDED_RUNTIME_IDLE_MS)
    await settle()

    expect(agent.disposed).toBe(1)
    expect([...internals.pendingPermissionRequests.keys()]).toEqual(['perm-other-session'])
    expect(events).toContainEqual({ type: 'permission_resolved', sessionId: managed.id, requestId: 'perm-left-open', allowed: false })
  })

  it('lets a send reserved before the release run first, and keeps the runtime for its turn', async () => {
    const { internals, managed, agent, lastTurnEnd } = fixture(rootPath, automation)
    const send = internals.reserveAdmission(managed.id)
    const releasing = internals.releaseIdleRuntime(managed, 'idle', lastTurnEnd + day)

    await send.ready
    managed.isProcessing = true // the send's turn has claimed the session
    send.release()

    expect(await releasing).toBe(false)
    expect(agent.disposed).toBe(0)
  })

  it('releases the runtime when the session is archived, and archiving it again changes nothing', async () => {
    const { sm, managed, agent, events } = fixture(rootPath)

    await sm.archiveSession(managed.id)
    await settle()
    expect(agent.disposed).toBe(1)
    expect(managed.agent).toBeNull()
    expect(events.map(e => e.type)).toEqual(['session_archived'])
    expect(loadSession(rootPath, managed.id)?.isArchived).toBe(true)
    const archivedAt = managed.archivedAt

    await sm.archiveSession(managed.id)
    expect(events.map(e => e.type)).toEqual(['session_archived'])
    expect(managed.archivedAt).toBe(archivedAt)

    await sm.unarchiveSession(managed.id)
    await sm.unarchiveSession(managed.id)
    expect(events.map(e => e.type)).toEqual(['session_archived', 'session_unarchived'])
    expect(loadSession(rootPath, managed.id)?.isArchived).toBeFalsy()
  })

  it('keeps an archived session\'s runtime while its background agent runs, and releases it after', async () => {
    const { sm, managed, agent } = fixture(rootPath)
    managed.backgroundTaskRegistry.set('agent-1', { taskId: 'agent-1', status: 'running', kind: 'agent', startTime: 0 })

    await sm.archiveSession(managed.id)
    await settle()
    expect(agent.disposed).toBe(0)

    managed.backgroundTaskRegistry.get('agent-1')!.status = 'completed'
    sm.releaseIdleRuntimes()
    await settle()
    expect(agent.disposed).toBe(1)
  })

  it('disposes the agent of a turn that failed on auth, once that turn\'s loop is done with it', async () => {
    const { internals, managed, agent, pool } = fixture(rootPath, { isProcessing: true, lastSentMessage: 'Check the replies' })
    const resent: unknown[][] = []
    internals.sendMessage = async (...args: unknown[]) => { resent.push(args) }
    internals.beginTurnLoop(agent) // the failed turn still drains its events

    expect(internals.attemptAuthRetry(managed.id, managed, managed.workspace.id)).toBe(true)
    await settle()
    expect(agent.disposed).toBe(0)
    expect(resent).toHaveLength(0)

    internals.endTurnLoop(agent)
    await settle()
    // Dropping only the reference leaked the CLI and the MCP pool: the retry builds new ones
    expect(agent.disposed).toBe(1)
    expect(pool.disconnected).toBe(1)
    expect(managed.agent).toBeNull()
    expect(managed.agentCarryOver).toEqual(carryOver)
    expect(resent).toHaveLength(1)
    expect(resent[0]?.[1]).toBe('Check the replies')
  })
})

describe('a turn that still drains its agent', () => {
  let rootPath: string

  beforeEach(() => {
    rootPath = mkdtempSync(join(tmpdir(), 'craft-idle-turn-'))
    spyOn(backendFactory, 'resolveSessionConnection').mockReturnValue({ providerType: 'anthropic', midStreamBehavior: 'queue' } as never)
  })
  afterEach(() => {
    mock.restore()
    rmSync(rootPath, { recursive: true, force: true })
  })

  it('keeps the runtime until the turn loop ends, even once the session reads as idle', async () => {
    const sm = new SessionManager()
    const internals = sm as unknown as Internals
    sm.setEventSink(() => {})
    ;(sm as unknown as { decisionFeatureActive: () => boolean }).decisionFeatureActive = () => false
    ;(sm as unknown as { startPreTurnDecisions: () => Promise<unknown> }).startPreTurnDecisions = async () => ({ thinkingOverride: null, suggestionHint: null })
    const workspace: Workspace = { id: 'ws-idle', slug: 'idle', name: 'Idle', rootPath, createdAt: Date.now() }
    // Named, so the first message doesn't start title generation
    const managed = createManagedSession({ id: 'draining-turn', name: 'Reply guard' }, workspace, { messagesLoaded: true, ...automation })
    internals.sessions.set(managed.id, managed)

    let endTurn!: () => void
    const turnHeld = new Promise<void>(resolve => { endTurn = resolve })
    const agent = {
      disposed: 0,
      dispose: () => { agent.disposed++ },
      isProcessing: () => true,
      getModel: () => 'claude-opus-5-5',
      setAllSources: () => {},
      getSessionId: () => 'sdk-session',
      chat: async function* () {
        await turnHeld
        yield { type: 'complete' }
      },
    }
    ;(sm as unknown as { getOrCreateAgent: () => Promise<unknown> }).getOrCreateAgent = async () => {
      managed.agent = agent as unknown as ManagedSession['agent']
      return agent
    }

    const turn = sm.sendMessage(managed.id, 'Check the replies')
    for (let i = 0; i < 200 && !internals.hasTurnLoop(agent); i++) await settle()
    expect(internals.hasTurnLoop(agent)).toBe(true)

    // A handoff or a forced stop ends processing before the turn's loop settles
    managed.isProcessing = false
    sm.releaseIdleRuntimes(Date.now() + day)
    await settle()
    expect(agent.disposed).toBe(0)

    endTurn()
    await turn
    expect(internals.hasTurnLoop(agent)).toBe(false)
    sm.releaseIdleRuntimes(Date.now() + day)
    await settle()
    expect(agent.disposed).toBe(1)
  })
})
