import { describe, it, expect } from 'bun:test'
import { PAGE_DESIGN_LIMITS, type PageDesignAnnotation, type PageDesignRect } from '../../../../shared/page-design'
import type { WindowRegion } from '../../../../shared/window-capture'
import { captureDesignShots, designShotRegion, DESIGN_SHOT_PADDING } from './design-shots'

const frame: WindowRegion = { x: 300, y: 100, width: 800, height: 600 }

describe('designShotRegion', () => {
  it('is the mark plus padding, in window coordinates', () => {
    const p = DESIGN_SHOT_PADDING
    expect(designShotRegion(frame, { x: 100, y: 200, w: 120, h: 40 })).toEqual({ x: 400 - p, y: 300 - p, width: 120 + 2 * p, height: 40 + 2 * p })
  })

  it('never leaves the frame', () => {
    expect(designShotRegion(frame, { x: 0, y: 0, w: 2000, h: 2000 })).toEqual(frame)
    expect(designShotRegion(frame, { x: -10, y: 590, w: 60, h: 100 }, 0)).toEqual({ x: 300, y: 690, width: 50, height: 10 })
  })

  it('is null for a mark outside what the frame shows', () => {
    expect(designShotRegion(frame, { x: 100, y: 900, w: 50, h: 50 })).toBeNull()
    expect(designShotRegion(frame, { x: -500, y: 10, w: 50, h: 50 })).toBeNull()
  })
})

const annotation = (id: string): PageDesignAnnotation => ({
  id,
  kind: 'element',
  comment: '',
  target: { viewport: { w: 800, h: 600 }, element: { selector: `#${id}`, tag: 'div', text: '', html: '', heading: '', rect: { x: 0, y: 0, w: 10, h: 10 } } },
})
const png = (region: WindowRegion) => ({ base64: 'AAAA', mimeType: 'image/png' as const, width: region.width, height: region.height, bytes: 3 })
const inView: PageDesignRect = { x: 10, y: 10, w: 100, h: 50 }

describe('captureDesignShots', () => {
  it('names each screenshot after its comment number and always gives the frame its marks back', async () => {
    const order: string[] = []
    const shots = await captureDesignShots({
      annotations: [annotation('a'), annotation('b'), annotation('c')],
      detachedIds: new Set(['b']),
      prepareShot: async id => { order.push(`prepare:${id}`); return inView },
      endShots: () => order.push('end'),
      frameRegion: () => frame,
      capture: async region => { order.push('capture'); return png(region) },
    })
    expect(shots.attachments.map(a => a.name)).toEqual(['mark-1.png', 'mark-3.png'])
    expect([...shots.names]).toEqual([['a', 'mark-1.png'], ['c', 'mark-3.png']])
    expect(shots.attachments[0]).toMatchObject({ type: 'image', mimeType: 'image/png', base64: 'AAAA', size: 3 })
    expect(order).toEqual(['prepare:a', 'capture', 'prepare:c', 'capture', 'end'])
  })

  it('skips a mark the frame cannot show, and stops when the window cannot be captured', async () => {
    const skipped = await captureDesignShots({
      annotations: [annotation('a'), annotation('b')],
      detachedIds: new Set(),
      prepareShot: async id => (id === 'a' ? null : inView),
      endShots: () => {},
      frameRegion: () => frame,
      capture: async region => png(region),
    })
    expect(skipped.attachments.map(a => a.name)).toEqual(['mark-2.png'])

    let tries = 0
    const unsupported = await captureDesignShots({
      annotations: [annotation('a'), annotation('b'), annotation('c')],
      detachedIds: new Set(),
      prepareShot: async () => inView,
      endShots: () => {},
      frameRegion: () => frame,
      capture: async () => { tries++; return null },
    })
    expect(unsupported.attachments).toEqual([])
    expect(tries).toBe(1)
  })

  it('attaches at most the limit, and survives a failing capture', async () => {
    const many = Array.from({ length: PAGE_DESIGN_LIMITS.screenshots + 4 }, (_, i) => annotation(`a${i}`))
    const capped = await captureDesignShots({
      annotations: many, detachedIds: new Set(), prepareShot: async () => inView, endShots: () => {}, frameRegion: () => frame, capture: async region => png(region),
    })
    expect(capped.attachments).toHaveLength(PAGE_DESIGN_LIMITS.screenshots)

    let ended = false
    const failed = await captureDesignShots({
      annotations: [annotation('a'), annotation('b')],
      detachedIds: new Set(),
      prepareShot: async () => inView,
      endShots: () => { ended = true },
      frameRegion: () => frame,
      capture: async region => { if (region) throw new Error('boom'); return null },
    })
    expect(failed.attachments).toEqual([])
    expect(ended).toBe(true)
  })
})
