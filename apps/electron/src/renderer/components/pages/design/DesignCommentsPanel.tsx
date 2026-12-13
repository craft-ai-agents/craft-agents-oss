import * as React from 'react'
import { MessageSquare, SendHorizontal, Trash2, Unlink, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Spinner } from '@craft-agent/ui'
import { cn } from '@/lib/utils'
import { isMac } from '@/lib/platform'
import { Button, IconButton } from '@/components/ui/button'
import { Kbd, KbdGroup } from '@/components/ui/kbd'
import { Textarea } from '@/components/ui/textarea'
import { PAGE_DESIGN_LIMITS, type PageDesignAnnotation } from '../../../../shared/page-design'
import { DESIGN_KIND_ICON, DesignPin, designTargetExcerpt } from './design-visuals'

interface DesignCommentsPanelProps {
  annotations: readonly PageDesignAnnotation[]
  activeId: string | null
  /** Annotations whose target is no longer in the page */
  detachedIds: ReadonlySet<string>
  note: string
  onNoteChange: (note: string) => void
  onOpen: (id: string) => void
  onRemove: (id: string) => void
  onSend: () => void
  sending: boolean
  /** Compact layout: a sheet over the page with a close button, instead of a column beside it */
  compact: boolean
  onClose: () => void
}

/**
 * The list of comments made in design mode, an optional overall note, and
 * Send. A row opens its comment and scrolls the page to what it points at.
 */
export function DesignCommentsPanel({
  annotations,
  activeId,
  detachedIds,
  note,
  onNoteChange,
  onOpen,
  onRemove,
  onSend,
  sending,
  compact,
  onClose,
}: DesignCommentsPanelProps) {
  const { t } = useTranslation()
  const canSend = !sending && (annotations.length > 0 || note.trim().length > 0)

  return (
    <aside
      aria-label={t('pages.design.comments')}
      className={cn(
        'flex min-h-0 flex-col bg-raised shadow-elev-1',
        compact ? 'absolute inset-x-2 bottom-2 z-panel max-h-[62%] rounded-xl shadow-elev-3' : 'w-[300px] shrink-0 rounded-lg',
      )}
    >
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-subtle px-3">
        <span className="text-label font-semibold text-foreground">{t('pages.design.comments')}</span>
        <span className="text-label-sm tabular-nums text-tertiary">{annotations.length}</span>
        {compact && (
          <IconButton size="sm" icon={<X />} aria-label={t('common.close')} onClick={onClose} className="ml-auto" />
        )}
      </div>

      {annotations.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 py-8 text-center">
          <MessageSquare className="size-5 text-tertiary" aria-hidden />
          <span className="text-label font-medium text-foreground">{t('pages.design.emptyTitle')}</span>
          <span className="text-label-sm text-tertiary">{t('pages.design.emptyDescription')}</span>
        </div>
      ) : (
        <ol className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {annotations.map((annotation, index) => {
            const Icon = DESIGN_KIND_ICON[annotation.kind]
            const isActive = annotation.id === activeId
            const detached = detachedIds.has(annotation.id)
            return (
              <li key={annotation.id} className="group/row relative">
                <button
                  type="button"
                  onClick={() => onOpen(annotation.id)}
                  aria-current={isActive ? 'true' : undefined}
                  className={cn(
                    'flex w-full gap-2 rounded-md px-2 py-2 pr-8 text-left hover:bg-fill-hover',
                    isActive && 'bg-fill-selected',
                  )}
                >
                  <DesignPin number={index + 1} active={isActive} />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1 text-label-sm text-tertiary">
                      <Icon className="size-3.5 shrink-0" aria-hidden />
                      <span className="truncate">{designTargetExcerpt(annotation, t)}</span>
                    </span>
                    <span className={cn('whitespace-pre-wrap break-words text-label', annotation.comment ? 'text-foreground' : 'text-tertiary')}>
                      {annotation.comment || t('pages.design.noComment')}
                    </span>
                    {detached && (
                      <span className="inline-flex items-center gap-1 text-label-sm text-tertiary" title={t('pages.design.targetChangedHint')}>
                        <Unlink className="size-3.5 shrink-0" aria-hidden />
                        {t('pages.design.targetChanged')}
                      </span>
                    )}
                  </span>
                </button>
                <IconButton
                  size="sm"
                  icon={<Trash2 />}
                  aria-label={t('pages.design.deleteComment')}
                  onClick={() => onRemove(annotation.id)}
                  // Shown on hover and keyboard focus; always in the touch shell, where there is no hover.
                  className="absolute top-1.5 right-1.5 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 @max-mobile/shell:opacity-100"
                />
              </li>
            )
          })}
        </ol>
      )}

      <div className="flex shrink-0 flex-col gap-2 border-t border-subtle p-2.5">
        <Textarea
          rows={2}
          value={note}
          maxLength={PAGE_DESIGN_LIMITS.noteChars}
          onChange={event => onNoteChange(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && canSend) {
              event.preventDefault()
              onSend()
            }
          }}
          placeholder={t('pages.design.notePlaceholder')}
          aria-label={t('pages.design.noteLabel')}
          className="min-h-0 resize-none"
        />
        <Button type="button" variant="primary" disabled={!canSend} onClick={onSend}>
          {sending ? <Spinner className="text-sm" /> : <SendHorizontal />}
          {t('pages.design.send')}
          {!compact && (
            <KbdGroup className="ml-1 opacity-80">
              <Kbd className="bg-transparent text-on-accent shadow-none">{isMac ? '⌘' : 'Ctrl'}</Kbd>
              <Kbd className="bg-transparent text-on-accent shadow-none">↵</Kbd>
            </KbdGroup>
          )}
        </Button>
        <span className="text-center text-caption text-tertiary">{t('pages.design.sendHint')}</span>
      </div>
    </aside>
  )
}
