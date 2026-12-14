const inject = ['slots', 'sessions', 'conversation']

function apply(ctx) {
  // A hot reload must not leave the previous generation's rules in the page:
  // the old sheet wins for equal selectors and would keep an outdated chat look.
  if (typeof document.querySelectorAll === 'function') {
    for (const stale of document.querySelectorAll('style[data-plugin="dsh-reader"]')) stale.remove()
  }
  const style = document.createElement('style')
  style.setAttribute('data-plugin', 'dsh-reader')
  style.textContent = READER_CSS
  document.head.appendChild(style)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => style.remove(), 'reader styles')
  }
  // DSH 0.2.x accepts openView(view, focus: string), so the drawer's
  // "open in conversation" button can switch straight to the chat view.
  // DSH 0.3.x takes a ConversationFocus object and requires the target view to
  // declare accepts; chat does not, so openView('chat', '') becomes a silent
  // no-op. Only wire the button on 0.2.x; app.js hides it when openView is not
  // a function. Missing/bootstrap values are treated as 0.3.x so no dead
  // button is shown.
  function canJumpToConversation() {
    const version = typeof window !== 'undefined' ? window.__DSH_BOOT__?.release?.version : undefined
    return typeof version === 'string' && /^0\.2\./.test(version)
  }
  // The reader panel resolves durable message images itself (the standard
  // conversation props only carry attachment refs), so pass the client Session
  // object layer down as a prop instead of making it a module dependency.
  const View = (props) =>
    React.createElement(ReaderRoot, {
      ...props,
      sessions: ctx.sessions,
      conversation: ctx.conversation,
      ...(canJumpToConversation() ? {} : { openView: undefined }),
    })
  ctx.slots.inject('conversation.view', () =>
    ctx.slots.register(
      {
        name: 'conversation.view',
        id: 'reader',
        order: 20,
        label: () => t('view.label'),
      },
      View,
    ),
  )
}
