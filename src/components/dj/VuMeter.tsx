import { useEffect, useRef } from 'react'

interface Props {
  getLevel: () => number
}

const SEGMENTS = 14

/** Medidor de nivel: segmentos que se encienden con la musica (neon -> amarillo -> rojo). */
export function VuMeter({ getLevel }: Props) {
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const segments = Array.from(ref.current?.children ?? []) as HTMLElement[]
    let raf = 0
    let peak = 0
    const tick = () => {
      // Caida suave para que el medidor no parpadee.
      peak = Math.max(getLevel(), peak * 0.9)
      const lit = Math.round(peak * SEGMENTS)
      segments.forEach((s, i) => s.classList.toggle('is-on', SEGMENTS - i <= lit))
      raf = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(raf)
  }, [getLevel])

  return (
    <div className="vu" ref={ref} aria-hidden="true">
      {Array.from({ length: SEGMENTS }, (_, i) => (
        <span
          key={i}
          className={`vu__seg${i < 2 ? ' vu__seg--red' : i < 5 ? ' vu__seg--yellow' : ''}`}
        />
      ))}
    </div>
  )
}
