/**
 * Screenshots of what the user marked, attached to the design feedback so the
 * agent sees the page and not only its HTML (desktop only).
 *
 * The page frame is an opaque origin: the renderer cannot read its pixels. The
 * main process captures them from the window surface (`captureWindowRegion`),
 * one mark at a time: the frame brings the mark into view with every mark
 * hidden, says where it is, and the region around it is captured.
 */

import { PAGE_DESIGN_LIMITS, type PageDesignAnnotation, type PageDesignRect } from '../../../../shared/page-design'
import type { WindowRegion, WindowRegionCapture } from '../../../../shared/window-capture'
import type { FileAttachment } from '../../../../shared/types'

/** Page around a mark that a screenshot includes, in CSS pixels: enough to see what it sits in. */
export const DESIGN_SHOT_PADDING = 24

/**
 * The window region to capture for a mark: the mark plus padding, never
 * leaving the frame (nothing of the app around the page is captured).
 * `mark` is in the frame's viewport, `frame` is the frame's box in the window.
 * null when the mark is outside what the frame shows.
 */
export function designShotRegion(frame: WindowRegion, mark: PageDesignRect, padding = DESIGN_SHOT_PADDING): WindowRegion | null {
  const left = Math.max(frame.x, frame.x + mark.x - padding)
  const top = Math.max(frame.y, frame.y + mark.y - padding)
  const right = Math.min(frame.x + frame.width, frame.x + mark.x + mark.w + padding)
  const bottom = Math.min(frame.y + frame.height, frame.y + mark.y + mark.h + padding)
  if (right - left < 4 || bottom - top < 4) return null
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/** File name of a mark's screenshot; the number is the comment's number in the message. */
export const designShotName = (number: number) => `mark-${number}.png`

export interface DesignShots {
  attachments: FileAttachment[]
  /** Attached file name by annotation id */
  names: Map<string, string>
}

interface CaptureDesignShotsOptions {
  annotations: readonly PageDesignAnnotation[]
  /** Marks whose target is gone: nothing to show */
  detachedIds: ReadonlySet<string>
  /** Ask the frame to show one mark; resolves with where it is in the frame's viewport */
  prepareShot: (id: string) => Promise<PageDesignRect | null>
  /** Give the frame its marks and scroll position back */
  endShots: () => void
  /** The frame's box in the window right now */
  frameRegion: () => WindowRegion | null
  capture: (region: WindowRegion) => Promise<WindowRegionCapture | null>
}

/**
 * One screenshot per mark, for the first `PAGE_DESIGN_LIMITS.screenshots`
 * marks that are in the page. A mark that cannot be captured goes without;
 * when the window cannot be captured at all, the loop stops at the first try.
 * Never throws: the feedback is sent with whatever was captured.
 */
export async function captureDesignShots(options: CaptureDesignShotsOptions): Promise<DesignShots> {
  const { annotations, detachedIds, prepareShot, endShots, frameRegion, capture } = options
  const shots: DesignShots = { attachments: [], names: new Map() }
  try {
    for (const [index, annotation] of annotations.entries()) {
      if (shots.attachments.length >= PAGE_DESIGN_LIMITS.screenshots) break
      if (detachedIds.has(annotation.id)) continue
      const mark = await prepareShot(annotation.id)
      const frame = frameRegion()
      const region = mark && frame ? designShotRegion(frame, mark) : null
      if (!region) continue
      const image = await capture(region)
      if (!image) break
      const name = designShotName(index + 1)
      shots.attachments.push({ type: 'image', path: name, name, mimeType: image.mimeType, base64: image.base64, size: image.bytes })
      shots.names.set(annotation.id, name)
    }
  } catch {
    // Screenshots are an extra: keep what there is.
  } finally {
    endShots()
  }
  return shots
}
