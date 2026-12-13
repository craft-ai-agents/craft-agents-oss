import * as React from 'react'
import type { PageDesignKey } from '../../../../shared/page-design'
import { DesignCommentEditor, designEditorPosition } from './DesignCommentEditor'
import { DesignToolbar } from './DesignToolbar'
import type { PageDesignSession } from './usePageDesignSession'

const LETTER_KEYS: Record<string, PageDesignKey> = { v: 'v', c: 'c', b: 'b', z: 'z' }

/**
 * Design shortcuts while focus is in the app and not in the page frame (the
 * agent inside the frame forwards the same keys from there). Typing in a field
 * is never a shortcut; the fields handle Enter and Esc themselves.
 */
function useDesignShortcuts(handleKey: PageDesignSession['handleKey']): void {
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
      // A menu or dialog that is open owns the keyboard.
      if (target?.closest('[role="menu"], [role="dialog"], [role="listbox"]')) return
      const mod = event.metaKey || event.ctrlKey
      const key: PageDesignKey | undefined =
        event.key === 'Escape' || event.key === 'Enter' ? event.key : LETTER_KEYS[event.key.toLowerCase()]
      if (!key) return
      const known = key === 'Escape' || (mod ? key === 'Enter' || key === 'z' : key === 'v' || key === 'c' || key === 'b')
      if (!known || (mod && event.shiftKey)) return
      event.preventDefault()
      handleKey(key, mod)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleKey])
}

interface PageDesignStageProps {
  session: PageDesignSession
  compact: boolean
  onToggleComments: () => void
}

/**
 * What design mode puts over the page frame: the comment editor next to the
 * active annotation, and the toolbar. Render it inside the frame's own
 * positioned box, which the frame fills (the editor is placed in frame
 * coordinates).
 */
export function PageDesignStage({ session, compact, onToggleComments }: PageDesignStageProps) {
  useDesignShortcuts(session.handleKey)

  const { annotations, activeId, rects, viewport } = session
  const activeIndex = activeId ? annotations.findIndex(annotation => annotation.id === activeId) : -1
  const active = activeIndex >= 0 ? annotations[activeIndex] : undefined
  const activeRect = active ? rects[active.id] : null
  const position = React.useMemo(() => {
    if (!viewport) return null
    // A target that is gone has no place on the page: show its editor at the top.
    return activeRect ? designEditorPosition(activeRect, viewport) : { left: 8, top: 8 }
  }, [activeRect, viewport])

  return (
    <>
      {active && position && (
        <div className="absolute z-local" style={position}>
          <DesignCommentEditor
            key={active.id}
            annotation={active}
            number={activeIndex + 1}
            onChange={comment => session.setComment(active.id, comment)}
            onClose={session.closeEditor}
            onDelete={() => session.removeAnnotation(active.id)}
          />
        </div>
      )}
      <DesignToolbar
        tool={session.tool}
        onToolChange={session.setTool}
        commentCount={annotations.length}
        onUndo={session.undo}
        compact={compact}
        onToggleComments={onToggleComments}
      />
    </>
  )
}
