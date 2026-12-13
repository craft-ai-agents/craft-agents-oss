import * as React from 'react'
import { FolderPlus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { PAGE_GROUP_NAME_MAX_LENGTH } from '@craft-agent/shared/pages/groups'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'

export interface PendingGroup {
  /** Ids of the pages the new group will hold */
  pageIds: string[]
  /** Their names, for the prompt's second line */
  pageNames: string[]
  /** The element the prompt points at (the drop target tile, or the menu's button) */
  anchor: HTMLElement | null
}

interface CreateGroupPopoverProps {
  /** null = closed */
  pending: PendingGroup | null
  onCreate: (name: string, pageIds: string[]) => void
  onCancel: () => void
}

/**
 * Name prompt for a new group. Opens next to the tile a page was dropped on
 * ("Group these 2 pages") or next to the menu that asked for a new group.
 * Enter creates, Esc or a click outside cancels and leaves the pages as they were.
 */
export function CreateGroupPopover({ pending, onCreate, onCancel }: CreateGroupPopoverProps) {
  const { t } = useTranslation()
  const defaultName = t('pages.groups.defaultName')
  const [name, setName] = React.useState(defaultName)

  // Each prompt starts from the default name.
  React.useEffect(() => {
    if (pending) setName(defaultName)
  }, [pending, defaultName])

  // Radix positions against a ref; the anchor is an element owned elsewhere.
  const anchorRef = React.useMemo(() => ({ current: pending?.anchor ?? null }), [pending?.anchor])

  const trimmed = name.trim()
  const names = pending?.pageNames ?? []

  return (
    <Popover open={pending !== null} onOpenChange={open => { if (!open) onCancel() }}>
      {pending?.anchor && <PopoverAnchor virtualRef={anchorRef as React.RefObject<HTMLElement>} />}
      <PopoverContent side="right" align="start" sideOffset={12} className="w-72 p-3">
        <form
          className="flex flex-col gap-2.5"
          onSubmit={event => {
            event.preventDefault()
            if (pending && trimmed) onCreate(trimmed, pending.pageIds)
          }}
        >
          <span className="text-label font-medium text-foreground">
            {names.length === 2 ? t('pages.groups.createTitlePair') : t('pages.groups.createTitle')}
          </span>
          <span className="truncate text-label-sm text-tertiary">
            {names.length === 2
              ? t('pages.groups.pairNames', { first: names[0], second: names[1] })
              : names[0]}
          </span>
          <Input
            autoFocus
            value={name}
            maxLength={PAGE_GROUP_NAME_MAX_LENGTH}
            onChange={event => setName(event.target.value)}
            onFocus={event => event.target.select()}
            aria-label={t('pages.groups.nameLabel')}
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onCancel}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="primary" disabled={!trimmed}>
              <FolderPlus /> {t('pages.groups.createConfirm')}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  )
}
