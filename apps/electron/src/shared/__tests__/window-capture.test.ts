import { describe, it, expect } from 'bun:test'
import { windowCaptureClip, WINDOW_CAPTURE_MAX_SIDE } from '../window-capture'

const content = { width: 1400, height: 900 }

describe('windowCaptureClip', () => {
  it('keeps a region inside the window, in whole pixels that hold all of it', () => {
    expect(windowCaptureClip({ x: 10.4, y: 20.6, width: 100.2, height: 50 }, 1, content)).toEqual({ x: 10, y: 20, width: 101, height: 51 })
  })

  it('scales CSS pixels by the zoom factor', () => {
    expect(windowCaptureClip({ x: 100, y: 50, width: 200, height: 100 }, 1.25, content)).toEqual({ x: 125, y: 62, width: 250, height: 126 })
    expect(windowCaptureClip({ x: 100, y: 50, width: 200, height: 100 }, 0.8, content)).toEqual({ x: 80, y: 40, width: 160, height: 80 })
  })

  it('cuts a region to the window content, so nothing outside it is asked for', () => {
    expect(windowCaptureClip({ x: -50, y: -10, width: 200, height: 100 }, 1, content)).toEqual({ x: 0, y: 0, width: 150, height: 90 })
    expect(windowCaptureClip({ x: 1300, y: 850, width: 500, height: 500 }, 1, content)).toEqual({ x: 1300, y: 850, width: 100, height: 50 })
  })

  it('refuses a region that is outside the window or empty', () => {
    expect(windowCaptureClip({ x: 2000, y: 0, width: 100, height: 100 }, 1, content)).toBeNull()
    expect(windowCaptureClip({ x: 0, y: -500, width: 100, height: 100 }, 1, content)).toBeNull()
    expect(windowCaptureClip({ x: 10, y: 10, width: 0, height: 100 }, 1, content)).toBeNull()
  })

  it('refuses anything that is not a rectangle of finite numbers', () => {
    for (const bad of [null, undefined, 'x', 5, {}, { x: 0, y: 0, width: 10 }, { x: 0, y: 0, width: NaN, height: 10 }, { x: '0', y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: Infinity, height: 10 }]) {
      expect(windowCaptureClip(bad, 1, content)).toBeNull()
    }
  })

  it('bounds one capture', () => {
    const huge = { width: 20_000, height: 20_000 }
    expect(windowCaptureClip({ x: 0, y: 0, width: 20_000, height: 20_000 }, 1, huge)).toEqual({ x: 0, y: 0, width: WINDOW_CAPTURE_MAX_SIDE, height: WINDOW_CAPTURE_MAX_SIDE })
  })

  it('treats a broken zoom factor as 1', () => {
    expect(windowCaptureClip({ x: 10, y: 10, width: 10, height: 10 }, NaN, content)).toEqual({ x: 10, y: 10, width: 10, height: 10 })
    expect(windowCaptureClip({ x: 10, y: 10, width: 10, height: 10 }, 0, content)).toEqual({ x: 10, y: 10, width: 10, height: 10 })
  })
})
