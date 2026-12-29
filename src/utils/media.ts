import type { Track } from '../types'
import { createId } from './id'

export async function buildTracks(paths: string[]): Promise<Track[]> {
  const tracks = await Promise.all(
    paths.map(async (p) => {
      const meta = await window.winmusic.parsePath(p)
      return {
        id: createId(),
        path: p,
        url: meta.url,
        name: meta.name,
        ext: meta.ext,
        kind: meta.kind,
        duration: null,
        source: 'local',
      } satisfies Track
    }),
  )
  return tracks
}

/** Tipo de dato al arrastrar una pista de la lista (p.ej. a un plato DJ). */
export const TRACK_DRAG_TYPE = 'application/x-winmusic-track'

/**
 * URL de reproduccion de una pista, empezando en `startAt` si es un stream
 * de ffmpeg (YouTube o formatos convertidos), que no admite seek nativo.
 */
export function sourceUrl(track: Track, startAt: number, streamed: boolean, audioOnly = false): string {
  const start = Math.floor(startAt)
  if (track.source === 'youtube' && track.videoId) {
    const params = new URLSearchParams()
    if (start > 0) params.set('t', String(start))
    if (track.kind === 'video' && !audioOnly) params.set('v', '1')
    const query = params.toString()
    return `wmedia://youtube/${track.videoId}${query ? `?${query}` : ''}`
  }
  return streamed && start > 0 ? `${track.url}?t=${start}` : track.url
}
