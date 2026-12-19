import { describe, it, expect, beforeEach } from 'bun:test';
import {
  registerSessionScopedToolCallbacks,
  mergeSessionScopedToolCallbacks,
  unregisterSessionScopedToolCallbacks,
} from '../session-scoped-tools.ts';
import { createClaudeContext } from '../claude-context.ts';
import { attachSessionSelfManagementBindings } from '../session-self-management-bindings.ts';
import type { SessionToolContext, SessionInfo } from '@craft-agent/session-tools-core';
import { SESSION_TOOL_REGISTRY } from '@craft-agent/session-tools-core';

// Minimal noop callbacks for createClaudeContext
const noopPlan = () => {};
const noopAuth = () => {};

/** Helper to create a valid SessionInfo fixture */
function makeSessionInfo(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'test-session',
    name: 'Test Session',
    labels: [],
    status: 'active',
    permissionMode: 'execute',
    createdAt: Date.now(),
    isActive: true,
    ...overrides,
  };
}

function createBaseContext(sessionId: string): SessionToolContext {
  return createClaudeContext({
    sessionId,
    workspacePath: '/tmp/test-workspace',
    workspaceId: 'test-ws',
    onPlanSubmitted: noopPlan,
    onAuthRequest: noopAuth,
  });
}

// ============================================================
// Phase 1 — Regression test: Pi path must support session tools
// ============================================================

describe('Pi session self-management regression (#511)', () => {
  const sessionId = 'test-pi-regression-511';

  beforeEach(() => {
    unregisterSessionScopedToolCallbacks(sessionId);
  });

  it('context WITHOUT bindings has undefined session management properties', () => {
    const ctx = createBaseContext(sessionId);
    // This is the bug: PiAgent creates context without session management
    expect(ctx.setSessionLabels).toBeUndefined();
    expect(ctx.setSessionStatus).toBeUndefined();
    expect(ctx.getSessionInfo).toBeUndefined();
    expect(ctx.listSessions).toBeUndefined();
    expect(ctx.resolveLabels).toBeUndefined();
    expect(ctx.resolveStatus).toBeUndefined();
  });

  it('context WITH bindings resolves callbacks from registry', async () => {
    const ctx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(ctx, sessionId);

    // Register callbacks in the registry (simulates SessionManager)
    const setLabelsCalled: Array<[string | undefined, string[]]> = [];
    const setStatusCalled: Array<[string | undefined, string]> = [];

    registerSessionScopedToolCallbacks(sessionId, {
      setSessionLabelsFn: (sid, labels) => { setLabelsCalled.push([sid, labels]); },
      setSessionStatusFn: (sid, status) => { setStatusCalled.push([sid, status]); },
      getSessionInfoFn: (sid) => makeSessionInfo({ id: sid ?? sessionId }),
      listSessionsFn: () => ({ total: 1, returned: 1, sessions: [] }),
      resolveLabelsFn: (labels) => ({ resolved: labels, unknown: [], available: labels }),
      resolveStatusFn: (status) => ({ resolved: status, available: ['active', 'done'] }),
    });

    // All 6 properties should now be defined
    expect(ctx.setSessionLabels).toBeDefined();
    expect(ctx.setSessionStatus).toBeDefined();
    expect(ctx.getSessionInfo).toBeDefined();
    expect(ctx.listSessions).toBeDefined();
    expect(ctx.resolveLabels).toBeDefined();
    expect(ctx.resolveStatus).toBeDefined();

    // Verify they actually work
    await ctx.setSessionLabels!(undefined, ['bug', 'urgent']);
    expect(setLabelsCalled).toEqual([[undefined, ['bug', 'urgent']]]);

    await ctx.setSessionStatus!(undefined, 'done');
    expect(setStatusCalled).toEqual([[undefined, 'done']]);

    const info = ctx.getSessionInfo!();
    expect(info).toBeTruthy();
    expect(info!.id).toBe(sessionId);

    const list = ctx.listSessions!();
    expect(list.total).toBe(1);

    const resolved = ctx.resolveLabels!(['bug']);
    expect(resolved.resolved).toEqual(['bug']);

    const statusResolved = ctx.resolveStatus!('active');
    expect(statusResolved.resolved).toBe('active');
  });

  it('list_sessions hands its filters, archived included, to the session layer', async () => {
    const ctx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(ctx, sessionId);
    const received: unknown[] = [];
    registerSessionScopedToolCallbacks(sessionId, {
      listSessionsFn: (options) => {
        received.push(options);
        return { total: 0, returned: 0, sessions: [] };
      },
    });

    const listHandler = SESSION_TOOL_REGISTRY.get('list_sessions')!.handler!;
    const result = await listHandler(ctx, { archived: true, label: 'report' });
    expect(result.isError).toBeFalsy();
    expect(received).toEqual([expect.objectContaining({ archived: true, label: 'report' })]);
  });
});

