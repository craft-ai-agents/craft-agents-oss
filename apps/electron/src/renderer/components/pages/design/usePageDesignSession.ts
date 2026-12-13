import * as React from 'react'
import { useAtom } from 'jotai'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'
import {
  EMPTY_PAGE_DESIGN_DRAFT,
  pageDesignDraftKey,
  pageDesignDraftsAtom,
  type PageDesignDraft,
} from '@/atoms/page-design'
import {
  PAGE_DESIGN_LIMITS,
  toRestoreItem,
  type PageDesignAnnotation,
  type PageDesignFrameMessage,
  type PageDesignHostMessage,
  type PageDesignKey,
  type PageDesignRect,
  type PageDesignTool,
  type PageDesignViewport,
} from '../../../../shared/page-design'
import type { PageFrameDesign } from '../PageFrame'

export interface PageDesignSession {
  tool: PageDesignTool
  setTool: (tool: PageDesignTool) => void
  annotations: PageDesignAnnotation[]
  note: string
  setNote: (note: string) => void
  /** The annotation whose comment editor is open */
  activeId: string | null
  /** Where each mark is in the frame's viewport; null = its target is not in the document */
  rects: Record<string, PageDesignRect | null>
  viewport: PageDesignViewport | null
  /** Annotations whose target is no longer in the page */
  detachedIds: ReadonlySet<string>
  /** Pass to `PageFrame` while design mode is on */
  frame: PageFrameDesign
  /** Open an annotation's editor; `scroll` also brings its target into view */
  openAnnotation: (id: string, options?: { scroll?: boolean }) => void
  /** Close the editor. An annotation left without a comment is discarded with `discardEmpty`. */
  closeEditor: (options?: { discardEmpty?: boolean }) => void
  setComment: (id: string, comment: string) => void
  removeAnnotation: (id: string) => void
  /** Remove the most recent annotation */
  undo: () => void
  /** Forget every annotation and the note (after sending) */
  clear: () => void
  /** A design shortcut, from the frame or from the host's own keyboard handling */
  handleKey: (key: PageDesignKey, mod: boolean) => void
  /**
   * Before a screenshot: the frame brings one mark into view and hides all marks.
   * Resolves with where the mark is in the frame's viewport; null when it is not
   * in the page or the frame does not answer.
   */
  prepareShot: (id: string) => Promise<PageDesignRect | null>
  /** After the screenshots: marks and scroll position come back */
  endShots: () => void
}

/** How long the frame gets to answer `capture` (it answers within two frames) */
const SHOT_ANSWER_TIMEOUT_MS = 1000

/** 32 hex characters from the platform's CSPRNG. */
function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

/** The accent the app is themed with, so the marks inside the frame match the chrome around it. */
function currentAccent(): string | undefined {
  const value = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()
  return value || undefined
}

interface UsePageDesignSessionOptions {
  workspaceId: string | null | undefined
  pageSlug: string
  /** Design mode is on */
  active: boolean
  /** ⌘↵ / Ctrl+Enter */
  onSend: () => void
}

/**
 * State of one page's design session: the tool, the annotations (drafts
 * shared through `pageDesignDraftsAtom`), and the conversation with the agent
 * inside the page frame.
 *
 * The frame is the source of what each annotation points at; this hook is the
 * source of everything else. When a design frame reports `ready` (first load,
 * or a reload after the page content changed) it gets the tool and the stored
 * annotations back, and answers with where each one is now.
 */
