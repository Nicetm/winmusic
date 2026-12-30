import { app, type BrowserWindow } from 'electron'
import { autoUpdater } from 'electron-updater'
import { tr } from './i18n'

type Notify = (message: string) => void

let notify: Notify = () => undefined
let getWindow: () => BrowserWindow | null = () => null
// true cuando el usuario pidio buscar a mano (se le informa aunque no haya nada).
let manualCheck = false

/**
 * Actualizaciones desde las releases de GitHub (config "publish" de
 * electron-builder). Descarga en segundo plano y pregunta antes de instalar.
 * Solo funciona en la app instalada: en desarrollo no hay app-update.yml.
 */
export function initUpdater(options: { notify: Notify; getWindow: () => BrowserWindow | null }): void {
  notify = options.notify
  getWindow = options.getWindow
  if (!app.isPackaged) return

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true

  autoUpdater.on('update-available', (info) => {
    notify(tr('upd.downloading', { v: info.version }))
  })

  autoUpdater.on('update-not-available', () => {
    if (manualCheck) notify(tr('upd.latest'))
    manualCheck = false
  })

  autoUpdater.on('error', (err) => {
    console.error('[updater]', err)
    if (manualCheck) notify(tr('upd.failed'))
    manualCheck = false
  })

  // El aviso lo muestra la interfaz con los colores de la app; si la elige
  // "Mas tarde", autoInstallOnAppQuit la instala al cerrar.
  autoUpdater.on('update-downloaded', (info) => {
    manualCheck = false
    getWindow()?.webContents.send('app:updateReady', info.version)
  })

  void autoUpdater.checkForUpdates().catch(() => undefined)
}

/** Reinicia e instala la version ya descargada (boton "Reiniciar ahora"). */
export function installUpdateNow(): void {
  if (app.isPackaged) autoUpdater.quitAndInstall()
}

/** Busqueda manual (menu de la bandeja). */
export function checkForUpdatesManually(): void {
  if (!app.isPackaged) {
    notify(tr('upd.devOnly'))
    return
  }
  manualCheck = true
  notify(tr('upd.checking'))
  void autoUpdater.checkForUpdates().catch(() => undefined)
}
