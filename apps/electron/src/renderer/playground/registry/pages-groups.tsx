/**
 * Playground: the Pages library grid with groups.
 *
 * Renders the production `PagesGrid` over mock pages. Group commands go
 * through the same pure function the server runs (`applyPageGroupCommand`), so
 * every rule behaves as in the app:
 * - a page dropped on an ungrouped page offers to group the two
 * - a page dropped on a group (header or body, also collapsed) moves into it
 * - a grouped page dropped on the bar at the bottom (or on the ungrouped area) leaves its group
 * - inside a group a page is never a drop target (one level only): the tile travels back
 */

import * as React from 'react'
import { Plus } from 'lucide-react'
import type { LoadedPage, PageGroup, PageGroupCommand, PageKind } from '@craft-agent/shared/pages/types'
import { applyPageGroupCommand } from '@craft-agent/shared/pages/groups'
import type { ComponentEntry } from './types'
import * as storage from '@/lib/local-storage'
import { Button } from '@/components/ui/button'
import { PagesGrid } from '@/components/pages/groups/PagesGrid'
import type { PageTileProject } from '@/components/pages/PageTile'

// ---------------------------------------------------------------------------
// Mock data
// ---------------------------------------------------------------------------

const WORKSPACE_ROOT = '/Users/alex/workspaces/acme'
const NOW = Date.now()

