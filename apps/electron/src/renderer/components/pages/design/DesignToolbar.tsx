import * as React from 'react'
import { Brush, Hand, MessageSquare, SquareMousePointer, Undo2, type LucideIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button, IconButton } from '@/components/ui/button'
import { Kbd, KbdGroup } from '@/components/ui/kbd'
import { isMac } from '@/lib/platform'
import type { PageDesignTool } from '../../../../shared/page-design'

const TOOLS: ReadonlyArray<{ id: PageDesignTool; icon: LucideIcon; labelKey: string; hintKey: string; key: string }> = [
  { id: 'browse', icon: Hand, labelKey: 'pages.design.tool.browse', hintKey: 'pages.design.hint.browse', key: 'V' },
  { id: 'comment', icon: SquareMousePointer, labelKey: 'pages.design.tool.comment', hintKey: 'pages.design.hint.comment', key: 'C' },
  { id: 'brush', icon: Brush, labelKey: 'pages.design.tool.brush', hintKey: 'pages.design.hint.brush', key: 'B' },
]

interface DesignToolbarProps {
  tool: PageDesignTool
  onToolChange: (tool: PageDesignTool) => void
  commentCount: number
  onUndo: () => void
  /** Compact layout: the comments live in a sheet opened from the count button */
  compact: boolean
  onToggleComments: () => void
}

/** A tool's tooltip: its name and key, then what it does. Nothing about a tool shows until it is hovered or focused. */
function ToolTooltip({ label, hint, shortcut }: { label: string; hint: string; shortcut: string }) {
  return (
    <span className="flex flex-col gap-0.5 py-0.5">
      <span className="flex items-center gap-2">
        {label}
        <KbdGroup>
          <Kbd>{shortcut}</Kbd>
        </KbdGroup>
      </span>
      <span className="text-caption text-secondary">{hint}</span>
    </span>
  )
}

/**
 * Floating tools at the bottom of the page in design mode: use the page,
 * comment (click an element or select text), brush (paint an area), undo.
 * Each tool's tooltip says what it does; nothing else sits over the page.
 */
export function DesignToolbar({ tool, onToolChange, commentCount, onUndo, compact, onToggleComments }: DesignToolbarProps) {
  const { t } = useTranslation()

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-local flex justify-center px-2">
      <div role="toolbar" aria-label={t('pages.design.toolbar')} className="pointer-events-auto flex items-center gap-0.5 rounded-xl bg-raised p-1 shadow-elev-2">
        {TOOLS.map(({ id, icon: Icon, labelKey, hintKey, key }) => (
          <IconButton
            key={id}
            icon={<Icon />}
            aria-label={t(labelKey)}
            aria-pressed={tool === id}
            tooltip={<ToolTooltip label={t(labelKey)} hint={t(hintKey)} shortcut={key} />}
            onClick={() => onToolChange(id)}
            className="aria-pressed:bg-accent-tint aria-pressed:text-accent @max-mobile/shell:size-9"
          />
        ))}
        <span className="mx-1 h-4 w-px bg-separator" aria-hidden />
        <IconButton
          icon={<Undo2 />}
          aria-label={t('pages.design.undo')}
          tooltip
          shortcut={[isMac ? '⌘' : 'Ctrl', 'Z']}
          disabled={commentCount === 0}
          onClick={onUndo}
          className="@max-mobile/shell:size-9"
        />
        {compact && (
          <>
            <span className="mx-1 h-4 w-px bg-separator" aria-hidden />
            <Button type="button" variant="ghost" onClick={onToggleComments} aria-label={t('pages.design.comments')} className="h-9 px-2 tabular-nums">
              <MessageSquare /> {commentCount}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
