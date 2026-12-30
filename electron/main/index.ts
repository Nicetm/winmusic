import {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  protocol,
  globalShortcut,
  Tray,
  Menu,
  shell,
  screen,
} from 'electron'
import path from 'node:path'
import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import {
  probeMedia,
  transcodeToStream,
  extractAudioFromUrl,
  extractVideoFromUrl,
  readTags,
  extractCover,
  type ProbeResult,
} from './ffmpeg'
import { searchYoutube, resolveStreamUrl, prepareYtdlp } from './youtube'
import { fetchLyrics, type LyricsQuery } from './lyrics'
import { exportM3u, importM3u, type M3uTrack } from './m3u'
import { computeSnap, areAdjacent, DOCK_GAP, type Rect } from './windows'
import { initUpdater, checkForUpdatesManually, installUpdateNow } from './updater'
import { setMainLang, tr, type Lang } from './i18n'
import { findSiblingSubtitles, readSubtitles, SUBTITLE_EXT } from './subtitles'
import type { MediaCommand } from '../preload'
import {
  loadState,
  saveState,
  flushState,
  type PersistedState,
  type WindowBounds,
} from './store'

// En desarrollo se usa una carpeta de datos propia: si compartiera la de la
// app instalada, cada una sobreescribiria las listas de la otra. Tiene que ir
// antes de loadState(), que lee de userData.
if (!app.isPackaged) {
  app.setPath('userData', path.join(app.getPath('appData'), 'winmusic-dev'))
}

// Una sola instancia: dos procesos guardando el mismo archivo se pisan entre
// si. La segunda instancia sale sin escribir nada (app.exit no dispara
// before-quit) y la primera pasa al frente. Solo en la app instalada: en
// desarrollo el plugin reinicia electron al recompilar y la instancia nueva
// encontraba el bloqueo de la anterior y se cerraba.
if (app.isPackaged && !app.requestSingleInstanceLock()) app.exit(0)

const state: PersistedState = loadState()
setMainLang(state.language)

function persistWindowBounds(): void {
  // Durante el cierre no tocamos el estado: ya lo congelamos en before-quit.
  if (quitting) return
  // Minimizadas, las ventanas pueden reportar posiciones fuera de pantalla.
  if ([win, eqWin, searchWin].some((w) => w && !w.isDestroyed() && w.isMinimized())) return
  if (win && !win.isDestroyed()) {
    // En modo mini o DJ se guarda el tamano normal, no el del modo.
    state.windows.main = miniRestore ?? djRestore ?? win.getBounds()
  }
  const eqAlive = eqWin && !eqWin.isDestroyed()
  state.windows.eq = {
    ...(eqAlive ? eqWin!.getBounds() : (state.windows.eq ?? { x: 0, y: 0, width: EQ_WIDTH, height: EQ_HEIGHT })),
    open: openState.eq,
  }
  const searchAlive = searchWin && !searchWin.isDestroyed()
  state.windows.search = {
    ...(searchAlive ? searchWin!.getBounds() : (state.windows.search ?? { x: 0, y: 0, width: SEARCH_WIDTH, height: SEARCH_HEIGHT })),
    open: openState.search,
  }
  saveState(state)
}

const isDev = !!process.env.VITE_DEV_SERVER_URL

const MEDIA_SCHEME = 'wmedia'

const AUDIO_EXT = ['.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac']
const VIDEO_EXT = ['.mp4', '.webm', '.mkv', '.mov', '.avi']
const MEDIA_EXT = [...AUDIO_EXT, ...VIDEO_EXT]

let win: BrowserWindow | null = null
let eqWin: BrowserWindow | null = null
let searchWin: BrowserWindow | null = null

const EQ_WIDTH = 340
const EQ_HEIGHT = 200
const SEARCH_WIDTH = 380
const SEARCH_HEIGHT = 440

// Evita bucles de reposicionamiento cuando movemos ventanas por codigo.
let suppressMove = false
// Mientras la app se cierra, no actualizamos el estado de ventanas: lo
// congelamos tal como estaba para restaurarlo en el proximo arranque.
let quitting = false
// Bounds normales de la principal mientras esta en modo mini (null = normal).
let miniRestore: Rect | null = null
const MINI_HEIGHT = 118
// Bounds normales de la principal mientras esta en modo DJ (null = normal).
let djRestore: Rect | null = null
const DJ_MIN_WIDTH = 880
const DJ_MIN_HEIGHT = 640
let tray: Tray | null = null

/** Icono de la app: en dev en ./build, empaquetado en resources (extraResources). */
function appIconPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'icon.png')
    : path.join(app.getAppPath(), 'build', 'icon.png')
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: MEDIA_SCHEME,
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, bypassCSP: true },
  },
])

const MIME_TYPES: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
}

/** Decodifica una URL wmedia://host/<ruta> a una ruta absoluta del sistema. */
function mediaUrlToPath(url: string): string {
  // pathname excluye la query (?t=...) y empieza con '/'.
  return path.normalize(decodeURIComponent(new URL(url).pathname.slice(1)))
}

/** Segundos de inicio pedidos con ?t= (0 si no hay o no es valido). */
function startSecondsOf(url: string): number {
  const t = Number(new URL(url).searchParams.get('t') ?? 0)
  return Number.isFinite(t) && t > 0 ? t : 0
}