function poster(seed: number): string {
  const hue = (seed * 67) % 360
  const bars = Array.from({ length: 7 }, (_, i) => {
    const h = 18 + ((seed * 13 + i * 29) % 46)
    return `<rect x="${24 + i * 26}" y="${150 - h}" width="16" height="${h}" rx="3" fill="hsl(${hue} 62% ${52 + (i % 3) * 8}%)"/>`
  }).join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><rect width="320" height="200" fill="#fff"/>
<rect x="20" y="18" width="${90 + (seed % 5) * 14}" height="10" rx="5" fill="#1f2328"/>
<rect x="20" y="36" width="150" height="6" rx="3" fill="#c9ced6"/>
<rect x="20" y="58" width="84" height="34" rx="6" fill="hsl(${hue} 70% 96%)"/><rect x="112" y="58" width="84" height="34" rx="6" fill="#f3f4f6"/><rect x="204" y="58" width="96" height="34" rx="6" fill="#f3f4f6"/>
${bars}<rect x="214" y="108" width="86" height="6" rx="3" fill="#c9ced6"/><rect x="214" y="122" width="66" height="6" rx="3" fill="#e2e5ea"/><rect x="214" y="136" width="76" height="6" rx="3" fill="#e2e5ea"/></svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

function mockPage(index: number, name: string, kind: PageKind, ageMinutes: number): LoadedPage {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const digest = `digest-${slug}`
  const folderPath = `${WORKSPACE_ROOT}/pages/${slug}`
  return {
    config: {
      schemaVersion: 1,
      id: `page_${index}`,
      slug,
      name,
      kind,
      createdAt: NOW - 86_400_000 * 9,
      updatedAt: NOW - ageMinutes * 60_000,
      contentDigest: digest,
      thumbnail: { digest, capturedAt: NOW, width: 640, height: 400 },
      ...(kind === 'live' ? { lastRefresh: { at: NOW - ageMinutes * 60_000, ok: true, durationMs: 800 } } : {}),
    },
    folderPath,
    contentPath: `${folderPath}/index.html`,
    dataPath: `${folderPath}/data`,
    snapshotPath: `${folderPath}/data/snapshot.json`,
    workspaceRootPath: WORKSPACE_ROOT,
    workspaceId: 'acme',
  } as LoadedPage
}

const PAGES: LoadedPage[] = [
  mockPage(1, 'Weekly sales', 'live', 4),
  mockPage(2, 'Pipeline by stage', 'live', 12),
  mockPage(3, 'Churn watchlist', 'interactive', 55),
  mockPage(4, 'Release checklist', 'interactive', 130),
  mockPage(5, 'On-call handbook', 'static', 300),
  mockPage(6, 'Incident timeline', 'live', 18),
  mockPage(7, 'Hiring funnel', 'interactive', 1500),
  mockPage(8, 'Q4 planning notes', 'static', 2900),
  mockPage(9, 'Support inbox triage', 'live', 7),
]

const POSTERS = new Map(PAGES.map((page, index) => [page.config.slug, poster(index + 1)]))

/** Tiles fetch their poster lazily; the playground has no server, so answer from the mock set. */
function installPosterMock(): void {
  const api = window.electronAPI as unknown as Record<string, unknown>
  api.getPageThumbnail = async (_workspaceId: string, slug: string) => {
    const dataUrl = POSTERS.get(slug)
    return dataUrl ? { dataUrl, digest: `digest-${slug}` } : null
  }
}

// ---------------------------------------------------------------------------
// Demo
// ---------------------------------------------------------------------------

type Scenario = 'groups' | 'collapsed' | 'no-groups' | 'unsupported'

const INITIAL_GROUPS: PageGroup[] = [
  { id: 'pgrp_revenue', name: 'Revenue', pageIds: ['page_1', 'page_2', 'page_3'], createdAt: 1 },
  { id: 'pgrp_ops', name: 'Operations', pageIds: ['page_5', 'page_6'], createdAt: 2 },
]

const PROJECTS: ReadonlyMap<string, PageTileProject> = new Map()

/** Remounts per scenario: each one starts from its own groups and collapse state. */
function PagesGroupsDemo({ scenario = 'groups' }: { scenario?: Scenario }) {
  return <PagesGroupsScenario key={scenario} scenario={scenario} />
}

function PagesGroupsScenario({ scenario }: { scenario: Scenario }) {
  React.useState(installPosterMock)
  // One storage scope per scenario, so "collapsed" does not leak into the others.
  const workspaceId = `playground-pages-${scenario}`
  React.useState(() => {
    storage.set(
      storage.KEYS.collapsedPageGroups,
      scenario === 'collapsed' ? INITIAL_GROUPS.map(group => group.id) : [],
      workspaceId,
    )
  })
  const [groups, setGroups] = React.useState<PageGroup[]>(scenario === 'no-groups' ? [] : INITIAL_GROUPS)
  const nextGroupNumber = React.useRef(1)

  const handleCommand = (command: PageGroupCommand) => {
    setGroups(previous => {
      try {
        return applyPageGroupCommand({ schemaVersion: 1, groups: previous }, command, {
          existingPageIds: PAGES.map(page => page.config.id),
          newGroup: { id: `pgrp_new_${nextGroupNumber.current++}`, createdAt: Date.now() },
        }).groups
      } catch (error) {
        console.warn('[Playground] group command refused:', error)
        return previous
      }
    })
  }

  return (
    <div className="flex h-full min-h-[640px] w-full flex-col bg-paper">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-gutter">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-label-lg font-semibold">Pages</span>
          <span className="text-label-sm tabular-nums text-tertiary">{PAGES.length}</span>
        </div>
        <Button type="button" variant="secondary">
          <Plus /> New Page
        </Button>
      </div>
      <div className="@container/panel flex min-h-0 flex-1 flex-col">
        <PagesGrid
          className="min-h-0 flex-1"
          workspaceId={workspaceId}
          pages={PAGES}
          groups={groups}
          groupsEnabled={scenario !== 'unsupported'}
          projectsById={PROJECTS}
          onOpenPage={slug => console.log('[Playground] open', slug)}
          onDeletePage={page => console.log('[Playground] delete', page.config.slug)}
          onGroupCommand={handleCommand}
        />
      </div>
    </div>
  )
}

export const pagesGroupsComponents: ComponentEntry[] = [
  {
    id: 'pages-groups',
    name: 'Pages · Groups',
    category: 'Pages',
    description:
      'The Pages library grid (production PagesGrid) with one level of groups. Drag a page onto another page to group the two, onto a group to move it in, or onto the bar that appears at the bottom to take it out. Inside a group a page is never a drop target, so the tile travels back. The same moves are in a tile\'s ⋯ and right-click menu ("Move to group").',
    component: PagesGroupsDemo,
    layout: 'full',
    props: [
      {
        name: 'scenario',
        description: 'Starting state',
        control: {
          type: 'select',
          options: [
            { label: 'Two groups', value: 'groups' },
            { label: 'Collapsed groups', value: 'collapsed' },
            { label: 'No groups yet', value: 'no-groups' },
            { label: 'Older server (no groups)', value: 'unsupported' },
          ],
        },
        defaultValue: 'groups',
      },
    ],
    variants: [
      { name: 'Two groups', props: { scenario: 'groups' } },
      { name: 'Collapsed', props: { scenario: 'collapsed' } },
      { name: 'No groups yet', props: { scenario: 'no-groups' } },
      { name: 'Older server', props: { scenario: 'unsupported' } },
    ],
  },
]
