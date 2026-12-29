import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useT } from '../../i18n'
import { formatTime } from '../../utils/format'
import { TRACK_DRAG_TYPE } from '../../utils/media'
import { DEGREES_PER_SECOND, DjDeck, TEMPO_RANGE, type DeckId } from '../../audio/djDeck'
import type { Track } from '../../types'
import { Icon } from '../Icon'

interface Props {
  id: DeckId
  deck: DjDeck
  resolveTrack: (id: string) => Track | undefined
}

/** Angulo (grados) del puntero respecto del centro del plato. */
function pointerAngle(e: React.PointerEvent, el: HTMLElement): number {
  const r = el.getBoundingClientRect()
  return (Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)) * 180) / Math.PI
}

/**
 * Plato: vinilo que gira con la musica, pantalla, CUE / PLAY y tempo.
 * Girar el vinilo con el mouse adelanta o retrocede (1 vuelta = 1,8 s, como
 * un disco a 33⅓ rpm); el salto se aplica al soltar.
 */
export function Deck({ id, deck, resolveTrack }: Props) {
  const { t } = useT()
  const snap = useSyncExternalStore(deck.subscribe, deck.getSnapshot)
  const [tempo, setTempo] = useState(0)
  const [dropping, setDropping] = useState(false)
  const platterRef = useRef<HTMLDivElement | null>(null)
  const elapsedRef = useRef<HTMLSpanElement | null>(null)
  const remainRef = useRef<HTMLSpanElement | null>(null)
  const progressRef = useRef<HTMLDivElement | null>(null)
  const jogRef = useRef<{ last: number; delta: number } | null>(null)

  // Giro del vinilo, tiempos y progreso en cada cuadro (sin re-renderizar).
  const duration = snap.duration
  useEffect(() => {
    let raf = 0
    const tick = () => {
      const pos = deck.position
      const drag = jogRef.current?.delta ?? 0
      if (platterRef.current) {
        platterRef.current.style.transform = `rotate(${(pos * DEGREES_PER_SECOND + drag) % 360}deg)`
      }
      if (elapsedRef.current) elapsedRef.current.textContent = formatTime(pos)
      if (remainRef.current) remainRef.current.textContent = `-${formatTime(Math.max(0, duration - pos))}`
      if (progressRef.current) {
        progressRef.current.style.width = `${duration > 0 ? Math.min(100, (pos / duration) * 100) : 0}%`
      }
      raf = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(raf)
  }, [deck, duration])

  const track = snap.track
  const cover = track?.source === 'youtube' && track.videoId ? `https://i.ytimg.com/vi/${track.videoId}/mqdefault.jpg` : null

  const onJogDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!track) return
    e.currentTarget.setPointerCapture(e.pointerId)
    jogRef.current = { last: pointerAngle(e, e.currentTarget), delta: 0 }
  }
  const onJogMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const jog = jogRef.current
    if (!jog) return
    const angle = pointerAngle(e, e.currentTarget)
    // Diferencia en -180..180 para cruzar el borde sin saltos.
    jog.delta += ((angle - jog.last + 540) % 360) - 180
    jog.last = angle
  }
  const onJogUp = () => {
    const jog = jogRef.current
    jogRef.current = null
    if (jog && Math.abs(jog.delta) > 2) deck.seek(deck.position + jog.delta / DEGREES_PER_SECOND)
  }

  return (
    <div
      className={`dj__deck${snap.playing ? ' is-playing' : ''}${dropping ? ' is-dropping' : ''}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(TRACK_DRAG_TYPE)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setDropping(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
      }}
      onDrop={(e) => {
        setDropping(false)
        const dropped = resolveTrack(e.dataTransfer.getData(TRACK_DRAG_TYPE))
        if (!dropped) return
        e.preventDefault()
        void deck.load(dropped)
      }}
    >
      <div className="dj__screen">
        <div className="dj__screen-top">
          <span className="dj__deck-id">{id}</span>
          <span className="dj__title" title={track?.name}>
            {track ? track.name : t('dj.empty')}
          </span>
        </div>
        <div className="dj__screen-times">
          <span ref={elapsedRef}>0:00</span>
          <span className={`dj__tempo-readout${tempo !== 0 ? ' is-active' : ''}`}>
            {tempo > 0 ? '+' : ''}
            {tempo.toFixed(1)} %
          </span>
          <span ref={remainRef}>-0:00</span>
        </div>
        <div
          className="dj__progress"
          onClick={(e) => {
            if (duration <= 0) return
            const r = e.currentTarget.getBoundingClientRect()
            deck.seek(((e.clientX - r.left) / r.width) * duration)
          }}
        >
          <div className="dj__progress-fill" ref={progressRef} />
          {duration > 0 && snap.cue > 0 && (
            <span className="dj__progress-cue" style={{ left: `${(snap.cue / duration) * 100}%` }} />
          )}
        </div>
      </div>

      <div className="dj__deck-body">
        {/* Vinilo con CUE / PLAY centrados debajo; el tempo va a la derecha. */}
        <div className="dj__jog-col">
          <div
            className="dj__jog"
            onPointerDown={onJogDown}
            onPointerMove={onJogMove}
            onPointerUp={onJogUp}
            onPointerCancel={onJogUp}
            title={t('dj.jogHint')}
          >
            <div className="dj__platter" ref={platterRef}>
              <div className="dj__label" style={cover ? { backgroundImage: `url(${cover})` } : undefined}>
                {!cover && <Icon name="note" size={22} />}
              </div>
              <span className="dj__marker" />
            </div>
            {snap.loading && <span className="stage__spinner dj__spinner" />}
          </div>

          <div className="dj__transport">
            <button
              className="dj__btn dj__btn--cue"
              onClick={() => deck.cue()}
              disabled={!track}
              title={t('dj.cueHint')}
            >
              CUE
            </button>
            <button
              className={`dj__btn dj__btn--play${snap.playing ? ' is-active' : ''}`}
              onClick={() => deck.togglePlay()}
              disabled={!track}
              aria-label={snap.playing ? t('ctl.pause') : t('ctl.play')}
              title={snap.playing ? t('ctl.pause') : t('ctl.play')}
            >
              <Icon name={snap.playing ? 'pause' : 'play'} size={20} />
            </button>
          </div>
        </div>

        <input
          className="dj__vslider dj__vslider--tempo"
          type="range"
          min={-TEMPO_RANGE}
          max={TEMPO_RANGE}
          step={0.1}
          value={tempo}
          onChange={(e) => {
            const v = Number(e.target.value)
            setTempo(v)
            deck.setTempo(v)
          }}
          onDoubleClick={() => {
            setTempo(0)
            deck.setTempo(0)
          }}
          aria-label={t('dj.tempo')}
          title={t('dj.tempoHint')}
        />
      </div>
    </div>
  )
}