/** Interpreta un header Range (bytes=start-end) sobre un tamano total. */
function parseRange(
  rangeHeader: string | null,
  size: number,
): { start: number; end: number } | null {
  if (!rangeHeader) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
  if (!match) return null
  const [, rawStart, rawEnd] = match
  let start = rawStart === '' ? 0 : Number(rawStart)
  let end = rawEnd === '' ? size - 1 : Number(rawEnd)
  if (rawStart === '' && rawEnd !== '') {
    // bytes=-N -> ultimos N bytes
    start = Math.max(0, size - Number(rawEnd))
    end = size - 1
  }
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
    return null
  }
  return { start, end: Math.min(end, size - 1) }
}

const probeCache = new Map<string, Promise<ProbeResult>>()

function getProbe(filePath: string): Promise<ProbeResult> {
  let cached = probeCache.get(filePath)
  if (!cached) {
    cached = probeMedia(filePath)
    probeCache.set(filePath, cached)
  }
  return cached
}

/** Sirve el archivo tal cual, con soporte de Range para seek. */
function serveDirect(filePath: string, size: number, rangeHeader: string | null): Response {
  const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream'
  const range = parseRange(rangeHeader, size)

  if (range) {
    const { start, end } = range
    const stream = createReadStream(filePath, { start, end })
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 206,
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
      },
    })
  }

  const stream = createReadStream(filePath)
  return new Response(Readable.toWeb(stream) as ReadableStream, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(size),
      'Accept-Ranges': 'bytes',
    },
  })
}

/**
 * Entrega la salida de un proceso ffmpeg como respuesta en streaming. Si el
 * reproductor cancela (cambio de pista, adelantar), se mata ffmpeg; la bandera
 * `closed` evita cerrar dos veces el controlador ("Invalid state").
 */
function streamProcess(proc: ReturnType<typeof transcodeToStream>, contentType: string): Response {
  // ffmpeg escribe en stderr; se guarda el final para informar si falla.
  let stderrTail = ''
  proc.stderr.on('data', (d: Buffer) => {
    stderrTail = (stderrTail + d.toString()).slice(-2000)
  })
  proc.on('close', (code, signal) => {
    if (code !== 0 && signal !== 'SIGKILL') console.error(`[ffmpeg] salio con codigo ${code}:`, stderrTail.trim())
  })
  let closed = false
  const reader = (Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>).getReader()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const finish = () => {
        if (closed) return
        closed = true
        try {
          controller.close()
        } catch {
          // El controlador ya pudo cerrarse por cancelacion.
        }
      }
      const pump = (): void => {
        reader.read().then(({ done, value }) => {
          if (closed) return
          if (done) {
            finish()
            return
          }
          controller.enqueue(value)
          pump()
        }, finish)
      }
      pump()
    },
    cancel() {
      closed = true
      void reader.cancel().catch(() => undefined)
      proc.kill('SIGKILL')
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': contentType } })
}

/**
 * Sirve un video de YouTube a traves de nuestro origen (wmedia), evitando el
 * CORS de googlevideo (que taintea Web Audio). Audio: ffmpeg descarta la
 * imagen y entrega MP3. Video: ffmpeg convierte a WebM VP8 + Opus.
 * `startSeconds` permite adelantar reiniciando el stream desde ese punto.
 */
async function serveYoutube(videoId: string, startSeconds: number, withVideo: boolean): Promise<Response> {
  let streamUrls: string[]
  try {
    streamUrls = await resolveStreamUrl(videoId, withVideo)
  } catch (err) {
    console.error('[youtube] no se pudo resolver', videoId, err)
    return new Response('No se pudo resolver el video', { status: 502 })
  }
  return withVideo
    ? streamProcess(extractVideoFromUrl(streamUrls, startSeconds), 'video/webm')
    : streamProcess(extractAudioFromUrl(streamUrls[0], startSeconds), 'audio/mpeg')
}

function registerMediaProtocol(): void {
  protocol.handle(MEDIA_SCHEME, async (request) => {
    // Stream remoto de YouTube: wmedia://youtube/<videoId>?t=<segundos>&v=1
    const ytMatch = /^wmedia:\/\/youtube\/([A-Za-z0-9_-]{6,15})/.exec(request.url)
    if (ytMatch) {
      const withVideo = new URL(request.url).searchParams.get('v') === '1'
      return serveYoutube(ytMatch[1], startSecondsOf(request.url), withVideo)
    }

    // Caratula incrustada de un archivo local: wmedia://cover/<ruta>
    if (request.url.startsWith(`${MEDIA_SCHEME}://cover/`)) {
      const cover = await extractCover(mediaUrlToPath(request.url))
      if (!cover) return new Response('Sin caratula', { status: 404 })
      return new Response(new Uint8Array(cover), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=3600' },
      })
    }

    const filePath = mediaUrlToPath(request.url)
    let stat
    try {
      stat = await fs.stat(filePath)
    } catch {
      return new Response('Not found', { status: 404 })
    }
    if (!stat.isFile()) return new Response('Not found', { status: 404 })

    try {
      const probe = await getProbe(filePath)
      if (!probe.nativePlayable) {
        return streamProcess(transcodeToStream(filePath, probe, startSecondsOf(request.url)), 'video/mp4')
      }
    } catch {
      // Si ffprobe falla, intentamos servir directo igualmente.
    }

    return serveDirect(filePath, stat.size, request.headers.get('range'))
  })
}

