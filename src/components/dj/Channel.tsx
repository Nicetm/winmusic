import { useCallback, useState } from 'react'
import { useT } from '../../i18n'
import { DjDeck, EQ_MAX_DB, EQ_MIN_DB, GAIN_RANGE_DB, type EqBand } from '../../audio/djDeck'
import { Knob } from './Knob'
import { VuMeter } from './VuMeter'

interface Props {
  deck: DjDeck
}

const formatDb = (db: number) => `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`
const formatFilter = (v: number) => (Math.abs(v) < 0.02 ? '0' : `${v < 0 ? 'LP' : 'HP'} ${Math.round(Math.abs(v) * 100)} %`)

const BANDS: Array<[EqBand, 'dj.high' | 'dj.mid' | 'dj.low']> = [
  ['high', 'dj.high'],
  ['mid', 'dj.mid'],
  ['low', 'dj.low'],
]

/** Canal del mixer: ganancia, EQ de 3 bandas, filtro, medidor y fader. */
export function Channel({ deck }: Props) {
  const { t } = useT()
  const [gain, setGain] = useState(0)
  const [eq, setEq] = useState<Record<EqBand, number>>({ high: 0, mid: 0, low: 0 })
  const [filter, setFilter] = useState(0)
  const [volume, setVolume] = useState(1)
  const getLevel = useCallback(() => deck.level(), [deck])

  return (
    <div className="dj__channel">
      <Knob
        label={t('dj.gain')}
        value={gain}
        min={-GAIN_RANGE_DB}
        max={GAIN_RANGE_DB}
        defaultValue={0}
        bipolar
        format={formatDb}
        onChange={(v) => {
          setGain(v)
          deck.setGain(v)
        }}
      />
      {BANDS.map(([band, key]) => (
        <Knob
          key={band}
          label={t(key)}
          value={eq[band]}
          min={EQ_MIN_DB}
          max={EQ_MAX_DB}
          defaultValue={0}
          bipolar
          format={formatDb}
          onChange={(v) => {
            setEq((prev) => ({ ...prev, [band]: v }))
            deck.setEq(band, v)
          }}
        />
      ))}
      <Knob
        label={t('dj.filter')}
        value={filter}
        min={-1}
        max={1}
        defaultValue={0}
        bipolar
        format={formatFilter}
        onChange={(v) => {
          setFilter(v)
          deck.setFilter(v)
        }}
      />
      <div className="dj__fader-row">
        <VuMeter getLevel={getLevel} />
        <input
          className="dj__vslider dj__vslider--volume"
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={volume}
          onChange={(e) => {
            const v = Number(e.target.value)
            setVolume(v)
            deck.setVolume(v)
          }}
          aria-label={t('dj.volume')}
          title={`${t('dj.volume')}: ${Math.round(volume * 100)} %`}
        />
      </div>
    </div>
  )
}
