import { describe, it, expect } from 'bun:test'
import type { LoadedPage, PageGroup } from '@craft-agent/shared/pages/types'
import {
  buildPagesLayout,
  dropCommand,
  dropTargetId,
  parseDropTargetId,
  resolveDrop,
  toggleCollapsed,
  UNGROUP_BAR_ID,
  type DropTarget,
} from './page-groups'

function page(id: string, updatedAt: number): LoadedPage {
  return { config: { id, slug: id, name: id, updatedAt } } as unknown as LoadedPage
}

function group(id: string, pageIds: string[], createdAt = 0): PageGroup {
  return { id, name: id, pageIds, createdAt }
}

const ids = (pages: LoadedPage[]) => pages.map(p => p.config.id)

describe('buildPagesLayout', () => {
  const pages = [page('a', 1), page('b', 5), page('c', 3), page('d', 4), page('e', 2)]

  it('puts groups first and sorts pages newest first everywhere', () => {
    const layout = buildPagesLayout(pages, [group('g1', ['a', 'b', 'c'])])
    expect(layout.groups.map(g => [g.group.id, ids(g.pages)])).toEqual([['g1', ['b', 'c', 'a']]])
    expect(ids(layout.ungrouped)).toEqual(['d', 'e'])
  })

  it('keeps the given page order when asked to (the sidebar)', () => {
    const layout = buildPagesLayout(pages, [group('g1', ['c', 'a', 'b'])], 'given')
    expect(ids(layout.groups[0]!.pages)).toEqual(['a', 'b', 'c'])
    expect(ids(layout.ungrouped)).toEqual(['d', 'e'])
  })

  it('orders groups by creation, whatever the stored order', () => {
    const layout = buildPagesLayout(pages, [group('late', ['a'], 20), group('early', ['b'], 10)])
    expect(layout.groups.map(g => g.group.id)).toEqual(['early', 'late'])
  })

  it('hides a group while none of its pages is visible, without ungrouping them', () => {
    const groups = [group('g1', ['a', 'b']), group('g2', ['c'])]
    const visible = pages.filter(p => ['a', 'c', 'd'].includes(p.config.id))
    const layout = buildPagesLayout(visible, groups)
    expect(layout.groups.map(g => [g.group.id, ids(g.pages)])).toEqual([['g1', ['a']], ['g2', ['c']]])
    expect(ids(layout.ungrouped)).toEqual(['d'])

    const onlyD = buildPagesLayout([page('d', 4)], groups)
    expect(onlyD.groups).toEqual([])
    expect(ids(onlyD.ungrouped)).toEqual(['d'])
  })

  it('ignores ids of pages that no longer exist', () => {
    const layout = buildPagesLayout(pages, [group('g1', ['gone', 'a']), group('g2', ['gone2'])])
    expect(layout.groups.map(g => [g.group.id, ids(g.pages)])).toEqual([['g1', ['a']]])
  })

  it('shows a page listed twice only in the first group', () => {
    const layout = buildPagesLayout(pages, [group('g1', ['a'], 1), group('g2', ['a', 'b'], 2)])
    expect(layout.groups.map(g => [g.group.id, ids(g.pages)])).toEqual([['g1', ['a']], ['g2', ['b']]])
  })

  it('renders every page as ungrouped without groups', () => {
    expect(ids(buildPagesLayout(pages, []).ungrouped)).toEqual(['b', 'd', 'c', 'e', 'a'])
  })
})

describe('resolveDrop', () => {
  // a, b in g1 · c in g2 · d, e ungrouped
  const groups = [group('g1', ['a', 'b']), group('g2', ['c'])]
  const onPage = (pageId: string): DropTarget => ({ kind: 'page', pageId })
  const onGroup = (groupId: string): DropTarget => ({ kind: 'group', groupId })
  const ungrouped: DropTarget = { kind: 'ungrouped' }

  const cases: Array<[label: string, source: string, target: DropTarget | null, expected: unknown]> = [
    ['outside every target', 'a', null, { kind: 'none' }],
    // one level only: a grouped page is never a target itself
    ['grouped page on a sibling', 'a', onPage('b'), { kind: 'none' }],
    ['grouped page on its own group', 'a', onGroup('g1'), { kind: 'none' }],
    ['grouped page on itself', 'a', onPage('a'), { kind: 'none' }],
    ['grouped page on another group', 'a', onGroup('g2'), { kind: 'move', pageId: 'a', groupId: 'g2' }],
    ['grouped page on a page of another group', 'a', onPage('c'), { kind: 'move', pageId: 'a', groupId: 'g2' }],
    ['grouped page on the ungrouped area', 'a', ungrouped, { kind: 'ungroup', pageId: 'a' }],
    ['grouped page on an ungrouped page', 'a', onPage('d'), { kind: 'create', sourceId: 'a', targetId: 'd' }],
    ['ungrouped page on an ungrouped page', 'd', onPage('e'), { kind: 'create', sourceId: 'd', targetId: 'e' }],
    ['ungrouped page on itself', 'd', onPage('d'), { kind: 'none' }],
    ['ungrouped page on a group', 'd', onGroup('g1'), { kind: 'move', pageId: 'd', groupId: 'g1' }],
    ['ungrouped page on a grouped page', 'd', onPage('a'), { kind: 'move', pageId: 'd', groupId: 'g1' }],
    ['ungrouped page on the ungrouped area', 'd', ungrouped, { kind: 'none' }],
    ['page on a group that is gone', 'd', onGroup('gone'), { kind: 'none' }],
  ]

  for (const [label, source, target, expected] of cases) {
    it(label, () => {
      expect(resolveDrop(source, target, groups)).toEqual(expected as never)
    })
  }
})

describe('dropCommand', () => {
  it('maps a move and an ungroup to move commands', () => {
    expect(dropCommand({ kind: 'move', pageId: 'a', groupId: 'g' })).toEqual({ type: 'move', pageIds: ['a'], groupId: 'g' })
    expect(dropCommand({ kind: 'ungroup', pageId: 'a' })).toEqual({ type: 'move', pageIds: ['a'], groupId: null })
  })

  it('sends nothing for none and create (create asks for a name first)', () => {
    expect(dropCommand({ kind: 'none' })).toBeNull()
    expect(dropCommand({ kind: 'create', sourceId: 'a', targetId: 'b' })).toBeNull()
  })
})

describe('droppable ids', () => {
  it('round-trips every target', () => {
    const targets: DropTarget[] = [
      { kind: 'ungrouped' },
      { kind: 'page', pageId: 'page_1a2b' },
      { kind: 'group', groupId: 'pgrp_1a2b:odd' },
    ]
    for (const target of targets) expect(parseDropTargetId(dropTargetId(target))).toEqual(target)
  })

  it('reads the ungroup bar as the ungrouped target', () => {
    expect(parseDropTargetId(UNGROUP_BAR_ID)).toEqual({ kind: 'ungrouped' })
  })

  it('rejects ids that are not drop targets', () => {
    for (const id of [undefined, null, 7, '', 'page:', 'group', 'tile:x']) {
      expect(parseDropTargetId(id as never)).toBeNull()
    }
  })
})

describe('toggleCollapsed', () => {
  it('adds, then removes', () => {
    const once = toggleCollapsed(new Set(), 'g1')
    expect([...once]).toEqual(['g1'])
    expect([...toggleCollapsed(once, 'g1')]).toEqual([])
  })
})
