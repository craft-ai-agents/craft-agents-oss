import * as React from 'react'
import { AlertTriangle, ArrowLeft, FolderOpen, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import { useAtomValue } from 'jotai'
import { useTranslation } from 'react-i18next'
import { useAppShellContext } from '@/context/AppShellContext'
import { useNavigation } from '@/contexts/NavigationContext'
import { routes } from '@/lib/navigate'
import { isWebUI } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { pageGroupsAtom, pageGroupsSupportedAtom, pagesAtom } from '@/atoms/pages'
import { usePageGroupCommands } from '@/hooks/usePageGroups'
import { usePageLease, usePageSnapshot } from '@/hooks/usePageRender'
import { useProjects } from '@/hooks/useProjects'
import { LoadingIndicator } from '@craft-agent/ui'
import { Info_Alert } from '@/components/info'
import { Button } from '@/components/ui/button'
import type { LoadedPage } from '@craft-agent/shared/pages/types'
import { isClaudeAccountConnection } from '@config/llm-connections'
import { buildDesignFeedbackMessage, PAGE_DESIGN_THINKING_LEVEL } from '../../../shared/page-design'
import { captureDesignShots } from './design/design-shots'
import { PageFrame } from './PageFrame'
import { PageViewHeader, type PageViewHeaderProject } from './PageViewHeader'
import { DeletePageDialog } from './DeletePageDialog'
import { PageGrantsDialog } from './PageGrantsDialog'
import { PageSourceAuthBanner } from './PageSourceAuthBanner'
import { SharePageDialog, usePageShareCapabilities } from './SharePageDialog'
import { CreateGroupPopover, type PendingGroup } from './groups/CreateGroupPopover'
import { MoveToGroupMenu } from './groups/MoveToGroupMenu'
import { groupOfPage } from './groups/page-groups'
import { DesignCommentsPanel } from './design/DesignCommentsPanel'
import { PageDesignStage } from './design/PageDesignMode'
import { usePageDesignSession } from './design/usePageDesignSession'

interface PageViewProps {
  pageSlug: string
}

/**
 * One page, rendered embedded in the main content area.
 *
 * Composes the pieces: the page config (live atom copy, or a direct fetch for
 * deep links that land before the first load), the render lease and data
 * snapshot (`usePageRender`), the header (`PageViewHeader`), the sandboxed
 * frame (`PageFrame`) and, while it is on, design mode (`design/`): the page
 * is annotated instead of used, and the comments are sent to a new chat.
 */
export function PageView({ pageSlug }: PageViewProps) {
  const { activeWorkspaceId, onOpenFile, enabledSources, llmConnections, onCreateSession, onSendMessage, isCompactMode } =
    useAppShellContext()
  const { t } = useTranslation()
  const { navigate } = useNavigation()
  const pages = useAtomValue(pagesAtom)

  // Prefer the live atom copy; fall back to a direct fetch for deep links
  // that land before the initial pages load.
  const pageFromAtom = React.useMemo(
    () => pages.find(p => p.config.slug === pageSlug) ?? null,
    [pages, pageSlug],
  )
  const [fallback, setFallback] = React.useState<{ slug: string; page: LoadedPage | null } | null>(null)
  const page = pageFromAtom ?? (fallback?.slug === pageSlug ? fallback.page : null)
  const fallbackResolved = fallback?.slug === pageSlug

  React.useEffect(() => {
    if (pageFromAtom || !activeWorkspaceId) return
    let stale = false
    window.electronAPI
      .getPage(activeWorkspaceId, pageSlug)
      .then(loaded => { if (!stale) setFallback({ slug: pageSlug, page: loaded }) })
      .catch(() => { if (!stale) setFallback({ slug: pageSlug, page: null }) })
    return () => { stale = true }
  }, [activeWorkspaceId, pageSlug, pageFromAtom])

  // Render lease (per content digest) and data snapshot (re-read when page.json is stamped).
  const contentDigest = page?.config.contentDigest
  const hasContent = Boolean(contentDigest)
  const { leaseState, error: leaseError, retry: retryLease } = usePageLease(activeWorkspaceId, pageSlug, contentDigest)
  const snapshot = usePageSnapshot(
    activeWorkspaceId,
    pageSlug,
    Boolean(page),
    `${page?.config.lastRefresh?.at ?? 0}:${page?.config.updatedAt ?? 0}`,
  )

  // ------------------------------------------------------------------
  // Actions
  // ------------------------------------------------------------------
  const [confirmingDelete, setConfirmingDelete] = React.useState(false)
  const [shareOpen, setShareOpen] = React.useState(false)
  const [grantsOpen, setGrantsOpen] = React.useState(false)
  const { sharingEnabled } = usePageShareCapabilities()
  const { projects } = useProjects(activeWorkspaceId)
  const headerProjects = React.useMemo<PageViewHeaderProject[]>(
    () => projects.map(project => ({ id: project.config.id, name: project.config.name })),
    [projects],
  )
  // Claude artifacts need a claude.ai account; the server picks the connection by the same rule.
  // Desktop only: in the Web UI the server's Claude account would publish, not the viewer's.
  const canPublishClaudeArtifact = React.useMemo(
    () => !isWebUI && llmConnections.some(isClaudeAccountConnection),
    [llmConnections],
  )
  const [publishingArtifact, setPublishingArtifact] = React.useState(false)

  const renamePage = React.useCallback(async (name: string) => {
    if (!activeWorkspaceId || !page) return
    try {
      await window.electronAPI.updatePage(activeWorkspaceId, page.config.slug, { name })
    } catch (err) {
      toast.error(t('toast.pageUpdateFailed'), {
        description: err instanceof Error ? err.message : String(err),
      })
    }
  }, [activeWorkspaceId, page, t])

  const moveToProject = React.useCallback(async (projectId: string | null) => {
    if (!activeWorkspaceId || !page) return
    if ((page.config.projectId ?? null) === projectId) return
    try {
      // Explicit null clears the binding (updatePage normalizes null → absent).
      await window.electronAPI.updatePage(activeWorkspaceId, page.config.slug, { projectId })
    } catch (err) {
      toast.error(t('toast.pageUpdateFailed'), {
        description: err instanceof Error ? err.message : String(err),
      })
    }
  }, [activeWorkspaceId, page, t])

  // Groups: the same "Move to group" rows as the library tile's context menu.
  const groups = useAtomValue(pageGroupsAtom)
  const groupsSupported = useAtomValue(pageGroupsSupportedAtom)
  const { run: runGroupCommand } = usePageGroupCommands(activeWorkspaceId)
  const moreButtonRef = React.useRef<HTMLButtonElement>(null)
  const [pendingGroup, setPendingGroup] = React.useState<PendingGroup | null>(null)

  const handleDesignWithAgent = React.useCallback(() => {
    if (!page) return
    navigate(routes.action.newSession({
      input: t('pages.designWithAgentPrompt', { name: page.config.name, slug: page.config.slug }),
    }))
  }, [page, navigate, t])

  const handleBack = React.useCallback(() => navigate(routes.view.pages()), [navigate])

  const openClaudeArtifact = React.useCallback((url: string) => {
    void window.electronAPI.openUrl(url)
  }, [])

  // One click: publish (first time) or update the same artifact in place, with the
  // Claude account connection chats use. A rejected credential offers Reconnect.
  const handlePublishClaudeArtifact = React.useCallback(async (): Promise<void> => {
    if (!activeWorkspaceId || !page || publishingArtifact) return
    setPublishingArtifact(true)
    try {
      const updated = await window.electronAPI.publishPageAsClaudeArtifact(activeWorkspaceId, page.config.slug)
      const url = updated.claudeArtifact?.url
      toast.success(t('toast.pageClaudeArtifactPublished'), {
        description: url,
        ...(url ? { action: { label: t('common.open'), onClick: () => openClaudeArtifact(url) } } : {}),
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      toast.error(t('toast.pageClaudeArtifactFailed'), {
        description: message.replace(/^(Error: )?[A-Z_]+: /, ''),
        ...(message.includes('ARTIFACT_AUTH_REQUIRED')
          ? { action: { label: t('common.reconnect'), onClick: () => navigate(routes.view.settings('ai')) } }
          : {}),
      })
    } finally {
      setPublishingArtifact(false)
    }
  }, [activeWorkspaceId, page, publishingArtifact, t, openClaudeArtifact, navigate])

  const handleOpenFolder = React.useCallback(() => {
    if (page) onOpenFile(page.folderPath)
  }, [page, onOpenFile])

  const handleRefreshPreview = React.useCallback(() => {
    if (!activeWorkspaceId || !page) return
    void window.electronAPI
      .regeneratePageThumbnail(activeWorkspaceId, page.config.slug)
      .then((queued) => {
        if (queued) toast.success(t('toast.pagePreviewQueued'))
        else toast.error(t('toast.pagePreviewFailed'))
      })
      .catch(() => toast.error(t('toast.pagePreviewFailed')))
  }, [activeWorkspaceId, page, t])

  const handleConfirmDelete = React.useCallback(async () => {
    if (!activeWorkspaceId || !page) return
    setConfirmingDelete(false)
    try {
      const result = await window.electronAPI.deletePage(activeWorkspaceId, page.config.slug)
      if (result?.publicCopyMayRemain) {
        toast.warning(t('toast.pageDeleted', { name: page.config.name }), {
          description: t('toast.pagePublicCopyMayRemain'),
        })
      } else {
        toast.success(t('toast.pageDeleted', { name: page.config.name }))
      }
      navigate(routes.view.pages())
    } catch (err) {
      toast.error(t('toast.pageDeleteFailed'), {
        description: err instanceof Error ? err.message : String(err),
      })
    }
  }, [activeWorkspaceId, page, t, navigate])

  // ------------------------------------------------------------------
  // Design mode: annotate the rendered page, send the comments to a new chat
  // ------------------------------------------------------------------
  const [designOn, setDesignOn] = React.useState(false)
  const [sendingDesign, setSendingDesign] = React.useState(false)
  // Screenshots are being taken: nothing of the app may sit over the frame.
  const [capturingDesign, setCapturingDesign] = React.useState(false)
  const frameBoxRef = React.useRef<HTMLDivElement>(null)
  // Compact layout: the comments are a sheet over the page, closed until asked for.
  const [commentsOpen, setCommentsOpen] = React.useState(false)
  // Another page, or a page that lost its content, is not in design mode.
  React.useEffect(() => {
    setDesignOn(false)
    setCommentsOpen(false)
  }, [pageSlug, hasContent])

  const sendDesignRef = React.useRef<() => void>(() => {})
  const design = usePageDesignSession({
    workspaceId: activeWorkspaceId,
    pageSlug,
    active: designOn,
    onSend: () => sendDesignRef.current(),
  })

  const handleSendDesign = React.useCallback(async () => {
    if (!activeWorkspaceId || !page || sendingDesign) return
    const note = design.note.trim()
    if (design.annotations.length === 0 && !note) return
    const { name } = page.config
    setSendingDesign(true)
    // Everything after this point is in the try, so the flags above always come back.
    try {
      // Desktop: a picture of each mark, so the agent sees the page and not only its HTML.
      // The stage is taken down first: its pins and tools sit over the frame.
      let shots: Awaited<ReturnType<typeof captureDesignShots>> | null = null
      if (!isWebUI && design.annotations.length > 0) {
        setCapturingDesign(true)
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        shots = await captureDesignShots({
          annotations: design.annotations,
          detachedIds: design.detachedIds,
          prepareShot: design.prepareShot,
          endShots: design.endShots,
          frameRegion: () => {
            const box = frameBoxRef.current?.querySelector('iframe')?.getBoundingClientRect()
            return box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null
          },
          capture: region => window.electronAPI.captureWindowRegion(region).catch(() => null),
        })
        setCapturingDesign(false)
      }
      const { text, badges } = buildDesignFeedbackMessage({
        page: page.config,
        annotations: design.annotations,
        detachedIds: design.detachedIds,
        note,
        screenshots: shots?.names,
        badgeLabel:
          design.annotations.length > 0
            ? t('pages.design.badge', { name, count: design.annotations.length })
            : t('pages.design.badgeNote', { name }),
      })
      const session = await onCreateSession(activeWorkspaceId, {
        name: t('pages.design.sessionName', { name }),
        thinkingLevel: PAGE_DESIGN_THINKING_LEVEL,
        ...(page.config.projectId ? { projectId: page.config.projectId } : {}),
      })
      onSendMessage(session.id, text, shots?.attachments.length ? shots.attachments : undefined, undefined, badges)
      design.clear()
      setDesignOn(false)
      navigate(routes.view.allSessions(session.id))
    } catch (err) {
      toast.error(t('toast.pageDesignSendFailed'), {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setCapturingDesign(false)
      setSendingDesign(false)
    }
  }, [activeWorkspaceId, page, sendingDesign, design, t, onCreateSession, onSendMessage, navigate])
  sendDesignRef.current = () => void handleSendDesign()

  // ------------------------------------------------------------------
  // Render
  // ------------------------------------------------------------------
  if (!page) {
    return (
      <div className="flex h-full items-center justify-center">
        {fallbackResolved ? (
          <div className="flex flex-col items-center gap-3 text-label text-tertiary">
            <span>{t('pages.notFound')}</span>
            <Button type="button" variant="secondary" onClick={handleBack}>
              <ArrowLeft /> {t('pages.backToPages')}
            </Button>
          </div>
        ) : (
          <LoadingIndicator label={t('common.loading')} />
        )}
      </div>
    )
  }

  const { config } = page
  const refreshFailed = config.lastRefresh && !config.lastRefresh.ok
  const frameReady = hasContent && !leaseError && leaseState !== null && snapshot.ready && Boolean(activeWorkspaceId)
  const designing = designOn && frameReady
  const compact = Boolean(isCompactMode)

  return (
    // No surface of its own: the panel card (paper) shows through.
    <div className="flex h-full flex-col">
      <PageViewHeader
        config={config}
        onBack={handleBack}
        onRename={name => void renamePage(name)}
        design={frameReady ? { on: designOn, onToggle: () => setDesignOn(on => !on) } : undefined}
        claudeArtifact={
          canPublishClaudeArtifact
            ? { publishing: publishingArtifact, onPublish: () => void handlePublishClaudeArtifact() }
            : undefined
        }
        onOpenClaudeArtifact={openClaudeArtifact}
        onShare={sharingEnabled || config.share ? () => setShareOpen(true) : undefined}
        projects={headerProjects}
        onMoveToProject={projectId => void moveToProject(projectId)}
        menuItems={
          groupsSupported ? (
            <MoveToGroupMenu
              groups={groups}
              currentGroupId={groupOfPage(groups, config.id)?.id ?? null}
              onMove={groupId => void runGroupCommand({ type: 'move', pageIds: [config.id], groupId })}
              onNewGroup={() =>
                setPendingGroup({ pageIds: [config.id], pageNames: [config.name], anchor: moreButtonRef.current })
              }
            />
          ) : null
        }
        onOpenFolder={handleOpenFolder}
        onRefreshPreview={handleRefreshPreview}
        onManageGrants={() => setGrantsOpen(true)}
        onDelete={() => setConfirmingDelete(true)}
        moreButtonRef={moreButtonRef}
      />

      {/* Granted sources that lost auth get a reconnect row above the frame */}
      {activeWorkspaceId && (
        <PageSourceAuthBanner
          workspaceId={activeWorkspaceId}
          page={page}
          sources={enabledSources ?? []}
          className="mx-3 mt-2"
        />
      )}

      {/* Last-refresh failure surfaces above the frame, not inside it */}
      {refreshFailed && (
        <Info_Alert
          variant="error"
          inline
          icon={<AlertTriangle className="h-4 w-4" />}
          className="mx-3 mt-2"
        >
          <Info_Alert.Title>{t('pages.refreshFailed')}</Info_Alert.Title>
          {config.lastRefresh?.error && (
            <Info_Alert.Description className="break-all">
              {config.lastRefresh.error}
            </Info_Alert.Description>
          )}
        </Info_Alert>
      )}

      {/* Body: the sandboxed frame as a raised card on the paper; in design mode the comments sit beside it */}
      <div className="relative flex min-h-0 flex-1 gap-3 p-3">
        {!hasContent ? (
          <div className="flex h-full flex-1 flex-col items-center justify-center gap-1 text-center">
            <span className="text-label font-medium text-foreground">{t('pages.noContentTitle')}</span>
            <span className="max-w-md text-label-sm text-tertiary">{t('pages.noContentDescription')}</span>
            <div className="mt-3 flex items-center gap-2">
              <Button type="button" variant="primary" onClick={handleDesignWithAgent}>
                <Sparkles />
                {t('pages.designWithAgent')}
              </Button>
              <Button type="button" variant="secondary" onClick={handleOpenFolder}>
                <FolderOpen />
                {t('pages.openFolder')}
              </Button>
            </div>
          </div>
        ) : leaseError ? (
          <div className="mx-auto w-full max-w-xl pt-8">
            <Info_Alert variant="error" icon={<AlertTriangle className="h-4 w-4" />}>
              <Info_Alert.Title>{t('pages.loadFailed')}</Info_Alert.Title>
              <Info_Alert.Description className="break-all">{leaseError}</Info_Alert.Description>
            </Info_Alert>
            <Button type="button" variant="secondary" className="mt-3" onClick={retryLease}>
              {t('common.retry')}
            </Button>
          </div>
        ) : !leaseState || !snapshot.ready || !activeWorkspaceId ? (
          <div className="flex h-full flex-1 items-center justify-center">
            <LoadingIndicator label={t('common.loading')} />
          </div>
        ) : (
          <>
            {/* The frame fills this box, so design overlays are placed in frame coordinates */}
            <div
              ref={frameBoxRef}
              className={cn(
                'relative h-full min-w-0 flex-1 overflow-hidden rounded-lg shadow-elev-1',
                designing && 'ring-2 ring-accent',
              )}
            >
              <PageFrame
                key={leaseState.lease.leaseId}
                workspaceId={activeWorkspaceId}
                page={page}
                lease={leaseState.lease}
                content={leaseState.content}
                snapshot={snapshot.data}
                design={designing ? design.frame : undefined}
              />
              {designing && !capturingDesign && (
                <PageDesignStage
                  session={design}
                  compact={compact}
                  onToggleComments={() => setCommentsOpen(open => !open)}
                />
              )}
            </div>
            {designing && (!compact || (commentsOpen && !capturingDesign)) && (
              <DesignCommentsPanel
                annotations={design.annotations}
                activeId={design.activeId}
                detachedIds={design.detachedIds}
                note={design.note}
                onNoteChange={design.setNote}
                onOpen={id => {
                  design.openAnnotation(id, { scroll: true })
                  if (compact) setCommentsOpen(false)
                }}
                onRemove={design.removeAnnotation}
                onSend={() => void handleSendDesign()}
                sending={sendingDesign}
                compact={compact}
                onClose={() => setCommentsOpen(false)}
              />
            )}
          </>
        )}
      </div>

      <DeletePageDialog
        pageName={confirmingDelete ? config.name : null}
        shared={Boolean(config.share)}
        onConfirm={handleConfirmDelete}
        onCancel={() => setConfirmingDelete(false)}
      />

      <CreateGroupPopover
        pending={pendingGroup}
        onCreate={(name, pageIds) => {
          setPendingGroup(null)
          void runGroupCommand({ type: 'create', name, pageIds })
        }}
        onCancel={() => setPendingGroup(null)}
      />

      {activeWorkspaceId && (
        <SharePageDialog
          workspaceId={activeWorkspaceId}
          page={page}
          hasSnapshot={snapshot.data !== null}
          sharingEnabled={sharingEnabled}
          open={shareOpen}
          onOpenChange={setShareOpen}
        />
      )}

      {activeWorkspaceId && (
        <PageGrantsDialog
          workspaceId={activeWorkspaceId}
          page={page}
          open={grantsOpen}
          onOpenChange={setGrantsOpen}
        />
      )}
    </div>
  )
}
