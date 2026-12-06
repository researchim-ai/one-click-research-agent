import appIcon from '../../build/icons/icon.svg'

export const APP_DISPLAY_NAME = 'One-Click Research Agent'

/** Use the packaged application's artwork everywhere the product identifies itself. */
export function AppBrand({ className = '', caption, iconSize = 18 }: {
  className?: string
  caption?: string
  iconSize?: number
}) {
  return <span className={`inline-flex items-center gap-2 ${className}`}>
    <img src={appIcon} width={iconSize} height={iconSize} alt="" aria-hidden="true" draggable={false} className="shrink-0" />
    <span>
      <span className="block">{APP_DISPLAY_NAME}</span>
      {caption && <span className="setup-brand-caption">{caption}</span>}
    </span>
  </span>
}
