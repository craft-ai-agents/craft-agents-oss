import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

it('branches on a headless server and rolls back a failed preflight without saving the child again', () => {
  // The platform and config paths are process-wide. Keep both inside a temporary server.
  const configDir = mkdtempSync(join(tmpdir(), 'headless-branch-'))
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict'
      import { join } from 'node:path'
      import { ClaudeAgent } from '@craft-agent/shared/agent'
      import { addWorkspace, saveConfig } from '@craft-agent/shared/config'
      import { createSession, listSessions, loadSession, saveSession } from '@craft-agent/shared/sessions'
      import { createHeadlessPlatform } from './packages/server-core/src/runtime/platform-headless.ts'
      import { SessionManager, setSessionPlatform } from './packages/server-core/src/sessions/SessionManager.ts'

      const slug = 'test-claude'
      saveConfig({
        workspaces: [], activeWorkspaceId: null, activeSessionId: null, defaultLlmConnection: slug,
        llmConnections: [{ slug, name: 'Test', providerType: 'anthropic', authType: 'api_key', createdAt: Date.now() }],
      })
      const workspace = addWorkspace({ name: 'Test', rootPath: join(process.env.CRAFT_CONFIG_DIR, 'workspace') })
      const parent = await createSession(workspace.rootPath, { llmConnection: slug })
      await saveSession({
        ...loadSession(workspace.rootPath, parent.id),
        sdkSessionId: 'parent-sdk',
        messages: [{ id: 'message', role: 'assistant', content: 'hello', timestamp: 1 }],
      })

      setSessionPlatform(createHeadlessPlatform())
      const sm = new SessionManager()
      let request
      sm.setRpcServer({
        findClientsWithCapability: () => ['desktop'],
        hasClientCapability: () => true,
        invokeClient: async (_, channel, payload) => { request = payload; return [] },
      })
      const branch = () => sm.createSession(workspace.id, {
        branchFromSessionId: parent.id, branchFromMessageId: 'message', llmConnection: slug,
      })

      ClaudeAgent.prototype.ensureBranchReady = async () => { throw new Error('test preflight failed') }
      await assert.rejects(branch(), /test preflight failed/)
      await sm.flushAllSessions()
      assert.deepEqual(listSessions(workspace.rootPath).map(s => s.id), [parent.id])

      ClaudeAgent.prototype.ensureBranchReady = async () => {}
      const child = await branch()
      assert.equal(child.messages[0].content, 'hello')
      await sm.getBrowserPaneManagerForSession(child.id).listInstancesAsync()
      assert.equal(request.sessionId, child.id)
      assert.equal(request.workspaceId, workspace.id)
      await sm.flushAllSessions()
    `], {
      cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
      env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    expect(result.exitCode).toBe(0)
  } finally {
    rmSync(configDir, { recursive: true, force: true })
  }
}, 15_000)
