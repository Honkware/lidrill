import type { VNode } from 'snabbdom'
import type { Ceval } from '../analysis/ceval'
import { winningChances } from '../analysis/judge'
import { nodeAt, type AnalysisNode, type Path } from '../analysis/tree'
import type { Eval } from '../db'
import { el } from '../el'
import { evalText } from './moves'
import { icon, judgMark } from './ui'

export function evalWhitePct(ev?: Eval): number {
  if (!ev) return 50
  if (ev.mate !== undefined) return ev.mate > 0 ? 100 : ev.mate < 0 ? 0 : 50
  if (ev.cp === undefined) return 50
  if (ev.cp >= 10000) return 100
  if (ev.cp <= -10000) return 0
  const pct = ((winningChances(ev) + 1) / 2) * 100
  return Math.max(5, Math.min(95, pct))
}

function evalBarLabel(ev: Eval): string {
  if (ev.mate !== undefined) return evalText(ev)
  if (ev.cp === undefined || Math.abs(ev.cp) >= 10000) return ''
  if (Math.abs(ev.cp) >= 1000) {
    const p = Math.max(-99, Math.min(99, Math.round(ev.cp / 100)))
    return (p > 0 ? '+' : '') + String(p).replace('-', '−')
  }
  return evalText(ev)
}

export function evalBar(ev?: Eval, flipped = false, fallback?: Eval): VNode {
  const active = ev ?? fallback
  const pct = evalWhitePct(active)
  const label = active ? evalBarLabel(active) : ''
  const whiteAdv = pct >= 50
  return el(
    'div',
    'eval-bar',
    {
      class: { flipped },
      attrs: {
        role: 'meter',
        'aria-label': 'Evaluation',
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': String(Math.round(pct)),
        'data-pct': pct.toFixed(1),
      },
    },
    [
      el('div', 'eval-bar-white', { style: { '--pct': (pct / 100).toFixed(4) } }),
      label ? el('span', `eval-bar-label ${whiteAdv ? 'white' : 'black'}`, label) : null,
    ],
  )
}

function formatPv(sans: string[], fen?: string): string {
  if (!fen || !sans.length) return sans.join(' ')
  const parts = fen.trim().split(/\s+/)
  const turn = parts[1]
  if (turn !== 'w' && turn !== 'b') return sans.join(' ')
  const parsed = Number.parseInt(parts[5] ?? '1', 10)
  let moveNo = Number.isFinite(parsed) && parsed > 0 ? parsed : 1
  let white = turn === 'w'
  const out: string[] = []
  for (let i = 0; i < sans.length; i++) {
    if (white) {
      out.push(`${moveNo}. ${sans[i]}`)
    } else if (i === 0) {
      out.push(`${moveNo}... ${sans[i]}`)
      moveNo++
    } else {
      out.push(sans[i])
      moveNo++
    }
    white = !white
  }
  return out.join(' ')
}

