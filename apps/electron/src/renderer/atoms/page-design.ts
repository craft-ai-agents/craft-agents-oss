/**
 * Design mode drafts: the annotations and note a user has made on a page and
 * not sent yet.
 *
 * Kept in memory per workspace + page, so leaving a page (or design mode) and
 * coming back keeps them. They are not written to disk: a reload starts clean.
 */

import { atom } from 'jotai'
import type { PageDesignAnnotation } from '../../shared/page-design'

export interface PageDesignDraft {
  annotations: PageDesignAnnotation[]
  /** Optional overall note sent with the comments */
  note: string
}

export const EMPTY_PAGE_DESIGN_DRAFT: PageDesignDraft = { annotations: [], note: '' }

export function pageDesignDraftKey(workspaceId: string, pageSlug: string): string {
  return `${workspaceId}:${pageSlug}`
}

/** Drafts by `pageDesignDraftKey`. An absent key is an empty draft. */
export const pageDesignDraftsAtom = atom<Record<string, PageDesignDraft>>({})
