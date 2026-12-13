import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'
import type {
  LoadedPage,
  PageActionDescriptor,
  PageActionRequest,
  PageActionResult,
  PageDataSnapshot,
  PageKind,
  PageRenderLease,
} from '@craft-agent/shared/pages/types'
import { isPageGrantUsable } from '@craft-agent/shared/pages/types'
import {
  PageActionRateLimiter,
  buildPageActionResultMessage,
  buildPageDataMessage,
  buildPageGrantsMessage,
  buildPageInitMessage,
  descriptorEquals,
  grantIdsEqual,
  isMutatingInvocation,
  isSafeExternalUrl,
  parsePageBridgeMessage,
  reconcileGrantSummaries,
  toGrantSummary,
  type PageBridgeIncoming,
  type PageGrantRequestEntry,
  type PageGrantSummary,
} from '../../../shared/page-bridge'
import {
  buildDesignFrameHtml,
  buildPageDesignHostMessage,
  parsePageDesignMessage,
  type PageDesignFrameMessage,
  type PageDesignHostMessage,
} from '../../../shared/page-design'
import { PageGrantRequestDialog } from './PageGrantRequestDialog'

/**
 * The dedicated sandboxed Page renderer + trusted bridge host.
 *
 * Security posture (per the Pages design, §7):
 * - `sandbox`: static pages get the empty set (no scripts at all);
 *   interactive/live get exactly `allow-scripts allow-forms`.
 *   NEVER `allow-same-origin` — scripts + same-origin would let page JS reach
 *   this document and the electronAPI adapter. The frame's origin is opaque.
 * - The srcDoc content is rendered EXACTLY as returned by `pages:createLease`
 *   (the lease is bound to that content's digest); nothing is injected.
 *   The lease nonce travels via postMessage `init` after load, and the page
 *   echoes it on every privileged request. Design mode is the one exception:
 *   see below.
 * - Every incoming message must come from this frame's contentWindow with an
 *   opaque origin and parse against the strict schema in shared/page-bridge.
 * - Mutating actions (api non-GET) additionally require fresh user activation,
 *   which real clicks inside the frame propagate to this window.
 * - Grant requests never mint anything by themselves: the approval dialog in
 *   THIS window is the user consent, and `pages:issueGrant` binds the grant to
 *   the current content digest server-side. Denied descriptors are remembered
 *   per render so a page cannot re-prompt in a loop.
 * - Per-frame budget: bounded in-flight actions and a 30/minute window. The
 *   server-side PageActionBroker independently re-validates lease, nonce,
 *   replay, grant, and timeout — this component is the first gate, not the
 *   only one.
 *
 * Design mode (`design` prop set): the user annotates the page instead of
 * using it. The frame is reloaded with the design agent as its first script
 * (shared/page-design.ts) and these rules are added:
 * - Still exactly `allow-scripts allow-forms`, also for static pages, which
 *   need scripts for the agent. Their HTML gets a Content-Security-Policy that
 *   allows the agent's nonce only, so page scripts and inline handlers stay inert.
 * - A click in design mode is not consent. Clicks on the page give this window
 *   user activation, so every request that relies on it is refused while the
 *   mode is on: mutating actions (`design-mode:` error), grant requests (no
 *   dialog) and open-url. Activation-free API GETs keep working, so data-driven
 *   pages still render.
 * - Live pages get no replacement snapshots, so content does not move under
 *   the annotations. Leaving the mode reloads the frame with the current one.
 * - Design messages are accepted from this frame's window only and parsed by
 *   the strict schema; what they carry is page data to whoever receives it.
 */

/** What design mode needs from the frame, supplied by `usePageDesignSession`. */
export interface PageFrameDesign {
  /** Per-render secret the in-frame agent stamps on its messages */
  token: string
  /** Static pages: nonce of the one script the frame may run (the agent) */
  scriptNonce: string
  onMessage: (message: PageDesignFrameMessage) => void
  /** Called with a sender while a design frame is mounted, with null when it goes away */
  onConnect: (post: ((message: PageDesignHostMessage) => void) | null) => void
}

