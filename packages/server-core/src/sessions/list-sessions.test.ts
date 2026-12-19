import { describe, expect, it } from 'bun:test'
import { LIST_SESSIONS_DEFAULT_LIMIT, LIST_SESSIONS_MAX_LIMIT, listSessionsPage, type ListableSession } from './list-sessions'

const sessions: ListableSession[] = [
  { id: 'a', name: 'Daily report', labels: ['report'], sessionStatus: 'done', createdAt: 3, isArchived: true },
  { id: 'b', name: 'Reply guard', labels: ['priority::3'], sessionStatus: 'todo', createdAt: 2 },
  { id: 'c', name: 'Weekly report', labels: ['report'], sessionStatus: 'done', createdAt: 1, taskSlug: 'weekly' },
]

describe('list_sessions', () => {
  it('leaves archived sessions out unless asked for them', () => {
    const listed = listSessionsPage(sessions)
    expect(listed.total).toBe(2)
    expect(listed.sessions.map(s => s.id)).toEqual(['b', 'c'])
    expect(listed.sessions.some(s => 'archived' in s)).toBe(false)
    expect(listSessionsPage(sessions, { archived: false }).total).toBe(2)

    expect(listSessionsPage(sessions, { archived: true })).toEqual({
      total: 1,
      returned: 1,
      sessions: [{ id: 'a', name: 'Daily report', labels: ['report'], status: 'done', createdAt: 3, archived: true }],
    })
  })

  it('filters by status, label id and name, then sorts and pages', () => {
    expect(listSessionsPage(sessions, { status: 'done' }).sessions.map(s => s.id)).toEqual(['c'])
    expect(listSessionsPage(sessions, { label: 'priority' }).sessions.map(s => s.id)).toEqual(['b'])
    expect(listSessionsPage(sessions, { search: 'REPORT', archived: true }).sessions.map(s => s.id)).toEqual(['a'])
    expect(listSessionsPage(sessions, { sortBy: 'name' }).sessions.map(s => s.id)).toEqual(['b', 'c'])
    expect(listSessionsPage(sessions, { limit: 1, offset: 1 })).toMatchObject({ total: 2, returned: 1, sessions: [{ id: 'c', taskSlug: 'weekly' }] })
  })

  it('caps the page size', () => {
    const many: ListableSession[] = Array.from({ length: 150 }, (_, i) => ({ id: `s${i}`, createdAt: i }))
    expect(listSessionsPage(many).returned).toBe(LIST_SESSIONS_DEFAULT_LIMIT)
    expect(listSessionsPage(many, { limit: 1000 })).toMatchObject({ total: 150, returned: LIST_SESSIONS_MAX_LIMIT })
  })
})
