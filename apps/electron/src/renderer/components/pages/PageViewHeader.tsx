import * as React from 'react'
import {
  ArrowLeft,
  Check,
  ExternalLink,
  FolderKanban,
  FolderOpen,
  Globe2,
  KeyRound,
  MoreHorizontal,
  Pencil,
  PencilRuler,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Spinner } from '@craft-agent/ui'
import { cn } from '@/lib/utils'
import { Button, IconButton } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  DropdownMenu,
  DropdownMenuSub,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
  StyledDropdownMenuSubContent,
  StyledDropdownMenuSubTrigger,
} from '@/components/ui/styled-dropdown'
import type { PageConfig } from '@craft-agent/shared/pages/types'
import { PageFreshness, PageKindBadge } from './page-visuals'
import claudeIcon from '@/assets/provider-icons/claude.svg'

/** A ghost header button: icon always, label from the given panel width up. */
const HEADER_BUTTON = 'px-1.5 text-secondary hover:text-foreground @max-mobile/shell:h-9 @max-mobile/shell:min-w-9'

export interface PageViewHeaderProject {
  id: string
  name: string
}

interface PageViewHeaderProps {
  config: PageConfig
  onBack: () => void
  onRename: (name: string) => void

  /** Design mode toggle; absent while the page has nothing to annotate */
  design?: { on: boolean; onToggle: () => void }

  /** Publish as Claude artifact; absent when no Claude account can publish */
  claudeArtifact?: { publishing: boolean; onPublish: () => void }
  /** Open the page's claude.ai artifact (the menu row shows whenever the page has one) */
  onOpenClaudeArtifact: (url: string) => void
  /** Share dialog; absent when sharing is off and the page is not published */
  onShare?: () => void

  projects: readonly PageViewHeaderProject[]
  onMoveToProject: (projectId: string | null) => void
  /** Extra rows for the ⋯ menu ("Move to group"), built with `useMenuComponents()` */
  menuItems?: React.ReactNode
  onOpenFolder: () => void
  onRefreshPreview: () => void
  onManageGrants: () => void
  onDelete: () => void
  /** The ⋯ button, as an anchor for popovers its menu opens */
  moreButtonRef?: React.Ref<HTMLButtonElement>
}

/**
 * Header of an embedded page (48px, like the panel headers): back, title
 * (double-click or ⋯ → Rename), kind, freshness, then Design, Claude artifact,
 * Share and the ⋯ menu. The end glyphs sit on the 16px gutter (28px icon
 * buttons pad 6px; 36px compact ones 10px).
 *
 * In design mode the page is being annotated, not used: publishing actions are
 * disabled until the mode is left.
 */
