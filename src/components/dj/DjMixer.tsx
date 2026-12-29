import { forwardRef, useEffect, useImperativeHandle, useState } from 'react'
import { useT } from '../../i18n'
import { DjDeck, type DeckId } from '../../audio/djDeck'
import type { Track } from '../../types'
import { Icon } from '../Icon'
import { Knob } from './Knob'
import { Channel } from './Channel'
import { Deck } from './Deck'

export interface DjMixerHandle {
  load: (deck: DeckId, track: Track) => void
  /** Carga en el plato libre: el vacio, o el que no esta sonando. */
  loadFree: (track: Track) => void
}

interface Props {
  resolveTrack: (id: string) => Track | undefined
  onExit: () => void
}

interface Mixer {
  ctx: AudioContext
  master: GainNode
  decks: Record<DeckId, DjDeck>
}

/** Crossfader de potencia constante: al centro ambos suenan al mismo volumen percibido. */
function crossfadeGains(x: number): [number, number] {
  const angle = ((x + 1) / 2) * (Math.PI / 2)
  return [Math.cos(angle), Math.sin(angle)]
}

/** Modo DJ: dos platos y el mixer, con su propio grafo de audio. */
export const DjMixer = forwardRef<DjMixerHandle, Props>(function DjMixer({ resolveTrack, onExit }, ref) {
  const { t } = useT()
  const [mixer, setMixer] = useState<Mixer | null>(null)
  const [crossfader, setCrossfader] = useState(0)
  const [master, setMaster] = useState(0.9)

  useEffect(() => {
    const ctx = new AudioContext()
    const masterGain = ctx.createGain()
    masterGain.connect(ctx.destination)
    const m: Mixer = {
      ctx,
      master: masterGain,
      decks: { A: new DjDeck(ctx, masterGain), B: new DjDeck(ctx, masterGain) },
    }
    setMixer(m)
    return () => {
      m.decks.A.dispose()
      m.decks.B.dispose()
      void ctx.close()
    }
  }, [])

  useEffect(() => {
    if (!mixer) return
    const [a, b] = crossfadeGains(crossfader)
    mixer.decks.A.setCrossfade(a)
    mixer.decks.B.setCrossfade(b)
  }, [mixer, crossfader])

  useEffect(() => {
    if (mixer) mixer.master.gain.value = master
  }, [mixer, master])

  useImperativeHandle(
    ref,
    () => ({
      load: (id, track) => void mixer?.decks[id].load(track),
      loadFree: (track) => {
        if (!mixer) return
        const a = mixer.decks.A.getSnapshot()
        const b = mixer.decks.B.getSnapshot()
        const target: DeckId = !a.track ? 'A' : !b.track ? 'B' : a.playing && !b.playing ? 'B' : 'A'
        void mixer.decks[target].load(track)
      },
    }),
    [mixer],
  )

  if (!mixer) return null

  return (
    <div className="dj">
      <Deck id="A" deck={mixer.decks.A} resolveTrack={resolveTrack} />

      <div className="dj__mixer">
        <div className="dj__mixer-top">
          <Knob
            label={t('dj.master')}
            value={master}
            min={0}
            max={1}
            defaultValue={0.9}
            format={(v) => `${Math.round(v * 100)} %`}
            onChange={setMaster}
          />
          <button className="dj__exit" onClick={onExit} title={t('dj.exit')} aria-label={t('dj.exit')}>
            <Icon name="dj" size={16} />
          </button>
        </div>
        <div className="dj__channels">
          <Channel deck={mixer.decks.A} />
          <Channel deck={mixer.decks.B} />
        </div>
        <div className="dj__xfader">
          <span>A</span>
          <input
            className="dj__crossfader"
            type="range"
            min={-1}
            max={1}
            step={0.01}
            value={crossfader}
            onChange={(e) => setCrossfader(Number(e.target.value))}
            onDoubleClick={() => setCrossfader(0)}
            aria-label={t('dj.crossfader')}
            title={t('dj.crossfader')}
          />
          <span>B</span>
        </div>
      </div>

      <Deck id="B" deck={mixer.decks.B} resolveTrack={resolveTrack} />
    </div>
  )
})