export function cevalBox(ceval: Ceval, onPlayLine: (ucis: string[]) => void, fen?: string): VNode {
  const top = ceval.lines[0]
  const scoreText = !ceval.enabled ? 'Off' : top ? evalText(top.eval) || (top.eval.cp && top.eval.cp >= 10000 ? '1-0' : top.eval.cp && top.eval.cp <= -10000 ? '0-1' : '0.0') : ceval.searching ? '...' : '-'

  const threatBtn = ceval.enabled
    ? el(
        'button',
        'inline-flex min-h-11 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors sm:min-h-8',
        {
          attrs: { type: 'button', title: 'Show threat (X)', 'aria-pressed': String(ceval.threat) },
          class: {
            'bg-accent': ceval.threat,
            'text-accent-ink': ceval.threat,
            border: !ceval.threat,
            'border-line': !ceval.threat,
            'bg-raised': !ceval.threat,
            'text-dim': !ceval.threat,
            'hover:bg-hover': !ceval.threat,
            'active:bg-press': !ceval.threat,
          },
          on: { click: () => ceval.toggleThreat() },
        },
        [icon('target', 15), 'Threat'],
      )
    : null

  const engineSwitch = el(
    'button',
    'inline-flex min-h-11 items-center gap-2 rounded-md px-1.5 text-xs font-medium transition-colors hover:bg-hover active:bg-press sm:min-h-8',
    {
      attrs: {
        type: 'button',
        role: 'switch',
        'aria-checked': String(ceval.enabled),
        title: 'Toggle engine (L)',
      },
      on: { click: () => ceval.toggleEnabled() },
    },
    [
      el('span', ceval.enabled ? 'text-fg' : 'text-dim', 'Engine'),
      el(
        'span',
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors',
        {
          class: {
            'border-accent': ceval.enabled,
            'bg-accent': ceval.enabled,
            'border-line-strong': !ceval.enabled,
            'bg-raised': !ceval.enabled,
          },
        },
        [
          el('span', 'inline-block size-3.5 rounded-full transition-transform', {
            class: {
              'translate-x-4': ceval.enabled,
              'bg-bg': ceval.enabled,
              'translate-x-0.5': !ceval.enabled,
              'bg-dim': !ceval.enabled,
            },
          }),
        ],
      ),
    ],
  )

  const header = el('div', 'ceval-head flex items-center gap-2 px-3 py-1.5', [
    el(
      'span',
      'inline-flex min-w-12 items-center justify-center rounded-md border border-line bg-raised/80 px-1.5 py-0.5 font-mono text-xs font-bold tabular-nums',
      { class: { 'text-dim': !ceval.enabled } },
      scoreText,
    ),
    ceval.enabled && ceval.depth > 0
      ? el('span', 'ceval-depth font-mono text-xs tabular-nums text-dim', { attrs: { 'data-ceval-depth': String(ceval.depth) } }, `d${ceval.depth}`)
      : null,
    el('div', 'ml-auto flex items-center gap-1.5', [threatBtn, engineSwitch]),
  ])

  if (!ceval.enabled) return el('div', 'ceval-box', [header])

  const rows: VNode[] = ceval.lines.slice(0, 3).map(line => {
    const lineEval = evalText(line.eval)
    const ucis = line.sans.length ? line.pv.slice(0, line.sans.length) : line.pv
    const movesText = formatPv(line.sans, fen)
    return el(
      'button',
      'pv-row ceval-pv group flex w-full cursor-pointer items-baseline gap-2.5 border-l-2 border-transparent px-3 py-1.5 text-left text-xs transition-colors hover:border-accent/60 hover:bg-hover active:bg-press disabled:cursor-default disabled:opacity-60',
      {
        attrs: { type: 'button', disabled: !ucis.length, ...(ucis.length ? { title: 'Play first move' } : {}) },
        on: { click: () => ucis.length && onPlayLine(ucis) },
      },
      [
        el('span', 'w-12 shrink-0 rounded bg-raised/75 px-1 py-0.5 text-center font-mono text-xs font-semibold tabular-nums text-fg', lineEval || '-'),
        el('span', 'min-w-0 flex-1 truncate text-fg/85 transition-colors group-hover:text-fg', movesText),
      ],
    )
  })

  if (!rows.length && ceval.searching) {
    rows.push(el('p', 'px-3 py-1.5 text-xs text-dim', 'Analyzing...'))
  }

  return el('div', 'ceval-box', [
    header,
    rows.length ? el('div', 'divide-y divide-line border-t border-line', rows) : null,
  ])
}

let treeClicked = false

function scrollActive(box: HTMLElement, atStart: boolean) {
  if (atStart) {
    box.scrollTop = 0
    return
  }
  const active = box.querySelector<HTMLElement>('.active')
  if (active) box.scrollTop = active.offsetTop - box.offsetHeight / 2 + active.offsetHeight / 2
}

