/**
 * Page groups storage: {workspaceRootPath}/pages/groups.json.
 *
 * One file for the whole workspace, written atomically. Every write goes
 * through `applyPageGroupCommand` / `prunePageGroups` (./groups.ts), so the
 * file on disk always satisfies the invariants listed there.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import type { PageGroup, PageGroupCommand, PageGroupsFile } from '@craft-agent/core';
import { atomicWriteFileSync, readJsonFileSync } from '../utils/files.ts';
import { debug } from '../utils/debug.ts';
import { applyPageGroupCommand, emptyPageGroupsFile, prunePageGroups, PAGE_GROUP_ID_PREFIX } from './groups.ts';
import { ensurePagesDir, getWorkspacePagesPath, loadWorkspacePages } from './storage.ts';
import { PageGroupSchema } from './validation.ts';

/** Filename of the groups file, directly under pages/ (never a valid page slug: it has a dot) */
export const PAGE_GROUPS_FILENAME = 'groups.json';

export function getPageGroupsPath(workspaceRootPath: string): string {
  return join(getWorkspacePagesPath(workspaceRootPath), PAGE_GROUPS_FILENAME);
}

/**
 * Read groups.json. Lenient like the other page reads: a missing or unreadable
 * file is "no groups", and a malformed group entry is skipped on its own
 * instead of discarding the rest.
 */
export function loadPageGroups(workspaceRootPath: string): PageGroupsFile {
  const path = getPageGroupsPath(workspaceRootPath);
  if (!existsSync(path)) return emptyPageGroupsFile();
  try {
    const raw = readJsonFileSync<{ groups?: unknown }>(path);
    const entries = raw && Array.isArray(raw.groups) ? raw.groups : [];
    const groups: PageGroup[] = [];
    for (const entry of entries) {
      const parsed = PageGroupSchema.safeParse(entry);
      if (parsed.success) groups.push(parsed.data);
    }
    return { schemaVersion: 1, groups };
  } catch (error) {
    debug('[loadPageGroups] Failed to read page groups:', error);
    return emptyPageGroupsFile();
  }
}

function existingPageIds(workspaceRootPath: string): string[] {
  return loadWorkspacePages(workspaceRootPath).map((page) => page.config.id);
}

/** Write the file when it differs from what was read. Returns whether it wrote. */
function writeIfChanged(workspaceRootPath: string, before: PageGroupsFile, after: PageGroupsFile): boolean {
  if (JSON.stringify(before) === JSON.stringify(after)) return false;
  ensurePagesDir(workspaceRootPath);
  atomicWriteFileSync(getPageGroupsPath(workspaceRootPath), JSON.stringify(after, null, 2));
  return true;
}

/**
 * Apply one command to the workspace's groups: read, apply, write. Synchronous
 * from read to write, so two commands in one process can never interleave.
 *
 * @throws PageGroupCommandError when the command cannot be applied
 */
export function runPageGroupCommand(workspaceRootPath: string, command: PageGroupCommand): PageGroupsFile {
  const before = loadPageGroups(workspaceRootPath);
  const after = applyPageGroupCommand(before, command, {
    existingPageIds: existingPageIds(workspaceRootPath),
    newGroup: { id: `${PAGE_GROUP_ID_PREFIX}${randomUUID().slice(0, 8)}`, createdAt: Date.now() },
  });
  writeIfChanged(workspaceRootPath, before, after);
  return after;
}

/**
 * Drop ids of pages that no longer exist (and groups left empty). Called after
 * a page is deleted. Returns whether the file changed.
 */
export function pruneWorkspacePageGroups(workspaceRootPath: string): boolean {
  const before = loadPageGroups(workspaceRootPath);
  if (before.groups.length === 0) return false;
  const after: PageGroupsFile = {
    schemaVersion: 1,
    groups: prunePageGroups(before.groups, existingPageIds(workspaceRootPath)),
  };
  return writeIfChanged(workspaceRootPath, before, after);
}
