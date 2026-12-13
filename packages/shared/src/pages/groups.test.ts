/**
 * Tests for page groups: the pure rules and pages/groups.json storage.
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { PageGroup, PageGroupCommand, PageGroupsFile } from '@craft-agent/core';
import {
  applyPageGroupCommand,
  prunePageGroups,
  PageGroupCommandError,
  PAGE_GROUP_NAME_MAX_LENGTH,
  PAGE_GROUPS_MAX,
} from './groups.ts';
import { getPageGroupsPath, loadPageGroups, pruneWorkspacePageGroups, runPageGroupCommand } from './group-storage.ts';
import { createPage, ensurePagesDir } from './storage.ts';
import { deletePageWithUnpublish } from './publisher.ts';

const PAGES = ['a', 'b', 'c', 'd', 'e'];

function file(...groups: Array<[id: string, pageIds: string[]]>): PageGroupsFile {
  return {
    schemaVersion: 1,
    groups: groups.map(([id, pageIds], index): PageGroup => ({ id, name: `Group ${id}`, pageIds, createdAt: index })),
  };
}

function apply(before: PageGroupsFile, command: PageGroupCommand, existingPageIds: string[] = PAGES): PageGroupsFile {
  return applyPageGroupCommand(before, command, { existingPageIds, newGroup: { id: 'new', createdAt: 99 } });
}

function membership(result: PageGroupsFile): Record<string, string[]> {
  return Object.fromEntries(result.groups.map((group) => [group.id, group.pageIds]));
}

function errorCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof PageGroupCommandError ? error.code : `unexpected: ${String(error)}`;
  }
  return undefined;
}

describe('applyPageGroupCommand', () => {
  it('creates a group from two ungrouped pages', () => {
    const result = apply(file(), { type: 'create', name: '  Revenue  ', pageIds: ['a', 'b'] });
    expect(result.groups).toEqual([{ id: 'new', name: 'Revenue', pageIds: ['a', 'b'], createdAt: 99 }]);
  });

  it('takes pages out of their old group when a new group claims them', () => {
    const result = apply(file(['g1', ['a', 'b', 'c']]), { type: 'create', name: 'New', pageIds: ['c', 'd'] });
    expect(membership(result)).toEqual({ g1: ['a', 'b'], new: ['c', 'd'] });
  });

  it('removes a group emptied by a create', () => {
    const result = apply(file(['g1', ['a']]), { type: 'create', name: 'New', pageIds: ['a', 'b'] });
    expect(membership(result)).toEqual({ new: ['a', 'b'] });
  });

  it('ignores unknown and repeated page ids on create', () => {
    const result = apply(file(), { type: 'create', name: 'New', pageIds: ['a', 'ghost', 'a', 'b'] });
    expect(membership(result)).toEqual({ new: ['a', 'b'] });
  });

  it('refuses a create without any existing page', () => {
    expect(errorCode(() => apply(file(), { type: 'create', name: 'New', pageIds: ['ghost'] }))).toBe('no-pages');
    expect(errorCode(() => apply(file(), { type: 'create', name: 'New', pageIds: [] }))).toBe('no-pages');
  });

  it('refuses empty and overlong names', () => {
    const tooLong = 'x'.repeat(PAGE_GROUP_NAME_MAX_LENGTH + 1);
    expect(errorCode(() => apply(file(), { type: 'create', name: '   ', pageIds: ['a'] }))).toBe('invalid-name');
    expect(errorCode(() => apply(file(), { type: 'create', name: tooLong, pageIds: ['a'] }))).toBe('invalid-name');
    expect(errorCode(() => apply(file(['g1', ['a']]), { type: 'rename', groupId: 'g1', name: '' }))).toBe('invalid-name');
    // A non-string name from an untyped caller is an invalid name, not a crash.
    expect(errorCode(() => apply(file(), { type: 'create', name: 42 as unknown as string, pageIds: ['a'] }))).toBe('invalid-name');
  });

  it('accepts a name of exactly the maximum length', () => {
    const name = 'x'.repeat(PAGE_GROUP_NAME_MAX_LENGTH);
    expect(apply(file(), { type: 'create', name, pageIds: ['a'] }).groups[0]!.name).toBe(name);
  });

  it('renames a group and nothing else', () => {
    const before = file(['g1', ['a']], ['g2', ['b']]);
    const result = apply(before, { type: 'rename', groupId: 'g2', name: ' Ops ' });
    expect(result.groups.map((group) => group.name)).toEqual(['Group g1', 'Ops']);
    expect(membership(result)).toEqual(membership(before));
  });

  it('refuses to rename a missing group', () => {
    expect(errorCode(() => apply(file(), { type: 'rename', groupId: 'gone', name: 'X' }))).toBe('group-not-found');
  });

  it('deletes a group, leaving its pages ungrouped', () => {
    const result = apply(file(['g1', ['a', 'b']], ['g2', ['c']]), { type: 'delete', groupId: 'g1' });
    expect(membership(result)).toEqual({ g2: ['c'] });
  });

  it('treats deleting a missing group as done', () => {
    const before = file(['g1', ['a']]);
    expect(apply(before, { type: 'delete', groupId: 'gone' })).toEqual(before);
  });

  it('moves a page between groups', () => {
    const result = apply(file(['g1', ['a', 'b']], ['g2', ['c']]), { type: 'move', pageIds: ['a'], groupId: 'g2' });
    expect(membership(result)).toEqual({ g1: ['b'], g2: ['c', 'a'] });
  });

  it('moves an ungrouped page into a group', () => {
    const result = apply(file(['g1', ['a']]), { type: 'move', pageIds: ['d'], groupId: 'g1' });
    expect(membership(result)).toEqual({ g1: ['a', 'd'] });
  });

  it('keeps the order when a page is moved into the group it is already in', () => {
    const before = file(['g1', ['a', 'b', 'c']]);
    expect(apply(before, { type: 'move', pageIds: ['a'], groupId: 'g1' })).toEqual(before);
  });

  it('moves a page out of every group', () => {
    const result = apply(file(['g1', ['a', 'b']]), { type: 'move', pageIds: ['a'], groupId: null });
    expect(membership(result)).toEqual({ g1: ['b'] });
  });

  it('removes a group when its last page leaves', () => {
    const out = apply(file(['g1', ['a']], ['g2', ['b']]), { type: 'move', pageIds: ['a'], groupId: null });
    expect(membership(out)).toEqual({ g2: ['b'] });
    const across = apply(file(['g1', ['a']], ['g2', ['b']]), { type: 'move', pageIds: ['a'], groupId: 'g2' });
    expect(membership(across)).toEqual({ g2: ['b', 'a'] });
  });

  it('refuses to move into a missing group', () => {
    expect(errorCode(() => apply(file(), { type: 'move', pageIds: ['a'], groupId: 'gone' }))).toBe('group-not-found');
  });

  it('never leaves a page in two groups', () => {
    const commands: PageGroupCommand[] = [
      { type: 'create', name: 'One', pageIds: ['a', 'b'] },
      { type: 'move', pageIds: ['c', 'a'], groupId: 'new' },
      { type: 'create', name: 'Two', pageIds: ['b', 'd'] },
      { type: 'move', pageIds: ['e'], groupId: 'new' },
    ];
    let current = file(['g1', ['c', 'd', 'e']]);
    for (const command of commands) {
      current = applyPageGroupCommand(current, command, {
        existingPageIds: PAGES,
        newGroup: { id: current.groups.some((group) => group.id === 'new') ? 'new2' : 'new', createdAt: 1 },
      });
      const all = current.groups.flatMap((group) => group.pageIds);
      expect(new Set(all).size).toBe(all.length);
      expect(current.groups.every((group) => group.pageIds.length > 0)).toBe(true);
    }
  });

  it('drops ids of deleted pages on any command', () => {
    const before = file(['g1', ['a', 'gone']], ['g2', ['gone2']], ['g3', ['b']]);
    const result = apply(before, { type: 'rename', groupId: 'g3', name: 'Kept' });
    expect(membership(result)).toEqual({ g1: ['a'], g3: ['b'] });
  });

  it('does not mutate its input', () => {
    const before = file(['g1', ['a', 'b']]);
    const copy = structuredClone(before);
    apply(before, { type: 'move', pageIds: ['a'], groupId: null });
    apply(before, { type: 'create', name: 'New', pageIds: ['b'] });
    expect(before).toEqual(copy);
  });

  it('caps the number of groups', () => {
    const ids = Array.from({ length: PAGE_GROUPS_MAX + 1 }, (_, index) => `p${index}`);
    const full = file(...ids.slice(0, PAGE_GROUPS_MAX).map((id): [string, string[]] => [`g-${id}`, [id]]));
    expect(errorCode(() => apply(full, { type: 'create', name: 'Extra', pageIds: [ids[PAGE_GROUPS_MAX]!] }, ids))).toBe(
      'too-many-groups',
    );
  });
});

describe('prunePageGroups', () => {
  it('keeps the first group that lists a page', () => {
    const { groups } = file(['g1', ['a', 'b']], ['g2', ['b', 'c']]);
    expect(prunePageGroups(groups, PAGES).map((group) => group.pageIds)).toEqual([['a', 'b'], ['c']]);
  });
});

describe('page group storage', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'page-groups-'));
  });

  afterEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  function makePages(...names: string[]) {
    return names.map((name) => createPage(workspaceDir, { name }));
  }

  it('reads a missing file as no groups', () => {
    expect(loadPageGroups(workspaceDir)).toEqual({ schemaVersion: 1, groups: [] });
  });

  it('creates, moves and persists', () => {
    const [a, b, c] = makePages('A', 'B', 'C');
    const created = runPageGroupCommand(workspaceDir, { type: 'create', name: 'Revenue', pageIds: [a!.id, b!.id] });
    const group = created.groups[0]!;
    expect(group.id).toMatch(/^pgrp_[a-f0-9]{8}$/);
    expect(group.pageIds).toEqual([a!.id, b!.id]);

    runPageGroupCommand(workspaceDir, { type: 'move', pageIds: [c!.id], groupId: group.id });
    expect(loadPageGroups(workspaceDir).groups[0]!.pageIds).toEqual([a!.id, b!.id, c!.id]);
  });

  it('does not touch page.json when a page is filed', () => {
    const [a, b] = makePages('A', 'B');
    const configPath = join(workspaceDir, 'pages', a!.slug, 'page.json');
    const before = readFileSync(configPath, 'utf-8');
    runPageGroupCommand(workspaceDir, { type: 'create', name: 'Revenue', pageIds: [a!.id, b!.id] });
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });

  it('does not write when a command changes nothing', () => {
    const [a] = makePages('A');
    runPageGroupCommand(workspaceDir, { type: 'delete', groupId: 'gone' });
    expect(existsSync(getPageGroupsPath(workspaceDir))).toBe(false);
    expect(a).toBeDefined();
  });

  it('leaves the file as it was when a command is refused', () => {
    const [a] = makePages('A');
    runPageGroupCommand(workspaceDir, { type: 'create', name: 'One', pageIds: [a!.id] });
    const before = readFileSync(getPageGroupsPath(workspaceDir), 'utf-8');
    expect(() => runPageGroupCommand(workspaceDir, { type: 'move', pageIds: [a!.id], groupId: 'gone' })).toThrow(
      PageGroupCommandError,
    );
    expect(readFileSync(getPageGroupsPath(workspaceDir), 'utf-8')).toBe(before);
  });

  it('skips a malformed group and keeps the rest', () => {
    const [a] = makePages('A');
    ensurePagesDir(workspaceDir);
    writeFileSync(
      getPageGroupsPath(workspaceDir),
      JSON.stringify({
        schemaVersion: 1,
        groups: [{ id: 'pgrp_ok', name: 'Ok', pageIds: [a!.id], createdAt: 1 }, { id: 'pgrp_bad', pageIds: 'nope' }, 7],
      }),
    );
    expect(loadPageGroups(workspaceDir).groups.map((group) => group.id)).toEqual(['pgrp_ok']);
  });

  it('reads an unparseable file as no groups', () => {
    ensurePagesDir(workspaceDir);
    writeFileSync(getPageGroupsPath(workspaceDir), '{ not json');
    expect(loadPageGroups(workspaceDir).groups).toEqual([]);
  });

  it('is not listed as a page', async () => {
    const [a, b] = makePages('A', 'B');
    runPageGroupCommand(workspaceDir, { type: 'create', name: 'One', pageIds: [a!.id, b!.id] });
    const { loadWorkspacePages } = await import('./storage.ts');
    expect(loadWorkspacePages(workspaceDir).map((page) => page.config.slug).sort()).toEqual([a!.slug, b!.slug].sort());
  });

  it('takes a deleted page out of its group, and removes the group with its last page', async () => {
    const [a, b] = makePages('A', 'B');
    runPageGroupCommand(workspaceDir, { type: 'create', name: 'One', pageIds: [a!.id, b!.id] });

    await deletePageWithUnpublish(workspaceDir, 'ws', a!.slug);
    expect(loadPageGroups(workspaceDir).groups[0]!.pageIds).toEqual([b!.id]);

    await deletePageWithUnpublish(workspaceDir, 'ws', b!.slug);
    expect(loadPageGroups(workspaceDir).groups).toEqual([]);
  });

  it('prune reports whether it changed the file', () => {
    const [a] = makePages('A');
    expect(pruneWorkspacePageGroups(workspaceDir)).toBe(false);
    runPageGroupCommand(workspaceDir, { type: 'create', name: 'One', pageIds: [a!.id] });
    expect(pruneWorkspacePageGroups(workspaceDir)).toBe(false);
  });
});
