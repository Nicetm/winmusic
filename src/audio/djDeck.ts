import type { Track } from '../types'
import { sourceUrl } from '../utils/media'

export type DeckId = 'A' | 'B'
export type EqBand = 'high' | 'mid' | 'low'

/** Rango del fader de tempo, en porcentaje (como una tornamesa: ±8 %). */
export const TEMPO_RANGE = 8
/** EQ de cada canal: hasta -26 dB corta la banda casi por completo. */
export const EQ_MIN_DB = -26
export const EQ_MAX_DB = 6
export const GAIN_RANGE_DB = 12
/** Un vinilo a 33⅓ rpm gira 200 grados por segundo. */
export const DEGREES_PER_SECOND = 200

const EQ_FREQ: Record<EqBand, number> = { low: 250, mid: 1000, high: 4000 }

export interface DeckSnapshot {
  track: Track | null
  playing: boolean
  loading: boolean
  duration: number
  /** Punto marcado con CUE, en segundos. */
  cue: number
}

function dbToGain(db: number): number {
  return Math.pow(10, db / 20)
}

/**
 * Un plato del modo DJ: su propio reproductor y su cadena de audio
 * (ganancia -> EQ de 3 bandas -> filtro -> fader -> crossfader).
 * Los streams de ffmpeg (YouTube, formatos convertidos) no admiten seek
 * nativo: se reinician desde el segundo pedido y se suma ese desfase.
 */
