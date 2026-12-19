import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { findMostRecentSessionFile, openCraftPiSession } from './session-resume.ts';

let scratchDir: string;
let sessionDir: string;

beforeEach(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'pi-session-resume-'));
  sessionDir = join(scratchDir, '.pi-sessions');
  mkdirSync(sessionDir);
});

afterEach(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

/** A session file written under `cwd`, last modified at `seconds` (epoch). */
function writeSession(cwd: string, seconds: number): string {
  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendMessage({ role: 'user', content: [{ type: 'text', text: `asked in ${cwd}` }], timestamp: Date.now() });
  manager.appendMessage({
    role: 'assistant', content: [{ type: 'text', text: 'answer' }], api: 'anthropic-messages', provider: 'anthropic', model: 'm',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop', timestamp: Date.now(),
  } as never);
  const file = manager.getSessionFile()!;
  utimesSync(file, seconds, seconds);
  return file;
}

describe('findMostRecentSessionFile', () => {
  it('takes the newest session file, skipping files that are not sessions', () => {
    writeSession('/projects/a', 1_000);
    const newest = writeSession('/projects/b', 2_000);
    const corrupt = join(sessionDir, 'corrupt.jsonl');
    writeFileSync(corrupt, 'not json\n');
    utimesSync(corrupt, 3_000, 3_000);
    const empty = join(sessionDir, 'empty.jsonl');
    writeFileSync(empty, '');
    utimesSync(empty, 4_000, 4_000);
    writeFileSync(join(sessionDir, 'notes.txt'), '{"type":"session"}\n');

    expect(findMostRecentSessionFile(sessionDir)).toBe(newest);
  });

  it('is null for a missing or empty folder', () => {
    expect(findMostRecentSessionFile(join(scratchDir, 'missing'))).toBeNull();
    expect(findMostRecentSessionFile(sessionDir)).toBeNull();
  });
});

describe('openCraftPiSession', () => {
  it("opens the folder's newest session under the current working folder, whatever folder wrote it", () => {
    const file = writeSession('/projects/a', 1_000);
    const manager = openCraftPiSession('/projects/b', sessionDir);
    expect(manager.getSessionFile()).toBe(file);
    expect(manager.getCwd()).toBe('/projects/b');
    expect(manager.buildSessionContext().messages).toHaveLength(2);
  });

  it('starts a new session in the folder when it has none', () => {
    const manager = openCraftPiSession('/projects/b', sessionDir);
    expect(manager.buildSessionContext().messages).toHaveLength(0);
    expect(manager.getSessionDir()).toBe(sessionDir);
  });
});
