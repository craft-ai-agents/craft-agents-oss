import * as React from 'react'
import { FolderOutput } from 'lucide-react'
import {
  DndContext,
  DragOverlay,
  pointerWithin,
  useDraggable,
  useDroppable,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type DropAnimation,
} from '@dnd-kit/core'
import { useTranslation } from 'react-i18next'
import type { LoadedPage, PageGroup, PageGroupCommand } from '@craft-agent/shared/pages/types'
import { cn } from '@/lib/utils'
import * as storage from '@/lib/local-storage'
import { PageTile, PageTileDragCopy, type PageTileProject } from '../PageTile'
import { CreateGroupPopover, type PendingGroup } from './CreateGroupPopover'
import { MoveToGroupMenu } from './MoveToGroupMenu'
import { PageGroupSection } from './PageGroupSection'
import { travelBackAnimation, usePageDragSensors } from './page-drag'
import {
  buildPagesLayout,
  dropCommand,
  dropTargetId,
  groupOfPage,
  parseDropTargetId,
  resolveDrop,
  toggleCollapsed,
  UNGROUP_BAR_ID,
  type DropResult,
  type DropTarget,
} from './page-groups'

/**
 * Tile grid: auto-fill 240px tiles, 16px gap. Compact (shell < 768px) tightens
 * the gap to 10px; below the width where auto-fill would drop to one column,
 * two columns are kept.
 */
const TILE_GRID = cn(
  'grid w-full grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-4',
  '@max-mobile/shell:gap-2.5',
  '@max-[33.5rem]/panel:grid-cols-2 @max-[33.5rem]/panel:gap-2.5',
)

/**
 * What the pointer is over. The ungroup bar floats above the grid, so it wins
 * over everything under it; a tile wins over the container it sits in.
 */
const pointerTarget: CollisionDetection = args => {
  const hits = pointerWithin(args)
  const bar = hits.find(hit => hit.id === UNGROUP_BAR_ID)
  if (bar) return [bar]
  const tile = hits.find(hit => parseDropTargetId(hit.id)?.kind === 'page')
  return tile ? [tile] : hits
}

const UNGROUPED: DropTarget = { kind: 'ungrouped' }

// ---------------------------------------------------------------------------
// Collapse state (per client and workspace, like the sidebar's sections)
// ---------------------------------------------------------------------------

function useCollapsedGroups(workspaceId: string | null | undefined): [ReadonlySet<string>, (groupId: string) => void] {
  const suffix = workspaceId ?? undefined
  const read = React.useCallback(
    () => new Set(storage.get<string[]>(storage.KEYS.collapsedPageGroups, [], suffix)),
    [suffix],
  )
  const [collapsed, setCollapsed] = React.useState(read)
  React.useEffect(() => setCollapsed(read()), [read])

  const toggle = React.useCallback(
    (groupId: string) => {
      setCollapsed(previous => {
        const next = toggleCollapsed(previous, groupId)
        storage.set(storage.KEYS.collapsedPageGroups, [...next], suffix)
        return next
      })
    },
    [suffix],
  )
  return [collapsed, toggle]
}

// ---------------------------------------------------------------------------
// Tile + ungrouped area
// ---------------------------------------------------------------------------

interface GridTileProps {
  page: LoadedPage
  project?: PageTileProject
  dndEnabled: boolean
  /** Ungrouped tiles accept a drop (to form a group); grouped ones never do */
  acceptsDrop: boolean
  dragActive: boolean
  mergeHint: boolean
  menuItems: React.ReactNode
  registerElement: (pageId: string, element: HTMLElement | null) => void
  onOpen: () => void
  onDelete: () => void
}

function GridTile({
  page,
  project,
  dndEnabled,
  acceptsDrop,
  dragActive,
  mergeHint,
  menuItems,
  registerElement,
  onOpen,
  onDelete,
}: GridTileProps) {
  const pageId = page.config.id
  const { setNodeRef: setDragRef, listeners, isDragging } = useDraggable({ id: pageId, disabled: !dndEnabled })
  const { setNodeRef: setDropRef } = useDroppable({
    id: dropTargetId({ kind: 'page', pageId }),
    disabled: !dndEnabled || !acceptsDrop || isDragging,
  })
  const setNodeRef = React.useCallback(
    (node: HTMLElement | null) => {
      setDragRef(node)
      setDropRef(node)
      registerElement(pageId, node)
    },
    [setDragRef, setDropRef, registerElement, pageId],
  )
  return (
    <PageTile
      page={page}
      project={project}
      onOpen={onOpen}
      onDelete={onDelete}
      mergeHint={mergeHint}
      menuItems={menuItems}
      drag={{ setNodeRef, listeners: dndEnabled ? listeners : undefined, isDragging, dragActive }}
    />
  )
}

interface UngroupedAreaProps {
  /** A grouped page is being dragged: dropping here takes it out of its group */
  active: boolean
  droppable: boolean
  children: React.ReactNode
}