interface PageFrameProps {
  workspaceId: string
  page: LoadedPage
  lease: PageRenderLease
  /** Exact content string returned with the lease (digest-bound) */
  content: string
  /**
   * Data snapshot handed to the page in `init`. Live pages also receive
   * replacement snapshots via `data` messages when this prop changes.
   */
  snapshot: PageDataSnapshot | null
  /** Set while the page is in design mode */
  design?: PageFrameDesign
  className?: string
}

/** Design mode runs the agent in every kind of page (see the posture note above). */
const DESIGN_SANDBOX = 'allow-scripts allow-forms'

function sandboxForKind(kind: PageKind): string {
  return kind === 'static' ? '' : 'allow-scripts allow-forms'
}

/**
 * The page's own canvas, not app chrome: authored pages (see the starter template in
 * resources/docs/pages.md) set dark text on an unset background, so the frame keeps a
 * white canvas in every theme and mode. The chrome around it (PageView) uses roles.
 */
// eslint-disable-next-line craft-styles/no-raw-palette-colors -- page canvas, see above
const PAGE_CANVAS_CLASS = 'h-full w-full border-0 bg-white'

/** Transient user activation, propagated from clicks inside the frame. */
function hasUserActivation(): boolean {
  const nav = navigator as Navigator & { userActivation?: { isActive?: boolean } }
  return nav.userActivation?.isActive === true
}

/** Stable identity for deny-memory and dedupe. */
function descriptorSignature(d: PageActionDescriptor): string {
  if (d.kind === 'mcp') return `mcp:${d.sourceSlug}:${d.toolName}`
  if (d.kind === 'script') return `script:${d.script}:${d.runtime ?? 'bun'}:${(d.args ?? []).join('\u0000')}`
  return `api:${d.sourceSlug}:${d.method}:${d.pathPattern}`
}

