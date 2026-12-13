import * as React from 'react'
import { PanelsTopLeft, Plus, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import { useAtom, useAtomValue } from 'jotai'
import { useTranslation } from 'react-i18next'
import { useAppShellContext } from '@/context/AppShellContext'
import { useNavigation } from '@/contexts/NavigationContext'
import { routes } from '@/lib/navigate'
import {
  pageGroupsAtom,
  pageGroupsSupportedAtom,
  pagesAtom,
  pagesProjectFilterAtom,
  PAGES_UNASSIGNED_PROJECT,
} from '@/atoms/pages'
import { usePageGroupCommands } from '@/hooks/usePageGroups'
import { projectsAtom } from '@/atoms/projects'
import { Button } from '@/components/ui/button'
import { EntityListEmptyScreen } from '@/components/ui/entity-list-empty'
import {
  ProjectMultiSelectFilter,
  type ProjectFilterOption,
} from '../app-shell/ProjectMultiSelectFilter'
import type { PageTileProject } from './PageTile'
import { PagesGrid } from './groups/PagesGrid'
import { DeletePageDialog } from './DeletePageDialog'
import type { LoadedPage } from '@craft-agent/shared/pages/types'

/**
 * Pages library — the full-width home grid (mirrors the Kanban board pane).
 * Header carries the controlled Project filter (with an Unassigned sentinel)
 * and the New Page action; tiles open the embedded page render. The grid
 * itself, with its groups and drag and drop, is `PagesGrid`.
 */
export function PagesHome() {
  const { activeWorkspaceId } = useAppShellContext()
  const { t } = useTranslation()
  const { navigate } = useNavigation()
  const pages = useAtomValue(pagesAtom)
  const groups = useAtomValue(pageGroupsAtom)
  const groupsSupported = useAtomValue(pageGroupsSupportedAtom)
  const { run: runGroupCommand } = usePageGroupCommands(activeWorkspaceId)
  const projects = useAtomValue(projectsAtom)
  const [projectFilter, setProjectFilter] = useAtom(pagesProjectFilterAtom)
  const [pendingDelete, setPendingDelete] = React.useState<LoadedPage | null>(null)

  // Keep the (module-global) filter scoped to the current workspace + live
  // projects: clear on workspace switch, prune ids whose project no longer
  // exists. The Unassigned sentinel always survives pruning.
  const prevWorkspaceRef = React.useRef(activeWorkspaceId)
  React.useEffect(() => {
    if (prevWorkspaceRef.current !== activeWorkspaceId) {
      prevWorkspaceRef.current = activeWorkspaceId
      setProjectFilter(prev => (prev.length ? [] : prev))
      return
    }
    setProjectFilter(prev => {
      if (prev.length === 0) return prev
      const live = prev.filter(
        id => id === PAGES_UNASSIGNED_PROJECT || projects.some(p => p.config.id === id),
      )
      return live.length === prev.length ? prev : live
    })
  }, [activeWorkspaceId, projects, setProjectFilter])

  const projectOptions = React.useMemo<ProjectFilterOption[]>(
    () => projects.map(p => ({ id: p.config.id, name: p.config.name, color: p.config.color })),
    [projects],
  )

  const projectsById = React.useMemo(() => {
    const map = new Map<string, PageTileProject>()
    for (const project of projects) {
      map.set(project.config.id, { name: project.config.name, color: project.config.color })
    }
    return map
  }, [projects])

  // Filtered only: PagesGrid arranges and sorts them (groups first, newest first).
  const visiblePages = React.useMemo(() => {
    if (projectFilter.length === 0) return pages
    const allow = new Set(projectFilter)
    return pages.filter(page => {
      const projectId = page.config.projectId
      if (projectId === undefined) return allow.has(PAGES_UNASSIGNED_PROJECT)
      return allow.has(projectId)
    })
  }, [pages, projectFilter])

  const openPage = React.useCallback(
    (slug: string) => navigate(routes.view.pages(slug)),
    [navigate],
  )

  // Blank page, bound to the first selected (real) project so it stays
  // visible under an active filter — mirrors the board's create behavior.
  const handleCreatePage = React.useCallback(async () => {
    if (!activeWorkspaceId) return
    const boundProjectId = projectFilter.find(id => id !== PAGES_UNASSIGNED_PROJECT)
    try {
      const created = await window.electronAPI.createPage(activeWorkspaceId, {
        name: t('pages.newPage'),
        kind: 'interactive',
        ...(boundProjectId ? { projectId: boundProjectId } : {}),
      })
      navigate(routes.view.pages(created.slug))
    } catch (err) {
      toast.error(t('toast.pageCreateFailed'), {
        description: err instanceof Error ? err.message : String(err),
      })
    }
  }, [activeWorkspaceId, projectFilter, t, navigate])

  const handleAskAgent = React.useCallback(() => {
    navigate(routes.action.newSession({ input: t('pages.askAgentPrompt') }))
  }, [navigate, t])

  const handleConfirmDelete = React.useCallback(async () => {
    if (!activeWorkspaceId || !pendingDelete) return
    const { slug, name } = pendingDelete.config
    setPendingDelete(null)
    try {
      const result = await window.electronAPI.deletePage(activeWorkspaceId, slug)
      if (result?.publicCopyMayRemain) {
        toast.warning(t('toast.pageDeleted', { name }), {
          description: t('toast.pagePublicCopyMayRemain'),
        })
      } else {
        toast.success(t('toast.pageDeleted', { name }))
      }
    } catch (err) {
      toast.error(t('toast.pageDeleteFailed'), {
        description: err instanceof Error ? err.message : String(err),
      })
    }
  }, [activeWorkspaceId, pendingDelete, t])

  return (
    // No surface of its own: the panel card (paper) shows through, as in the board view.
    <div className="flex h-full flex-col">
      {/* Header (48px, like the panel headers): title + count, project filter, New Page. Both ends sit
          on the gutter, the same edge as the tile grid below (the New Page button is a bordered box). */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-gutter">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-label-lg font-semibold">{t('sidebar.pages')}</span>
          <span className="text-label-sm tabular-nums text-tertiary">{pages.length}</span>
          {(projectOptions.length > 0 || projectFilter.length > 0) && (
            <ProjectMultiSelectFilter
              projects={projectOptions}
              value={projectFilter}
              onChange={setProjectFilter}
              unassignedId={PAGES_UNASSIGNED_PROJECT}
              className="ml-1"
            />
          )}
        </div>
        <Button
          type="button"
          variant="secondary"
          onClick={handleCreatePage}
          disabled={!activeWorkspaceId}
          className="@max-mobile/shell:h-9"
        >
          <Plus /> {t('pages.newPage')}
        </Button>
      </div>

      {pages.length === 0 ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <EntityListEmptyScreen
            icon={<PanelsTopLeft />}
            title={t('pages.emptyTitle')}
            description={t('pages.emptyDescription')}
          >
            <Button type="button" variant="secondary" onClick={handleAskAgent}>
              <Sparkles /> {t('pages.askAgent')}
            </Button>
            <Button type="button" variant="secondary" onClick={handleCreatePage}>
              <Plus /> {t('pages.createBlank')}
            </Button>
          </EntityListEmptyScreen>
        </div>
      ) : visiblePages.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center text-label text-tertiary">
          {t('pages.noMatches')}
        </div>
      ) : (
        <PagesGrid
          className="min-h-0 flex-1"
          workspaceId={activeWorkspaceId}
          pages={visiblePages}
          groups={groups}
          groupsEnabled={groupsSupported}
          projectsById={projectsById}
          onOpenPage={openPage}
          onDeletePage={setPendingDelete}
          onGroupCommand={command => void runGroupCommand(command)}
        />
      )}

      <DeletePageDialog
        pageName={pendingDelete?.config.name ?? null}
        shared={Boolean(pendingDelete?.config.share)}
        onConfirm={handleConfirmDelete}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  )
}
