import * as React from 'react'
import { FolderPlus, Globe2, Lock, MoreHorizontal, RefreshCw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { IconButton } from '@/components/ui/button'
import { ContextMenu, ContextMenuTrigger, StyledContextMenuContent } from '@/components/ui/styled-context-menu'
import { DropdownMenu, DropdownMenuTrigger, StyledDropdownMenuContent } from '@/components/ui/styled-dropdown'
import { ContextMenuProvider, DropdownMenuProvider, useMenuComponents } from '@/components/ui/menu-context'
import type { LoadedPage } from '@craft-agent/shared/pages/types'
import { PageFreshness, PageKindBadge, PagePosterPlaceholder } from './page-visuals'
import { useInView } from '@/hooks/useInView'

export interface PageTileProject {
  name: string
  color?: string
}

/**
 * Drag wiring from the library grid, applied to the tile's own button (never a
 * wrapper: a second focusable element around a button would be announced twice).
 */
export interface PageTileDrag {
  setNodeRef: (node: HTMLElement | null) => void
  /** Pointer/touch activators. No keyboard drag: Enter and Space open the page, the menu moves it. */
  listeners: React.HTMLAttributes<HTMLButtonElement> | undefined
  /** This tile is the one being dragged (its copy travels in the overlay) */
  isDragging: boolean
  /** Any drag is under way: no menu may open over it */
  dragActive: boolean
}

interface PageTileProps {
  page: LoadedPage
  /** Resolved owning project (undefined when the page is unassigned) */
  project?: PageTileProject
  onOpen: () => void
  onDelete: () => void
  drag?: PageTileDrag
  /** Mark the tile as the target of a page-on-page drop (the two would form a group) */
  mergeHint?: boolean
  /** Extra menu rows above Delete, built with `useMenuComponents()` */
  menuItems?: React.ReactNode
}

const TILE_SURFACE = 'relative flex w-full min-w-0 flex-col overflow-hidden rounded-lg bg-raised text-left shadow-elev-1'

// ---------------------------------------------------------------------------
// Poster
// ---------------------------------------------------------------------------

/** Posters already fetched, so a second tile for the same page (the drag copy) shows it at once. */
const posterCache = new Map<string, string>()
const POSTER_CACHE_MAX = 120

/**
 * The page's cached preview poster as a data URL, or null (→ kind placeholder).
 * Fetched lazily once `visible`, and only while the poster is fresh: "fresh" =
 * the poster's digest matches the current content digest, mirroring
 * `isThumbnailFresh` server-side (inlined here: the renderer must not import
 * Node-backed `@craft-agent/shared` code).
 */
function usePagePoster(page: LoadedPage, visible: boolean): string | null {
  const { config } = page
  const posterDigest =
    config.thumbnail && config.contentDigest && config.thumbnail.digest === config.contentDigest
      ? config.contentDigest
      : null
  const cacheKey = posterDigest ? `${page.workspaceId}:${config.slug}:${posterDigest}` : null
  const [posterUrl, setPosterUrl] = React.useState<string | null>(() => (cacheKey ? posterCache.get(cacheKey) ?? null : null))

  React.useEffect(() => {
    // Reset when the page has no fresh poster (e.g. content just changed).
    if (!cacheKey || !posterDigest) {
      setPosterUrl(null)
      return
    }
    const cached = posterCache.get(cacheKey)
    if (cached) {
      setPosterUrl(cached)
      return
    }
    if (!visible) return
    let cancelled = false
    void window.electronAPI
      .getPageThumbnail(page.workspaceId, config.slug)
      .then((result) => {
        // Guard against a stale response after another content change.
        if (cancelled || !result || result.digest !== posterDigest) return
        if (posterCache.size >= POSTER_CACHE_MAX) posterCache.delete(posterCache.keys().next().value as string)
        posterCache.set(cacheKey, result.dataUrl)
        setPosterUrl(result.dataUrl)
      })
      .catch(() => { /* posterless → placeholder stays */ })
    return () => { cancelled = true }
  }, [page.workspaceId, config.slug, posterDigest, cacheKey, visible])

  return posterUrl
}

// ---------------------------------------------------------------------------
// Content (shared by the tile and its drag copy)
// ---------------------------------------------------------------------------

interface PageTileContentProps {
  page: LoadedPage
  project?: PageTileProject
  posterUrl: string | null
  posterRef?: React.Ref<HTMLDivElement>
  mergeHint?: boolean
}

/** A 16:10 poster on a sunken well, then title and a meta row (design spec §7.13). */
function PageTileContent({ page, project, posterUrl, posterRef, mergeHint }: PageTileContentProps) {
  const { t } = useTranslation()
  const { config } = page
  return (
    <>
      {/* Preview poster when fresh, else the kind placeholder */}
      <div ref={posterRef} className="relative aspect-[16/10] w-full overflow-hidden border-b border-subtle bg-sunken">
        {posterUrl ? (
          <img
            src={posterUrl}
            alt=""
            aria-hidden
            loading="lazy"
            decoding="async"
            draggable={false}
            className="absolute inset-0 h-full w-full object-cover object-top"
          />
        ) : (
          <PagePosterPlaceholder kind={config.kind} />
        )}
        {mergeHint && (
          <span className="pointer-events-none absolute top-2 right-2 grid size-7 place-items-center rounded-full bg-accent-solid text-on-accent shadow-elev-2">
            <FolderPlus className="size-3.5" aria-hidden />
          </span>
        )}
      </div>

      {/* Footer: title, then metadata (kind chip · freshness · project … shared) */}
      <div className="flex min-w-0 flex-col gap-1 px-3 pt-2.5 pb-3">
        <span className="truncate text-label-lg font-medium text-foreground">{config.name}</span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-label-sm text-tertiary">
          <PageKindBadge kind={config.kind} />
          <PageFreshness config={config} />
          {project && (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: project.color ?? 'var(--text-tertiary)' }}
                aria-hidden
              />
              <span className="truncate">{project.name}</span>
            </span>
          )}
          {config.share && (
            <span className="ml-auto inline-flex shrink-0 items-center gap-1" title={t('pages.shared')}>
              {config.share.passwordProtected
                ? <Lock className="size-3.5" aria-hidden />
                : <Globe2 className="size-3.5" aria-hidden />}
              {t('pages.shared')}
            </span>
          )}
        </span>
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------
// Menu (the same rows in the context menu and the ⋯ menu)
// ---------------------------------------------------------------------------

interface PageTileMenuItemsProps {
  onOpen: () => void
  onRefreshPreview: () => void
  onDelete: () => void
  extra?: React.ReactNode
}

function PageTileMenuItems({ onOpen, onRefreshPreview, onDelete, extra }: PageTileMenuItemsProps) {
  const { t } = useTranslation()
  const { MenuItem } = useMenuComponents()
  return (
    <>
      <MenuItem onClick={onOpen}>{t('common.open')}</MenuItem>
      <MenuItem onClick={onRefreshPreview}>
        <RefreshCw />
        {t('pages.refreshPreview')}
      </MenuItem>
      {extra}
      <MenuItem variant="destructive" onClick={onDelete}>
        <Trash2 />
        {t('pages.deletePage')}
      </MenuItem>
    </>
  )
}

// ---------------------------------------------------------------------------
// Tile
// ---------------------------------------------------------------------------

/**
 * One tile in the Pages library grid: a raised card that opens the page.
 * Shows the cached preview poster when one is fresh (fetched once the tile
 * scrolls into view), otherwise the kind placeholder.
 *
 * Hover lifts the card 2px (× --motion-scale, so 0 under reduced motion) onto
 * elev-2 over 150ms. The menu is on right-click and on the ⋯ button, which
 * shows on hover and focus and always where there is no hover (touch): there a
 * press-and-hold picks the tile up instead of opening a menu.
 */
export function PageTile({ page, project, onOpen, onDelete, drag, mergeHint = false, menuItems }: PageTileProps) {
  const { t } = useTranslation()
  const { config } = page
  const [posterRef, inView] = useInView<HTMLDivElement>()
  const posterUrl = usePagePoster(page, inView)

  const refreshPreview = React.useCallback(() => {
    void window.electronAPI
      .regeneratePageThumbnail(page.workspaceId, config.slug)
      .then((queued) => {
        if (queued) toast.success(t('toast.pagePreviewQueued'))
        else toast.error(t('toast.pagePreviewFailed'))
      })
      .catch(() => toast.error(t('toast.pagePreviewFailed')))
  }, [page.workspaceId, config.slug, t])

  const items = <PageTileMenuItems onOpen={onOpen} onRefreshPreview={refreshPreview} onDelete={onDelete} extra={menuItems} />

  return (
    <div className="group/tile relative flex min-w-0">
      <ContextMenu>
        <ContextMenuTrigger asChild disabled={drag?.dragActive}>
          <button
            ref={drag?.setNodeRef}
            type="button"
            onClick={onOpen}
            aria-label={config.name}
            data-page-tile={config.id}
            {...drag?.listeners}
            className={cn(
              TILE_SURFACE,
              'cursor-pointer transition-[translate,scale,opacity,box-shadow] duration-fast ease-out',
              'hover:translate-y-[calc(-2px*var(--motion-scale))] hover:shadow-elev-2',
              drag?.isDragging && 'opacity-35',
              mergeHint && 'scale-[0.97] ring-2 ring-accent ring-offset-2 ring-offset-background',
            )}
          >
            <PageTileContent page={page} project={project} posterUrl={posterUrl} posterRef={posterRef} mergeHint={mergeHint} />
          </button>
        </ContextMenuTrigger>
        <StyledContextMenuContent>
          <ContextMenuProvider>{items}</ContextMenuProvider>
        </StyledContextMenuContent>
      </ContextMenu>

      {!drag?.dragActive && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              size="sm"
              icon={<MoreHorizontal />}
              aria-label={t('pages.tileActions', { name: config.name })}
              className={cn(
                'absolute top-2 right-2 bg-raised shadow-elev-1 hover:bg-raised',
                'opacity-0 group-hover/tile:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100',
              )}
            />
          </DropdownMenuTrigger>
          <StyledDropdownMenuContent align="end">
            <DropdownMenuProvider>{items}</DropdownMenuProvider>
          </StyledDropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}

/** A static copy of a tile, shown under the pointer while the tile is dragged. */
export function PageTileDragCopy({ page, project }: Pick<PageTileProps, 'page' | 'project'>) {
  const posterUrl = usePagePoster(page, true)
  return (
    <div className={TILE_SURFACE}>
      <PageTileContent page={page} project={project} posterUrl={posterUrl} />
    </div>
  )
}