function createWindow(): void {
  const saved = state.windows.main
  win = new BrowserWindow({
    width: saved?.width ?? 420,
    height: saved?.height ?? 600,
    x: saved?.x,
    y: saved?.y,
    minWidth: 360,
    minHeight: 220,
    frame: false,
    resizable: true,
    backgroundColor: '#1a1a1a',
    icon: appIconPath(),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  if (process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL)
  } else {
    win.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'))
  }

  win.once('ready-to-show', () => {
    if (win) mainPrev = win.getBounds()
  })
  win.on('move', () => {
    onMainBoundsChange()
    persistWindowBounds()
  })
  win.on('resize', () => {
    onMainBoundsChange()
    persistWindowBounds()
  })
  linkMinimize(win)
  // 'close' ocurre ANTES de destruir las ventanas: capturamos el estado con
  // las secundarias aun abiertas y lo congelamos para el proximo arranque.
  win.on('close', () => {
    persistWindowBounds()
    quitting = true
    flushState()
  })
  win.on('closed', () => {
    win = null
    if (eqWin && !eqWin.isDestroyed()) eqWin.close()
    if (searchWin && !searchWin.isDestroyed()) searchWin.close()
  })

  // Reabre las ventanas secundarias que estaban abiertas en la sesion previa.
  win.webContents.once('did-finish-load', () => {
    // Primero el buscador (arriba) y luego el EQ (debajo).
    if (state.windows.search?.open) createSearchWindow()
    if (state.windows.eq?.open) createEqWindow()
    // Informa a la principal que botones marcar como activos tras restaurar.
    win?.webContents.send('windows:openState', {
      eq: openState.eq,
      search: openState.search,
    })
  })
}

function loadRoute(target: BrowserWindow, hash: string): void {
  if (process.env.VITE_DEV_SERVER_URL) {
    target.loadURL(`${process.env.VITE_DEV_SERVER_URL}#${hash}`)
  } else {
    target.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'), {
      hash,
    })
  }
}

type Role = 'eq' | 'search'

interface SecondaryConfig {
  role: Role
  get: () => BrowserWindow | null
  set: (w: BrowserWindow | null) => void
  width: number
  height: number
  minWidth: number
  minHeight: number
  hash: string
  onClosed: () => void
}

/** Ventanas secundarias acopladas al grupo del reproductor. */
const dockedState: Record<Role, boolean> = { eq: false, search: false }

/**
 * Intencion del usuario de tener abierta cada secundaria. Solo cambia al
 * abrir/cerrar manualmente, no por el ciclo de vida al salir de la app; asi
 * la restauracion no depende del orden de los eventos de cierre.
 */
const openState: Record<Role, boolean> = { eq: false, search: false }

function dockedWindows(): BrowserWindow[] {
  const result: BrowserWindow[] = []
  if (eqWin && !eqWin.isDestroyed() && dockedState.eq) result.push(eqWin)
  if (searchWin && !searchWin.isDestroyed() && dockedState.search) result.push(searchWin)
  return result
}

function roleOf(w: BrowserWindow): Role | null {
  if (w === eqWin) return 'eq'
  if (w === searchWin) return 'search'
  return null
}

// Bounds previos de la principal para calcular el desplazamiento de cada borde.
let mainPrev: Rect | null = null

/**
 * Lugar fijo de cada secundaria al abrirse, a la derecha del reproductor:
 * el buscador arriba y el EQ debajo de el (o arriba si el buscador no esta
 * pegado al grupo).
 */
function slotPosition(role: Role): { x: number; y: number } {
  const m = win?.getBounds()
  if (!m) return { x: 100, y: 100 }
  const x = m.x + m.width + DOCK_GAP
  if (role === 'eq' && searchWin && !searchWin.isDestroyed() && dockedState.search) {
    const s = searchWin.getBounds()
    return { x: s.x, y: s.y + s.height + DOCK_GAP }
  }
  return { x, y: m.y }
}

