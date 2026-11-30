import { createElement as h, useEffect, useState } from 'react'

const styleUrl = new URL('./styles.css', import.meta.url).href

/** 详情标签卸载时取消请求，写入由用户操作触发。 */
export function TaskBoard({ commands, signal }) {
  const [tasks, setTasks] = useState([])
  const [title, setTitle] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [request, setRequest] = useState(null)
  useEffect(() => {
    const lifetime = new AbortController()
    const combined = AbortSignal.any([signal, lifetime.signal])
    setRequest(combined)
    void commands.execute('list', {}, { signal: combined })
      .then((items) => { if (!combined.aborted) setTasks(items) })
      .catch((cause) => { if (!combined.aborted) setError(cause.message) })
    return () => lifetime.abort()
  }, [commands, signal])

  const write = async (id, input) => {
    if (!request || request.aborted || busy) return
    setBusy(true)
    setError('')
    try {
      await commands.execute(id, input, { signal: request })
      if (request.aborted) return
      if (id === 'create') setTitle('')
      const items = await commands.execute('list', {}, { signal: request })
      if (!request.aborted) setTasks(items)
    } catch (cause) {
      if (!request.aborted) setError(cause.message)
    } finally {
      if (!request.aborted) setBusy(false)
    }
  }

  return h('section', { className: 'keiko-example-board' },
    h('link', { rel: 'stylesheet', href: styleUrl }),
    h('form', { onSubmit: (event) => { event.preventDefault(); void write('create', { title }) } },
      h('input', { value: title, placeholder: '新任务', maxLength: 200, required: true, onChange: (event) => setTitle(event.target.value) }),
      h('button', { type: 'submit', disabled: busy || !request }, '添加')),
    error && h('p', { role: 'status' }, error),
    ...tasks.map((task) => h('div', { key: task.id },
      h('span', null, task.title),
      h('select', { value: task.status, disabled: busy, 'aria-label': task.title + '的状态',
        onChange: (event) => void write('update', { id: task.id, expectedRevision: task.revision, status: event.target.value }) },
      ...['todo', 'doing', 'done'].map((status) => h('option', { key: status, value: status }, status))))))
}
