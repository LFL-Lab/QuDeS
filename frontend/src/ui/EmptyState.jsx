import './EmptyState.css'

/**
 * What a page shows before there is anything to show: an icon, what is missing and what to do about it.
 *
 * It explains the page at the moment the explanation matters, instead of in a paragraph above the controls.
 *
 * @param {object} props
 * @param {Function} [props.icon] A lucide icon component.
 * @param {string} props.title What is missing.
 * @param {React.ReactNode} [props.children] A line or two on what to do.
 * @param {React.ReactNode} [props.actions] The buttons that do it.
 * @param {string} [props.className] Extra class names.
 * @returns {JSX.Element}
 */
export default function EmptyState({ icon: Icon, title, children, actions, className = '', ...rest }) {
  return (
    <div className={'empty-state' + (className ? ' ' + className : '')} {...rest}>
      {Icon && (
        <span className="empty-state-icon" aria-hidden="true">
          <Icon size={20} />
        </span>
      )}
      <strong className="empty-state-title">{title}</strong>
      {children && <div className="empty-state-text">{children}</div>}
      {actions && <div className="empty-state-actions">{actions}</div>}
    </div>
  )
}