function createSecondary(cfg: SecondaryConfig): void {
  const existing = cfg.get()
  if (existing && !existing.isDestroyed()) {
    existing.focus()
    return
  }
  // Se abre siempre en su lugar fijo junto al reproductor; el tamano si se
  // recuerda.
  const savedBounds = state.windows[cfg.role] as (WindowBounds & { open: boolean }) | undefined
  const pos = slotPosition(cfg.role)
  const w = new BrowserWindow({
    width: savedBounds?.width ?? cfg.width,
    height: savedBounds?.height ?? cfg.height,
    minWidth: cfg.minWidth,
    minHeight: cfg.minHeight,
    x: pos.x,
    y: pos.y,
    frame: false,
    resizable: true,
    backgroundColor: '#1a1a1a',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  cfg.set(w)
  loadRoute(w, cfg.hash)
  openState[cfg.role] = true
  // Si se abre el buscador con el EQ pegado al grupo, el EQ baja debajo del
  // buscador recien abierto (se calcula con sus bounds: aun no figura como
  // acoplado, asi que slotPosition('eq') lo devolveria arriba).
  if (cfg.role === 'search' && eqWin && !eqWin.isDestroyed() && dockedState.eq) {
    const s = w.getBounds()
    const b = eqWin.getBounds()
    suppressMove = true
    eqWin.setBounds({ ...b, x: s.x, y: s.y + s.height + DOCK_GAP })
    suppressMove = false
  }
  // Acoplada segun su posicion real (no se asume).
  recomputeDocking()

  // Mientras arrastro una secundaria, se separa del grupo.
  w.on('move', () => {
    // Minimizar/restaurar tambien emite 'move': no cuenta como arrastre.
    if (suppressMove || isSyncing() || w.isMinimized()) return
    // Si sigue exactamente pegada (p.ej. 'move' al restaurar), no se separa.
    if (!isTouchingGroup(w)) dockedState[cfg.role] = false
    persistWindowBounds()
  })
  w.on('resize', () => persistWindowBounds())
  linkMinimize(w)
  // Al soltar, intento re-acoplar si quedo junto a un borde del grupo.
  w.on('moved', () => {
    if (isSyncing() || w.isMinimized()) return
    onSecondaryDropped(w)
    // Si esta ventana se separo, la que estaba pegada solo a ella tambien
    // deja de seguir al reproductor.
    recomputeDocking()
    persistWindowBounds()
  })
  w.on('closed', () => {
    cfg.set(null)
    dockedState[cfg.role] = false
    recomputeDocking()
    // Solo un cierre iniciado por el usuario marca la intencion como cerrada;
    // el cierre al salir de la app conserva openState para la restauracion.
    if (!quitting) {
      openState[cfg.role] = false
      cfg.onClosed()
      persistWindowBounds()
    }
  })
}

const eqConfig: SecondaryConfig = {
  role: 'eq',
  get: () => eqWin,
  set: (w) => (eqWin = w),
  width: EQ_WIDTH,
  height: EQ_HEIGHT,
  minWidth: 300,
  // Minimo para que entren titulo, preset, valores, frecuencias y barras de 40px.
  minHeight: 190,
  hash: 'eq',
  onClosed: () => win?.webContents.send('eq:windowClosed'),
}

const searchConfig: SecondaryConfig = {
  role: 'search',
  get: () => searchWin,
  set: (w) => (searchWin = w),
  width: SEARCH_WIDTH,
  height: SEARCH_HEIGHT,
  minWidth: 320,
  minHeight: 260,
  hash: 'search',
  onClosed: () => win?.webContents.send('search:windowClosed'),
}

function createEqWindow(): void {
  createSecondary(eqConfig)
}

function createSearchWindow(): void {
  createSecondary(searchConfig)
}

/** Rectangulos de la principal + secundarias acopladas (el "grupo"). */
function groupRects(exclude?: BrowserWindow): Rect[] {
  const rects: Rect[] = []
  if (win && !win.isDestroyed() && win !== exclude) rects.push(win.getBounds())
  for (const w of dockedWindows()) if (w !== exclude) rects.push(w.getBounds())
  return rects
}

/**
 * El reproductor manda: al moverlo o redimensionarlo, cada secundaria acoplada
 * sigue el borde al que esta pegada. Redimensionar desde la izquierda cambia
 * la x de la principal, pero su borde derecho queda fijo: las pegadas a la
 * derecha no deben moverse (antes se desplazaban y quedaban debajo).
 */
function onMainBoundsChange(): void {
  // Al minimizar Windows puede reportar posiciones fuera de pantalla: no se
  // arrastran las acopladas en ese estado.
  if (suppressMove || !win || win.isDestroyed() || win.isMinimized()) return
  const cur = win.getBounds()
  const prev = mainPrev
  mainPrev = cur
  if (!prev) return

  // Tolerancia para reconocer un borde acoplado (incluye la separacion).
  const EDGE = DOCK_GAP + 4
  const leftD = cur.x - prev.x
  const rightD = cur.x + cur.width - (prev.x + prev.width)
  const topD = cur.y - prev.y
  const bottomD = cur.y + cur.height - (prev.y + prev.height)
  if (leftD === 0 && rightD === 0 && topD === 0 && bottomD === 0) return

  suppressMove = true
  for (const w of dockedWindows()) {
    const b = w.getBounds()
    // Horizontal: pegada al borde derecho -> sigue el derecho; pegada al
    // izquierdo -> sigue el izquierdo; si esta arriba/abajo, sigue el izquierdo.
    let dx = leftD
    if (Math.abs(b.x - (prev.x + prev.width)) <= EDGE) dx = rightD
    else if (Math.abs(b.x + b.width - prev.x) <= EDGE) dx = leftD

    // Vertical: pegada debajo -> sigue el borde inferior; encima -> superior;
    // si esta a un lado, sigue el superior.
    let dy = topD
    if (Math.abs(b.y - (prev.y + prev.height)) <= EDGE) dy = bottomD
    else if (Math.abs(b.y + b.height - prev.y) <= EDGE) dy = topD

    if (dx !== 0 || dy !== 0) {
      w.setBounds({ x: b.x + dx, y: b.y + dy, width: b.width, height: b.height })
    }
  }
  suppressMove = false
}

/** true si la ventana esta pegada a algun borde del grupo del reproductor. */
function isTouchingGroup(w: BrowserWindow): boolean {
  const rect = w.getBounds()
  return groupRects(w).some((other) => areAdjacent(rect, other))
}

/**
 * Recalcula que secundarias estan pegadas al grupo segun su posicion real.
 * Se repite hasta estabilizar porque una puede estar pegada solo a otra
 * secundaria (p.ej. el EQ debajo del buscador). Evita que una ventana que
 * quedo separada se mueva con el reproductor al volver a abrir la app.
 */
function recomputeDocking(): void {
  const roles: Role[] = ['eq', 'search']
  for (const role of roles) dockedState[role] = false
  let changed = true
  while (changed) {
    changed = false
    for (const role of roles) {
      const w = role === 'eq' ? eqWin : searchWin
      if (!w || w.isDestroyed() || dockedState[role]) continue
      if (isTouchingGroup(w)) {
        dockedState[role] = true
        changed = true
      }
    }
  }
}

/**
 * Al soltar una secundaria: si quedo junto a un borde del grupo del
 * reproductor, se pega (docked=true). Si no, queda libre donde se solto.
 */
function onSecondaryDropped(moved: BrowserWindow): void {
  if (suppressMove || moved.isDestroyed()) return
  const role = roleOf(moved)
  if (!role) return
  const movingRect = moved.getBounds()

  let best: { dx: number; dy: number; dist: number } | null = null
  for (const rect of groupRects(moved)) {
    const snap = computeSnap(movingRect, rect)
    if (!snap) continue
    const dist = Math.abs(snap.dx) + Math.abs(snap.dy)
    if (!best || dist < best.dist) best = { ...snap, dist }
  }

  if (best) {
    suppressMove = true
    moved.setBounds({
      x: movingRect.x + best.dx,
      y: movingRect.y + best.dy,
      width: movingRect.width,
      height: movingRect.height,
    })
    suppressMove = false
    dockedState[role] = true
  } else {
    dockedState[role] = false
  }
}

function isMediaFile(filePath: string): boolean {
  return MEDIA_EXT.includes(path.extname(filePath).toLowerCase())
}

async function collectMediaFromDir(dir: string): Promise<string[]> {
  const result: string[] = []
  const entries = await fs.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      result.push(...(await collectMediaFromDir(full)))
    } else if (entry.isFile() && isMediaFile(full)) {
      result.push(full)
    }
  }
  return result
}

