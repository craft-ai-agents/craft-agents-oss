import * as React from 'react'
import { Check, Folder, FolderMinus, FolderPlus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useMenuComponents } from '@/components/ui/menu-context'
import type { PageGroup } from '@craft-agent/shared/pages/types'

interface MoveToGroupMenuProps {
  groups: readonly PageGroup[]
  /** The group the page is in now (null = ungrouped) */
  currentGroupId: string | null
  /** Move into a group, or out of every group with null */
  onMove: (groupId: string | null) => void
  /** Ask for a name, then create a group holding this page */
  onNewGroup: () => void
}

/**
 * "Move to group ▸" submenu: the way to file a page without dragging
 * (keyboard, touch, screen readers). Renders with the primitives of whichever
 * menu it sits in (`useMenuComponents`), so the tile's context menu and the
 * page's ⋯ menu show the same rows.
 */
export function MoveToGroupMenu({ groups, currentGroupId, onMove, onNewGroup }: MoveToGroupMenuProps) {
  const { t } = useTranslation()
  const { MenuItem, Separator, Sub, SubTrigger, SubContent } = useMenuComponents()

  return (
    <Sub>
      <SubTrigger>
        <Folder />
        <span className="flex-1">{t('pages.groups.moveToGroup')}</span>
      </SubTrigger>
      <SubContent>
        {groups.map(group => {
          const current = group.id === currentGroupId
          return (
            // Unchecked rows indent by the check (16px) + the row gap (8px) so names align
            <MenuItem key={group.id} disabled={current} onClick={() => onMove(group.id)}>
              {current && <Check />}
              <span className={current ? 'flex-1 truncate' : 'ml-6 flex-1 truncate'}>{group.name}</span>
            </MenuItem>
          )
        })}
        {groups.length > 0 && <Separator />}
        <MenuItem onClick={onNewGroup}>
          <FolderPlus />
          {t('pages.groups.newGroup')}
        </MenuItem>
        {currentGroupId !== null && (
          <MenuItem onClick={() => onMove(null)}>
            <FolderMinus />
            {t('pages.groups.removeFromGroup')}
          </MenuItem>
        )}
      </SubContent>
    </Sub>
  )
}
