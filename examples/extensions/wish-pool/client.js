import { createElement as h, useEffect, useState } from 'react'

/** 设置区绑定当前渲染和插件信号，随区块关闭取消读写请求。 */
function WishPool({ commands, signal, theme, locale }) {
  const [wishes, setWishes] = useState([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [request, setRequest] = useState(null)
  useEffect(() => {
    const lifetime = new AbortController()
    const combined = AbortSignal.any([signal, lifetime.signal])
    setRequest(combined)
    void commands.execute('list', {}, { signal: combined }).then((items) => {
      if (!combined.aborted) setWishes(items)
    }).catch((cause) => { if (!combined.aborted) setError(cause.message) })
    return () => lifetime.abort()
  }, [commands, signal])

  const submit = async (event) => {
    event.preventDefault()
    if (!request || request.aborted || busy) return
    setBusy(true)
    setError('')
    try {
      const wish = await commands.execute('create', { text }, { signal: request })
      if (request.aborted) return
      setText('')
      setWishes((items) => [...items, wish])
    } catch (cause) {
      if (!request.aborted) setError(cause.message)
    } finally {
      if (!request.aborted) setBusy(false)
    }
  }
  return h('section', { lang: locale, 'data-theme': theme },
    h('form', { onSubmit: submit },
      h('input', { value: text, required: true, maxLength: 500, placeholder: '我的愿望', onChange: (event) => setText(event.target.value) }),
      h('button', { type: 'submit', disabled: busy || !request }, '许愿')),
    error && h('p', { role: 'status' }, error),
    h('ul', null, ...wishes.map((wish) => h('li', { key: wish.id }, wish.text))))
}

/** 设置区使用宿主共享 React，无需创建独立渲染根。 */
export function activate({ ui, commands, signal }) {
  ui.registerView({ slot: 'settings.section', contractVersion: 1, id: 'board', title: '许愿池',
    component: (props) => h(WishPool, { ...props, commands, signal }) })
}
