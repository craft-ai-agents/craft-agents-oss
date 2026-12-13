import type { ComponentEntry, CategoryGroup, Category } from './types'
import { onboardingComponents } from './onboarding'
import { workspaceComponents } from './workspaces'
import { chatComponents } from './chat'
import { chatHeaderComponents } from './chat-header'
import { chatPanelComponents } from './chat-panel'
import { turnCardComponents, fullscreenOverlayComponents } from './turn-card'
import { turnCardModesComponents } from './turn-card-modes'
import { messagesComponents } from './messages'
import { inputComponents } from './input'
import { slashCommandComponents } from './slash-command'
import { markdownComponents } from './markdown'
import { iconComponents } from './icons'
import { oauthComponents } from './oauth'
import { toastsComponents } from './toasts'
import { sessionListComponents } from './session-list'
import { subSessionsComponents } from './sub-sessions'
import { projectColorsComponents } from './project-colors'
import { editPopoverComponents } from './edit-popover'
import { automationComponents } from './automations'
import { entityListComponents } from './entity-lists'
import { browserUiComponents } from './browser-ui'
import { plannerComponents } from './planner'
import { customShadowsComponents } from './custom-shadows'
import { transportBannerComponents } from './transport-banner'
import { containerTransitionsComponents } from './container-transitions'
import { apiKeyInputComponents } from './api-key-input'
import { messagingComponents } from './messaging'
import { imageSupportComponents } from './image-support'
import { mobileWebUIComponents } from './mobile-webui'
import { kanbanComponents } from './kanban'
import { taskEditorComponents } from './task-editor'
import { primitivesComponents } from './primitives'
import { chatStartersComponents } from './chat-starters'
import { fileLinkOpenMenuComponents } from './file-link-open-menu'
import { craftyComponents } from './crafty'
import { pagesGroupsComponents } from './pages-groups'
import { pagesDesignModeComponents } from './pages-design-mode'

export * from './types'

export const componentRegistry: ComponentEntry[] = [
  ...primitivesComponents,
  ...chatStartersComponents,
  ...mobileWebUIComponents,
  ...apiKeyInputComponents,
  ...onboardingComponents,
  ...workspaceComponents,
  ...chatHeaderComponents,
  ...chatPanelComponents,
  ...chatComponents,
  ...turnCardComponents,
  ...turnCardModesComponents,
  ...fullscreenOverlayComponents,
  ...messagesComponents,
  ...inputComponents,
  ...craftyComponents,
  ...toastsComponents,
  ...slashCommandComponents,
  ...markdownComponents,
  ...fileLinkOpenMenuComponents,
  ...iconComponents,
  ...oauthComponents,
  ...sessionListComponents,
  ...subSessionsComponents,
  ...kanbanComponents,
  ...taskEditorComponents,
  ...projectColorsComponents,
  ...editPopoverComponents,
  ...automationComponents,
  ...entityListComponents,
  ...browserUiComponents,
  ...plannerComponents,
  ...customShadowsComponents,
  ...transportBannerComponents,
  ...containerTransitionsComponents,
  ...messagingComponents,
  ...imageSupportComponents,
  ...pagesGroupsComponents,
  ...pagesDesignModeComponents,
]

export function getCategories(): CategoryGroup[] {
  const categoryOrder: Category[] = ['Primitives', 'Mobile WebUI', 'Automations', 'Onboarding', 'Agent Setup', 'Settings', 'Chat', 'Island', 'Browser', 'Planner', 'Custom Shadows', 'Session List', 'Sub Sessions', 'Kanban', 'Pages', 'Entity Lists', 'Edit Popover', 'Turn Cards', 'TurnCard Modes', 'Fullscreen', 'Chat Messages', 'Chat Inputs', 'Crafty', 'Toast Messages', 'Markdown', 'Icons', 'OAuth', 'Messaging']
  const categoryMap = new Map<Category, ComponentEntry[]>()

  for (const entry of componentRegistry) {
    const existing = categoryMap.get(entry.category) ?? []
    categoryMap.set(entry.category, [...existing, entry])
  }

  // A category missing from the order still shows, after the listed ones (it used to vanish)
  const unlisted = [...categoryMap.keys()].filter(name => !categoryOrder.includes(name))
  return [...categoryOrder.filter(name => categoryMap.has(name)), ...unlisted]
    .map(name => ({
      name,
      components: categoryMap.get(name)!,
    }))
}

export function getComponentById(id: string): ComponentEntry | undefined {
  return componentRegistry.find(c => c.id === id)
}
