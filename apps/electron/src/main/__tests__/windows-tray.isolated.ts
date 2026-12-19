import { afterEach, describe, expect, it, mock } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
const app = Object.assign(new EventEmitter(), { getName: () => 'Craft Agents', quit: mock(() => {}) })
let stored = false
let brokenIcon = false
let failSave = false
let tray: FakeTray

class FakeTray extends EventEmitter {
  private destroyed = false
  menu: Electron.MenuItemConstructorOptions[] = []
  constructor() { super(); tray = this }
  setToolTip() {}
  popUpContextMenu(menu: Electron.MenuItemConstructorOptions[]) { this.menu = menu }
  destroy() { this.destroyed = true }
  isDestroyed() { return this.destroyed }
}

mock.module('electron', () => ({
  app,
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, fn) },
  Menu: { buildFromTemplate: (items: unknown) => items },
  nativeImage: { createFromPath: () => ({ isEmpty: () => brokenIcon, resize: () => ({}) }) },
  Tray: FakeTray,
}))
mock.module('@craft-agent/shared/config', () => ({
  loadPreferences: () => ({ closeToTray: stored }),
  updatePreferences: ({ closeToTray }: { closeToTray: boolean }) => {
    if (failSave) throw new Error('read only')
    stored = closeToTray
  },
}))
mock.module('@craft-agent/shared/i18n', () => ({ i18n: { t: (key: string) => key } }))
mock.module('../logger', () => ({ mainLog: { warn: () => {} } }))

const { registerWindowsTray, hideLastWindowToTray } = await import('../windows-tray')
const { focusAppWindow } = await import('../window-visibility')

function setup() {
  const calls: string[] = []
  const contents = { mainFrame: {}, isCrashed: () => false }
  const events = new EventEmitter()
  const window = Object.assign(events, {
    webContents: contents,
    hide: () => calls.push('hide'),
    show: () => { calls.push('show'); events.emit('show') },
    isDestroyed: () => false,
    isMinimized: () => false,
    focus: () => calls.push('focus'),
  }) as unknown as BrowserWindow
  registerWindowsTray(() => [window])
  const event = { sender: contents, senderFrame: contents.mainFrame }
  const set = (enabled: unknown) => handlers.get('tray:setCloseToTray')!(event, enabled)
  return { calls, window, set }
}

afterEach(() => {
  app.emit('will-quit')
  handlers.clear()
  stored = brokenIcon = failSave = false
})

describe('Windows close to tray', () => {
  it('is opt-in and leaves multi-window closes, quits and crashed renderers alone', () => {
    const { window, set, calls } = setup()
    expect(hideLastWindowToTray(window, 1, false)).toBe(false)
    expect(set(true)).toBe(true)
    expect(stored).toBe(true)
    expect(hideLastWindowToTray(window, 2, false)).toBe(false)
    expect(hideLastWindowToTray(window, 1, true)).toBe(false)
    window.webContents.isCrashed = () => true
    expect(hideLastWindowToTray(window, 1, false)).toBe(false)
    expect(calls).toEqual([])
  })

  it('restores before focus from both the tray and external navigation', () => {
    stored = true
    const { window, calls } = setup()
    expect(hideLastWindowToTray(window, 1, false)).toBe(true)
    tray.emit('click')
    hideLastWindowToTray(window, 1, false)
    focusAppWindow(window)
    focusAppWindow(window)
    expect(calls).toEqual(['hide', 'show', 'focus', 'hide', 'show', 'focus', 'focus'])
    tray.emit('right-click')
    const quit = tray.menu.at(-1)?.click
    quit?.({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent)
    expect(app.quit).toHaveBeenCalledTimes(1)
  })

  it('reveals a hidden window before disabling the tray', () => {
    stored = true
    const { window, set, calls } = setup()
    hideLastWindowToTray(window, 1, false)
    set(false)
    expect(calls).toEqual(['hide', 'show'])
    expect(tray.isDestroyed()).toBe(true)
    expect(stored).toBe(false)
  })

  it('leaves a working exit path on initialization or preference write failure', () => {
    stored = brokenIcon = true
    const { window, set } = setup()
    expect(hideLastWindowToTray(window, 1, false)).toBe(false)
    brokenIcon = false
    failSave = true
    expect(() => set(true)).toThrow('read only')
    expect(tray.isDestroyed()).toBe(true)
    expect(hideLastWindowToTray(window, 1, false)).toBe(false)
  })
})
