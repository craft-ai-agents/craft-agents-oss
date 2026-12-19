import { app, ipcMain, Menu, nativeImage, Tray, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import { loadPreferences, updatePreferences } from '@craft-agent/shared/config'
import { i18n } from '@craft-agent/shared/i18n'
import { mainLog } from './logger'
import { focusAppWindow, hideInTray, isHiddenInTray } from './window-visibility'

let tray: Tray | undefined

/** Called only for a confirmed close, after the renderer's Ctrl+W handling. */
export function hideLastWindowToTray(window: BrowserWindow, windowCount: number, quitting: boolean): boolean {
  if (quitting || !tray || tray.isDestroyed() || windowCount !== 1 || window.webContents.isCrashed()) return false
  hideInTray(window)
  return true
}

function destroyTray(): void {
  tray?.destroy()
  tray = undefined
}

/** Windows GUI only. Like zoom, this is a local preference even in thin-client mode. */
export function registerWindowsTray(appWindows: () => BrowserWindow[]): void {
  function open() {
    const windows = appWindows()
    const window = windows.find(isHiddenInTray) ?? windows[0]
    if (window && !window.isDestroyed()) focusAppWindow(window)
  }

  function enable() {
    if (tray && !tray.isDestroyed()) return
    let icon = nativeImage.createFromPath(join(__dirname, 'resources/icon.png'))
    if (icon.isEmpty()) icon = nativeImage.createFromPath(join(__dirname, '../resources/icon.png'))
    if (icon.isEmpty()) throw new Error('Missing tray icon')

    tray = new Tray(icon.resize({ width: 32, height: 32 }))
    tray.setToolTip(app.getName())
    tray.on('click', open)
    tray.on('double-click', open)
    // Build on demand so a language change is reflected without a restart.
    tray.on('right-click', () => {
      tray?.popUpContextMenu(Menu.buildFromTemplate([
        { label: i18n.t('common.open'), click: open },
        { type: 'separator' },
        { label: i18n.t('menu.quitCraftAgents'), click: () => app.quit() },
      ]))
    })
  }

  if (loadPreferences().closeToTray === true) {
    try {
      enable()
    } catch (error) {
      destroyTray()
      mainLog.warn('Cannot initialize the Windows tray. Using normal window close behavior.', error)
    }
  }
  app.once('will-quit', destroyTray)
  ipcMain.handle('tray:getCloseToTray', () => !!tray && !tray.isDestroyed())
  ipcMain.handle('tray:setCloseToTray', (event, enabled: unknown) => {
    if (typeof enabled !== 'boolean' || event.senderFrame !== event.sender.mainFrame ||
        !appWindows().some(win => win.webContents === event.sender)) {
      throw new Error('Invalid tray preference request')
    }
    const wasEnabled = !!tray && !tray.isDestroyed()
    try {
      if (enabled) enable()
      updatePreferences({ closeToTray: enabled })
    } catch (error) {
      if (!wasEnabled) destroyTray()
      throw error
    }
    if (!enabled) {
      // Another workspace can disable the tray while the first one is hidden.
      appWindows().find(isHiddenInTray)?.show()
      destroyTray()
    }
    return enabled
  })
}