/** Everything below the groups. It fills the rest of the pane, so empty space under the tiles is a drop target too. */
function UngroupedArea({ active, droppable, children }: UngroupedAreaProps) {
  const { setNodeRef, isOver } = useDroppable({ id: dropTargetId(UNGROUPED), disabled: !droppable })
  return (
    <div
      ref={setNodeRef}
      className={cn(
        'relative flex-1 rounded-xl transition-[box-shadow,background-color] duration-fast ease-out',
        active && isOver && 'bg-accent-tint outline-1 outline-offset-8 outline-dashed outline-[var(--accent)]',
      )}
    >
      {children}
    </div>
  )
}

/**
 * Shown while a grouped page is dragged: a drop target at the bottom of the
 * pane, so a page can be taken out of its group wherever the grid is scrolled
 * to and however full it is. It sits outside the scrolling area on purpose:
 * dnd-kit shifts a target's measured box by its ancestors' scroll, which would
 * misplace a box that does not scroll with them.
 */
function UngroupBar() {
  const { t } = useTranslation()
  const { setNodeRef, isOver } = useDroppable({ id: UNGROUP_BAR_ID })
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-sticky flex justify-center px-gutter">
      <div
        ref={setNodeRef}
        className={cn(
          'inline-flex h-11 max-w-full items-center gap-2 rounded-full border border-dashed border-strong bg-floating px-4',
          'text-label text-secondary shadow-elev-2 transition-[scale,background-color,border-color,color] duration-fast ease-out',
          isOver && 'scale-[1.04] border-accent bg-accent-tint text-accent',
        )}
      >
        <FolderOutput className="size-4 shrink-0" aria-hidden />
        <span className="truncate">{t('pages.groups.dropToUngroup')}</span>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Grid
// ---------------------------------------------------------------------------

export interface PagesGridProps {
  /** Sizing of the grid's pane (it scrolls inside) */
  className?: string
  workspaceId: string | null | undefined
  /** Pages to show (already filtered by project) */
  pages: readonly LoadedPage[]
  groups: readonly PageGroup[]
  /** False on servers without page groups: a plain grid, no drag and drop, no group menu */
  groupsEnabled: boolean
  projectsById: ReadonlyMap<string, PageTileProject>
  onOpenPage: (slug: string) => void
  onDeletePage: (page: LoadedPage) => void
  /** Apply a group command (optimistic; failures are reported by the caller's hook) */
  onGroupCommand: (command: PageGroupCommand) => void
}

/**
 * The Pages library grid with one level of groups.
 *
 * Drag a page onto an ungrouped page to group the two (after a name prompt),
 * onto a group to move it in, or onto the bar that appears at the bottom (or
 * any empty space below the groups) to take it out.
 * Inside a group a page is never a drop target, so dropping on a sibling
 * changes nothing and the tile travels back. The same moves are in each tile's
 * context menu ("Move to group") for keyboard and touch.
 */
export function PagesGrid({
  className,
  workspaceId,
  pages,
  groups,
  groupsEnabled,
  projectsById,
  onOpenPage,
  onDeletePage,
  onGroupCommand,
}: PagesGridProps) {
  const [collapsed, toggleGroup] = useCollapsedGroups(workspaceId)
  const [activeId, setActiveId] = React.useState<string | null>(null)
  const [activeWidth, setActiveWidth] = React.useState<number | undefined>()
  const [over, setOver] = React.useState<DropTarget | null>(null)
  const [pendingGroup, setPendingGroup] = React.useState<PendingGroup | null>(null)
  const [dropAnimation, setDropAnimation] = React.useState<DropAnimation | null>(null)

  const sensors = usePageDragSensors()

  const effectiveGroups = groupsEnabled ? groups : NO_GROUPS
  const layout = React.useMemo(() => buildPagesLayout(pages, effectiveGroups), [pages, effectiveGroups])
  const pagesById = React.useMemo(() => new Map(pages.map(page => [page.config.id, page])), [pages])

  // Tile elements by page id: the create prompt points at the tile a page was dropped on.
  const tileElements = React.useRef(new Map<string, HTMLElement>())
  const registerElement = React.useCallback((pageId: string, element: HTMLElement | null) => {
    if (element) tileElements.current.set(pageId, element)
    else tileElements.current.delete(pageId)
  }, [])

  const hover: DropResult = activeId ? resolveDrop(activeId, over, effectiveGroups) : NO_DROP
  const mergeTargetId =
    hover.kind === 'create' ? hover.targetId : pendingGroup?.pageIds.length === 2 ? pendingGroup.pageIds[0] : null
  const groupTargetId = hover.kind === 'move' ? hover.groupId : null
  const draggingGrouped = activeId !== null && Boolean(groupOfPage(effectiveGroups, activeId))
  const dragActive = activeId !== null

  const endDrag = () => {
    setActiveId(null)
    setOver(null)
  }

  const handleDragStart = (event: DragStartEvent) => {
    setActiveId(String(event.active.id))
    setActiveWidth(event.active.rect.current.initial?.width)
    setPendingGroup(null)
  }

  const handleDragOver = (event: DragOverEvent) => setOver(parseDropTargetId(event.over?.id))

  const handleDragEnd = (event: DragEndEvent) => {
    const result = resolveDrop(String(event.active.id), parseDropTargetId(event.over?.id), effectiveGroups)
    // A drop that changes nothing sends the tile back; any other drop just lands.
    setDropAnimation(result.kind === 'none' ? travelBackAnimation() : null)
    if (result.kind === 'create') {
      const source = pagesById.get(result.sourceId)
      const target = pagesById.get(result.targetId)
      if (source && target) {
        setPendingGroup({
          // Target first: it is where the group appears to form.
          pageIds: [target.config.id, source.config.id],
          pageNames: [source.config.name, target.config.name],
          anchor: tileElements.current.get(target.config.id) ?? null,
        })
      }
    } else {
      const command = dropCommand(result)
      if (command) onGroupCommand(command)
    }
    endDrag()
  }

  const renderTile = (page: LoadedPage, grouped: PageGroup | null) => {
    const pageId = page.config.id
    return (
      <GridTile
        key={pageId}
        page={page}
        project={page.config.projectId ? projectsById.get(page.config.projectId) : undefined}
        dndEnabled={groupsEnabled}
        acceptsDrop={grouped === null}
        dragActive={dragActive}
        mergeHint={mergeTargetId === pageId}
        registerElement={registerElement}
        onOpen={() => onOpenPage(page.config.slug)}
        onDelete={() => onDeletePage(page)}
        menuItems={
          groupsEnabled ? (
            <MoveToGroupMenu
              groups={groups}
              currentGroupId={grouped?.id ?? null}
              onMove={groupId => onGroupCommand({ type: 'move', pageIds: [pageId], groupId })}
              onNewGroup={() =>
                setPendingGroup({
                  pageIds: [pageId],
                  pageNames: [page.config.name],
                  anchor: tileElements.current.get(pageId) ?? null,
                })
              }
            />
          ) : null
        }
      />
    )
  }

  const activePage = activeId ? pagesById.get(activeId) : undefined

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerTarget}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={() => {
        setDropAnimation(travelBackAnimation())
        endDrag()
      }}
    >
      {/* The pane: the grid scrolls inside it, the ungroup bar stays at its bottom edge */}
      <div className={cn('relative', className)}>
        <div className="h-full overflow-y-auto">
          {/* Inset on the panel gutter (where the title starts); min-h-full lets the ungrouped area reach the pane's end. */}
          <div
            className={cn(
              'mx-auto flex min-h-full w-full max-w-[1440px] flex-col gap-4 px-gutter pt-1.5 pb-8',
              '@max-mobile/shell:gap-2.5 @max-mobile/shell:pb-6 @max-[33.5rem]/panel:pb-6',
            )}
          >
            {layout.groups.map(({ group, pages: groupPages }) => (
              <PageGroupSection
                key={group.id}
                group={group}
                count={groupPages.length}
                collapsed={collapsed.has(group.id)}
                dropHint={groupTargetId === group.id}
                droppable={groupsEnabled}
                gridClassName={TILE_GRID}
                onToggle={() => toggleGroup(group.id)}
                onRename={name => onGroupCommand({ type: 'rename', groupId: group.id, name })}
                onUngroup={() => onGroupCommand({ type: 'delete', groupId: group.id })}
              >
                {groupPages.map(page => renderTile(page, group))}
              </PageGroupSection>
            ))}
            <UngroupedArea active={draggingGrouped} droppable={groupsEnabled}>
              <div className={TILE_GRID}>{layout.ungrouped.map(page => renderTile(page, null))}</div>
            </UngroupedArea>
          </div>
        </div>
        {draggingGrouped && <UngroupBar />}
      </div>

      <DragOverlay dropAnimation={dropAnimation}>
        {activePage && (
          <div className="pointer-events-none flex rotate-[1.5deg] scale-[1.03] rounded-lg shadow-elev-3" style={{ width: activeWidth }}>
            <PageTileDragCopy
              page={activePage}
              project={activePage.config.projectId ? projectsById.get(activePage.config.projectId) : undefined}
            />
          </div>
        )}
      </DragOverlay>

      <CreateGroupPopover
        pending={pendingGroup}
        onCreate={(name, pageIds) => {
          setPendingGroup(null)
          onGroupCommand({ type: 'create', name, pageIds })
        }}
        onCancel={() => setPendingGroup(null)}
      />
    </DndContext>
  )
}

const NO_GROUPS: readonly PageGroup[] = []
const NO_DROP: DropResult = { kind: 'none' }
