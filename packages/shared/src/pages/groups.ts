/**
 * Page groups: the rules, as pure functions.
 *
 * Browser-safe (no Node imports): the server applies a command to
 * pages/groups.json with `applyPageGroupCommand`, and the renderer applies the
 * same command to its copy for an immediate result. Storage lives in
 * ./group-storage.ts.
 *
 * Invariants of every returned file:
 * - a page id is in at most one group (the first group listing it keeps it);
 * - ids of pages that no longer exist are dropped;
 * - a group without pages does not exist;
 * - names are trimmed, 1–60 characters.
 */

import type { PageGroup, PageGroupCommand, PageGroupsFile } from '@craft-agent/core';

export const PAGE_GROUP_ID_PREFIX = 'pgrp_';
export const PAGE_GROUP_NAME_MAX_LENGTH = 60;
/** Upper bound on groups per workspace (a guard against runaway writers, not a UI limit) */
export const PAGE_GROUPS_MAX = 200;

export type PageGroupCommandErrorCode = 'invalid-name' | 'group-not-found' | 'no-pages' | 'too-many-groups';

/** A command that cannot be applied. `code` is stable; the message is for logs. */
export class PageGroupCommandError extends Error {
  readonly code: PageGroupCommandErrorCode;

  constructor(code: PageGroupCommandErrorCode, message: string) {
    super(message);
    this.name = 'PageGroupCommandError';
    this.code = code;
  }
}

export function emptyPageGroupsFile(): PageGroupsFile {
  return { schemaVersion: 1, groups: [] };
}

/**
 * Trim a group name and check its length.
 * @throws PageGroupCommandError('invalid-name')
 */
export function normalizePageGroupName(name: unknown): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed.length === 0 || trimmed.length > PAGE_GROUP_NAME_MAX_LENGTH) {
    throw new PageGroupCommandError(
      'invalid-name',
      `A group name needs 1 to ${PAGE_GROUP_NAME_MAX_LENGTH} characters`,
    );
  }
  return trimmed;
}

/**
 * Enforce the invariants on a list of groups: drop unknown and duplicate page
 * ids, then drop groups left empty. Group order and page order are kept.
 */
export function prunePageGroups(groups: readonly PageGroup[], existingPageIds: Iterable<string>): PageGroup[] {
  const existing = new Set(existingPageIds);
  const taken = new Set<string>();
  const result: PageGroup[] = [];
  for (const group of groups) {
    const pageIds: string[] = [];
    for (const pageId of group.pageIds) {
      if (!existing.has(pageId) || taken.has(pageId)) continue;
      taken.add(pageId);
      pageIds.push(pageId);
    }
    if (pageIds.length > 0) result.push({ ...group, pageIds });
  }
  return result;
}

export interface ApplyPageGroupContext {
  /** Ids of the pages that exist right now; every other id is dropped from every group */
  existingPageIds: Iterable<string>;
  /** Identity of the group a `create` command makes (injected so this stays pure) */
  newGroup: { id: string; createdAt: number };
}

/**
 * Apply one command and return the resulting file. Never mutates `file`.
 *
 * `delete` of a group that is already gone is a no-op (two clients ungrouping
 * the same group); `rename` and `move` into a missing group are errors, since
 * the caller is acting on something that no longer exists.
 *
 * @throws PageGroupCommandError
 */
export function applyPageGroupCommand(
  file: PageGroupsFile,
  command: PageGroupCommand,
  context: ApplyPageGroupContext,
): PageGroupsFile {
  const existing = new Set(context.existingPageIds);
  const livePageIds = (ids: readonly string[]): string[] => [...new Set(ids)].filter((id) => existing.has(id));
  const without = (groups: readonly PageGroup[], ids: readonly string[]): PageGroup[] => {
    const leaving = new Set(ids);
    return groups.map((group) => ({ ...group, pageIds: group.pageIds.filter((id) => !leaving.has(id)) }));
  };

  let groups: PageGroup[];
  switch (command.type) {
    case 'create': {
      const name = normalizePageGroupName(command.name);
      const pageIds = livePageIds(command.pageIds);
      if (pageIds.length === 0) {
        throw new PageGroupCommandError('no-pages', 'A group needs at least one existing page');
      }
      groups = [...without(file.groups, pageIds), { id: context.newGroup.id, name, pageIds, createdAt: context.newGroup.createdAt }];
      break;
    }
    case 'rename': {
      const name = normalizePageGroupName(command.name);
      if (!file.groups.some((group) => group.id === command.groupId)) {
        throw new PageGroupCommandError('group-not-found', `Group not found: ${command.groupId}`);
      }
      groups = file.groups.map((group) => (group.id === command.groupId ? { ...group, name } : group));
      break;
    }
    case 'delete': {
      groups = file.groups.filter((group) => group.id !== command.groupId);
      break;
    }
    case 'move': {
      const pageIds = livePageIds(command.pageIds);
      const targetId = command.groupId;
      if (targetId === null) {
        groups = without(file.groups, pageIds);
        break;
      }
      const target = file.groups.find((group) => group.id === targetId);
      if (!target) {
        throw new PageGroupCommandError('group-not-found', `Group not found: ${targetId}`);
      }
      // Pages already in the target keep their place; the others are appended.
      const arriving = pageIds.filter((id) => !target.pageIds.includes(id));
      groups = without(file.groups, arriving).map((group) =>
        group.id === targetId ? { ...group, pageIds: [...group.pageIds, ...arriving] } : group,
      );
      break;
    }
  }

  const pruned = prunePageGroups(groups, existing);
  if (pruned.length > PAGE_GROUPS_MAX) {
    throw new PageGroupCommandError('too-many-groups', `A workspace can hold at most ${PAGE_GROUPS_MAX} page groups`);
  }
  return { schemaVersion: 1, groups: pruned };
}
