import * as React from 'react'
import { createPortal } from 'react-dom'
import { PanelsTopLeft } from 'lucide-react'
import {
  DndContext,
  DragOverlay,
  pointerWithin,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type DropAnimation,
} from '@dnd-kit/core'
import { useAtomValue } from 'jotai'
import { pageGroupsAtom, pageGroupsSupportedAtom, pagesAtom } from '@/atoms/pages'
import { usePageGroupCommands } from '@/hooks/usePageGroups'
import { SidebarDndStateContext, type SidebarDndState, type SidebarRowDnd } from '@/components/app-shell/LeftSidebar'
import { CreateGroupPopover, type PendingGroup } from './CreateGroupPopover'
import { travelBackAnimation, usePageDragSensors } from './page-drag'
import { dropCommand, dropTargetId, parseDropTargetId, resolveDrop, type DropResult } from './page-groups'

const NO_DROP: DropResult = { kind: 'none' }

/** `dnd` of a page's row in the sidebar: it can be picked up, and dropped on. */
export function sidebarPageRowDnd(pageId: string): SidebarRowDnd {
  return { dragId: pageId, dropId: dropTargetId({ kind: 'page', pageId }) }
}

/** `dnd` of a group's folder row: a page dropped on it moves into the group. */
export function sidebarGroupRowDnd(groupId: string): SidebarRowDnd {
  return { dropId: dropTargetId({ kind: 'group', groupId }) }
}

/** `dnd` of the Pages row itself: a grouped page dropped on it leaves its group. */
export const SIDEBAR_PAGES_ROOT_DND: SidebarRowDnd = { dropId: dropTargetId({ kind: 'ungrouped' }) }

interface SidebarPagesDndProps {
  workspaceId: string | null | undefined
  /** The sidebar */
  children: React.ReactNode
}

/**
 * Drag-and-drop for the sidebar's Pages list, with the library grid's rules
 * (`resolveDrop`): a page dropped on an ungrouped page offers to group the two,
 * on a folder (or a page inside one) moves it there, on the Pages row takes it
 * out of its group. A drop that changes nothing sends the row back.
 *
 * Wraps the whole sidebar because the rows it connects sit at three levels
 * (Pages, folders, pages); only rows with `dnd` take part. It reads and changes
 * groups itself, so the shell only has to mark the rows.
 */
export function SidebarPagesDnd({ workspaceId, children }: SidebarPagesDndProps) {
  const pages = useAtomValue(pagesAtom)
  const groups = useAtomValue(pageGroupsAtom)
  const supported = useAtomValue(pageGroupsSupportedAtom)
  const { run } = usePageGroupCommands(workspaceId)
  const sensors = usePageDragSensors()

  const [activeId, setActiveId] = React.useState<string | null>(null)
  const [overId, setOverId] = React.useState<string | null>(null)
  const [pendingGroup, setPendingGroup] = React.useState<PendingGroup | null>(null)
  const [dropAnimation, setDropAnimation] = React.useState<DropAnimation | null>(null)

  const hover = activeId ? resolveDrop(activeId, parseDropTargetId(overId), groups) : NO_DROP
  // While the name prompt is open, the row the page was dropped on stays marked.
  const promptTargetId = pendingGroup?.pageIds[0]
  const hintedDropId =
    hover.kind !== 'none' ? overId : promptTargetId ? dropTargetId({ kind: 'page', pageId: promptTargetId }) : null
  const state = React.useMemo<SidebarDndState | null>(
    () => (supported ? { activeDragId: activeId, hintedDropId } : null),
    [supported, activeId, hintedDropId],
  )

  const endDrag = () => {
    setActiveId(null)
    setOverId(null)
  }

  const handleDragStart = (event: DragStartEvent) => {
    setActiveId(String(event.active.id))
    setPendingGroup(null)
  }

  const handleDragOver = (event: DragOverEvent) => setOverId(event.over ? String(event.over.id) : null)

  const handleDragEnd = (event: DragEndEvent) => {
    const result = resolveDrop(String(event.active.id), parseDropTargetId(event.over?.id), groups)
    setDropAnimation(result.kind === 'none' ? travelBackAnimation() : null)
    if (result.kind === 'create') {
      const source = pages.find(page => page.config.id === result.sourceId)
      const target = pages.find(page => page.config.id === result.targetId)
      if (source && target) {
        const targetRow = dropTargetId({ kind: 'page', pageId: result.targetId })
        setPendingGroup({
          // Target first: it is where the group appears to form.
          pageIds: [target.config.id, source.config.id],
          pageNames: [source.config.name, target.config.name],
          anchor: document.querySelector<HTMLElement>(`[data-dnd-drop="${CSS.escape(targetRow)}"]`),
        })
      }
    } else {
      const command = dropCommand(result)
      if (command) void run(command)
    }
    endDrag()
  }

  const activePage = activeId ? pages.find(page => page.config.id === activeId) : undefined

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerWithin}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={() => {
        setDropAnimation(travelBackAnimation())
        endDrag()
      }}
    >
      <SidebarDndStateContext.Provider value={state}>{children}</SidebarDndStateContext.Provider>

      {/* On the body: the sidebar scrolls and clips, the copy must not. */}
      {createPortal(
        <DragOverlay dropAnimation={dropAnimation}>
          {activePage && (
            // Hangs just below the pointer: rows are one line high, so a copy under the
            // pointer would hide the row it is about to be dropped on, and its mark.
            <div className="flex h-row-sidebar w-max max-w-52 translate-x-2 translate-y-5 cursor-grabbing items-center gap-2 rounded-sm bg-floating px-2 text-label text-foreground shadow-elev-2">
              <PanelsTopLeft className="size-4 shrink-0 text-tertiary" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{activePage.config.name}</span>
            </div>
          )}
        </DragOverlay>,
        document.body,
      )}

      <CreateGroupPopover
        pending={pendingGroup}
        onCreate={(name, pageIds) => {
          setPendingGroup(null)
          void run({ type: 'create', name, pageIds })
        }}
        onCancel={() => setPendingGroup(null)}
      />
    </DndContext>
  )
}
