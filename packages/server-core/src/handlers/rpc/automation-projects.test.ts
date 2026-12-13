import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

it('puts an automation in a project, runs it there, and takes it out when the project is deleted', () => {
  // Config paths are captured at import time. A subprocess keeps the workspace, its projects
  // and automations.json isolated from the app and from other server tests.
  const configDir = mkdtempSync(join(tmpdir(), 'automation-projects-'))
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict'
      import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { addWorkspace, saveConfig } from '@craft-agent/shared/config'
      import { createProject } from '@craft-agent/shared/projects'
      import { loadSession } from '@craft-agent/shared/sessions'
      import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
      import { registerAutomationsHandlers } from './packages/server-core/src/handlers/rpc/automations.ts'
      import { registerProjectsHandlers } from './packages/server-core/src/handlers/rpc/projects.ts'
      import { SessionManager } from './packages/server-core/src/sessions/SessionManager.ts'

      saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
      const workspace = addWorkspace({ name: 'Test', rootPath: join(process.env.CRAFT_CONFIG_DIR, 'workspace') })
      const projectDir = join(process.env.CRAFT_CONFIG_DIR, 'alpha-code')
      mkdirSync(projectDir, { recursive: true })
      const alpha = createProject(workspace.rootPath, { name: 'Alpha', workingDirectory: projectDir })

      const automationsPath = join(workspace.rootPath, 'automations.json')
      writeFileSync(automationsPath, JSON.stringify({ version: 2, automations: { LabelAdd: [
        { id: 'aaaaaa', name: 'Triage', matcher: 'bug', labels: ['triage'], actions: [{ type: 'prompt', prompt: 'Triage it' }] },
        { id: 'bbbbbb', name: 'Other', actions: [{ type: 'prompt', prompt: 'Other' }] },
      ] } }, null, 2))
      const matchers = () => JSON.parse(readFileSync(automationsPath, 'utf-8')).automations.LabelAdd

      const handlers = new Map()
      const server = {
        handle(channel, fn) { handlers.set(channel, fn) },
        push() {},
        async invokeClient() {},
        hasClientCapability() { return false },
        findClientsWithCapability() { return [] },
      }
      const log = { info() {}, warn() {}, error() {}, debug() {} }
      registerAutomationsHandlers(server, { platform: { logger: log }, sessionManager: {} })
      registerProjectsHandlers(server, { platform: { logger: log }, sessionManager: {} })
      const call = (channel, ...args) => handlers.get(channel)({ clientId: 'c', workspaceId: workspace.id, webContentsId: null }, ...args)

      // Set: only that automation changes, and the rest of its entry stays as written
      await call(RPC_CHANNELS.automations.SET_PROJECT, workspace.id, 'LabelAdd', 0, alpha.id)
      assert.deepEqual(matchers()[0], { id: 'aaaaaa', name: 'Triage', matcher: 'bug', labels: ['triage'], actions: [{ type: 'prompt', prompt: 'Triage it' }], projectId: alpha.id })
      assert.equal('projectId' in matchers()[1], false)

      // A project that doesn't exist, or something that isn't an id, is refused and nothing is written
      await assert.rejects(call(RPC_CHANNELS.automations.SET_PROJECT, workspace.id, 'LabelAdd', 1, 'proj_00000000'), /Project not found/)
      await assert.rejects(call(RPC_CHANNELS.automations.SET_PROJECT, workspace.id, 'LabelAdd', 1, 42), /Invalid project id/)
      assert.equal('projectId' in matchers()[1], false)

      // null takes the automation out of its project
      await call(RPC_CHANNELS.automations.SET_PROJECT, workspace.id, 'LabelAdd', 1, alpha.id)
      await call(RPC_CHANNELS.automations.SET_PROJECT, workspace.id, 'LabelAdd', 1, null)
      assert.equal('projectId' in matchers()[1], false)

      // A run creates its session in the project, in the project's folder
      const sm = new SessionManager()
      sm.sendMessage = async () => {}
      const { sessionId } = await sm.executePromptAutomation({
        workspaceId: workspace.id, workspaceRootPath: workspace.rootPath, prompt: 'Triage it', automationName: 'Triage', projectId: alpha.id,
      })
      await sm.flushAllSessions()
      const session = loadSession(workspace.rootPath, sessionId)
      assert.equal(session.projectId, alpha.id)
      assert.equal(session.workingDirectory, projectDir)

      // Deleting the project takes it out of the automations that named it
      await call(RPC_CHANNELS.projects.DELETE, workspace.id, alpha.slug)
      assert.equal('projectId' in matchers()[0], false)
      assert.deepEqual(matchers()[0].labels, ['triage'])
    `], {
      cwd: fileURLToPath(new URL('../../../../../', import.meta.url)),
      env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    expect(result.exitCode).toBe(0)
  } finally {
    rmSync(configDir, { recursive: true, force: true })
  }
}, 20_000)