// ============================================================
// Phase 2 — Binding helper unit tests
// ============================================================

describe('attachSessionSelfManagementBindings', () => {
  const sessionId = 'test-bindings-unit';

  beforeEach(() => {
    unregisterSessionScopedToolCallbacks(sessionId);
  });

  it('absent callback → property is undefined for all 6 fields', () => {
    const ctx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(ctx, sessionId);

    // No callbacks registered — all should resolve to undefined
    expect(ctx.setSessionLabels).toBeUndefined();
    expect(ctx.setSessionStatus).toBeUndefined();
    expect(ctx.getSessionInfo).toBeUndefined();
    expect(ctx.listSessions).toBeUndefined();
    expect(ctx.resolveLabels).toBeUndefined();
    expect(ctx.resolveStatus).toBeUndefined();
  });

  it('late merge becomes visible without recreating the context', () => {
    const ctx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(ctx, sessionId);

    // Initially no callbacks
    expect(ctx.setSessionLabels).toBeUndefined();

    // Late merge — simulates SessionManager registering after agent start
    registerSessionScopedToolCallbacks(sessionId, {
      setSessionLabelsFn: () => {},
    });

    // Should now be defined without recreating ctx
    expect(ctx.setSessionLabels).toBeDefined();
  });

  it('project memory appends resolve from callbacks merged after the context was created', () => {
    const ctx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(ctx, sessionId);
    expect(ctx.appendProjectMemory).toBeUndefined();

    const appendProjectMemoryFn = async () => ({ path: '/ws/projects/p/MEMORY.md', heading: 'h', bytesAppended: 1 });
    mergeSessionScopedToolCallbacks(sessionId, { appendProjectMemoryFn });
    expect(ctx.appendProjectMemory).toBe(appendProjectMemoryFn);
  });

  it('MCP source resource/prompt callbacks resolve from the registry, so the MCP source tools can run', async () => {
    const ctx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(ctx, sessionId);
    expect(ctx.mcpSources).toBeUndefined();

    const mcpSources = {
      listResources: async () => ({ resources: [], resourceTemplates: [] }),
      readResource: async (_slug: string, uri: string) => `contents of ${uri}`,
      listPrompts: async () => ({ prompts: [] }),
      getPrompt: async () => '',
    };
    mergeSessionScopedToolCallbacks(sessionId, { mcpSources });
    expect(ctx.mcpSources).toBe(mcpSources);

    const result = await SESSION_TOOL_REGISTRY.get('source_read_resource')!.handler!(ctx, { sourceSlug: 'liza', uri: 'liza://guides/a' });
    expect(result.content[0]!.text).toBe('contents of liza://guides/a');
  });

  it('callback replacement is visible without recreating the context', () => {
    const ctx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(ctx, sessionId);

    const callsA: string[] = [];
    const callsB: string[] = [];

    // Register callback A
    registerSessionScopedToolCallbacks(sessionId, {
      setSessionStatusFn: (_, status) => { callsA.push(status); },
    });

    ctx.setSessionStatus!(undefined, 'from-A');
    expect(callsA).toEqual(['from-A']);

    // Replace with callback B via merge (full overwrite)
    mergeSessionScopedToolCallbacks(sessionId, {
      setSessionStatusFn: (_, status) => { callsB.push(status); },
    });

    ctx.setSessionStatus!(undefined, 'from-B');
    expect(callsA).toEqual(['from-A']); // A not called again
    expect(callsB).toEqual(['from-B']); // B was called
  });

  it('getSessionInfo defaults to current session ID when called without arg', () => {
    const ctx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(ctx, sessionId);

    let receivedId: string | undefined;
    registerSessionScopedToolCallbacks(sessionId, {
      getSessionInfoFn: (sid) => {
        receivedId = sid;
        return makeSessionInfo({ id: sid ?? sessionId });
      },
    });

    // Call without arg — should default to sessionId
    ctx.getSessionInfo!();
    expect(receivedId).toBe(sessionId);

    // Call with explicit arg — should pass through
    ctx.getSessionInfo!('other-session');
    expect(receivedId).toBe('other-session');
  });

  it('setters pass through explicit session IDs unchanged', async () => {
    const ctx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(ctx, sessionId);

    let receivedSid: string | undefined;
    registerSessionScopedToolCallbacks(sessionId, {
      setSessionLabelsFn: (sid) => { receivedSid = sid; },
    });

    await ctx.setSessionLabels!('explicit-session-123', ['test']);
    expect(receivedSid).toBe('explicit-session-123');

    await ctx.setSessionLabels!(undefined, ['test']);
    expect(receivedSid).toBeUndefined();
  });

  it('no identity fallback — resolveLabels returns undefined when no callback', () => {
    const ctx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(ctx, sessionId);

    // No callbacks registered — resolveLabels should be undefined, not an identity function
    expect(ctx.resolveLabels).toBeUndefined();
  });
});

