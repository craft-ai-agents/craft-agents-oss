import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';

/** A session header is one short line; more than this before the first newline is not one. */
const HEADER_SCAN_BYTES = 64 * 1024;

/**
 * The Pi session manager for a Craft session's own folder (`<sessionPath>/.pi-sessions`):
 * its newest session file, whatever working folder wrote it, else a new session.
 *
 * Pi's `continueRecent(cwd, sessionDir)` keeps a custom session dir to the files whose header
 * names `cwd`, so a chat whose working folder changed came back as a new, empty session at the
 * next subprocess start: the model lost the conversation the transcript still showed. The
 * folder only ever holds this Craft session's files, so the cwd says nothing about which one
 * to take.
 */
export function openCraftPiSession(cwd: string, sessionDir: string): SessionManager {
  const file = findMostRecentSessionFile(sessionDir);
  return file ? SessionManager.open(file, sessionDir, cwd) : SessionManager.create(cwd, sessionDir);
}

/**
 * The newest `.jsonl` file in the folder that starts with a Pi session header, or null.
 * Like Pi's own discovery, an empty or unreadable file is not a session: opening one that
 * doesn't parse throws.
 */
export function findMostRecentSessionFile(sessionDir: string): string | null {
  if (!existsSync(sessionDir)) return null;
  const files = readdirSync(sessionDir)
    .filter(entry => entry.endsWith('.jsonl'))
    .map(entry => join(sessionDir, entry))
    .map(path => ({ path, mtime: statSync(path).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return files.find(file => startsWithSessionHeader(file.path))?.path ?? null;
}

function startsWithSessionHeader(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(HEADER_SCAN_BYTES);
    const text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, 0));
    const newline = text.indexOf('\n');
    const header = JSON.parse(newline === -1 ? text : text.slice(0, newline)) as { type?: unknown } | null;
    return header?.type === 'session';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
