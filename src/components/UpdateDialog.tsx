import { useEffect } from 'react'
import { useT } from '../i18n'
import { Icon } from './Icon'

interface Props {
  version: string
  onClose: () => void
}

/** Aviso de actualizacion descargada, con el estilo de la app. */
export function UpdateDialog({ version, onClose }: Props) {
  const { t } = useT()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="dialog">
      <div className="dialog__box update" role="dialog" aria-label={t('upd.readyTitle')}>
        <div className="update__header">
          <span className="update__icon">
            <Icon name="down" size={20} />
          </span>
          <div>
            <div className="update__title">{t('upd.readyTitle')}</div>
            <div className="update__message">{t('upd.readyMessage', { v: version })}</div>
          </div>
        </div>
        <p className="update__detail">{t('upd.readyDetail')}</p>
        <div className="dialog__actions">
          <button className="dialog__btn" onClick={onClose}>
            {t('upd.later')}
          </button>
          <button
            className="dialog__btn dialog__btn--primary"
            autoFocus
            onClick={() => void window.winmusic.installUpdate()}
          >
            {t('upd.restart')}
          </button>
        </div>
      </div>
    </div>
  )
}
