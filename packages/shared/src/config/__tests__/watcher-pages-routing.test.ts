/**
 * Which changes under pages/ the ConfigWatcher reacts to.
 *
 * Drives the path router directly (no fs.watch), so the result does not depend
 * on which events a platform's watcher happens to deliver.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConfigWatcher } from '../watcher.ts';
import { createPage } from '../../pages/storage.ts';
import { runPageGroupCommand } from '../../pages/group-storage.ts';

/** Longer than the watcher's debounce window (100 ms) */
const SETTLE_MS = 180;

describe('ConfigWatcher pages routing', () => {
  let workspaceDir: string;
  let pagesChanges: number;
  let groupChanges: string[][];
  let route: (relativePath: string) => void;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'watcher-pages-'));
    pagesChanges = 0;
    groupChanges = [];
    const watcher = new ConfigWatcher(workspaceDir, {
      onPagesListChange: () => { pagesChanges += 1; },
      onPageGroupsChange: (groups) => { groupChanges.push(groups.map((group) => group.name)); },
    });
    const router = watcher as unknown as { handleWorkspaceFileChange(path: string, eventType: string): void };
    route = (relativePath) => router.handleWorkspaceFileChange(relativePath, 'change');
  });

  afterEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  }

  it('reloads pages for page.json and for a page folder', async () => {
    route('pages/weekly-sales/page.json');
    await settle();
    expect(pagesChanges).toBe(1);

    route('pages/weekly-sales');
    await settle();
    expect(pagesChanges).toBe(2);
    expect(groupChanges).toEqual([]);
  });

  it('ignores other files directly under pages/', async () => {
    route('pages/.DS_Store');
    route('pages/groups.json.4242.a1b2c3d4e5f6.tmp');
    route('pages/Notes.txt');
    await settle();
    expect(pagesChanges).toBe(0);
    expect(groupChanges).toEqual([]);
  });

  it('ignores data churn inside a page folder', async () => {
    route('pages/weekly-sales/data/snapshot.json');
    route('pages/weekly-sales/index.html');
    await settle();
    expect(pagesChanges).toBe(0);
  });

  it('hands on the groups when groups.json changes, without reloading pages', async () => {
    const a = createPage(workspaceDir, { name: 'A' });
    const b = createPage(workspaceDir, { name: 'B' });
    runPageGroupCommand(workspaceDir, { type: 'create', name: 'Revenue', pageIds: [a.id, b.id] });

    route('pages/groups.json');
    await settle();
    expect(groupChanges).toEqual([['Revenue']]);
    expect(pagesChanges).toBe(0);
  });
});