export class DjDeck {
  private readonly el = new Audio()
  private readonly source: MediaElementAudioSourceNode
  private readonly trim: GainNode
  private readonly eq: Record<EqBand, BiquadFilterNode>
  private readonly filter: BiquadFilterNode
  private readonly fader: GainNode
  private readonly xfade: GainNode
  private readonly analyser: AnalyserNode
  private readonly levelData: Uint8Array<ArrayBuffer>
  private streamed = false
  private offset = 0
  private loadToken = 0
  private snapshot: DeckSnapshot = { track: null, playing: false, loading: false, duration: 0, cue: 0 }
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly ctx: AudioContext,
    destination: AudioNode,
  ) {
    this.el.crossOrigin = 'anonymous'
    this.el.preload = 'auto'
    // Como en una tornamesa: al cambiar el tempo cambia tambien el tono.
    this.el.preservesPitch = false

    this.source = ctx.createMediaElementSource(this.el)
    this.trim = ctx.createGain()
    const band = (type: BiquadFilterType, freq: number) => {
      const f = ctx.createBiquadFilter()
      f.type = type
      f.frequency.value = freq
      f.gain.value = 0
      return f
    }
    this.eq = {
      low: band('lowshelf', EQ_FREQ.low),
      mid: band('peaking', EQ_FREQ.mid),
      high: band('highshelf', EQ_FREQ.high),
    }
    this.eq.mid.Q.value = 0.8
    this.filter = ctx.createBiquadFilter()
    this.filter.Q.value = 0.9
    this.setFilter(0)
    this.fader = ctx.createGain()
    this.analyser = ctx.createAnalyser()
    this.analyser.fftSize = 1024
    this.levelData = new Uint8Array(new ArrayBuffer(this.analyser.fftSize))
    this.xfade = ctx.createGain()

    this.source
      .connect(this.trim)
      .connect(this.eq.low)
      .connect(this.eq.mid)
      .connect(this.eq.high)
      .connect(this.filter)
      .connect(this.fader)
      .connect(this.analyser)
      .connect(this.xfade)
      .connect(destination)

    this.el.addEventListener('play', () => this.update({ playing: true }))
    this.el.addEventListener('pause', () => this.update({ playing: false }))
    this.el.addEventListener('ended', () => this.update({ playing: false }))
    this.el.addEventListener('canplay', () => this.update({ loading: false }))
    this.el.addEventListener('error', () => this.update({ loading: false, playing: false }))
    this.el.addEventListener('loadedmetadata', () => {
      if (!this.streamed && Number.isFinite(this.el.duration)) this.update({ duration: this.el.duration })
    })
  }

  // --- Suscripcion (useSyncExternalStore) ---
  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  getSnapshot = (): DeckSnapshot => this.snapshot

  private update(partial: Partial<DeckSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...partial }
    for (const l of this.listeners) l()
  }

  /** Segundo real de la cancion (incluye el desfase de los streams). */
  get position(): number {
    return this.el.currentTime + this.offset
  }

  async load(track: Track): Promise<void> {
    const token = ++this.loadToken
    this.el.pause()
    this.update({ track, playing: false, loading: true, duration: track.duration ?? 0, cue: 0 })
    let streamed = track.source === 'youtube'
    let duration = track.duration ?? 0
    if (track.source === 'local') {
      try {
        const probe = await window.winmusic.probeMedia(track.path)
        streamed = !probe.nativePlayable
        if (streamed && probe.duration) duration = probe.duration
      } catch (err) {
        // Sin datos se intenta directo; si no existe, el elemento avisa con 'error'.
        console.warn('[winmusic] no se pudo analizar el archivo:', err)
      }
    }
    if (token !== this.loadToken) return
    this.streamed = streamed
    this.update({ duration })
    this.setSource(track, 0)
  }

  private setSource(track: Track, start: number): void {
    this.offset = this.streamed ? Math.floor(start) : 0
    this.el.src = sourceUrl(track, start, this.streamed, true)
    this.el.load()
  }

  play(): void {
    if (!this.snapshot.track) return
    void this.ctx.resume()
    // play() rechaza con AbortError si una carga nueva lo interrumpe.
    this.el.play().catch(() => undefined)
  }

  pause(): void {
    this.el.pause()
  }

  togglePlay(): void {
    if (this.el.paused) this.play()
    else this.pause()
  }

  seek(time: number): void {
    const { track, duration } = this.snapshot
    if (!track) return
    const target = Math.max(0, duration > 0 ? Math.min(time, duration - 0.5) : time)
    if (!this.streamed) {
      this.el.currentTime = target
      return
    }
    const wasPlaying = !this.el.paused
    this.update({ loading: true })
    this.setSource(track, target)
    if (wasPlaying) this.el.addEventListener('canplay', () => this.play(), { once: true })
  }

  /** CUE: en pausa marca el punto actual; sonando vuelve a el y se detiene. */
  cue(): void {
    if (!this.snapshot.track) return
    if (this.el.paused) {
      this.update({ cue: this.position })
      return
    }
    this.pause()
    this.seek(this.snapshot.cue)
  }

  setTempo(percent: number): void {
    const rate = 1 + percent / 100
    this.el.defaultPlaybackRate = rate
    this.el.playbackRate = rate
  }

  setEq(bandName: EqBand, db: number): void {
    this.eq[bandName].gain.value = db
  }

  setGain(db: number): void {
    this.trim.gain.value = dbToGain(db)
  }

  /**
   * Filtro de una perilla: al centro no hace nada, a la izquierda corta los
   * agudos (suena apagado) y a la derecha corta los graves (suena delgado).
   */
  setFilter(value: number): void {
    const nyquist = this.ctx.sampleRate / 2
    if (Math.abs(value) < 0.02) {
      this.filter.type = 'lowpass'
      this.filter.frequency.value = nyquist
    } else if (value < 0) {
      this.filter.type = 'lowpass'
      this.filter.frequency.value = 20000 * Math.pow(200 / 20000, -value)
    } else {
      this.filter.type = 'highpass'
      this.filter.frequency.value = 20 * Math.pow(5000 / 20, value)
    }
  }

  setVolume(value: number): void {
    this.fader.gain.value = value
  }

  setCrossfade(gain: number): void {
    this.xfade.gain.value = gain
  }

  /** Nivel de salida del canal (0..1), para el medidor. */
  level(): number {
    this.analyser.getByteTimeDomainData(this.levelData)
    let sum = 0
    for (const v of this.levelData) {
      const x = (v - 128) / 128
      sum += x * x
    }
    return Math.min(1, Math.sqrt(sum / this.levelData.length) * 2.5)
  }

  dispose(): void {
    this.loadToken++
    this.listeners.clear()
    this.el.pause()
    this.el.removeAttribute('src')
    this.el.load()
    this.source.disconnect()
    this.xfade.disconnect()
  }
}
