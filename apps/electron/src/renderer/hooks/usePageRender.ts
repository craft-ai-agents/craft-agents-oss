/**
 * usePageLease / usePageSnapshot
 *
 * The two server reads behind an embedded page render (`PageView`):
 *
 * - the render lease, created per (page, content digest) and released on
 *   unmount or when the digest changes. A content change (agent edit, refresh
 *   script rewriting index.html) therefore re-leases, and the frame remounts
 *   with the exact new content;
 * - the data snapshot, re-read whenever page.json is stamped (refresh
 *   completion), which for live pages flows into the frame as a replacement.
 */

import { useCallback, useEffect, useState } from 'react'
import type { PageDataSnapshot, PageRenderLease } from '@craft-agent/shared/pages/types'

export interface PageLeaseState {
  lease: PageRenderLease
  /** The exact content the lease is bound to: render this string, not a separately fetched copy */
  content: string
}

export interface UsePageLeaseResult {
  /** null while loading, after an error, or when the page has no content */
  leaseState: PageLeaseState | null
  error: string | null
  retry: () => void
}

export function usePageLease(
  workspaceId: string | null | undefined,
  pageSlug: string,
  /** undefined = the page is not loaded yet or has no content: no lease */
  contentDigest: string | undefined,
): UsePageLeaseResult {
  const [leaseState, setLeaseState] = useState<PageLeaseState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!workspaceId || !contentDigest) return
    let stale = false
    let heldLeaseId: string | null = null
    setLeaseState(null)
    setError(null)

    window.electronAPI
      .createPageLease(workspaceId, pageSlug)
      .then(result => {
        if (stale) {
          void window.electronAPI.releasePageLease(workspaceId, result.lease.leaseId)
          return
        }
        heldLeaseId = result.lease.leaseId
        setLeaseState(result)
      })
      .catch(err => {
        if (!stale) setError(err instanceof Error ? err.message : String(err))
      })

    return () => {
      stale = true
      if (heldLeaseId) void window.electronAPI.releasePageLease(workspaceId, heldLeaseId)
    }
  }, [workspaceId, pageSlug, contentDigest, attempt])

  const retry = useCallback(() => setAttempt(n => n + 1), [])
  return { leaseState, error, retry }
}

export interface UsePageSnapshotResult {
  /** False until the first read for this page has settled */
  ready: boolean
  data: PageDataSnapshot | null
}

export function usePageSnapshot(
  workspaceId: string | null | undefined,
  pageSlug: string,
  /** False until the page config is loaded */
  enabled: boolean,
  /** Changes when a refresh or an edit stamped page.json: read again */
  stamp: string,
): UsePageSnapshotResult {
  const [state, setState] = useState<{ slug: string; loaded: boolean; data: PageDataSnapshot | null }>({
    slug: pageSlug,
    loaded: false,
    data: null,
  })

  useEffect(() => {
    if (!workspaceId || !enabled) return
    let stale = false
    window.electronAPI
      .getPageData(workspaceId, pageSlug)
      .then(data => { if (!stale) setState({ slug: pageSlug, loaded: true, data }) })
      .catch(() => { if (!stale) setState({ slug: pageSlug, loaded: true, data: null }) })
    return () => { stale = true }
  }, [workspaceId, pageSlug, enabled, stamp])

  // A snapshot read for another page (the slug changed) is not this page's data.
  const current = state.slug === pageSlug
  return { ready: current && state.loaded, data: current ? state.data : null }
}
