import { describe, expect, it } from 'vitest'
import type { Game, Judgment } from './db'
import { GameView, stepKey } from './gameview'

// Stepping through a reviewed game from the keyboard, with Lichess's keys,
// and from the advice summary's counts.

const key = (k: string, init: KeyboardEventInit = {}) => new KeyboardEvent('keydown', { key: k, ...init })

describe('stepKey', () => {
  it('steps with the arrows and with j and k', () => {
    expect([key('ArrowLeft'), key('k'), key('ArrowRight'), key('j')].map(e => stepKey(e, 5, 40))).toEqual([4, 4, 6, 6])
  })

  it('jumps to the start with up, 0 or home and to the end with down, $ or end', () => {
    expect([key('ArrowUp'), key('0'), key('Home'), key('ArrowDown'), key('$'), key('End')].map(e => stepKey(e, 5, 40))).toEqual([0, 0, 0, 40, 40, 40])
  })

  it("leaves other keys and the browser's shortcuts alone", () => {
    expect([key('x'), key('0', { ctrlKey: true }), key('k', { metaKey: true })].map(e => stepKey(e, 5, 40))).toEqual([undefined, undefined, undefined])
  })

  it('leaves keys typed into a text box or select alone', () => {
    for (const tag of ['textarea', 'input', 'select']) {
      const box = document.createElement(tag)
      document.body.append(box)
      const e = key('j', { bubbles: true })
      let seen: number | undefined = -1
      box.addEventListener('keydown', ev => (seen = stepKey(ev, 5, 40)))
      box.dispatchEvent(e)
      expect(seen).toBeUndefined()
      box.remove()
    }
  })
})

// 1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7#, with White's 2nd and 3rd moves
// marked as mistakes and Black's Nf6 as the blunder it is
function game(color: 'white' | 'black'): Game {
  const line: [string, string, Judgment?][] = [
    ['e4', 'e2e4'], ['e5', 'e7e5'], ['Bc4', 'f1c4', 'mistake'], ['Nc6', 'b8c6'],
    ['Qh5', 'd1h5', 'mistake'], ['Nf6', 'g8f6', 'blunder'], ['Qxf7#', 'h5f7'],
  ]
  const moves = line.map(([san, uci, judg]) => ({ san, uci, judg }))
  return { id: 'maia:1', color, result: color === 'white' ? 'win' : 'loss', moves, analyzedAt: 1 } as Game
}

describe('GameView advice', () => {
  it("counts only the player's own moves", () => {
    const v = new GameView(game('white'), () => {})
    expect([v.judged('mistake'), v.judged('blunder')]).toEqual([[3, 5], []])
    expect(new GameView(game('black'), () => {}).judged('blunder')).toEqual([6])
  })

  it('steps to the next move with that judgment and wraps round to the first', () => {
    const v = new GameView(game('white'), () => {})
    const seen = [1, 2, 3].map(() => (v.nextJudged('mistake'), v.ply))
    expect(seen).toEqual([3, 5, 3])
  })

  it('stays put when the player has none', () => {
    const v = new GameView(game('white'), () => {}, 4)
    v.nextJudged('inaccuracy')
    expect(v.ply).toBe(4)
  })
})

