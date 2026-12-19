import { extractLabelId } from '@craft-agent/shared/labels'
import type { ListSessionsOptions, ListSessionsResult } from '@craft-agent/session-tools-core'

export const LIST_SESSIONS_DEFAULT_LIMIT = 20
export const LIST_SESSIONS_MAX_LIMIT = 100

/** The session fields list_sessions reads (a `Session` from SessionManager.getSessions). */
export interface ListableSession {
  id: string
  name?: string
  labels?: string[]
  sessionStatus?: string
  createdAt?: number
  projectId?: string
  parentSessionId?: string
  taskSlug?: string
  isArchived?: boolean
}

/**
 * list_sessions: filter, sort and paginate a workspace's sessions. Archived sessions are listed
 * only when asked for (`archived: true`), as in the app's session list: an agent cleaning up
 * old sessions used to get every archived one back and archive it again, every run.
 */
export function listSessionsPage(sessions: readonly ListableSession[], options: ListSessionsOptions = {}): ListSessionsResult {
  const limit = Math.min(options.limit ?? LIST_SESSIONS_DEFAULT_LIMIT, LIST_SESSIONS_MAX_LIMIT)
  const offset = options.offset ?? 0
  const archived = options.archived === true

  let matching = sessions.filter(s => !!s.isArchived === archived)
  if (options.status) {
    matching = matching.filter(s => s.sessionStatus === options.status)
  }
  if (options.label) {
    // By label id: valued entries (`priority::3`) carry the id before the separator
    matching = matching.filter(s => s.labels?.some(entry => entry === options.label || extractLabelId(entry) === options.label))
  }
  if (options.search) {
    const needle = options.search.toLowerCase()
    matching = matching.filter(s => s.name?.toLowerCase().includes(needle))
  }

  const sortBy = options.sortBy ?? 'recent'
  if (sortBy === 'recent') {
    matching.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  } else if (sortBy === 'name') {
    matching.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
  } else if (sortBy === 'status') {
    matching.sort((a, b) => (a.sessionStatus ?? '').localeCompare(b.sessionStatus ?? ''))
  }

  const page = matching.slice(offset, offset + limit)
  return {
    total: matching.length,
    returned: page.length,
    sessions: page.map(s => ({
      id: s.id,
      name: s.name ?? s.id,
      labels: s.labels ?? [],
      status: s.sessionStatus ?? 'todo',
      createdAt: s.createdAt ?? 0,
      projectId: s.projectId,
      parentSessionId: s.parentSessionId,
      taskSlug: s.taskSlug,
      ...(s.isArchived ? { archived: true } : {}),
    })),
  }
}
