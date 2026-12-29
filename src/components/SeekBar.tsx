import { useEffect, useRef, useState } from 'react'
import { formatTime, parseTime } from '../utils/format'
import { useT } from '../i18n'

interface Props {
  currentTime: number
  duration: number
  onSeek: (time: number) => void
}

/**
 * Mientras se arrastra solo se muestra la posicion; el salto se aplica una
 * sola vez al terminar. En los streams cada salto reinicia la conversion.
 */
export function SeekBar({ currentTime, duration, onSeek }: Props) {
  const { t } = useT()
  const rangeRef = useRef<HTMLInputElement | null>(null)
  const [dragValue, setDragValue] = useState<number | null>(null)
  const [hover, setHover] = useState<{ x: number; time: number } | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [invalid, setInvalid] = useState(false)
  const max = duration > 0 ? duration : 0
  const shown = dragValue ?? currentTime

  // Arrastre: empieza al presionar sobre la barra y termina al soltar el
  // mouse en cualquier parte de la ventana; ahi se salta una sola vez. Los
  // eventos `input` fuera de un arrastre (Chromium puede emitir uno despues
  // de soltar) se ignoran: antes guardaban un valor que se aplicaba en el
  // siguiente clic, y la cancion volvia al punto anterior.
  const draggingRef = useRef(false)
  const onSeekRef = useRef(onSeek)
  onSeekRef.current = onSeek
  useEffect(() => {
    const range = rangeRef.current
    if (!range) return
    const endDrag = () => {
      if (!draggingRef.current) return
      draggingRef.current = false
      setDragValue(null)
      onSeekRef.current(Number(range.value))
      // Sin foco, las flechas vuelven a adelantar/retroceder 5 s.
      range.blur()
    }
    window.addEventListener('pointerup', endDrag)
    window.addEventListener('pointercancel', endDrag)
    return () => {
      window.removeEventListener('pointerup', endDrag)
      window.removeEventListener('pointercancel', endDrag)
    }
  }, [])

  const onDrag = (value: number) => {
    if (draggingRef.current) setDragValue(value)
  }

  // Las teclas no mueven la barra (no habria arrastre que terminar); para un
  // tiempo exacto esta el campo de tiempo.
  const onRangeKeyDown = (e: React.KeyboardEvent) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      e.preventDefault()
    }
  }

  // Tiempo bajo el cursor, para apuntar antes de hacer clic.
  const onPointerMove = (e: React.PointerEvent<HTMLInputElement>) => {
    if (max === 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
    setHover({ x: e.clientX - rect.left, time: ratio * max })
  }

  // Escribir un tiempo exacto (clic en el tiempo actual).
  const startEditing = () => {
    if (max === 0) return
    setInvalid(false)
    setEditing(formatTime(currentTime))
  }
  const submitEditing = () => {
    if (editing === null) return
    const time = parseTime(editing)
    if (time === null || time > max) {
      setInvalid(true)
      return
    }
    onSeek(time)
    setEditing(null)
  }

  return (
    <div className="seekbar">
      {editing !== null ? (
        <input
          className={`seekbar__edit${invalid ? ' is-invalid' : ''}`}
          value={editing}
          autoFocus
          onFocus={(e) => e.target.select()}
          onChange={(e) => {
            setEditing(e.target.value)
            setInvalid(false)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submitEditing()
            else if (e.key === 'Escape') setEditing(null)
          }}
          onBlur={() => setEditing(null)}
          aria-label={t('ctl.goToTime')}
          title={t('ctl.goToTimeHint')}
        />
      ) : (
        <button
          className="seekbar__time seekbar__time--btn"
          onClick={startEditing}
          disabled={max === 0}
          title={t('ctl.goToTime')}
        >
          {formatTime(shown)}
        </button>
      )}
      <div className="seekbar__track">
        <input
          ref={rangeRef}
          className="seekbar__range"
          type="range"
          min={0}
          max={max}
          step={0.1}
          value={Math.min(shown, max)}
          disabled={max === 0}
          onPointerDown={() => (draggingRef.current = true)}
          onChange={(e) => onDrag(Number(e.target.value))}
          onKeyDown={onRangeKeyDown}
          onPointerMove={onPointerMove}
          onPointerLeave={() => setHover(null)}
          aria-label={t('ctl.position')}
        />
        {hover && (
          <span className="seekbar__hover" style={{ left: hover.x }}>
            {formatTime(dragValue ?? hover.time)}
          </span>
        )}
      </div>
      <span className="seekbar__time">{formatTime(duration)}</span>
    </div>
  )
}