describe('GameView interactive analysis', () => {
  const mockEngine = () => {
    const calls: { fen: string; stopped: boolean }[] = []
    const engine = {
      stream(fen: string) {
        const entry = { fen, stopped: false }
        calls.push(entry)
        return { stop: () => { entry.stopped = true } }
      },
    }
    return { engine: engine as unknown as ConstructorParameters<typeof GameView>[3], calls }
  }

  it('plays interactive variations without truncating mainline and supports playLine and goPath', () => {
    const v = new GameView(game('white'), () => {}, 2)
    expect(v.move('g1', 'f3')).toBe(true)
    expect(v.path).toEqual(['e2e4', 'e7e5', 'g1f3'])
    // Mainline move 3 (Bc4) is preserved as children[0]
    expect(v.root.children[0].children[0].children.map(c => c.id)).toEqual(['f1c4', 'g1f3'])

    v.playLine(['b8c6', 'f1b5'])
    expect(v.path).toEqual(['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5'])
    v.goPath(['e2e4'])
    expect(v.ply).toBe(1)
  })

  it('auto-promotes pawns reaching the 8th rank to queen', () => {
    const promoGame = {
      id: 'g:promo',
      color: 'white',
      result: 'win',
      moves: [
        { san: 'e4', uci: 'e2e4' },
        { san: 'd5', uci: 'd7d5' },
        { san: 'exd5', uci: 'e4d5' },
        { san: 'Nf6', uci: 'g8f6' },
        { san: 'd6', uci: 'd5d6' },
        { san: 'Nc6', uci: 'b8c6' },
        { san: 'dxc7', uci: 'd6c7' },
        { san: 'Rb8', uci: 'a8b8' },
      ],
    } as Game
    const v = new GameView(promoGame, () => {}, 8)
    expect(v.move('c7', 'b8')).toBe(true)
    expect(v.node.uci).toBe('c7b8q')
    expect(v.node.san).toBe('cxb8=Q')
  })

  it('handles L, X, F, and arrow shortcuts while respecting typing targets and stops Ceval on destroy', () => {
    localStorage.setItem('lidrill.ceval', '1')
    const { engine, calls } = mockEngine()
    const v = new GameView(game('white'), () => {}, 1, engine)
    const host = document.createElement('div')
    document.body.appendChild(host)
    v.mount(host)

    expect(calls).toHaveLength(1)
    expect(v.flipped).toBe(false)

    window.dispatchEvent(key('f'))
    expect(v.flipped).toBe(true)

    window.dispatchEvent(key('ArrowRight'))
    expect(v.ply).toBe(2)

    window.dispatchEvent(key('x'))
    expect(v.ceval.threat).toBe(true)

    window.dispatchEvent(key('l'))
    expect(v.ceval.enabled).toBe(false)

    // Typing target is ignored
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true }))
    expect(v.flipped).toBe(true)
    input.remove()

    v.destroy()
    expect(calls.every(c => c.stopped)).toBe(true)
    host.remove()
  })

  it('does not restart Ceval or wipe lines on boundary navigation at root or tip', () => {
    localStorage.setItem('lidrill.ceval', '1')
    const calls: { fen: string; stopped: boolean; emit: (lines: { eval: { cp: number }; pv: string[]; depth: number; multipv: number }[], depth: number) => void }[] = []
    const engine = {
      stream(fen: string, _opts: unknown, onUpdate: (lines: { eval: { cp: number }; pv: string[]; depth: number; multipv: number }[], depth: number) => void) {
        const entry = { fen, stopped: false, emit: onUpdate }
        calls.push(entry)
        return { stop: () => { entry.stopped = true } }
      },
    } as unknown as ConstructorParameters<typeof GameView>[3]

    const v = new GameView(game('white'), () => {}, 0, engine)
    const host = document.createElement('div')
    document.body.appendChild(host)
    v.mount(host)

    expect(calls).toHaveLength(1)
    calls[0].emit([{ eval: { cp: 30 }, pv: ['e2e4'], depth: 15, multipv: 1 }], 15)
    expect(v.ceval.depth).toBe(15)
    expect(v.ceval.lines).toHaveLength(1)

    // No-op boundary navigation at root
    window.dispatchEvent(key('ArrowLeft'))
    window.dispatchEvent(key('Home'))
    v.goPath([])
    expect(calls).toHaveLength(1)
    expect(calls[0].stopped).toBe(false)
    expect(v.ceval.depth).toBe(15)
    expect(v.ceval.lines).toHaveLength(1)

    // Jump to tip (move 7, mate is terminal so use ply 6 before mate)
    v.go(5)
    expect(calls).toHaveLength(2)
    // Add a side variation tip and emit on it
    v.move('e5', 'd4')
    v.goPath(['e2e4', 'e7e5'])
    const tipCalls = calls.length
    calls.at(-1)!.emit([{ eval: { cp: 10 }, pv: ['g1f3'], depth: 14, multipv: 1 }], 14)
    v.goPath(['e2e4', 'e7e5'])
    expect(calls).toHaveLength(tipCalls)
    expect(v.ceval.depth).toBe(14)

    // Jump to actual branch tip and press ArrowRight / End
    window.dispatchEvent(key('End'))
    const endCalls = calls.length
    window.dispatchEvent(key('ArrowRight'))
    window.dispatchEvent(key('End'))
    expect(calls).toHaveLength(endCalls)

    v.destroy()
    host.remove()
  })
})