export function usePageDesignSession({ workspaceId, pageSlug, active, onSend }: UsePageDesignSessionOptions): PageDesignSession {
  const { t } = useTranslation()
  const draftKey = pageDesignDraftKey(workspaceId ?? '', pageSlug)
  const [drafts, setDrafts] = useAtom(pageDesignDraftsAtom)
  const draft = drafts[draftKey] ?? EMPTY_PAGE_DESIGN_DRAFT

  const updateDraft = React.useCallback(
    (update: (current: PageDesignDraft) => PageDesignDraft) => {
      setDrafts(all => ({ ...all, [draftKey]: update(all[draftKey] ?? EMPTY_PAGE_DESIGN_DRAFT) }))
    },
    [draftKey, setDrafts],
  )

  const [tool, setTool] = React.useState<PageDesignTool>('comment')
  const [activeId, setActiveId] = React.useState<string | null>(null)
  const [rects, setRects] = React.useState<Record<string, PageDesignRect | null>>({})
  const [viewport, setViewport] = React.useState<PageDesignViewport | null>(null)

  // Per design session and page: a new token (and a new frame) every time the mode is entered.
  const secrets = React.useMemo(
    () => ({ token: randomSecret(), scriptNonce: randomSecret() }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- regenerated on purpose per page and activation
    [draftKey, active],
  )

  // Leaving the mode or the page closes the editor and forgets frame geometry.
  React.useEffect(() => {
    setActiveId(null)
    setRects({})
    setViewport(null)
    setTool('comment')
  }, [draftKey, active])

  // The frame's sender, set while a design frame is mounted.
  const postRef = React.useRef<((message: PageDesignHostMessage) => void) | null>(null)
  const post = React.useCallback((message: PageDesignHostMessage) => postRef.current?.(message), [])

  // The screenshot the frame is preparing, if any.
  const pendingShot = React.useRef<{ id: string; settle: (rect: PageDesignRect | null) => void } | null>(null)

  const prepareShot = React.useCallback(
    (id: string) =>
      new Promise<PageDesignRect | null>(resolve => {
        pendingShot.current?.settle(null)
        const timer = window.setTimeout(() => settle(null), SHOT_ANSWER_TIMEOUT_MS)
        const settle = (rect: PageDesignRect | null) => {
          window.clearTimeout(timer)
          if (pendingShot.current?.id === id) pendingShot.current = null
          resolve(rect)
        }
        pendingShot.current = { id, settle }
        if (!postRef.current) settle(null)
        else post({ type: 'capture', id })
      }),
    [post],
  )

  const endShots = React.useCallback(() => {
    pendingShot.current?.settle(null)
    post({ type: 'capture', id: null })
  }, [post])

  // Latest values for handlers that must not be re-created per render.
  const latest = React.useRef({ annotations: draft.annotations, tool, activeId, onSend })
  latest.current = { annotations: draft.annotations, tool, activeId, onSend }

  const removeAnnotation = React.useCallback(
    (id: string) => {
      updateDraft(current => ({ ...current, annotations: current.annotations.filter(a => a.id !== id) }))
      setActiveId(current => (current === id ? null : current))
      post({ type: 'remove', id })
    },
    [updateDraft, post],
  )

  const undo = React.useCallback(() => {
    const last = latest.current.annotations.at(-1)
    if (last) removeAnnotation(last.id)
  }, [removeAnnotation])

  const closeEditor = React.useCallback(
    (options?: { discardEmpty?: boolean }) => {
      const id = latest.current.activeId
      if (!id) return
      const annotation = latest.current.annotations.find(a => a.id === id)
      if (options?.discardEmpty && annotation && !annotation.comment.trim()) removeAnnotation(id)
      else setActiveId(null)
    },
    [removeAnnotation],
  )

  const handleKey = React.useCallback(
    (key: PageDesignKey, mod: boolean) => {
      if (key === 'Escape') closeEditor({ discardEmpty: true })
      else if (mod && key === 'z') undo()
      else if (mod && key === 'Enter') latest.current.onSend()
      else if (!mod && key === 'v') setTool('browse')
      else if (!mod && key === 'c') setTool('comment')
      else if (!mod && key === 'b') setTool('brush')
    },
    [closeEditor, undo],
  )

  const onMessage = React.useCallback(
    (message: PageDesignFrameMessage) => {
      switch (message.type) {
        case 'ready': {
          // A fresh document: nothing is drawn there yet.
          setRects({})
          const { annotations } = latest.current
          post({ type: 'tool', tool: latest.current.tool, accent: currentAccent() })
          if (annotations.length > 0) {
            post({ type: 'restore', items: annotations.map(toRestoreItem) })
            post({ type: 'order', ids: annotations.map(a => a.id) })
          }
          post({ type: 'focus', id: latest.current.activeId })
          break
        }
        case 'created': {
          const { annotations } = latest.current
          if (annotations.some(a => a.id === message.id)) break
          if (annotations.length >= PAGE_DESIGN_LIMITS.annotations) {
            post({ type: 'remove', id: message.id })
            toast.info(t('pages.design.limitReached', { count: PAGE_DESIGN_LIMITS.annotations }))
            break
          }
          const annotation: PageDesignAnnotation = { id: message.id, kind: message.kind, target: message.target, comment: '' }
          updateDraft(current => ({ ...current, annotations: [...current.annotations, annotation] }))
          setActiveId(message.id)
          break
        }
        case 'anchors':
          setRects(message.rects)
          setViewport(message.viewport)
          break
        case 'activate':
          if (latest.current.annotations.some(a => a.id === message.id)) setActiveId(message.id)
          break
        case 'key':
          handleKey(message.key, message.mod)
          break
        case 'shot':
          if (pendingShot.current?.id === message.id) pendingShot.current.settle(message.rect)
          break
      }
    },
    [post, updateDraft, handleKey, t],
  )

  const onConnect = React.useCallback((sender: ((message: PageDesignHostMessage) => void) | null) => {
    postRef.current = sender
  }, [])

  // Keep the frame in step with the host's state.
  React.useEffect(() => {
    if (active) post({ type: 'tool', tool, accent: currentAccent() })
  }, [active, tool, post])
  React.useEffect(() => {
    if (active) post({ type: 'focus', id: activeId })
  }, [active, activeId, post])

  const openAnnotation = React.useCallback(
    (id: string, options?: { scroll?: boolean }) => {
      setActiveId(id)
      if (options?.scroll) post({ type: 'focus', id, scroll: true })
    },
    [post],
  )

  const setComment = React.useCallback(
    (id: string, comment: string) => {
      const bounded = comment.slice(0, PAGE_DESIGN_LIMITS.commentChars)
      updateDraft(current => ({
        ...current,
        annotations: current.annotations.map(a => (a.id === id ? { ...a, comment: bounded } : a)),
      }))
    },
    [updateDraft],
  )

  const setNote = React.useCallback(
    (note: string) => updateDraft(current => ({ ...current, note: note.slice(0, PAGE_DESIGN_LIMITS.noteChars) })),
    [updateDraft],
  )

  const clear = React.useCallback(() => {
    for (const annotation of latest.current.annotations) post({ type: 'remove', id: annotation.id })
    setDrafts(all => {
      const { [draftKey]: _removed, ...rest } = all
      return rest
    })
    setActiveId(null)
  }, [draftKey, setDrafts, post])

  const detachedIds = React.useMemo(() => {
    const ids = new Set<string>()
    for (const annotation of draft.annotations) {
      if (annotation.id in rects && rects[annotation.id] === null) ids.add(annotation.id)
    }
    return ids
  }, [draft.annotations, rects])

  const frame = React.useMemo<PageFrameDesign>(
    () => ({ token: secrets.token, scriptNonce: secrets.scriptNonce, onMessage, onConnect }),
    [secrets, onMessage, onConnect],
  )

  return {
    tool,
    setTool,
    annotations: draft.annotations,
    note: draft.note,
    setNote,
    activeId,
    rects,
    viewport,
    detachedIds,
    frame,
    openAnnotation,
    closeEditor,
    setComment,
    removeAnnotation,
    undo,
    clear,
    handleKey,
    prepareShot,
    endShots,
  }
}
