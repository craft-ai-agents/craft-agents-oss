/**
 * Claude /goal: the check's verdict, read from the SDK's session transcript.
 *
 * The SDK records every goal check in the transcript it writes for the session
 * (`<config dir>/projects/<sanitized cwd>/<session id>.jsonl`), but streams none of it to an SDK
 * host. A turn can end without a check (the SDK defers it while background work runs), so Craft
 * reads the verdict here instead of inferring "met" from the turn's end. The row format is parsed in
 * sessions/goal.ts; this file only finds and tails the file.
 */

import { open, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { goalVerdictFromTranscript, type GoalVerdict } from '../../../sessions/goal.ts'

/** The SDK's project folder name for a cwd: non-alphanumerics become '-', long names get a hash suffix. */
const MAX_PROJECT_DIR_LENGTH = 200
/** How much of the transcript's end to read: a turn's verdict sits at its end. */
const TAIL_BYTES = 8 * 1024 * 1024
/** The SDK writes the verdict around the turn's result; read again briefly when it is not there yet. */
const RETRY_DELAYS_MS = [0, 300, 1000, 2500]

export interface GoalTranscriptLocation {
  sessionId: string
  cwd: string
  /** The SDK subprocess's CLAUDE_CONFIG_DIR, when set */
  configDir?: string
}

async function findTranscript({ sessionId, cwd, configDir }: GoalTranscriptLocation): Promise<string | null> {
  const projects = join(configDir || join(homedir(), '.claude'), 'projects')
  const sanitized = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  const file = `${sessionId}.jsonl`
  // Short paths map exactly; long ones carry a hash we don't reproduce, so match the prefix
  const candidates = sanitized.length <= MAX_PROJECT_DIR_LENGTH
    ? [sanitized]
    : (await readdir(projects).catch(() => [] as string[])).filter(name => name.startsWith(`${sanitized.slice(0, MAX_PROJECT_DIR_LENGTH)}-`))
  for (const dir of candidates) {
    const path = join(projects, dir, file)
    const handle = await open(path, 'r').catch(() => null)
    if (handle) { await handle.close(); return path }
  }
  return null
}

async function readTailLines(path: string): Promise<string[]> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    const start = Math.max(0, size - TAIL_BYTES)
    const buffer = Buffer.alloc(size - start)
    await handle.read(buffer, 0, buffer.length, start)
    const lines = buffer.toString('utf8').split('\n')
    // The first line is cut unless the tail starts the file
    return start > 0 ? lines.slice(1) : lines
  } finally {
    await handle.close()
  }
}

/**
 * The SDK's verdict on `condition` since `since` (epoch ms). Anything unreadable is `pending`:
 * the goal then stays active, which the user can clear, rather than showing as met when it isn't.
 */
export async function readGoalVerdict(location: GoalTranscriptLocation, condition: string, since: number): Promise<GoalVerdict> {
  for (const delay of RETRY_DELAYS_MS) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay))
    try {
      const path = await findTranscript(location)
      if (!path) continue
      const verdict = goalVerdictFromTranscript(await readTailLines(path), condition, since)
      if (verdict.kind !== 'pending') return verdict
    } catch {
      // Unreadable now: try again, then fall back to pending
    }
  }
  return { kind: 'pending' }
}