export function PageFrame({ workspaceId, page, lease, content, snapshot, design, className }: PageFrameProps) {
  const { t } = useTranslation()
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const snapshotRef = useRef(snapshot)
  const limiterRef = useRef<PageActionRateLimiter | null>(null)
  if (!limiterRef.current) limiterRef.current = new PageActionRateLimiter()

  const pageSlug = page.config.slug
  const kind = page.config.kind
  const designing = design !== undefined
  const designToken = design?.token
  const designNonce = design?.scriptNonce

  const frameContent = useMemo(
    () =>
      designToken
        ? buildDesignFrameHtml(content, {
            token: designToken,
            ...(kind === 'static' ? { scriptNonce: designNonce } : {}),
          })
        : content,
    [content, designToken, designNonce, kind],
  )

  // ------------------------------------------------------------------
  // Grants (usable = bound to the rendered digest and not expired).
  // Seeded from config at mount; grows via in-dialog approvals and via
  // config updates (e.g. grants issued from another surface).
  // ------------------------------------------------------------------
  const usableConfigGrants = useCallback((): PageGrantSummary[] => {
    const now = Date.now()
    return (page.config.grants ?? [])
      .filter(g => isPageGrantUsable(g, lease.contentDigest, now))
      .map(toGrantSummary)
  }, [page.config.grants, lease.contentDigest])

  const [grants, setGrants] = useState<PageGrantSummary[]>(usableConfigGrants)
  const grantsRef = useRef(grants)
  grantsRef.current = grants

  const [pendingRequest, setPendingRequest] = useState<PageGrantRequestEntry[] | null>(null)
  const [issueBusy, setIssueBusy] = useState(false)
  const deniedRef = useRef<Set<string>>(new Set())
  /** Approvals from this render the config watcher hasn't confirmed yet. */
  const locallyIssuedRef = useRef<Set<string>>(new Set())

  const postToFrame = useCallback((message: Record<string, unknown>) => {
    // '*' is required: an opaque-origin frame cannot be addressed by origin.
    // The payload never contains credentials, and only THIS frame's window
    // object receives it.
    iframeRef.current?.contentWindow?.postMessage(message, '*')
  }, [])

  const postInit = useCallback(() => {
    postToFrame(
      buildPageInitMessage({ slug: pageSlug, kind }, lease.nonce, snapshotRef.current, grantsRef.current),
    )
  }, [postToFrame, pageSlug, kind, lease.nonce])

  const postGrants = useCallback(
    (next: PageGrantSummary[]) => {
      setGrants(next)
      grantsRef.current = next
      postToFrame(buildPageGrantsMessage(next))
    },
    [postToFrame],
  )

  // Reconcile against the config (the source of truth): grants issued from
  // other surfaces appear, revoked grants disappear — so page buttons disable
  // live. In-dialog approvals the watcher hasn't confirmed yet are kept via
  // locallyIssuedRef (reconcileGrantSummaries releases them on confirmation).
  useEffect(() => {
    const next = reconcileGrantSummaries(grantsRef.current, usableConfigGrants(), locallyIssuedRef.current)
    if (!grantIdsEqual(next, grantsRef.current)) {
      postGrants(next)
    }
  }, [usableConfigGrants, postGrants])

  // Live pages get replacement snapshots; interactive pages keep their
  // init-time snapshot (per the kind contract). Held back in design mode:
  // leaving it reloads the frame, whose init carries the latest snapshot.
  useEffect(() => {
    const changed = snapshotRef.current !== snapshot
    snapshotRef.current = snapshot
    if (changed && kind === 'live' && !designing) {
      postToFrame(buildPageDataMessage(snapshot))
    }
  }, [snapshot, kind, designing, postToFrame])

  // Hand the design session a way to talk to the frame it is annotating.
  const onDesignConnect = design?.onConnect
  useEffect(() => {
    if (!onDesignConnect) return
    onDesignConnect(message => postToFrame(buildPageDesignHostMessage(message)))
    return () => onDesignConnect(null)
  }, [onDesignConnect, postToFrame])

  const handleAction = useCallback(
    async (msg: Extract<PageBridgeIncoming, { type: 'action' }>) => {
      const limiter = limiterRef.current!
      const reject = (error: string) =>
        postToFrame(
          buildPageActionResultMessage({ requestId: msg.requestId, ok: false, error, durationMs: 0 }),
        )

      if (msg.nonce !== lease.nonce) {
        reject('nonce-mismatch: request nonce does not match the render lease')
        return
      }
      const mutating = isMutatingInvocation(msg.invocation)
      if (mutating && designing) {
        reject('design-mode: actions are paused while the page is in design mode')
        return
      }
      if (mutating && !hasUserActivation()) {
        reject('user-activation-required: mutating actions need a fresh user gesture')
        return
      }
      const limited = limiter.canStart(Date.now(), mutating)
      if (limited) {
        reject(`${limited}: too many page actions in flight`)
        return
      }

      limiter.start(msg.requestId, Date.now(), mutating)
      try {
        const request: PageActionRequest = {
          requestId: msg.requestId,
          pageSlug,
          leaseId: lease.leaseId,
          nonce: msg.nonce,
          grantId: msg.grantId,
          invocation: msg.invocation,
        }
        const result: PageActionResult = await window.electronAPI.executePageAction(workspaceId, request)
        postToFrame(buildPageActionResultMessage(result))
      } catch (err) {
        reject(err instanceof Error ? err.message : 'Action failed')
      } finally {
        limiter.finish(msg.requestId)
      }
    },
    [workspaceId, pageSlug, lease.leaseId, lease.nonce, designing, postToFrame],
  )

  const handleGrantRequest = useCallback(
    (msg: Extract<PageBridgeIncoming, { type: 'grant-request' }>) => {
      if (msg.nonce !== lease.nonce) return
      const current = grantsRef.current
      const remaining = msg.requests.filter(
        req =>
          !current.some(g => descriptorEquals(g.action, req.action)) &&
          !deniedRef.current.has(descriptorSignature(req.action)),
      )
      // Nothing new to ask (all satisfied or already denied this render), or a
      // dialog is already up: answer with the current state instead of stacking
      // prompts — the page reconciles by descriptor. Design mode never prompts.
      if (remaining.length === 0 || pendingRequest !== null || designing) {
        postToFrame(buildPageGrantsMessage(current))
        return
      }
      setPendingRequest(remaining)
    },
    [lease.nonce, pendingRequest, designing, postToFrame],
  )

  const handleApprove = useCallback(async () => {
    if (!pendingRequest) return
    setIssueBusy(true)
    const issued: PageGrantSummary[] = []
    let failed = false
    for (const entry of pendingRequest) {
      try {
        const grant = await window.electronAPI.issuePageGrant(workspaceId, pageSlug, {
          action: entry.action,
          ...(entry.description !== undefined ? { description: entry.description } : {}),
        })
        issued.push(toGrantSummary(grant))
        locallyIssuedRef.current.add(grant.id)
      } catch (err) {
        failed = true
        toast.error(t('toast.pageGrantFailed'), {
          description: err instanceof Error ? err.message : String(err),
        })
        break
      }
    }
    if (issued.length > 0 && !failed) {
      toast.success(t('toast.pageGrantsIssued'))
    }
    postGrants([...grantsRef.current, ...issued])
    setPendingRequest(null)
    setIssueBusy(false)
  }, [pendingRequest, workspaceId, pageSlug, postGrants, t])

  const handleDeny = useCallback(() => {
    if (pendingRequest) {
      for (const entry of pendingRequest) {
        deniedRef.current.add(descriptorSignature(entry.action))
      }
    }
    setPendingRequest(null)
    postGrants(grantsRef.current)
  }, [pendingRequest, postGrants])

  useEffect(() => {
    const handler = (event: MessageEvent) => {
      const frameWindow = iframeRef.current?.contentWindow
      if (!frameWindow || event.source !== frameWindow) return
      // No allow-same-origin → the frame's origin is opaque, serialized 'null'.
      if (event.origin !== 'null') return
      if (design) {
        const designMessage = parsePageDesignMessage(event.data, design.token)
        if (designMessage) {
          design.onMessage(designMessage)
          return
        }
      }
      const msg = parsePageBridgeMessage(event.data)
      if (!msg) return

      switch (msg.type) {
        case 'ready':
          postInit()
          break
        case 'action':
          void handleAction(msg)
          break
        case 'action-cancel':
          if (msg.nonce === lease.nonce) {
            void window.electronAPI.cancelPageAction(workspaceId, msg.requestId)
          }
          break
        case 'open-url':
          // Only real link-outs: correct nonce, http(s), and a live user gesture
          // (which an annotating click is not).
          if (!design && msg.nonce === lease.nonce && isSafeExternalUrl(msg.url) && hasUserActivation()) {
            void window.electronAPI.openUrl(msg.url)
          }
          break
        case 'grant-request':
          handleGrantRequest(msg)
          break
      }
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
  }, [handleAction, handleGrantRequest, postInit, lease.nonce, workspaceId, design])

  // Abort anything still in flight when the render goes away; the lease
  // release (PageView) invalidates the rest server-side.
  useEffect(() => {
    const limiter = limiterRef.current!
    return () => {
      for (const requestId of limiter.inFlightIds) {
        void window.electronAPI.cancelPageAction(workspaceId, requestId)
      }
    }
  }, [workspaceId])

  return (
    <>
      <iframe
        // A new element per mode and design session: `sandbox` only applies to a
        // navigation that starts after it is set, so it must be there before srcDoc.
        key={designToken ? `design:${designToken}` : 'view'}
        ref={iframeRef}
        title={page.config.name}
        sandbox={designing ? DESIGN_SANDBOX : sandboxForKind(kind)}
        referrerPolicy="no-referrer"
        srcDoc={frameContent}
        onLoad={postInit}
        className={className ?? PAGE_CANVAS_CLASS}
      />
      <PageGrantRequestDialog
        pageName={page.config.name}
        requests={pendingRequest}
        busy={issueBusy}
        onApprove={handleApprove}
        onDeny={handleDeny}
      />
    </>
  )
}
