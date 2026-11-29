import { attributesModule, classModule, eventListenersModule, init, styleModule, type VNode } from 'snabbdom'
import { describe, expect, it, vi } from 'vitest'
import { Ceval } from '../analysis/ceval'
import { addMove, fromMoves, type Path } from '../analysis/tree'
import { el } from '../el'
import { cevalBox, evalBar, evalWhitePct, treeView, wheelBoard } from './analysis'
import { board, boardScreen } from './ui'

const patch = init([classModule, attributesModule, styleModule, eventListenersModule])

function render(vnode: VNode): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const mounted = patch(host, vnode)
  return mounted.elm as HTMLElement
}

describe('evalBar', () => {
  it('computes Lichess winning-chances percentages with clamping and mate extremes', () => {
    expect(evalWhitePct(undefined)).toBe(50)
    expect(evalWhitePct({ cp: 0 })).toBeCloseTo(50, 1)
    expect(evalWhitePct({ cp: 150 })).toBeGreaterThan(60)
    expect(evalWhitePct({ cp: 5000 })).toBe(95)
    expect(evalWhitePct({ cp: -5000 })).toBe(5)
    expect(evalWhitePct({ mate: 3 })).toBe(100)
    expect(evalWhitePct({ mate: -2 })).toBe(0)
    expect(evalWhitePct({ cp: 10000 })).toBe(100)
    expect(evalWhitePct({ cp: -10000 })).toBe(0)
  })

  it('renders meter attributes, flipped class, and score label', () => {
    const dom = render(evalBar({ cp: 140 }, true))
    expect(dom.classList.contains('eval-bar')).toBe(true)
    expect(dom.classList.contains('flipped')).toBe(true)
    expect(dom.getAttribute('role')).toBe('meter')
    expect(dom.querySelector('.eval-bar-label')?.textContent).toBe('+1.4')
    expect(dom.querySelector('.eval-bar-label')?.classList.contains('white')).toBe(true)
    dom.remove()

    const blackDom = render(evalBar({ mate: -3 }, false))
    expect(blackDom.getAttribute('aria-valuenow')).toBe('0')
    expect(blackDom.querySelector('.eval-bar-label')?.classList.contains('black')).toBe(true)
    blackDom.remove()
  })
})

describe('cevalBox', () => {
  it('renders header score, depth, L/X toggles, and clickable MultiPV rows', () => {
    const ceval = new Ceval(undefined, () => {})
    ceval.enabled = true
    ceval.depth = 18
    ceval.lines = [
      { eval: { cp: 120 }, pv: ['e2e4', 'e7e5'], sans: ['e4', 'e5'], depth: 18 },
      { eval: { cp: 40 }, pv: ['d2d4', 'd7d5'], sans: ['d4', 'd5'], depth: 18 },
    ]
    const toggleEnabled = vi.spyOn(ceval, 'toggleEnabled')
    const toggleThreat = vi.spyOn(ceval, 'toggleThreat')
    const played: string[][] = []

    const dom = render(cevalBox(ceval, ucis => played.push(ucis)))
    expect(dom.querySelector('.ceval-head')).not.toBeNull()
    expect(dom.querySelector('.ceval-depth')?.getAttribute('data-ceval-depth')).toBe('18')
    expect(dom.textContent).toContain('+1.2')
    expect(dom.textContent).toContain('d18')

    const rows = dom.querySelectorAll<HTMLButtonElement>('.pv-row.ceval-pv')
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toContain('e4 e5')
    rows[1].click()
    expect(played).toEqual([['d2d4', 'd7d5']])

    const threatBtn = dom.querySelector<HTMLButtonElement>('button[title="Show threat (X)"]')!
    const engineBtn = dom.querySelector<HTMLButtonElement>('button[title="Toggle engine (L)"]')!
    threatBtn.click()
    engineBtn.click()
    expect(toggleThreat).toHaveBeenCalledTimes(1)
    expect(toggleEnabled).toHaveBeenCalledTimes(1)
    dom.remove()
  })

  it('hides PV rows when engine is off', () => {
    const ceval = new Ceval(undefined, () => {})
    ceval.enabled = false
    ceval.lines = [{ eval: { cp: 80 }, pv: ['e2e4'], sans: ['e4'], depth: 12 }]
    const dom = render(cevalBox(ceval, () => {}))
    expect(dom.textContent).toContain('Off')
    expect(dom.querySelectorAll('.pv-row')).toHaveLength(0)
    dom.remove()
  })
})