function registerIpc(): void {
  ipcMain.handle('window:minimize', (e) => {
    BrowserWindow.fromWebContents(e.sender)?.minimize()
  })
  ipcMain.handle('window:toggleMaximize', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w) return
    if (w.isMaximized()) w.unmaximize()
    else w.maximize()
  })
  ipcMain.handle('window:close', (e) => {
    BrowserWindow.fromWebContents(e.sender)?.close()
  })

  ipcMain.handle('eq:toggleWindow', () => {
    if (eqWin && !eqWin.isDestroyed()) {
      eqWin.close()
    } else {
      createEqWindow()
    }
  })

  ipcMain.handle('search:toggleWindow', () => {
    if (searchWin && !searchWin.isDestroyed()) {
      searchWin.close()
    } else {
      createSearchWindow()
    }
  })

  // --- Acerca de ---
  // Solo enlaces https: evita que la interfaz pueda abrir rutas locales u
  // otros protocolos en el sistema.
  ipcMain.handle('app:openExternal', (_e, url: string) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return
    }
    if (parsed.protocol === 'https:') void shell.openExternal(parsed.toString())
  })
  ipcMain.handle('app:checkUpdates', () => checkForUpdatesManually())
  ipcMain.handle('app:installUpdate', () => installUpdateNow())

  ipcMain.handle('windows:getOpenState', () => ({
    eq: openState.eq,
    search: openState.search,
  }))

  // La ventana de busqueda pide agregar -> la principal maneja la playlist.
  ipcMain.on('search:add', (_e, payload) => {
    win?.webContents.send('search:addResult', payload)
  })

  // Puente de ganancias: la ventana EQ emite -> la principal aplica al grafo.
  ipcMain.on('eq:setGains', (_e, payload: { preset: string; gains: number[] }) => {
    win?.webContents.send('eq:applyGains', payload)
  })
  ipcMain.on('eq:setBand', (_e, payload: { index: number; gain: number }) => {
    win?.webContents.send('eq:applyBand', payload)
  })
  // La principal publica su estado actual del EQ para que la ventana se sincronice.
  ipcMain.on('eq:publishState', (_e, state: { preset: string; gains: number[] }) => {
    eqWin?.webContents.send('eq:state', state)
  })
  ipcMain.handle('eq:requestState', () => {
    win?.webContents.send('eq:requestState')
  })

  ipcMain.handle('dialog:openFiles', async () => {
    if (!win) return []
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: tr('dlg.addFiles'),
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: tr('dlg.media'), extensions: MEDIA_EXT.map((e) => e.slice(1)) },
        { name: tr('dlg.allFiles'), extensions: ['*'] },
      ],
    })
    if (canceled) return []
    return filePaths.filter(isMediaFile)
  })

  ipcMain.handle('dialog:openFolder', async () => {
    if (!win) return []
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: tr('dlg.addFolder'),
      properties: ['openDirectory'],
    })
    if (canceled || filePaths.length === 0) return []
    return collectMediaFromDir(filePaths[0])
  })

  ipcMain.handle('youtube:search', async (_e, query: string, page: number) => {
    return searchYoutube(query, page)
  })
  // Resuelve de antemano el stream de la siguiente cancion (tarda varios segundos).
  ipcMain.on('youtube:prefetch', (_e, videoId: string, withVideo: boolean) => {
    resolveStreamUrl(String(videoId), !!withVideo).catch((err) =>
      console.warn('[youtube] no se pudo precargar', videoId, err),
    )
  })

  // --- Datos de la cancion y letras ---
  ipcMain.handle('media:tags', (_e, filePath: string) => readTags(filePath))
  // Si el archivo se convierte con ffmpeg (sin seek nativo) y su duracion real.
  ipcMain.handle('media:probe', async (_e, filePath: string) => {
    const probe = await getProbe(filePath)
    return { nativePlayable: probe.nativePlayable, duration: probe.duration }
  })

  // --- Subtitulos de videos ---
  ipcMain.handle('subtitles:find', (_e, videoPath: string) => findSiblingSubtitles(videoPath))
  ipcMain.handle('subtitles:open', async () => {
    if (!win) return null
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: tr('dlg.subtitles'),
      properties: ['openFile'],
      filters: [{ name: tr('dlg.subtitlesFilter'), extensions: SUBTITLE_EXT.map((e) => e.slice(1)) }],
    })
    if (canceled || filePaths.length === 0) return null
    return readSubtitles(filePaths[0])
  })

  // --- Idioma: la bandeja y los dialogos nativos siguen al de la interfaz ---
  ipcMain.on('app:setLanguage', (_e, lang: Lang) => {
    const next: Lang = lang === 'en' ? 'en' : 'es'
    if (next === state.language) return
    state.language = next
    setMainLang(next)
    buildTrayMenu()
    saveState(state)
  })

  // --- Archivos abiertos desde el Explorador ---
  ipcMain.handle('app:takeLaunchFiles', () => {
    const files = launchFiles
    launchFiles = []
    return files
  })
  ipcMain.handle('lyrics:get', (_e, query: LyricsQuery) => fetchLyrics(query))

  // --- Respaldo completo: listas, ecualizador y volumen (sin ventanas, que
  // dependen de cada pantalla) ---
  ipcMain.handle('backup:export', async () => {
    if (!win) return false
    const date = new Date().toISOString().slice(0, 10)
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: tr('dlg.exportBackup'),
      defaultPath: `${tr('dlg.backupFileName')}-${date}.json`,
      filters: [{ name: tr('dlg.backupFilter'), extensions: ['json'] }],
    })
    if (canceled || !filePath) return false
    const backup = {
      app: 'winmusic',
      version: app.getVersion(),
      createdAt: new Date().toISOString(),
      playlist: state.playlist,
      audio: state.audio,
    }
    await fs.writeFile(filePath, JSON.stringify(backup, null, 2), 'utf8')
    return true
  })

  ipcMain.handle('backup:import', async (): Promise<'imported' | 'canceled' | 'invalid'> => {
    if (!win) return 'canceled'
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: tr('dlg.importBackup'),
      properties: ['openFile'],
      filters: [{ name: tr('dlg.backupFilter'), extensions: ['json'] }],
    })
    if (canceled || filePaths.length === 0) return 'canceled'

    let data: Partial<PersistedState> & { app?: string }
    try {
      data = JSON.parse(await fs.readFile(filePaths[0], 'utf8'))
    } catch {
      return 'invalid'
    }
    const playlist = data.playlist
    if (data.app !== 'winmusic' || !playlist || !Array.isArray(playlist.lists) || !Array.isArray(playlist.tracks)) {
      return 'invalid'
    }

    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      title: tr('dlg.importBackup'),
      message: tr('dlg.importMessage'),
      detail: tr('dlg.importDetail', { n: playlist.lists.length }),
      buttons: [tr('dlg.import'), tr('dlg.cancel')],
      defaultId: 1,
      cancelId: 1,
    })
    if (response !== 0) return 'canceled'

    state.playlist = { ...state.playlist, ...playlist, currentIndex: -1 }
    if (data.audio) state.audio = { ...state.audio, ...data.audio }
    saveState(state)
    flushState()
    // Recarga las ventanas para que tomen los datos importados.
    win.webContents.reload()
    if (eqWin && !eqWin.isDestroyed()) eqWin.webContents.reload()
    return 'imported'
  })

  // --- Listas .m3u ---
  ipcMain.handle('playlist:export', async (_e, name: string, tracks: M3uTrack[]) => {
    if (!win) return false
    const safeName = name.replace(/[\\/:*?"<>|]/g, '_') || tr('dlg.listDefaultName')
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: tr('dlg.exportList'),
      defaultPath: `${safeName}.m3u8`,
      filters: [{ name: tr('dlg.listFilter'), extensions: ['m3u8', 'm3u'] }],
    })
    if (canceled || !filePath) return false
    await exportM3u(filePath, tracks)
    return true
  })
  ipcMain.handle('playlist:import', async () => {
    if (!win) return null
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: tr('dlg.importList'),
      properties: ['openFile'],
      filters: [{ name: tr('dlg.listFilter'), extensions: ['m3u8', 'm3u'] }],
    })
    if (canceled || filePaths.length === 0) return null
    const filePath = filePaths[0]
    return {
      name: path.basename(filePath, path.extname(filePath)),
      entries: await importM3u(filePath, isMediaFile),
    }
  })

  // --- Modo DJ: la principal se agranda para los dos platos y el mixer ---
  ipcMain.handle('window:setDj', (_e, on: boolean) => {
    if (!win || win.isDestroyed()) return
    if (on && !djRestore) {
      if (win.isMaximized()) win.unmaximize()
      djRestore = win.getBounds()
      const area = screen.getDisplayMatching(djRestore).workArea
      const width = Math.min(Math.max(djRestore.width, DJ_MIN_WIDTH), area.width)
      const height = Math.min(Math.max(djRestore.height, DJ_MIN_HEIGHT), area.height)
      // Si no cabe hacia la derecha, se corre a la izquierda dentro de la pantalla.
      const x = Math.max(area.x, Math.min(djRestore.x, area.x + area.width - width))
      const y = Math.max(area.y, Math.min(djRestore.y, area.y + area.height - height))
      win.setMinimumSize(Math.min(DJ_MIN_WIDTH, area.width), Math.min(DJ_MIN_HEIGHT, area.height))
      win.setBounds({ x, y, width, height })
    } else if (!on && djRestore) {
      const restore = djRestore
      djRestore = null
      win.setMinimumSize(360, 220)
      win.setBounds(restore)
    }
    persistWindowBounds()
  })

  // --- Modo mini: barra compacta siempre visible ---
  ipcMain.handle('window:setMini', (_e, mini: boolean) => {
    if (!win || win.isDestroyed()) return
    if (mini && !miniRestore) {
      if (win.isMaximized()) win.unmaximize()
      miniRestore = win.getBounds()
      win.setMinimumSize(360, MINI_HEIGHT)
      win.setBounds({ ...miniRestore, height: MINI_HEIGHT })
      win.setAlwaysOnTop(true, 'floating')
    } else if (!mini && miniRestore) {
      const restore = miniRestore
      miniRestore = null
      win.setAlwaysOnTop(false)
      win.setMinimumSize(360, 220)
      win.setBounds({ ...restore, x: win.getBounds().x, y: win.getBounds().y })
    }
    persistWindowBounds()
  })

  // --- Persistencia de estado del renderer ---
  ipcMain.handle('state:load', () => ({
    playlist: state.playlist,
    audio: state.audio,
  }))
  // Se combina con lo guardado en vez de reemplazar: si llega un dato sin
  // algun campo (p.ej. sin `lists`), no se pierde el valor anterior.
  ipcMain.on('state:savePlaylist', (_e, playlist: Partial<PersistedState['playlist']>) => {
    state.playlist = { ...state.playlist, ...playlist }
    saveState(state)
  })
  // Punto de reproduccion: se guarda aparte porque cambia cada pocos segundos.
  ipcMain.on('state:saveResume', (_e, resume: PersistedState['playlist']['resume']) => {
    state.playlist = { ...state.playlist, resume }
    saveState(state)
  })
  // Presets propios del ecualizador: los maneja la ventana del EQ directamente.
  ipcMain.handle('eq:getCustomPresets', () => state.audio.customPresets ?? {})
  ipcMain.handle('eq:saveCustomPreset', (_e, name: string, gains: number[]) => {
    const clean = String(name).trim().slice(0, 40)
    if (!clean || !Array.isArray(gains)) return state.audio.customPresets
    state.audio.customPresets = { ...state.audio.customPresets, [clean]: gains.map(Number) }
    saveState(state)
    return state.audio.customPresets
  })
  ipcMain.handle('eq:deleteCustomPreset', (_e, name: string) => {
    const next = { ...state.audio.customPresets }
    delete next[name]
    state.audio.customPresets = next
    saveState(state)
    return next
  })

  ipcMain.on('state:saveAudio', (_e, audio: Partial<PersistedState['audio']>) => {
    state.audio = { ...state.audio, ...audio }
    saveState(state)
  })

  ipcMain.handle('resolve:dropped', async (_e, paths: string[]) => {
    const resolved: string[] = []
    for (const p of paths) {
      try {
        const stat = await fs.stat(p)
        if (stat.isDirectory()) {
          resolved.push(...(await collectMediaFromDir(p)))
        } else if (stat.isFile() && isMediaFile(p)) {
          resolved.push(p)
        }
      } catch {
        // Ignora rutas inaccesibles
      }
    }
    return resolved
  })

  ipcMain.handle('path:parse', (_e, filePath: string) => {
    const ext = path.extname(filePath).toLowerCase()
    const normalized = filePath.replace(/\\/g, '/')
    const encoded = normalized.split('/').map(encodeURIComponent).join('/')
    return {
      name: path.basename(filePath, path.extname(filePath)),
      ext,
      kind: VIDEO_EXT.includes(ext) ? 'video' : 'audio',
      url: `${MEDIA_SCHEME}://local/${encoded}`,
    }
  })
}

