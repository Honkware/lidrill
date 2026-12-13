import { attributesModule, classModule, eventListenersModule, init, styleModule } from 'snabbdom'
import { describe, expect, it } from 'vitest'
import { el } from './el'

const patch = init([classModule, attributesModule, styleModule, eventListenersModule])

describe('el', () => {
  it('preserves Tailwind classes containing dots and merges dynamic class flags', () => {
    const mount = document.createElement('div')
    const vnode = el(
      'div',
      'p-3.5 px-3.5 tracking-[-0.025em] grid-cols-[1fr_3.5rem_auto]',
      { class: { 'bg-raised': true, 'p-3.5': false } },
      'hello',
    )
    const patched = patch(mount, vnode)
    const elm = patched.elm as HTMLElement

    expect(elm.classList.contains('px-3.5')).toBe(true)
    expect(elm.classList.contains('tracking-[-0.025em]')).toBe(true)
    expect(elm.classList.contains('grid-cols-[1fr_3.5rem_auto]')).toBe(true)
    expect(elm.classList.contains('bg-raised')).toBe(true)
    expect(elm.classList.contains('p-3.5')).toBe(false)
    expect(elm.classList.contains('p-3')).toBe(false)
    expect(elm.classList.contains('5')).toBe(false)
    expect(elm.textContent).toBe('hello')
  })
})
