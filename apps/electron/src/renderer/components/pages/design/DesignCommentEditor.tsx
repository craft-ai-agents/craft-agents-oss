import * as React from 'react'
import { Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button, IconButton } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { Textarea } from '@/components/ui/textarea'
import { PAGE_DESIGN_LIMITS, type PageDesignAnnotation, type PageDesignRect, type PageDesignViewport } from '../../../../shared/page-design'
import { DESIGN_KIND_ICON, DesignPin, designTargetExcerpt } from './design-visuals'

const EDITOR_WIDTH = 280
/** Room the editor needs below its top edge */
const EDITOR_HEIGHT = 170
const EDGE = 8

/**
 * Where the editor goes over the frame: beside the target when there is room
 * on its right, else below it, always inside the frame. `rect` and `viewport`
 * are the frame's own coordinates, and the frame fills the stage.
 */
export function designEditorPosition(rect: PageDesignRect, viewport: PageDesignViewport): { left: number; top: number } {
  const width = Math.min(EDITOR_WIDTH, viewport.w - EDGE * 2)
  const fitsRight = rect.x + rect.w + 12 + width <= viewport.w - EDGE
  const left = fitsRight ? rect.x + rect.w + 12 : Math.min(Math.max(EDGE, rect.x), viewport.w - width - EDGE)
  const below = rect.y + rect.h + 10
  // Below a target that reaches the frame's end there is no room: go above it instead.
  const top = fitsRight ? rect.y : below + EDITOR_HEIGHT <= viewport.h ? below : rect.y - EDITOR_HEIGHT - 10
  return { left: Math.max(EDGE, left), top: Math.min(Math.max(EDGE, top), Math.max(EDGE, viewport.h - EDITOR_HEIGHT - EDGE)) }
}

interface DesignCommentEditorProps {
  annotation: PageDesignAnnotation
  /** The annotation's number (1-based) */
  number: number
  onChange: (comment: string) => void
  /** Enter, Done, or Esc */
  onClose: (options?: { discardEmpty?: boolean }) => void
  onDelete: () => void
}

/**
 * The comment for one annotation, opened next to its target. The text is kept
 * as it is typed, so making another annotation never loses it. Enter closes,
 * Shift+Enter breaks the line, Esc closes and drops an annotation left empty.
 */
export function DesignCommentEditor({ annotation, number, onChange, onClose, onDelete }: DesignCommentEditorProps) {
  const { t } = useTranslation()
  const Icon = DESIGN_KIND_ICON[annotation.kind]
  return (
    <div className="popover-styled flex flex-col gap-2 p-2.5" style={{ width: EDITOR_WIDTH, maxWidth: `calc(100vw - ${EDGE * 4}px)` }}>
      <div className="flex min-w-0 items-center gap-1.5 text-label-sm text-tertiary">
        <DesignPin number={number} active />
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{designTargetExcerpt(annotation, t)}</span>
      </div>
      <Textarea
        autoFocus
        rows={3}
        value={annotation.comment}
        maxLength={PAGE_DESIGN_LIMITS.commentChars}
        placeholder={t('pages.design.commentPlaceholder')}
        aria-label={t('pages.design.commentLabel', { number })}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            onClose({ discardEmpty: true })
          } else if (event.key === 'Escape') {
            event.stopPropagation()
            onClose({ discardEmpty: true })
          }
        }}
        className="min-h-0 resize-none"
      />
      <div className="flex items-center justify-between">
        <IconButton size="sm" icon={<Trash2 />} aria-label={t('pages.design.deleteComment')} tooltip onClick={onDelete} />
        <Button type="button" variant="primary" size="sm" onClick={() => onClose({ discardEmpty: true })}>
          {t('common.done')} <Kbd className="bg-transparent text-on-accent shadow-none">↵</Kbd>
        </Button>
      </div>
    </div>
  )
}