function sendMediaCommand(command: MediaCommand): void {
  win?.webContents.send('media:command', command)
}

// Mientras se minimizan/restauran las demas ventanas por codigo, sus propios
// eventos (que pueden llegar despues, de forma asincrona) se ignoran para no
// disparar una cadena de minimizar/restaurar/enfocar.
let syncingMinimize = false
let syncingUntil = 0
const SYNC_WINDOW_MS = 600

function isSyncing(): boolean {
  return syncingMinimize || Date.now() < syncingUntil
}

/**
 * Minimizar cualquier ventana minimiza todas; restaurar cualquiera (desde la
 * barra de tareas) restaura todas, para que se comporten como una sola app.
 */
function linkMinimize(w: BrowserWindow): void {
  const others = () =>
    [win, eqWin, searchWin].filter(
      (o): o is BrowserWindow => !!o && o !== w && !o.isDestroyed(),
    )

  // Restaura las demas y las pone al frente: restore() no cambia el orden, y
  // sin moveTop quedaban detras de las otras aplicaciones.
  const restoreGroup = () => {
    syncingMinimize = true
    syncingUntil = Date.now() + SYNC_WINDOW_MS
    for (const o of others()) {
      if (o.isMinimized()) o.restore()
      o.moveTop()
    }
    syncingMinimize = false
    w.moveTop()
    w.focus()
  }

  w.on('minimize', () => {
    if (isSyncing()) return
    syncingMinimize = true
    syncingUntil = Date.now() + SYNC_WINDOW_MS
    for (const o of others()) if (o.isVisible() && !o.isMinimized()) o.minimize()
    syncingMinimize = false
  })
  w.on('restore', () => {
    if (!isSyncing()) restoreGroup()
  })
  // Al activar cualquier ventana (barra de tareas, clic, Alt+Tab) las demas
  // pasan al frente con ella; si no, quedaban detras de otras aplicaciones.
  // Tambien cubre el caso en que Windows no emite 'restore' al levantar una
  // ventana minimizada desde la barra de tareas.
  w.on('focus', () => {
    if (isSyncing()) return
    if (others().some((o) => o.isMinimized())) {
      restoreGroup()
      return
    }
    // moveTop no activa las otras ventanas: no generan 'focus' ni bucles.
    for (const o of others()) if (o.isVisible()) o.moveTop()
    w.moveTop()
  })

  // En Windows el evento 'restore' de Electron puede llegar tarde o no llegar
  // (electron/electron#28570), segun como la barra de tareas restaure la
  // ventana. WM_SIZE si llega siempre: SIZE_MINIMIZED al minimizar y
  // SIZE_RESTORED / SIZE_MAXIMIZED al volver.
  if (process.platform === 'win32') {
    const WM_SIZE = 0x0005
    const SIZE_RESTORED = 0
    const SIZE_MINIMIZED = 1
    const SIZE_MAXIMIZED = 2
    let wasMinimized = false
    w.hookWindowMessage(WM_SIZE, (wParam) => {
      const type = wParam.readUInt32LE(0)
      if (type === SIZE_MINIMIZED) {
        wasMinimized = true
      } else if (wasMinimized && (type === SIZE_RESTORED || type === SIZE_MAXIMIZED)) {
        wasMinimized = false
        // Fuera del procesamiento del mensaje, para no reentrar en Windows.
        setImmediate(() => {
          if (!w.isDestroyed() && !isSyncing() && others().some((o) => o.isMinimized())) {
            restoreGroup()
          }
        })
      }
    })
  }
}