describe('treeView', () => {
  it('renders mainline pairs and inline variation rows and jumps to clicked paths', () => {
    const root = fromMoves([
      { san: 'e4', uci: 'e2e4', eval: { cp: 20 } },
      { san: 'e5', uci: 'e7e5', eval: { cp: 15 } },
      { san: 'Nf3', uci: 'g1f3', eval: { cp: 25 } },
    ])
    // Add variation 1... c5 2. Nf3
    const v1 = addMove(root, ['e2e4'], 'c7c5')!
    addMove(root, v1.path, 'g1f3')

    const jumped: Path[] = []
    const dom = render(treeView(root, v1.path, { onJump: p => jumped.push(p), result: '1-0' }))

    expect(dom.querySelectorAll('.mv:not(.empty)')).toHaveLength(3)
    expect(dom.querySelectorAll('.var')).toHaveLength(1)
    const active = dom.querySelector<HTMLButtonElement>('.active')
    expect(active?.textContent).toBe('c5')

    const nf3Var = dom.querySelector<HTMLButtonElement>('button[data-path="e2e4 c7c5 g1f3"]')!
    nf3Var.click()
    expect(jumped).toEqual([['e2e4', 'c7c5', 'g1f3']])
    expect(dom.querySelector('.result')?.textContent).toBe('1-0')
    dom.remove()
  })

  it('renders misses cleanly without raw check/cross glyphs', () => {
    const root = fromMoves([{ san: 'e4', uci: 'e2e4' }])
    const dom = render(treeView(root, ['e2e4'], { onJump: () => {}, misses: ['d4', 'c4'] }))
    expect(dom.textContent).toContain('Missed:')
    expect(dom.textContent).toContain('d4, c4')
    expect(dom.textContent).not.toMatch(/[\u2713\u2717\u2715]/)
    dom.remove()
  })

  it('emits valid root-based paths when startPath does not match any node', () => {
    const root = fromMoves([{ san: 'e4', uci: 'e2e4' }])
    const jumped: Path[] = []
    const dom = render(treeView(root, [], { onJump: p => jumped.push(p), startPath: ['nonexistent'] }))
    const btn = dom.querySelector<HTMLButtonElement>('button[data-path="e2e4"]')!
    expect(btn).not.toBeNull()
    btn.click()
    expect(jumped).toEqual([['e2e4']])
    dom.remove()
  })
})

describe('wheelBoard', () => {
  it('steps forward and back on wheel while respecting canStep and ctrlKey', () => {
    let enabled = true
    const steps: number[] = []
    const dom = render(wheelBoard(el('div', 'board'), () => enabled, d => steps.push(d)))

    dom.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, cancelable: true }))
    dom.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, cancelable: true }))
    dom.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, ctrlKey: true, cancelable: true }))
    enabled = false
    dom.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, cancelable: true }))

    expect(steps).toEqual([1, -1])
    dom.remove()
  })
})

describe('boardScreen', () => {
  it('preserves the live board DOM node when evalBar toggles on and off', () => {
    const mounts: HTMLElement[] = []
    const host = document.createElement('div')
    document.body.appendChild(host)

    const view = (bar: VNode | null) =>
      boardScreen({
        title: 'Drill',
        evalBar: bar,
        board: board('p1', e => mounts.push(e)),
        side: [],
      })

    let vnode = patch(host, view(null))
    const root = vnode.elm as HTMLElement
    const boardElBefore = root.querySelector('.board')
    const cgWrapBefore = root.querySelector('.cg-wrap')
    expect(boardElBefore).not.toBeNull()
    expect(root.querySelector('.eval-bar')).toBeNull()
    expect(mounts).toHaveLength(1)

    vnode = patch(vnode, view(evalBar({ cp: 140 }, false)))
    expect(root.querySelector('.eval-bar')).not.toBeNull()
    expect(root.querySelector('.board')).toBe(boardElBefore)
    expect(root.querySelector('.cg-wrap')).toBe(cgWrapBefore)
    expect(mounts).toHaveLength(1)

    vnode = patch(vnode, view(null))
    expect(root.querySelector('.eval-bar')).toBeNull()
    expect(root.querySelector('.board')).toBe(boardElBefore)
    expect(root.querySelector('.cg-wrap')).toBe(cgWrapBefore)
    expect(mounts).toHaveLength(1)

    root.remove()
  })
})
