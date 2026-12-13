/**
 * AutomationMenu - Shared menu content for automation actions
 *
 * Used by:
 * - AutomationsListPanel (dropdown via "..." button, context menu via right-click)
 * - AutomationInfoPage (title dropdown menu)
 *
 * Uses MenuComponents context to render with either DropdownMenu or ContextMenu
 * primitives, following the same dual-menu pattern as SourceMenu.
 */

import { useTranslation } from 'react-i18next'
import {
  Trash2,
  FileCode,
  Copy,
  FolderKanban,
  Play,
  Power,
  PowerOff,
  Send,
} from 'lucide-react'
import { useMenuComponents } from '@/components/ui/menu-context'
import { ProjectMenuItems, type SessionMenuProjectOption } from '@/components/app-shell/ProjectMenuItems'

export interface AutomationMenuProps {
  automationId: string
  automationName: string
  enabled: boolean
  onToggleEnabled?: () => void
  onTest?: () => void
  onDuplicate?: () => void
  onEditJson?: () => void
  onDelete?: () => void
  /** Send to another workspace (omit to hide the option) */
  onSendToWorkspace?: () => void
  /** Workspace projects (the Project submenu shows when there are any and `onSetProject` is set) */
  projects?: SessionMenuProjectOption[]
  /** The automation's project */
  projectId?: string
  /** Put the automation's sessions in a project (`null` = no project) */
  onSetProject?: (projectId: string | null) => void
}

export function AutomationMenu({
  automationId,
  automationName,
  enabled,
  onToggleEnabled,
  onTest,
  onDuplicate,
  onEditJson,
  onDelete,
  onSendToWorkspace,
  projects = [],
  projectId,
  onSetProject,
}: AutomationMenuProps) {
  const { MenuItem, Separator, Sub, SubTrigger, SubContent } = useMenuComponents()
  const { t } = useTranslation()

  return (
    <>
      {/* Toggle enabled/disabled */}
      {onToggleEnabled && (
        <MenuItem onClick={onToggleEnabled}>
          {enabled ? (
            <PowerOff className="h-3.5 w-3.5" />
          ) : (
            <Power className="h-3.5 w-3.5" />
          )}
          <span className="flex-1">{enabled ? t('automations.menuDisable') : t('automations.menuEnable')}</span>
        </MenuItem>
      )}

      {/* Test Automation */}
      {onTest && (
        <MenuItem onClick={onTest}>
          <Play className="h-3.5 w-3.5" />
          <span className="flex-1">{t('automations.runTest')}</span>
        </MenuItem>
      )}

      {/* Duplicate */}
      {onDuplicate && (
        <MenuItem onClick={onDuplicate}>
          <Copy className="h-3.5 w-3.5" />
          <span className="flex-1">{t('automations.menuDuplicate')}</span>
        </MenuItem>
      )}

      {/* Project: where the automation's sessions go */}
      {projects.length > 0 && onSetProject && (
        <Sub>
          <SubTrigger className="pr-2">
            <FolderKanban className="h-3.5 w-3.5" />
            <span className="flex-1">{t('automations.menuProject')}</span>
          </SubTrigger>
          <SubContent>
            <ProjectMenuItems
              projects={projects}
              activeProjectId={projectId ?? null}
              onSelect={onSetProject}
              menu={{ MenuItem, Separator }}
            />
          </SubContent>
        </Sub>
      )}

      {/* Send to another workspace */}
      {onSendToWorkspace && (
        <MenuItem onClick={onSendToWorkspace}>
          <Send className="h-3.5 w-3.5" />
          <span className="flex-1">{t('sendToWorkspace.title')}</span>
        </MenuItem>
      )}

      {/* Edit automations.json */}
      {onEditJson && (
        <MenuItem onClick={onEditJson}>
          <FileCode className="h-3.5 w-3.5" />
          <span className="flex-1">{t('automations.menuEditConfiguration')}</span>
        </MenuItem>
      )}

      <Separator />

      {/* Delete */}
      {onDelete && (
        <MenuItem onClick={onDelete} variant="destructive">
          <Trash2 className="h-3.5 w-3.5" />
          <span className="flex-1">{t('automations.menuDelete')}</span>
        </MenuItem>
      )}
    </>
  )
}
