import * as React from 'react'
import { ChevronRight, Folder, FolderOpen, MoreHorizontal, Pencil, Ungroup } from 'lucide-react'
import { useDroppable } from '@dnd-kit/core'
import { motion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { TWEEN } from '@craft-agent/ui/motion'
import { PAGE_GROUP_NAME_MAX_LENGTH } from '@craft-agent/shared/pages/groups'
import type { PageGroup } from '@craft-agent/shared/pages/types'
import { cn } from '@/lib/utils'
import { IconButton } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
} from '@/components/ui/styled-dropdown'
import { dropTargetId } from './page-groups'

interface PageGroupSectionProps {
  group: PageGroup
  /** Pages shown in the group (after the project filter) */
  count: number
  collapsed: boolean
  /** A dragged page would move into this group */
  dropHint: boolean
  /** Drop target only while the grid has drag and drop on */
  droppable: boolean
  /** Classes of the tile grid, shared with the ungrouped area */
  gridClassName: string
  onToggle: () => void
  onRename: (name: string) => void
  onUngroup: () => void
  children: React.ReactNode
}

/**
 * One group in the Pages library: a sunken container with a header (disclosure,
 * name, count, ⋯) over its tiles. The whole section is one drop target, also
 * while collapsed; its tiles are not (one level only).
 *
 * Collapsing changes the layout once, without a height animation; the tiles
 * fade in on expand, like the sidebar's sections.
 */
export function PageGroupSection({
  group,
  count,
  collapsed,
  dropHint,
  droppable,
  gridClassName,
  onToggle,
  onRename,
  onUngroup,
  children,
}: PageGroupSectionProps) {
  const { t } = useTranslation()
  const { setNodeRef } = useDroppable({
    id: dropTargetId({ kind: 'group', groupId: group.id }),
    disabled: !droppable,
  })

  // Inline rename: null = display mode, string = the draft being edited.
  const [nameDraft, setNameDraft] = React.useState<string | null>(null)
  // The menu holds focus while it is open and returns it to its button when it
  // closes, so a rename started from the menu takes focus at that moment instead.
  const renameFromMenu = React.useRef(false)
  const nameInputRef = React.useRef<HTMLInputElement>(null)
  const commitRename = () => {
    const next = (nameDraft ?? '').trim()
    setNameDraft(null)
    if (next && next !== group.name) onRename(next)
  }

  const FolderIcon = collapsed ? Folder : FolderOpen

  return (
    <section
      ref={setNodeRef}
      aria-label={group.name}
      className={cn(
        'group/section rounded-xl bg-sunken transition-[box-shadow,background-color] duration-fast ease-out',
        dropHint && 'bg-accent-tint ring-2 ring-accent',
      )}
    >
      <div className="flex h-10 items-center gap-1.5 pr-2 pl-1.5">
        {nameDraft !== null ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5">
            <FolderIcon className="size-4 shrink-0 text-secondary" aria-hidden />
            <Input
              ref={nameInputRef}
              autoFocus
              value={nameDraft}
              maxLength={PAGE_GROUP_NAME_MAX_LENGTH}
              onChange={event => setNameDraft(event.target.value)}
              onFocus={event => event.target.select()}
              onBlur={commitRename}
              onKeyDown={event => {
                if (event.key === 'Enter') commitRename()
                else if (event.key === 'Escape') setNameDraft(null)
              }}
              aria-label={t('pages.groups.nameLabel')}
              className="h-control max-w-80 flex-1 px-2 text-label-lg font-medium md:text-label-lg"
            />
          </div>
        ) : (
          <button
            type="button"
            onClick={onToggle}
            onDoubleClick={() => setNameDraft(group.name)}
            aria-expanded={!collapsed}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left"
          >
            <ChevronRight
              className={cn(
                'size-3.5 shrink-0 text-tertiary transition-transform duration-fast',
                !collapsed && 'rotate-90',
              )}
              aria-hidden
            />
            <FolderIcon className="size-4 shrink-0 text-secondary" aria-hidden />
            <span className="truncate text-label-lg font-medium text-foreground">{group.name}</span>
            <span className="text-label-sm tabular-nums text-tertiary">{count}</span>
          </button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              size="sm"
              icon={<MoreHorizontal />}
              aria-label={t('pages.groups.actions', { name: group.name })}
              // Shown on hover and keyboard focus; always in the touch shell, where there is no hover.
              className="opacity-0 group-hover/section:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 @max-mobile/shell:opacity-100"
            />
          </DropdownMenuTrigger>
          <StyledDropdownMenuContent
            align="end"
            onCloseAutoFocus={event => {
              if (!renameFromMenu.current) return
              renameFromMenu.current = false
              event.preventDefault()
              nameInputRef.current?.focus()
            }}
          >
            <StyledDropdownMenuItem
              onClick={() => {
                renameFromMenu.current = true
                setNameDraft(group.name)
              }}
            >
              <Pencil />
              {t('pages.groups.rename')}
            </StyledDropdownMenuItem>
            <StyledDropdownMenuItem onClick={onUngroup}>
              <Ungroup />
              {t('pages.groups.ungroup')}
            </StyledDropdownMenuItem>
          </StyledDropdownMenuContent>
        </DropdownMenu>
      </div>
      {!collapsed && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={TWEEN.fast}
          className={cn(gridClassName, 'px-3 pb-3')}
        >
          {children}
        </motion.div>
      )}
    </section>
  )
}
