/**
 * Design mode: the script that runs INSIDE the sandboxed page frame.
 *
 * The frame has an opaque origin, so the host cannot read its DOM, its text
 * selection or its scroll position. This agent is the host's sensor there: it
 * hit-tests elements, reads selections, records brush strokes, draws the marks
 * (in document coordinates, so they scroll with the page) and reports what
 * each annotation points at. What the user types never enters the frame.
 *
 * SELF-CONTAINED BY CONTRACT: `buildDesignFrameHtml` (page-design.ts) inlines
 * this function's source via `Function.prototype.toString`. It must not
 * reference anything outside its own body: no imports, no module-level
 * constants or helpers, no syntax a bundler lowers into a shared helper.
 * `page-design.test.ts` runs the serialized source on its own to catch that.
 *
 * Trust: page scripts share this realm on interactive and live pages, so
 * nothing here is a security boundary. The host treats every message as
 * untrusted page data (strict parser in page-design.ts); the token only keeps
 * page scripts from posing as the agent by accident or cheaply.
 *
 * Protocol (`craft-pages-design/v1`): see page-design.ts.
 */
export function designAgent(TOKEN: string): void {
  const CHANNEL = 'craft-pages-design/v1'
  const MAX_STROKE_POINTS = 64
  const host = window.parent
  const post = (type: string, payload: Record<string, unknown> = {}) =>
    host.postMessage({ channel: CHANNEL, token: TOKEN, type, ...payload }, '*')
  // The token must not stay readable in the DOM for page scripts.
  document.currentScript?.remove()

  type Tool = 'browse' | 'comment' | 'brush'
  type Kind = 'text' | 'element' | 'area'
  type Rect = { x: number; y: number; w: number; h: number }
  type Point = [number, number]
  interface Quote {
    exact: string
    prefix: string
    suffix: string
  }
  /** How to find a mark's target again after the document changed or reloaded. */
  interface Anchor {
    id: string
    kind: Kind
    /** element: the element · text: the element holding the quote · area: the element the stroke is tied to */
    selector?: string
    quote?: Quote
    /** area: stroke points as fractions of the anchor element's box */
    points?: Point[]
  }
  interface Mark {
    anchor: Anchor
    range?: Range
    el?: Element
  }

  let tool: Tool = 'browse'
  const marks = new Map<string, Mark>()
  let order: string[] = []
  let focusedId: string | null = null
  let hoverEl: Element | null = null
  let stroke: Point[] | null = null
  let pointerDown = false
  let lastPointerType = 'mouse'
  let frame = 0
  /** The DOM changed since marks were last resolved: detached marks get another try. */
  let domChanged = false
  let lastAnchors = ''
  /** Scroll position to return to after the host's screenshots (set while they are taken). */
  let captureScroll: Point | null = null
  let selectionTimer = 0

  // -- Layer (closed shadow root: page styles cannot reach it) --------------------------------
  const layerHost = document.createElement('div')
  layerHost.setAttribute('data-craft-design', '')
  layerHost.style.cssText =
    'position:absolute;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;--a:#6f49ca;'
  const shadow = layerHost.attachShadow({ mode: 'closed' })
  const FONT = '-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif'
  shadow.innerHTML =
    '<style>' +
    ':host{all:initial}' +
    '.hl{position:absolute;background:rgba(255,196,0,.38);border-radius:2px;mix-blend-mode:multiply}' +
    '.hl.focus{background:rgba(255,170,0,.55)}' +
    '.box{position:absolute;border:2px solid var(--a);border-radius:4px;background:color-mix(in srgb,var(--a) 7%,transparent);box-sizing:border-box}' +
    '.box.focus{outline:3px solid color-mix(in srgb,var(--a) 35%,transparent);outline-offset:2px}' +
    '.hover{position:absolute;border:1.5px dashed var(--a);border-radius:4px;background:color-mix(in srgb,var(--a) 5%,transparent);box-sizing:border-box}' +
    '.tag{position:absolute;font:500 11px/16px ' + FONT + ';color:#fff;background:var(--a);padding:0 5px;border-radius:3px;white-space:nowrap}' +
    '.pin{position:absolute;width:20px;height:20px;margin:-22px 0 0 -8px;border-radius:50% 50% 50% 2px;background:var(--a);color:#fff;font:600 11px/20px ' + FONT + ';text-align:center;box-shadow:0 0 0 2px #fff,0 2px 6px rgba(0,0,0,.3);pointer-events:auto;cursor:pointer;transition:transform .12s ease-out}' +
    '.pin.focus{transform:scale(1.25)}' +
    'svg{position:absolute;top:0;left:0;overflow:visible}' +
    'path{fill:none;stroke:color-mix(in srgb,var(--a) 45%,transparent);stroke-width:18;stroke-linecap:round;stroke-linejoin:round}' +
    'path.focus{stroke:color-mix(in srgb,var(--a) 62%,transparent)}' +
    '@media (prefers-reduced-motion:reduce){.pin{transition:none}}' +
    '</style><svg width="1" height="1"></svg><div class="marks"></div>'
  const svg = shadow.querySelector('svg') as SVGSVGElement
  const marksEl = shadow.querySelector('.marks') as HTMLDivElement

  // Cursors per tool. The brush also stops text selection and touch scrolling under the stroke.
  const pageStyle = document.createElement('style')
  pageStyle.textContent =
    'html[data-craft-design-tool="comment"],html[data-craft-design-tool="comment"] *{cursor:crosshair !important}' +
    'html[data-craft-design-tool="brush"],html[data-craft-design-tool="brush"] *{cursor:cell !important;user-select:none !important;-webkit-user-select:none !important;touch-action:none !important}'

  // -- Describing targets ---------------------------------------------------------------------
  const squash = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ')
  const clip = (value: string | null | undefined, max: number) => {
    const text = squash(value).trim()
    return text.length > max ? text.slice(0, max - 1) + '…' : text
  }
  const toPage = (r: DOMRect): Rect => ({
    x: Math.round(r.left + window.scrollX),
    y: Math.round(r.top + window.scrollY),
    w: Math.round(r.width),
    h: Math.round(r.height),
  })

  /**
   * A selector that finds exactly this element: from the nearest unique id (or
   * body) down, one `tag:nth-of-type(n)` step per level. Class names are added
   * only where they keep the selector short, as a hint for whoever reads it.
   */
  function selectorFor(el: Element): string {
    const build = (withClasses: boolean): string => {
      const parts: string[] = []
      let node: Element | null = el
      while (node && node !== document.documentElement) {
        if (node.id && document.querySelectorAll('#' + CSS.escape(node.id)).length === 1) {
          parts.unshift('#' + CSS.escape(node.id))
          break
        }
        if (node === document.body) {
          parts.unshift('body')
          break
        }
        const current: Element = node
        let part = current.tagName.toLowerCase()
        const firstClass = current.classList[0]
        if (withClasses && firstClass && firstClass.length <= 30) part += '.' + CSS.escape(firstClass)
        const parent: Element | null = current.parentElement
        if (parent) {
          const same = Array.from(parent.children).filter(c => c.tagName === current.tagName)
          if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(current) + 1) + ')'
        }
        parts.unshift(part)
        node = parent
      }
      return parts.join(' > ')
    }
    const readable = build(true)
    return readable.length <= 400 ? readable : build(false)
  }

  function nearestHeading(el: Element): string {
    let node: Element | null = el
    while (node && node !== document.body) {
      let sibling = node.previousElementSibling
      while (sibling) {
        if (/^H[1-6]$/.test(sibling.tagName)) return clip(sibling.textContent, 80)
        sibling = sibling.previousElementSibling
      }
      node = node.parentElement
    }
    return ''
  }

  function describe(el: Element) {
    return {
      selector: selectorFor(el),
      tag: el.tagName.toLowerCase(),
      text: clip(el.textContent, 160),
      html: clip(el.outerHTML, 400),
      heading: /^H[1-6]$/.test(el.tagName) ? '' : nearestHeading(el),
      rect: toPage(el.getBoundingClientRect()),
    }
  }

  const viewport = () => ({ w: window.innerWidth, h: window.innerHeight })
  const isOurs = (node: EventTarget | null) => node === layerHost
  const pickable = (el: Element | null): el is Element =>
    Boolean(el) && el !== document.documentElement && el !== document.body && el !== layerHost
  const find = (selector: string | undefined): Element | null => {
    if (!selector) return null
    try {
      return document.querySelector(selector)
    } catch {
      return null
    }
  }

  // -- Text quotes -----------------------------------------------------------------------------

  /** The text under `root` with whitespace runs squashed, and where each character came from. */
  function textIndex(root: Node) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const nodes: Text[] = []
    const offsets: number[] = []
    let text = ''
    let lastWasSpace = false
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const data = (node as Text).data
      for (let i = 0; i < data.length; i++) {
        const isSpace = /\s/.test(data[i]!)
        if (isSpace && lastWasSpace) continue
        text += isSpace ? ' ' : data[i]
        nodes.push(node as Text)
        offsets.push(i)
        lastWasSpace = isSpace
      }
    }
    return { text, nodes, offsets }
  }

  /** Find a quote again. Among several matches, the one whose surroundings fit prefix and suffix. */
  function findQuote(quote: Quote, root: Node): Range | null {
    const exact = squash(quote.exact).replace(/…$/, '')
    if (!exact.trim()) return null
    const index = textIndex(root)
    let best = -1
    let bestScore = -1
    for (let at = index.text.indexOf(exact); at >= 0; at = index.text.indexOf(exact, at + 1)) {
      const before = index.text.slice(0, at)
      const after = index.text.slice(at + exact.length)
      const score = (quote.prefix && before.endsWith(quote.prefix) ? 1 : 0) + (quote.suffix && after.startsWith(quote.suffix) ? 1 : 0)
      if (score > bestScore) {
        best = at
        bestScore = score
      }
    }
    if (best < 0) return null
    const last = best + exact.length - 1
    const range = document.createRange()
    range.setStart(index.nodes[best]!, index.offsets[best]!)
    range.setEnd(index.nodes[last]!, index.offsets[last]! + 1)
    return range
  }

  // -- Creating marks --------------------------------------------------------------------------
  const newId = () => 'a' + Math.random().toString(36).slice(2, 10)

  function add(mark: Mark, target: Record<string, unknown>): void {
    marks.set(mark.anchor.id, mark)
    order.push(mark.anchor.id)
    post('created', { id: mark.anchor.id, kind: mark.anchor.kind, target: { ...target, viewport: viewport() } })
    schedule()
  }

  function addElement(el: Element): void {
    const info = describe(el)
    add({ anchor: { id: newId(), kind: 'element', selector: info.selector }, el }, { element: info })
  }

  function addText(range: Range): void {
    const container = range.commonAncestorContainer
    const holder = container.nodeType === 1 ? (container as Element) : container.parentElement
    if (!holder) return
    const before = document.createRange()
    before.selectNodeContents(holder)
    before.setEnd(range.startContainer, range.startOffset)
    const after = document.createRange()
    after.selectNodeContents(holder)
    after.setStart(range.endContainer, range.endOffset)
    // A selection often starts or ends on a space. The quote is trimmed, so that
    // space goes to the context: "is [up 12%] today", not "is[up 12%]today".
    const selected = squash(range.toString())
    const quote: Quote = {
      exact: clip(selected, 300),
      prefix: (squash(before.toString()) + (selected.startsWith(' ') ? ' ' : '')).slice(-32),
      suffix: ((selected.endsWith(' ') ? ' ' : '') + squash(after.toString())).slice(0, 32),
    }
    const info = describe(holder)
    add(
      { anchor: { id: newId(), kind: 'text', selector: info.selector, quote }, range: range.cloneRange() },
      { element: info, quote },
    )
  }

  function boundsOf(points: Point[]): Rect {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const [x, y] of points) {
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
    return { x: Math.round(minX), y: Math.round(minY), w: Math.round(maxX - minX), h: Math.round(maxY - minY) }
  }

  /**
   * The elements a painted region is about. `covered`: mostly inside it,
   * outermost first. `touched`: reached into without being mostly covered (a
   * stroke that clips the line below a title), so the reader knows the region
   * may have meant them too. Containers of the whole region are neither.
   */
  function areaElements(region: Rect): { covered: Element[]; touched: Element[] } {
    const found = new Set<Element>()
    const steps = 6
    for (let i = 0; i <= steps; i++) {
      for (let j = 0; j <= steps; j++) {
        const x = region.x - window.scrollX + (region.w * i) / steps
        const y = region.y - window.scrollY + (region.h * j) / steps
        let el = document.elementFromPoint(x, y)
        while (pickable(el)) {
          found.add(el)
          el = el.parentElement
        }
      }
    }
    const regionArea = Math.max(1, region.w * region.h)
    const inside: Element[] = []
    const partly: Element[] = []
    for (const el of Array.from(found)) {
      const r = toPage(el.getBoundingClientRect())
      const overlapW = Math.min(r.x + r.w, region.x + region.w) - Math.max(r.x, region.x)
      const overlapH = Math.min(r.y + r.h, region.y + region.h) - Math.max(r.y, region.y)
      if (r.w <= 0 || r.h <= 0 || overlapW <= 0 || overlapH <= 0) continue
      const overlap = overlapW * overlapH
      if (overlap / (r.w * r.h) >= 0.6) inside.push(el)
      // More than a graze, and not an element the whole region sits in.
      else if (overlap < regionArea * 0.95 && (overlap / regionArea >= 0.08 || overlap / (r.w * r.h) >= 0.2)) partly.push(el)
    }
    const outermostOf = (list: Element[]) => list.filter(el => !list.some(other => other !== el && other.contains(el)))
    let covered = outermostOf(inside).slice(0, 6)
    if (!covered.length) {
      const center = document.elementFromPoint(
        region.x - window.scrollX + region.w / 2,
        region.y - window.scrollY + region.h / 2,
      )
      covered = pickable(center) ? [center] : []
    }
    const unrelated = partly.filter(el => !covered.some(other => other.contains(el) || el.contains(other)))
    return { covered, touched: outermostOf(unrelated).slice(0, 4) }
  }

  /**
   * The smallest element that holds the whole painted region: what a stroke
   * across a chart or a card is "in". Null when that is the page itself.
   */
  function containerOf(region: Rect): Element | null {
    let el = document.elementFromPoint(region.x - window.scrollX + region.w / 2, region.y - window.scrollY + region.h / 2)
    const slack = 4
    while (pickable(el)) {
      const r = toPage(el.getBoundingClientRect())
      const holds =
        r.x <= region.x + slack && r.y <= region.y + slack &&
        r.x + r.w >= region.x + region.w - slack && r.y + r.h >= region.y + region.h - slack
      if (holds) return el
      el = el.parentElement
    }
    return null
  }

  /**
   * A stroke is stored relative to an element (the one holding it, else the
   * covered elements' common ancestor), as fractions of that element's box, so
   * it follows the content through a reflow instead of staying at page coordinates.
   */
  function strokeAnchor(container: Element | null, covered: Element[]): Element {
    let anchor: Element | null = container ?? covered[0] ?? null
    while (anchor && !covered.every(el => anchor!.contains(el))) anchor = anchor.parentElement
    const rect = anchor?.getBoundingClientRect()
    return anchor && rect && rect.width > 0 && rect.height > 0 ? anchor : document.body
  }

  /** At most MAX_STROKE_POINTS points, evenly picked, always keeping both ends. */
  function thin(points: Point[]): Point[] {
    if (points.length <= MAX_STROKE_POINTS) return points
    const result: Point[] = []
    for (let i = 0; i < MAX_STROKE_POINTS; i++) {
      result.push(points[Math.round((i * (points.length - 1)) / (MAX_STROKE_POINTS - 1))]!)
    }
    return result
  }

  function project(mark: Mark): Point[] {
    if (!mark.el || !mark.anchor.points) return []
    const r = toPage(mark.el.getBoundingClientRect())
    return mark.anchor.points.map(([fx, fy]): Point => [r.x + fx * r.w, r.y + fy * r.h])
  }

  function addArea(points: Point[]): void {
    const region = boundsOf(points)
    if (region.w < 6 && region.h < 6) return
    const { covered, touched } = areaElements(region)
    const container = containerOf(region)
    const el = strokeAnchor(container, covered)
    const r = toPage(el.getBoundingClientRect())
    const round = (value: number) => Math.round(value * 10000) / 10000
    const fractions = thin(points).map(([x, y]): Point => [round((x - r.x) / (r.w || 1)), round((y - r.y) / (r.h || 1))])
    const selector = el === document.body ? 'body' : selectorFor(el)
    add(
      { anchor: { id: newId(), kind: 'area', selector, points: fractions }, el },
      {
        region,
        covered: covered.map(describe),
        ...(touched.length ? { touched: touched.map(describe) } : {}),
        stroke: { anchor: selector, points: fractions },
        ...(container ? { within: describe(container) } : {}),
      },
    )
  }

  // -- Finding targets again -------------------------------------------------------------------

  /** Point a mark at its target in the current document. Returns whether it was found. */
  function resolve(mark: Mark): boolean {
    const anchor = mark.anchor
    mark.el = undefined
    mark.range = undefined
    if (anchor.kind === 'text') {
      if (!anchor.quote) return false
      const holder = find(anchor.selector)
      const range = (holder && findQuote(anchor.quote, holder)) || (document.body && findQuote(anchor.quote, document.body))
      if (!range) return false
      mark.range = range
      return true
    }
    const el = find(anchor.selector)
    if (!el) return false
    mark.el = el
    return true
  }

  const isResolved = (mark: Mark) =>
    mark.anchor.kind === 'text' ? Boolean(mark.range && !mark.range.collapsed && mark.range.startContainer.isConnected) : Boolean(mark.el?.isConnected)

  function restore(items: unknown): void {
    if (!Array.isArray(items)) return
    for (const raw of items) {
      const item = raw as Partial<Anchor> | null
      if (!item || typeof item.id !== 'string' || marks.has(item.id)) continue
      if (item.kind !== 'text' && item.kind !== 'element' && item.kind !== 'area') continue
      const mark: Mark = {
        anchor: {
          id: item.id,
          kind: item.kind,
          selector: typeof item.selector === 'string' ? item.selector : undefined,
          quote: item.quote,
          points: Array.isArray(item.points) ? item.points : undefined,
        },
      }
      resolve(mark)
      marks.set(item.id, mark)
      order.push(item.id)
    }
  }

  // -- Drawing ---------------------------------------------------------------------------------
  const pathOf = (points: Point[]) =>
    points.map(([x, y], i) => (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1)).join(' ')

  function place(node: HTMLElement, r: Rect): void {
    node.style.left = r.x + 'px'
    node.style.top = r.y + 'px'
    node.style.width = r.w + 'px'
    node.style.height = r.h + 'px'
  }

  function render(): void {
    frame = 0
    marksEl.textContent = ''
    svg.textContent = ''
    const anchors: Record<string, Rect | null> = {}

    if (stroke && stroke.length > 1) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      path.setAttribute('d', pathOf(stroke))
      svg.appendChild(path)
    }

    if (tool === 'comment' && hoverEl && hoverEl.isConnected && !pointerDown) {
      const r = toPage(hoverEl.getBoundingClientRect())
      const box = document.createElement('div')
      box.className = 'hover'
      place(box, r)
      const tag = document.createElement('div')
      tag.className = 'tag'
      tag.textContent = hoverEl.tagName.toLowerCase() + ' · ' + r.w + '×' + r.h
      tag.style.left = r.x + 'px'
      tag.style.top = Math.max(0, r.y - 20) + 'px'
      marksEl.append(box, tag)
    }

    const retry = domChanged
    domChanged = false
    order.forEach((id, index) => {
      const mark = marks.get(id)
      if (!mark) return
      if (!isResolved(mark) && retry) resolve(mark)
      const focused = id === focusedId
      let anchor: Rect | null = null
      if (!isResolved(mark)) {
        anchor = null
      } else if (mark.anchor.kind === 'element' && mark.el) {
        anchor = toPage(mark.el.getBoundingClientRect())
        const box = document.createElement('div')
        box.className = focused ? 'box focus' : 'box'
        place(box, anchor)
        marksEl.appendChild(box)
      } else if (mark.anchor.kind === 'text' && mark.range) {
        for (const rect of Array.from(mark.range.getClientRects())) {
          if (rect.width < 1 || rect.height < 1) continue
          const r = toPage(rect)
          anchor ??= r
          const hl = document.createElement('div')
          hl.className = focused ? 'hl focus' : 'hl'
          place(hl, r)
          marksEl.appendChild(hl)
        }
      } else if (mark.anchor.kind === 'area') {
        const points = project(mark)
        if (points.length > 1) {
          anchor = boundsOf(points)
          const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
          path.setAttribute('d', pathOf(points))
          if (focused) path.setAttribute('class', 'focus')
          svg.appendChild(path)
        }
      }
      // Reported in viewport coordinates: the host places its comment editor over the frame.
      anchors[id] = anchor ? { x: anchor.x - window.scrollX, y: anchor.y - window.scrollY, w: anchor.w, h: anchor.h } : null
      if (!anchor) return
      const pin = document.createElement('div')
      pin.className = focused ? 'pin focus' : 'pin'
      pin.textContent = String(index + 1)
      pin.style.left = anchor.x + 'px'
      pin.style.top = anchor.y + 'px'
      pin.addEventListener('click', event => {
        event.stopPropagation()
        post('activate', { id })
      })
      marksEl.appendChild(pin)
    })

    const view = viewport()
    const snapshot = JSON.stringify([anchors, view])
    if (snapshot !== lastAnchors) {
      lastAnchors = snapshot
      post('anchors', { rects: anchors, viewport: view })
    }
  }

  function schedule(): void {
    if (!frame) frame = requestAnimationFrame(render)
  }

  /** Where a mark is now, in page coordinates (null while its target is not in the document). */
  function boundsOfMark(mark: Mark): Rect | null {
    if (!isResolved(mark)) return null
    if (mark.anchor.kind === 'element' && mark.el) return toPage(mark.el.getBoundingClientRect())
    if (mark.anchor.kind === 'text' && mark.range) {
      const corners: Point[] = []
      for (const rect of Array.from(mark.range.getClientRects())) {
        if (rect.width < 1 || rect.height < 1) continue
        const r = toPage(rect)
        corners.push([r.x, r.y], [r.x + r.w, r.y + r.h])
      }
      return corners.length ? boundsOf(corners) : null
    }
    const points = project(mark)
    return points.length > 1 ? boundsOf(points) : null
  }

  /**
   * The host is about to take a picture of a mark: show the page as it is (no
   * marks) with the mark in view, then say where it is. A mark taller or wider
   * than the view shows from its top left corner.
   */
  function prepareShot(id: string): void {
    if (!captureScroll) captureScroll = [window.scrollX, window.scrollY]
    layerHost.style.visibility = 'hidden'
    const mark = marks.get(id)
    const bounds = mark ? boundsOfMark(mark) : null
    if (mark && bounds) {
      const view = viewport()
      const el = mark.el ?? mark.range?.startContainer.parentElement
      // Scrolls every scrolling ancestor, not only the window.
      if (el && mark.anchor.kind !== 'area') {
        el.scrollIntoView({
          block: bounds.h > view.h ? 'start' : 'center',
          inline: bounds.w > view.w ? 'start' : 'center',
          behavior: 'instant',
        })
      } else {
        window.scrollTo({
          left: bounds.w > view.w ? bounds.x : bounds.x + bounds.w / 2 - view.w / 2,
          top: bounds.h > view.h ? bounds.y : bounds.y + bounds.h / 2 - view.h / 2,
          behavior: 'instant',
        })
      }
    }
    // Two frames: the scroll and the hidden layer are on screen before the host captures.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const now = mark ? boundsOfMark(mark) : null
        post('shot', {
          id,
          rect: now ? { x: now.x - window.scrollX, y: now.y - window.scrollY, w: now.w, h: now.h } : null,
          viewport: viewport(),
        })
      }),
    )
  }

  function endShots(): void {
    layerHost.style.visibility = ''
    if (captureScroll) window.scrollTo({ left: captureScroll[0], top: captureScroll[1], behavior: 'instant' })
    captureScroll = null
  }

  // -- Input -----------------------------------------------------------------------------------
  const swallow = (event: Event, prevent: boolean) => {
    event.stopImmediatePropagation()
    if (prevent) event.preventDefault()
  }

  /** The current selection as a text annotation. Returns whether there was one. */
  function takeSelection(): boolean {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || !selection.rangeCount || !selection.toString().trim()) return false
    addText(selection.getRangeAt(0))
    selection.removeAllRanges()
    return true
  }

  window.addEventListener(
    'pointermove',
    event => {
      if (tool === 'comment') {
        if (event.pointerType !== 'mouse') return
        const el = document.elementFromPoint(event.clientX, event.clientY)
        const next = pickable(el) ? el : null
        if (next !== hoverEl) {
          hoverEl = next
          schedule()
        }
      } else if (tool === 'brush' && stroke) {
        stroke.push([event.clientX + window.scrollX, event.clientY + window.scrollY])
        schedule()
      }
    },
    true,
  )

  window.addEventListener(
    'pointerdown',
    event => {
      lastPointerType = event.pointerType
      if (tool === 'browse' || isOurs(event.target) || event.button !== 0) return
      pointerDown = true
      if (tool === 'brush') {
        swallow(event, true)
        stroke = [[event.clientX + window.scrollX, event.clientY + window.scrollY]]
      } else {
        event.stopImmediatePropagation()
      }
      schedule()
    },
    true,
  )

  window.addEventListener(
    'pointerup',
    event => {
      if (tool === 'browse' || !pointerDown) return
      pointerDown = false
      event.stopImmediatePropagation()
      if (tool === 'brush') {
        const points = stroke
        stroke = null
        if (points) addArea(points)
        schedule()
        return
      }
      const { clientX, clientY } = event
      // The selection settles after pointerup.
      setTimeout(() => {
        if (takeSelection()) return
        const el = document.elementFromPoint(clientX, clientY)
        if (pickable(el)) addElement(el)
      }, 0)
    },
    true,
  )

  // A touch that turns into a scroll or an OS text selection ends without a pointerup.
  window.addEventListener(
    'pointercancel',
    () => {
      pointerDown = false
      stroke = null
      schedule()
    },
    true,
  )

  // Touch: text is selected with the OS handles, with no pointerup to mark the end.
  // Take the selection once it has stopped changing.
  document.addEventListener('selectionchange', () => {
    if (tool !== 'comment' || lastPointerType === 'mouse') return
    clearTimeout(selectionTimer)
    selectionTimer = window.setTimeout(() => {
      if (tool === 'comment' && !pointerDown) takeSelection()
    }, 900)
  })

  for (const type of ['click', 'dblclick', 'auxclick', 'contextmenu', 'submit', 'mousedown', 'mouseup']) {
    window.addEventListener(
      type,
      event => {
        if (tool === 'browse' || isOurs(event.target)) return
        // mousedown keeps its default so text can still be selected with the comment tool.
        swallow(event, type !== 'mousedown' && type !== 'mouseup')
      },
      true,
    )
  }

  window.addEventListener(
    'keydown',
    event => {
      const target = event.target as HTMLElement | null
      const typing = Boolean(target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)))
      // While the page is in use, its fields and its own shortcuts come first.
      if (tool === 'browse' && typing) return
      const mod = event.metaKey || event.ctrlKey
      const key = event.key
      const known = key === 'Escape' || (mod && (key === 'Enter' || key.toLowerCase() === 'z')) || (!mod && !event.altKey && /^[vcb]$/i.test(key))
      if (!known) return
      if (tool !== 'browse') swallow(event, true)
      post('key', { key: key.length === 1 ? key.toLowerCase() : key, mod, shift: event.shiftKey })
    },
    true,
  )

  document.addEventListener('scroll', schedule, true)
  window.addEventListener('resize', schedule)

  window.addEventListener('message', event => {
    if (event.source !== host) return
    const msg = event.data as Record<string, unknown> | null
    if (!msg || msg.channel !== CHANNEL) return
    if (msg.type === 'tool') {
      tool = msg.tool === 'comment' || msg.tool === 'brush' ? msg.tool : 'browse'
      hoverEl = null
      stroke = null
      pointerDown = false
      document.documentElement.setAttribute('data-craft-design-tool', tool)
      if (typeof msg.accent === 'string') layerHost.style.setProperty('--a', msg.accent)
    } else if (msg.type === 'restore') {
      restore(msg.items)
    } else if (msg.type === 'remove') {
      marks.delete(msg.id as string)
      order = order.filter(id => id !== msg.id)
    } else if (msg.type === 'order') {
      if (Array.isArray(msg.ids)) order = (msg.ids as string[]).filter(id => marks.has(id))
    } else if (msg.type === 'focus') {
      focusedId = typeof msg.id === 'string' ? msg.id : null
      const mark = focusedId ? marks.get(focusedId) : undefined
      if (msg.scroll && mark && isResolved(mark)) {
        const el = mark.el ?? mark.range?.startContainer.parentElement
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
        if (el) el.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' })
      }
    } else if (msg.type === 'capture') {
      if (typeof msg.id === 'string') prepareShot(msg.id)
      else endShots()
    }
    schedule()
  })

  const start = () => {
    document.head.appendChild(pageStyle)
    document.documentElement.appendChild(layerHost)
    // The marks live in a closed shadow root, so drawing them never reports here.
    new MutationObserver(() => {
      domChanged = true
      schedule()
    }).observe(document.documentElement, { childList: true, subtree: true, characterData: true })
    post('ready')
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
  else start()
}
