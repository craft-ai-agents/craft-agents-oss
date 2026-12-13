/**
 * Page groups in the library grid and the sidebar: layout and drop rules, as pure functions.
 *
 * Membership rules (one group per page, no empty groups) live with the data in
 * `@craft-agent/shared/pages/groups`. This module decides what the grid shows
 * and what a drop means.
 */

import type { LoadedPage, PageGroup, PageGroupCommand } from '@craft-agent/shared/pages/types'

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export interface PagesLayoutGroup {
  group: PageGroup
  /** The group's pages that exist and pass the filter */
  pages: LoadedPage[]
}

export interface PagesLayout {
  /** Groups with at least one visible page, in creation order */
  groups: PagesLayoutGroup[]
  /** Visible pages outside every group */
  ungrouped: LoadedPage[]
}

const newestFirst = (a: LoadedPage, b: LoadedPage) => b.config.updatedAt - a.config.updatedAt

/** Page order inside a group and among the ungrouped pages */
export type PagesLayoutOrder = 'newest' | 'given'

/**
 * Arrange the visible pages: groups first (creation order), then the ungrouped
 * pages. A group is left out while none of its pages is visible, so a project
 * filter never shows empty containers. Ids of pages that no longer exist are
 * ignored.
 *
 * `order`: the library grid sorts pages by `updatedAt` descending (`newest`);
 * the sidebar keeps the order of the list it is given (`given`).
 */
export function buildPagesLayout(
  visiblePages: readonly LoadedPage[],
  groups: readonly PageGroup[],
  order: PagesLayoutOrder = 'newest',
): PagesLayout {
  const position = new Map(visiblePages.map((page, index) => [page.config.id, index]))
  const inOrder = (pages: LoadedPage[]): LoadedPage[] =>
    order === 'newest'
      ? pages.sort(newestFirst)
      : pages.sort((a, b) => (position.get(a.config.id) ?? 0) - (position.get(b.config.id) ?? 0))

  const byId = new Map(visiblePages.map(page => [page.config.id, page]))
  const placed = new Set<string>()
  const layoutGroups: PagesLayoutGroup[] = []

  const ordered = [...groups].sort((a, b) => a.createdAt - b.createdAt)
  for (const group of ordered) {
    const pages: LoadedPage[] = []
    for (const pageId of group.pageIds) {
      const page = byId.get(pageId)
      if (!page || placed.has(pageId)) continue
      placed.add(pageId)
      pages.push(page)
    }
    if (pages.length > 0) layoutGroups.push({ group, pages: inOrder(pages) })
  }

  // Membership counts whether or not the group is visible: a page of a group
  // hidden by the filter must not show up as ungrouped.
  const grouped = new Set(groups.flatMap(group => group.pageIds))
  const ungrouped = inOrder(visiblePages.filter(page => !grouped.has(page.config.id)))
  return { groups: layoutGroups, ungrouped }
}

export function groupOfPage(groups: readonly PageGroup[], pageId: string): PageGroup | undefined {
  return groups.find(group => group.pageIds.includes(pageId))
}

// ---------------------------------------------------------------------------
// Drop rules
// ---------------------------------------------------------------------------

export type DropTarget =
  | { kind: 'page'; pageId: string }
  | { kind: 'group'; groupId: string }
  | { kind: 'ungrouped' }

export type DropResult =
  /** Nothing changes: the tile travels back */
  | { kind: 'none' }
  /** Two ungrouped pages: offer to group them */
  | { kind: 'create'; sourceId: string; targetId: string }
  | { kind: 'move'; pageId: string; groupId: string }
  | { kind: 'ungroup'; pageId: string }

/**
 * What dropping page `sourceId` on `target` does.
 *
 * One level only: a page inside a group is never a target itself, its group
 * is. So a drop on a sibling resolves to the page's own group, which changes
 * nothing, and a drop on a page of another group moves the page there.
 */
export function resolveDrop(sourceId: string, target: DropTarget | null, groups: readonly PageGroup[]): DropResult {
  if (!target) return { kind: 'none' }
  const from = groupOfPage(groups, sourceId)
  if (target.kind === 'ungrouped') return from ? { kind: 'ungroup', pageId: sourceId } : { kind: 'none' }

  const into =
    target.kind === 'group' ? groups.find(group => group.id === target.groupId) : groupOfPage(groups, target.pageId)
  if (into) return into.id === from?.id ? { kind: 'none' } : { kind: 'move', pageId: sourceId, groupId: into.id }

  if (target.kind === 'page' && target.pageId !== sourceId) {
    // An ungrouped page dropped on another ungrouped page. A grouped page
    // dropped there leaves its group first: the two then form the new group.
    return { kind: 'create', sourceId, targetId: target.pageId }
  }
  return { kind: 'none' }
}

/** The command a drop sends. `create` has none: it asks for a name first. */
export function dropCommand(result: DropResult): PageGroupCommand | null {
  if (result.kind === 'move') return { type: 'move', pageIds: [result.pageId], groupId: result.groupId }
  if (result.kind === 'ungroup') return { type: 'move', pageIds: [result.pageId], groupId: null }
  return null
}

// ---------------------------------------------------------------------------
// Droppable ids (dnd-kit ids are strings)
// ---------------------------------------------------------------------------

const UNGROUPED_ID = 'ungrouped'
/**
 * A second target that also means "out of every group": the bar that stays in
 * view while a grouped page is dragged. It has its own id so the grid can let
 * it win over whatever lies under it.
 */
export const UNGROUP_BAR_ID = 'ungrouped:bar'

export function dropTargetId(target: DropTarget): string {
  if (target.kind === 'ungrouped') return UNGROUPED_ID
  return target.kind === 'page' ? `page:${target.pageId}` : `group:${target.groupId}`
}

export function parseDropTargetId(id: string | number | null | undefined): DropTarget | null {
  if (typeof id !== 'string') return null
  if (id === UNGROUPED_ID || id === UNGROUP_BAR_ID) return { kind: 'ungrouped' }
  const separator = id.indexOf(':')
  if (separator <= 0) return null
  const kind = id.slice(0, separator)
  const value = id.slice(separator + 1)
  if (!value) return null
  if (kind === 'page') return { kind: 'page', pageId: value }
  if (kind === 'group') return { kind: 'group', groupId: value }
  return null
}

// ---------------------------------------------------------------------------
// Collapse state
// ---------------------------------------------------------------------------

/** Toggle one id in a set of collapsed group ids (returns a new set). */
export function toggleCollapsed(collapsed: ReadonlySet<string>, groupId: string): Set<string> {
  const next = new Set(collapsed)
  if (!next.delete(groupId)) next.add(groupId)
  return next
}
