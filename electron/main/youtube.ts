import { execFile } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import { app } from 'electron'

/**
 * Binario incluido con la app: en desarrollo vive en ./bin, y empaquetado se
 * copia a process.resourcesPath/bin via extraResources. null si no esta.
 */
function bundledBinary(name: string): string | null {
  const candidates = [
    path.join(app.getAppPath(), 'bin', name),
    path.join(process.cwd(), 'bin', name),
    path.join(process.resourcesPath || '', 'bin', name),
  ]
  return candidates.find((p) => fs.existsSync(p)) ?? null
}

function bundledYtdlpPath(): string {
  return bundledBinary('yt-dlp.exe') ?? 'yt-dlp'
}

/**
 * YouTube exige resolver desafios de JavaScript para entregar URLs que no
 * respondan 403. yt-dlp los resuelve con un runtime externo; se incluye
 * QuickJS-NG (2 MB). Deno, el recomendado, entregaba URLs rechazadas.
 */
function jsRuntimeArgs(): string[] {
  const qjs = bundledBinary('qjs.exe')
  if (!qjs) {
    console.warn('[yt-dlp] no se encontro qjs.exe: YouTube puede rechazar los streams')
    return []
  }
  return ['--js-runtimes', `quickjs:${qjs}`]
}

/** Copia del usuario (userData), que es la que se puede actualizar. */
function userYtdlpPath(): string {
  return path.join(app.getPath('userData'), 'bin', 'yt-dlp.exe')
}

function ytdlpPath(): string {
  const user = userYtdlpPath()
  return fs.existsSync(user) ? user : bundledYtdlpPath()
}

/**
 * Prepara yt-dlp y lo actualiza en segundo plano. YouTube cambia a menudo y
 * una version vieja deja de funcionar; la carpeta de instalacion puede no ser
 * escribible, por eso se trabaja sobre una copia en userData.
 */
export function prepareYtdlp(): void {
  const user = userYtdlpPath()
  try {
    if (!fs.existsSync(user)) {
      const bundled = bundledYtdlpPath()
      if (!fs.existsSync(bundled)) return
      fs.mkdirSync(path.dirname(user), { recursive: true })
      fs.copyFileSync(bundled, user)
    }
  } catch (err) {
    console.error('[yt-dlp] no se pudo preparar la copia del usuario:', err)
    return
  }
  execFile(user, ['-U'], { timeout: 120000, windowsHide: true }, (err, stdout, stderr) => {
    if (err) {
      console.error('[yt-dlp] fallo la actualizacion:', (stderr || err.message).toString().trim())
      return
    }
    console.log('[yt-dlp]', stdout.toString().trim().split('\n').pop())
  })
}

export interface YtSearchResult {
  id: string
  title: string
  duration: number | null
  channel: string | null
}

interface YtFlatEntry {
  id?: string
  title?: string
  duration?: number | null
  channel?: string | null
  uploader?: string | null
}

export const SEARCH_PAGE_SIZE = 10

/**
 * Busca en YouTube y devuelve una pagina de resultados (solo metadatos).
 * ytsearch no admite desplazamiento: se piden los primeros page*N y
 * --playlist-items deja solo los de esa pagina.
 */
export function searchYoutube(query: string, page = 1): Promise<YtSearchResult[]> {
  return new Promise((resolve, reject) => {
    const bin = ytdlpPath()
    const p = Math.max(1, Math.floor(page))
    const end = p * SEARCH_PAGE_SIZE
    const start = end - SEARCH_PAGE_SIZE + 1
    const args = [
      `ytsearch${end}:${query}`,
      '--playlist-items',
      `${start}:${end}`,
      '--dump-json',
      '--flat-playlist',
      '--no-warnings',
    ]
    execFile(
      bin,
      args,
      { timeout: 30000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || err.message || 'error').toString().split('\n')[0]))
          return
        }
        const results: YtSearchResult[] = []
        for (const line of stdout.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const entry = JSON.parse(trimmed) as YtFlatEntry
            if (!entry.id) continue
            results.push({
              id: entry.id,
              title: entry.title ?? entry.id,
              duration: entry.duration ?? null,
              channel: entry.channel ?? entry.uploader ?? null,
            })
          } catch {
            // Ignora lineas que no sean JSON valido
          }
        }
        resolve(results)
      },
    )
  })
}

const streamCache = new Map<string, { urls: string[]; ts: number }>()
const STREAM_TTL = 90 * 60 * 1000 // las URLs de googlevideo caducan; 90 min de margen

/**
 * Resuelve las URL directas de un video: solo audio (una URL) o, con
 * `withVideo`, imagen y sonido de hasta 480p, que YouTube entrega como dos
 * URL separadas (video primero, audio despues). Se usan los clientes que
 * yt-dlp elige por defecto: forzar otros dejo de funcionar cuando YouTube
 * empezo a rechazarlos ("DRM protected", "format not available").
 * Las URLs se guardan 90 min y las resoluciones en curso se comparten.
 */
export function resolveStreamUrl(videoId: string, withVideo = false): Promise<string[]> {
  if (!/^[A-Za-z0-9_-]{6,15}$/.test(videoId)) return Promise.reject(new Error('id invalido'))
  const cacheKey = `${withVideo ? 'v' : 'a'}:${videoId}`
  const hit = streamCache.get(cacheKey)
  if (hit && Date.now() - hit.ts < STREAM_TTL) return Promise.resolve(hit.urls)
  // Resolver tarda ~15 s: si ya hay una en curso (p.ej. la precarga de la
  // siguiente cancion), se espera esa en vez de lanzar otra.
  const pending = pendingResolves.get(cacheKey)
  if (pending) return pending
  const promise = runResolve(videoId, withVideo).then((urls) => {
    streamCache.set(cacheKey, { urls, ts: Date.now() })
    return urls
  })
  pendingResolves.set(cacheKey, promise)
  const clear = () => pendingResolves.delete(cacheKey)
  promise.then(clear, clear)
  return promise
}

const pendingResolves = new Map<string, Promise<string[]>>()

function runResolve(videoId: string, withVideo: boolean): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const bin = ytdlpPath()
    const args = [
      '-f', withVideo ? 'bv*[height<=480]+ba/b[height<=480]/b' : 'bestaudio/best',
      '-g',
      '--no-warnings',
      '--no-playlist',
      ...jsRuntimeArgs(),
      `https://www.youtube.com/watch?v=${videoId}`,
    ]
    execFile(bin, args, { timeout: 60000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || err.message || 'error').toString().split('\n')[0]))
        return
      }
      const urls = (stdout || '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^https?:\/\//.test(l))
      if (urls.length === 0) {
        reject(new Error('sin url'))
        return
      }
      resolve(urls)
    })
  })
}
