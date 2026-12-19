import type { BrowserWindow } from 'electron'

// Only reveal windows that we hid. Other windows may still be loading.
const hiddenInTray = new WeakSet<BrowserWindow>()

export function isHiddenInTray(window: BrowserWindow): boolean {
  return hiddenInTray.has(window)
}

export function hideInTray(window: BrowserWindow): void {
  if (isHiddenInTray(window)) return
  hiddenInTray.add(window)
  window.once('show', () => hiddenInTray.delete(window))
  window.hide()
}

/** Shared by the tray, second launches, deep links and notification clicks. */
export function focusAppWindow(window: BrowserWindow): void {
  if (isHiddenInTray(window)) window.show()
  if (window.isMinimized()) window.restore()
  window.focus()
}
