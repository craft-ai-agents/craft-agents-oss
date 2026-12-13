/**
 * Jotai atoms for workspace Pages (agent-authored mini dashboards).
 *
 * `pagesAtom` is the single source of truth for the loaded page list —
 * `usePages` writes it and every consumer (sidebar count, grid, detail view)
 * reads it. There is deliberately no local-state mirror.
 *
 * `pagesProjectFilterAtom` follows the Kanban board's filter semantics
 * (empty = all), with one addition: the `PAGES_UNASSIGNED_PROJECT` sentinel
 * selects pages that have no project. It survives board remounts within a
 * session but is cleared on workspace switch (PagesHome owns the pruning).
 *
 * `pageGroupsAtom` holds the library's groups (pages/groups.json), written by
 * `usePageGroups`. `pageGroupsSupportedAtom` is false until the workspace's
 * server has answered `pages:getGroups`: an older remote server never does,
 * and the grid then renders without groups or drop targets.
 */

import { atom } from 'jotai'
import type { LoadedPage, PageGroup } from '@craft-agent/shared/pages/types'

export const pagesAtom = atom<LoadedPage[]>([])

/** Sentinel id representing "pages without a project" in the project filter. */
export const PAGES_UNASSIGNED_PROJECT = '__unassigned__'

/** Selected project ids to filter the pages grid by. Empty array = all pages. */
export const pagesProjectFilterAtom = atom<string[]>([])

/** The workspace's page groups, in stored order. */
export const pageGroupsAtom = atom<PageGroup[]>([])

/** Whether the workspace's server knows page groups (false on older remote servers). */
export const pageGroupsSupportedAtom = atom(false)
