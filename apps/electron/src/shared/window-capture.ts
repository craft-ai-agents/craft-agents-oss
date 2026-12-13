/**
 * Capturing a part of the app window as an image (desktop only).
 *
 * The renderer asks for a region in CSS pixels of its own viewport; the main
 * process captures it from the window's surface, which includes sandboxed
 * frames the renderer cannot read (page frames). Pure helpers here; the
 * handler is in main/handlers/workspace.ts.
 */

/** A rectangle in CSS pixels of the window's viewport */
export interface WindowRegion {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowRegionCapture {
  /** PNG bytes, base64 */
  base64: string
  mimeType: 'image/png'
  /** Size in CSS pixels at capture time (the bitmap is larger on high-density screens) */
  width: number
  height: number
  /** Size of the PNG in bytes */
  bytes: number
}

/** Largest side of one capture, in device-independent pixels */
export const WINDOW_CAPTURE_MAX_SIDE = 4096

/**
 * The rectangle to hand to `webContents.capturePage` for a renderer's region:
 * scaled by the window's zoom factor (CSS pixels to device-independent ones),
 * cut to the window's content, in whole pixels. null for anything that is not
 * a usable region (wrong shape, outside the window, nothing left after the cut).
 */
export function windowCaptureClip(
  region: unknown,
  zoomFactor: number,
  content: { width: number; height: number },
): WindowRegion | null {
  if (typeof region !== 'object' || region === null) return null
  const { x, y, width, height } = region as Partial<Record<keyof WindowRegion, unknown>>
  const numbers = [x, y, width, height]
  if (!numbers.every((value): value is number => typeof value === 'number' && Number.isFinite(value))) return null
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1
  const [left, top, w, h] = numbers.map(value => value * zoom) as [number, number, number, number]

  const x0 = Math.max(0, Math.floor(left))
  const y0 = Math.max(0, Math.floor(top))
  const x1 = Math.min(content.width, Math.ceil(left + w), x0 + WINDOW_CAPTURE_MAX_SIDE)
  const y1 = Math.min(content.height, Math.ceil(top + h), y0 + WINDOW_CAPTURE_MAX_SIDE)
  if (x1 - x0 < 1 || y1 - y0 < 1) return null
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}
