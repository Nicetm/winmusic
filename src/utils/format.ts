/**
 * Interpreta un tiempo escrito: "1:25", "1:02:30" o "85" (segundos).
 * Devuelve null si el texto no es un tiempo valido.
 */
export function parseTime(text: string): number | null {
  const parts = text.trim().split(':')
  if (parts.length > 3 || parts.some((p) => !/^\d+$/.test(p))) return null
  // Minutos y segundos tras ":" no pueden pasar de 59.
  if (parts.slice(1).some((p) => Number(p) > 59)) return null
  return parts.reduce((acc, p) => acc * 60 + Number(p), 0)
}

export function formatTime(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}