export function PageViewHeader({
  config,
  onBack,
  onRename,
  design,
  claudeArtifact,
  onOpenClaudeArtifact,
  onShare,
  projects,
  onMoveToProject,
  menuItems,
  onOpenFolder,
  onRefreshPreview,
  onManageGrants,
  onDelete,
  moreButtonRef,
}: PageViewHeaderProps) {
  const { t } = useTranslation()
  const designing = design?.on ?? false

  // Inline rename: null = display mode, string = the draft being edited.
  const [nameDraft, setNameDraft] = React.useState<string | null>(null)
  const nameInputRef = React.useRef<HTMLInputElement>(null)
  // The menu holds focus while it is open and returns it to its button when it
  // closes, so a rename started from the menu takes focus at that moment instead.
  const renameFromMenu = React.useRef(false)

  const commitRename = () => {
    const next = (nameDraft ?? '').trim()
    setNameDraft(null)
    if (next && next !== config.name) onRename(next)
  }

  const artifactLabel = config.claudeArtifact ? t('pages.claudeArtifact.update') : t('pages.claudeArtifact.publish')

  return (
    <div className="flex h-12 shrink-0 items-center gap-1.5 px-2.5 @max-mobile/shell:px-1.5">
      <IconButton icon={<ArrowLeft />} aria-label={t('pages.backToPages')} tooltip onClick={onBack} />
      {nameDraft !== null ? (
        <Input
          ref={nameInputRef}
          autoFocus
          value={nameDraft}
          onChange={e => setNameDraft(e.target.value)}
          onBlur={commitRename}
          onKeyDown={e => {
            if (e.key === 'Enter') commitRename()
            else if (e.key === 'Escape') setNameDraft(null)
          }}
          aria-label={t('pages.renamePage')}
          className="h-control flex-1 px-2 text-label-lg font-semibold md:text-label-lg"
        />
      ) : (
        <span
          className="min-w-0 truncate px-1 text-label-lg font-semibold"
          title={t('pages.renamePage')}
          onDoubleClick={() => setNameDraft(config.name)}
        >
          {config.name}
        </span>
      )}
      <PageKindBadge kind={config.kind} />
      <PageFreshness config={config} className="hidden @[28rem]/panel:inline-flex" />
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {design && (
          <Button
            type="button"
            variant="ghost"
            onClick={design.onToggle}
            aria-pressed={designing}
            aria-label={designing ? t('pages.design.exit') : t('pages.design.enter')}
            title={designing ? t('pages.design.exit') : t('pages.design.enterHint')}
            className={cn(HEADER_BUTTON, designing && 'bg-accent-tint text-accent hover:text-accent')}
          >
            <PencilRuler />
            <span className="hidden pr-0.5 @[28rem]/panel:inline">
              {designing ? t('pages.design.exit') : t('pages.design.enter')}
            </span>
          </Button>
        )}
        {claudeArtifact && (
          <Button
            type="button"
            variant="ghost"
            onClick={claudeArtifact.onPublish}
            disabled={claudeArtifact.publishing || designing}
            aria-label={artifactLabel}
            title={claudeArtifact.publishing
              ? t('pages.claudeArtifact.publishing')
              : config.claudeArtifact ? `${artifactLabel} — ${config.claudeArtifact.url}` : artifactLabel}
            className={HEADER_BUTTON}
          >
            {claudeArtifact.publishing
              ? <Spinner className="text-sm" />
              : <img src={claudeIcon} alt="" aria-hidden className="size-4" />}
            <span className="hidden pr-0.5 @[36rem]/panel:inline">
              {claudeArtifact.publishing ? t('pages.claudeArtifact.publishing') : artifactLabel}
            </span>
          </Button>
        )}
        {onShare && (
          <Button
            type="button"
            variant="ghost"
            onClick={onShare}
            disabled={designing}
            aria-label={t('pages.share.title')}
            title={config.share ? t('pages.shared') : t('pages.share.title')}
            className={HEADER_BUTTON}
          >
            <Globe2 className={config.share ? 'text-accent' : undefined} />
            {config.share && (
              <span className="hidden pr-0.5 @[28rem]/panel:inline">{t('pages.shared')}</span>
            )}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton ref={moreButtonRef} icon={<MoreHorizontal />} aria-label={t('common.more')} />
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
                setNameDraft(config.name)
              }}
            >
              <Pencil />
              {t('pages.renamePage')}
            </StyledDropdownMenuItem>
            {projects.length > 0 && (
              <DropdownMenuSub>
                <StyledDropdownMenuSubTrigger>
                  <FolderKanban />
                  <span className="flex-1">{t('pages.moveToProject')}</span>
                </StyledDropdownMenuSubTrigger>
                <StyledDropdownMenuSubContent>
                  {/* Unchecked rows indent by the check (16px) + the row gap (8px) so labels align */}
                  <StyledDropdownMenuItem onClick={() => onMoveToProject(null)}>
                    {!config.projectId && <Check />}
                    <span className={config.projectId ? 'flex-1 ml-6' : 'flex-1'}>
                      {t('sessionMenu.noProject')}
                    </span>
                  </StyledDropdownMenuItem>
                  <StyledDropdownMenuSeparator />
                  {projects.map(project => {
                    const isBound = config.projectId === project.id
                    return (
                      <StyledDropdownMenuItem key={project.id} onClick={() => onMoveToProject(project.id)}>
                        {isBound && <Check />}
                        <span className={isBound ? 'flex-1' : 'flex-1 ml-6'}>{project.name}</span>
                      </StyledDropdownMenuItem>
                    )
                  })}
                </StyledDropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            {menuItems}
            {config.claudeArtifact && (
              <StyledDropdownMenuItem onClick={() => onOpenClaudeArtifact(config.claudeArtifact!.url)}>
                <ExternalLink />
                {t('pages.claudeArtifact.open')}
              </StyledDropdownMenuItem>
            )}
            <StyledDropdownMenuItem onClick={onOpenFolder}>
              <FolderOpen />
              {t('pages.openFolder')}
            </StyledDropdownMenuItem>
            <StyledDropdownMenuItem onClick={onRefreshPreview}>
              <RefreshCw />
              {t('pages.refreshPreview')}
            </StyledDropdownMenuItem>
            {(config.grants?.length ?? 0) > 0 && (
              <StyledDropdownMenuItem onClick={onManageGrants}>
                <KeyRound />
                {t('pages.grants.manage')}
              </StyledDropdownMenuItem>
            )}
            <StyledDropdownMenuItem variant="destructive" onClick={onDelete}>
              <Trash2 />
              {t('pages.deletePage')}
            </StyledDropdownMenuItem>
          </StyledDropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}