// ============================================================
// Phase 3 — Parity: Claude and Pi paths expose same bindings
// ============================================================

describe('Claude/Pi session self-management parity', () => {
  const sessionId = 'test-parity';

  beforeEach(() => {
    unregisterSessionScopedToolCallbacks(sessionId);
  });

  it('both paths expose the same 6 bound properties when callbacks are registered', () => {
    const SELF_MGMT_PROPERTIES = [
      'setSessionLabels',
      'setSessionStatus',
      'getSessionInfo',
      'listSessions',
      'resolveLabels',
      'resolveStatus',
    ] as const;

    registerSessionScopedToolCallbacks(sessionId, {
      setSessionLabelsFn: () => {},
      setSessionStatusFn: () => {},
      getSessionInfoFn: () => makeSessionInfo({ id: sessionId }),
      listSessionsFn: () => ({ total: 0, returned: 0, sessions: [] }),
      resolveLabelsFn: (l) => ({ resolved: l, unknown: [], available: l }),
      resolveStatusFn: (s) => ({ resolved: s, available: [] }),
    });

    // Simulate Pi path: createClaudeContext + attachBindings
    const piCtx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(piCtx, sessionId);

    // Simulate Claude path: same thing after refactor
    const claudeCtx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(claudeCtx, sessionId);

    for (const prop of SELF_MGMT_PROPERTIES) {
      expect(piCtx[prop]).toBeDefined();
      expect(claudeCtx[prop]).toBeDefined();
      // Both should be functions
      expect(typeof piCtx[prop]).toBe('function');
      expect(typeof claudeCtx[prop]).toBe('function');
    }
  });

  it('absent callbacks → handlers return exact "not available" error messages', async () => {
    const ctx = createBaseContext(sessionId);
    attachSessionSelfManagementBindings(ctx, sessionId);
    // No callbacks registered — use the canonical registry to invoke handlers (same as runtime)

    const labelsHandler = SESSION_TOOL_REGISTRY.get('set_session_labels')!.handler!;
    const labelsResult = await labelsHandler(ctx, { labels: ['test'] });
    expect(labelsResult.isError).toBe(true);
    expect(labelsResult.content[0]!.text).toContain('not available in this context');

    const statusHandler = SESSION_TOOL_REGISTRY.get('set_session_status')!.handler!;
    const statusResult = await statusHandler(ctx, { status: 'done' });
    expect(statusResult.isError).toBe(true);
    expect(statusResult.content[0]!.text).toContain('not available in this context');

    const infoHandler = SESSION_TOOL_REGISTRY.get('get_session_info')!.handler!;
    const infoResult = await infoHandler(ctx, {});
    expect(infoResult.isError).toBe(true);
    expect(infoResult.content[0]!.text).toContain('not available in this context');

    const listHandler = SESSION_TOOL_REGISTRY.get('list_sessions')!.handler!;
    const listResult = await listHandler(ctx, {});
    expect(listResult.isError).toBe(true);
    expect(listResult.content[0]!.text).toContain('not available in this context');
  });
});