/** Oculta o muestra la principal junto con sus ventanas secundarias. */
function toggleAllWindows(): void {
  if (!win || win.isDestroyed()) return
  const windows = [win, eqWin, searchWin].filter(
    (w): w is BrowserWindow => !!w && !w.isDestroyed(),
  )
  if (win.isVisible() && !win.isMinimized()) {
    windows.forEach((w) => w.hide())
  } else {
    windows.forEach((w) => w.show())
    if (win.isMinimized()) win.restore()
    win.focus()
  }
}

/** Icono junto al reloj: clic para ocultar/mostrar, menu con los controles. */
function createTray(): void {
  tray = new Tray(appIconPath())
  tray.setToolTip('winMusic')
  buildTrayMenu()
  tray.on('click', toggleAllWindows)
}

/** Menu de la bandeja en el idioma actual (se rehace al cambiar de idioma). */
function buildTrayMenu(): void {
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      { label: tr('tray.toggle'), click: toggleAllWindows },
      { type: 'separator' },
      { label: tr('tray.playPause'), click: () => sendMediaCommand('playpause') },
      { label: tr('tray.next'), click: () => sendMediaCommand('next') },
      { label: tr('tray.prev'), click: () => sendMediaCommand('prev') },
      { label: tr('tray.stop'), click: () => sendMediaCommand('stop') },
      { type: 'separator' },
      { label: tr('tray.checkUpdates'), click: checkForUpdatesManually },
      {
        label: tr('tray.about'),
        click: () => {
          if (!win || win.isDestroyed()) return
          win.show()
          if (win.isMinimized()) win.restore()
          win.focus()
          win.webContents.send('app:showAbout')
        },
      },
      { label: tr('tray.quit'), click: () => app.quit() },
    ]),
  )
}