export function treeView(
  root: AnalysisNode,
  path: Path,
  opts: { onJump: (path: Path) => void; result?: string; startPath?: Path; misses?: string[] },
): VNode {
  const basePath = opts.startPath ?? []
  const found = nodeAt(root, basePath)
  const baseNode = found ?? root
  const effectiveBase = found ? basePath : []
  const activeKey = path.join(' ')

  const moveBtn = (node: AnalysisNode, movePath: Path, inline: boolean): VNode => {
    const isActive = movePath.join(' ') === activeKey
    const ev = !inline && node.eval ? evalText(node.eval) : ''
    return el(
      'button',
      `${inline ? 'var-mv' : 'mv'} ${node.judg ?? ''}`,
      {
        attrs: { type: 'button', 'data-path': movePath.join(' ') },
        class: {
          active: isActive,
          book: !!node.book,
          'text-accent': !!node.mark && !isActive,
          'text-dim': !!node.solution && !isActive,
        },
        on: {
          click: () => {
            treeClicked = true
            opts.onJump(movePath)
          },
        },
      },
      [node.san ?? '', node.judg ? el('span', 'glyph', judgMark[node.judg]) : null, ev ? el('span', 'ev', ev) : null],
    )
  }

  const renderVariation = (branchNode: AnalysisNode, branchPath: Path): (VNode | string)[] => {
    const out: (VNode | string)[] = []
    let cur: AnalysisNode | undefined = branchNode
    let curPath = branchPath
    let forceNum = true
    while (cur) {
      if (cur.ply % 2 === 1) out.push(el('span', 'text-dim', `${Math.ceil(cur.ply / 2)}.`))
      else if (forceNum) out.push(el('span', 'text-dim', `${cur.ply / 2}...`))
      out.push(moveBtn(cur, curPath, true))
      forceNum = false
      if (cur.children.length > 1) {
        for (const alt of cur.children.slice(1)) {
          out.push(el('span', 'var-sub', ['(', ...renderVariation(alt, [...curPath, alt.id]), ')']))
        }
        forceNum = true
      }
      const next: AnalysisNode | undefined = cur.children[0]
      if (!next) break
      curPath = [...curPath, next.id]
      cur = next
    }
    return out
  }

  const cells: VNode[] = []
  let cur = baseNode
  let curPath = [...effectiveBase]
  let openRow = false

  while (cur.children[0]) {
    const main = cur.children[0]
    const mainPath = [...curPath, main.id]
    const vars = cur.children.slice(1)

    if (main.ply % 2 === 1) {
      cells.push(el('span', 'idx', String(Math.ceil(main.ply / 2))))
      cells.push(moveBtn(main, mainPath, false))
      if (vars.length) {
        cells.push(el('span', 'mv empty', '...'))
        for (const v of vars) cells.push(el('div', 'var', renderVariation(v, [...curPath, v.id])))
        openRow = false
      } else {
        openRow = true
      }
    } else {
      if (!openRow) {
        cells.push(el('span', 'idx', String(main.ply / 2)))
        cells.push(el('span', 'mv empty', '...'))
      }
      cells.push(moveBtn(main, mainPath, false))
      openRow = false
      if (vars.length) {
        for (const v of vars) cells.push(el('div', 'var', renderVariation(v, [...curPath, v.id])))
      }
    }

    cur = main
    curPath = mainPath
  }

  if (opts.misses?.length) {
    cells.push(
      el('div', 'var text-bad', [
        el('span', 'text-dim', 'Missed:'),
        opts.misses.join(', '),
      ]),
    )
  }

  if (opts.result) cells.push(el('p', 'result', opts.result))

  const atStart = activeKey === effectiveBase.join(' ')
  return el(
    'div',
    'moves max-h-72 wide:max-h-[min(32rem,55dvh)]',
    {
      attrs: { 'data-path': activeKey },
      hook: {
        insert: v => scrollActive(v.elm as HTMLElement, atStart),
        postpatch: (old, v) => {
          const moved = old.data?.attrs?.['data-path'] !== activeKey || old.children?.length !== v.children?.length
          if (treeClicked) treeClicked = false
          else if (moved) scrollActive(v.elm as HTMLElement, atStart)
        },
      },
    },
    cells,
  )
}

export function wheelBoard(vnode: VNode, canStep: () => boolean, step: (delta: -1 | 1) => void): VNode {
  vnode.data = {
    ...vnode.data,
    on: {
      ...vnode.data?.on,
      wheel: (e: WheelEvent) => {
        if (!canStep() || e.ctrlKey || e.deltaY === 0) return
        e.preventDefault()
        step(e.deltaY > 0 ? 1 : -1)
      },
    },
  }
  return vnode
}
