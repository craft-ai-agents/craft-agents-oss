/**
 * Tests for deleteSession: hard delete by default, move to sessions-trash/
 * when CRAFT_SESSION_TRASH is enabled.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deleteSession, SESSION_TRASH_DIRNAME } from '../storage.ts';

const tempDirs: string[] = [];
const previous = process.env.CRAFT_SESSION_TRASH;

afterEach(() => {
  if (previous === undefined) delete process.env.CRAFT_SESSION_TRASH;
  else process.env.CRAFT_SESSION_TRASH = previous;
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeSession(id: string): string {
  const root = mkdtempSync(join(tmpdir(), 'ws-delete-trash-'));
  tempDirs.push(root);
  const dir = join(root, 'sessions', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.jsonl'), `${JSON.stringify({ id, createdAt: 1, lastUsedAt: 1, messageCount: 1 })}\n`, 'utf-8');
  return root;
}

describe('deleteSession()', () => {
  it('removes the session folder by default', () => {
    delete process.env.CRAFT_SESSION_TRASH;
    const root = makeSession('261207-plain-delete');
    expect(deleteSession(root, '261207-plain-delete')).toBe(true);
    expect(existsSync(join(root, 'sessions', '261207-plain-delete'))).toBe(false);
    expect(existsSync(join(root, SESSION_TRASH_DIRNAME))).toBe(false);
  });

  it('moves the session folder to sessions-trash when CRAFT_SESSION_TRASH=1', () => {
    process.env.CRAFT_SESSION_TRASH = '1';
    const root = makeSession('261207-trash-delete');
    expect(deleteSession(root, '261207-trash-delete')).toBe(true);
    expect(existsSync(join(root, 'sessions', '261207-trash-delete'))).toBe(false);
    const trashed = readdirSync(join(root, SESSION_TRASH_DIRNAME));
    expect(trashed.length).toBe(1);
    expect(trashed[0]!.startsWith('261207-trash-delete__')).toBe(true);
    const header = readFileSync(join(root, SESSION_TRASH_DIRNAME, trashed[0]!, 'session.jsonl'), 'utf-8');
    expect(header).toContain('261207-trash-delete');
  });
});