/** Teclas multimedia del teclado: funcionan aunque la app no tenga el foco. */
function registerMediaKeys(): void {
  const keys: Array<[string, MediaCommand]> = [
    ['MediaPlayPause', 'playpause'],
    ['MediaNextTrack', 'next'],
    ['MediaPreviousTrack', 'prev'],
    ['MediaStop', 'stop'],
  ]
  for (const [accelerator, command] of keys) {
    const ok = globalShortcut.register(accelerator, () => sendMediaCommand(command))
    // Otra aplicacion puede tener la tecla tomada; no es un error de la app.
    if (!ok) console.warn(`[winmusic] tecla ${accelerator} ocupada por otra aplicacion`)
  }
}

/**
 * Archivos multimedia recibidos por linea de comandos ("Abrir con" o doble
 * clic en el Explorador). Se ignoran los argumentos de Electron/Chromium.
 */
function mediaArgs(argv: string[]): string[] {
  return argv.filter((arg) => !arg.startsWith('-') && path.isAbsolute(arg) && isMediaFile(arg))
}

// Los del primer arranque se entregan cuando la interfaz termina de cargar
// sus listas (los pide con app:takeLaunchFiles).
let launchFiles: string[] = mediaArgs(process.argv.slice(1))

// Si se intenta abrir otra instancia, se muestra la que ya estaba abierta y
// se reproducen los archivos con que se la llamo.
app.on('second-instance', (_e, argv) => {
  if (!win || win.isDestroyed()) return
  for (const w of [win, eqWin, searchWin]) if (w && !w.isDestroyed()) w.show()
  if (win.isMinimized()) win.restore()
  win.focus()
  const files = mediaArgs(argv.slice(1))
  if (files.length > 0) win.webContents.send('app:openFiles', files)
})

app.whenReady().then(() => {
  registerMediaProtocol()
  registerIpc()
  createWindow()
  createTray()
  registerMediaKeys()
  prepareYtdlp()
  initUpdater({
    notify: (message) => win?.webContents.send('app:notice', message),
    getWindow: () => win,
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
})

app.on('before-quit', () => {
  // Captura el estado con las ventanas aun vivas, luego lo congela para que
  // los eventos 'closed' del cierre no lo sobreescriban con open: false.
  persistWindowBounds()
  quitting = true
  flushState()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// Las teclas multimedia las maneja globalShortcut; se desactiva el manejo
// propio de Chromium para que no actue tambien sobre el <video> (doble accion).
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling')

// Evita warnings de GPU en algunos entornos de desarrollo
if (isDev) {
  app.commandLine.appendSwitch('ignore-gpu-blocklist')
}
