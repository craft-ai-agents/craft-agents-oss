import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProject } from '@craft-agent/shared/projects'
import { SessionManager } from './SessionManager.ts'

// An automation's `projectId` puts the sessions its prompt actions create in that project
// (createSession then gives them the project's working directory and context). A project
// deleted since must not stop the automation: createSession throws for an explicit project
// it can't find, so the run goes ahead without one.
describe('automation sessions join the automation\'s project', () => {
  let tmpRoot: string
  let sm: SessionManager
  let created: Array<Record<string, unknown>>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-automation-project-'))
    sm = new SessionManager()
    created = []
    ;(sm as any).createSession = async (_workspaceId: string, options: Record<string, unknown>) => {
      created.push(options)
      return { id: 'automation-session' }
    }
    ;(sm as any).sendEvent = () => {}
    ;(sm as any).sendMessage = async () => {}
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('creates the session in the project', async () => {
    const project = createProject(tmpRoot, { name: 'Alpha' })

    await sm.executePromptAutomation({ workspaceId: 'ws', workspaceRootPath: tmpRoot, prompt: 'Triage', projectId: project.id })

    expect(created).toHaveLength(1)
    expect(created[0]!.projectId).toBe(project.id)
  })

  it('creates the session without a project when the project no longer exists', async () => {
    await sm.executePromptAutomation({ workspaceId: 'ws', workspaceRootPath: tmpRoot, prompt: 'Triage', projectId: 'proj_deadbeef' })

    expect(created).toHaveLength(1)
    expect('projectId' in created[0]!).toBe(false)
  })

  it('passes a ready prompt\'s project on to the run', async () => {
    ;(sm as any).shouldRunPromptAutomation = async () => ({ run: true })
    const runs: Array<{ projectId?: string }> = []
    ;(sm as any).executePromptAutomation = async (input: { projectId?: string }) => {
      runs.push(input)
      return { sessionId: 's' }
    }

    await (sm as any).runReadyPrompts('ws', tmpRoot, [
      { matcherId: 'with', automationName: 'with', prompt: 'a', projectId: 'proj_1a2b3c4d' },
      { matcherId: 'without', automationName: 'without', prompt: 'b' },
    ])

    expect(runs.map(run => run.projectId)).toEqual(['proj_1a2b3c4d', undefined])
  })
})
