import { useRef } from 'react'

interface Props {
  label: string
  value: number
  min: number
  max: number
  /** Valor al hacer doble clic (centro de la perilla). */
  defaultValue: number
  onChange: (value: number) => void
  format: (value: number) => string
  /** Perilla con centro (ganancia, EQ, filtro): en el valor por defecto apunta arriba. */
  bipolar?: boolean
}

const START = -135
const END = 135
/** Pixeles de arrastre vertical para recorrer toda la perilla. */
const DRAG_RANGE = 160
const R = 15

function polar(angle: number, radius: number): [number, number] {
  const rad = ((angle - 90) * Math.PI) / 180
  return [20 + radius * Math.cos(rad), 20 + radius * Math.sin(rad)]
}

function arc(from: number, to: number): string {
  const [x1, y1] = polar(from, R)
  const [x2, y2] = polar(to, R)
  const large = Math.abs(to - from) > 180 ? 1 : 0
  const sweep = to > from ? 1 : 0
  return `M${x1} ${y1}A${R} ${R} 0 ${large} ${sweep} ${x2} ${y2}`
}

/** Perilla giratoria: arrastrar arriba/abajo o rueda del mouse; doble clic la centra. */
export function Knob({ label, value, min, max, defaultValue, onChange, format, bipolar = false }: Props) {
  const dragRef = useRef<{ y: number; value: number } | null>(null)
  const clamp = (v: number) => Math.min(max, Math.max(min, v))
  // Bipolar: el valor por defecto queda arriba al centro aunque el rango no
  // sea simetrico (el EQ va de -26 a +6 dB); cada mitad se recorre aparte.
  const toAngle = (v: number) => {
    if (!bipolar) return START + ((v - min) / (max - min)) * (END - START)
    return v < defaultValue
      ? START * ((defaultValue - v) / (defaultValue - min))
      : END * ((v - defaultValue) / (max - defaultValue))
  }
  const angle = toAngle(value)
  const zeroAngle = toAngle(defaultValue)
  const [px, py] = polar(angle, R - 5)

  return (
    <div className="knob" title={`${label}: ${format(value)}`}>
      <svg
        className="knob__svg"
        viewBox="0 0 40 40"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          dragRef.current = { y: e.clientY, value }
        }}
        onPointerMove={(e) => {
          const drag = dragRef.current
          if (!drag) return
          onChange(clamp(drag.value + ((drag.y - e.clientY) / DRAG_RANGE) * (max - min)))
        }}
        onPointerUp={() => (dragRef.current = null)}
        onPointerCancel={() => (dragRef.current = null)}
        onDoubleClick={() => onChange(defaultValue)}
        onWheel={(e) => onChange(clamp(value - Math.sign(e.deltaY) * ((max - min) / 40)))}
        role="slider"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
      >
        <path className="knob__track" d={arc(START, END)} />
        {Math.abs(angle - zeroAngle) > 0.5 && (
          <path className="knob__value" d={arc(Math.min(zeroAngle, angle), Math.max(zeroAngle, angle))} />
        )}
        <circle className="knob__body" cx="20" cy="20" r="10.5" />
        <line className="knob__pointer" x1="20" y1="20" x2={px} y2={py} />
      </svg>
      <span className="knob__label">{label}</span>
    </div>
  )
}
