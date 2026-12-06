import type { VNode } from 'snabbdom'
import type { Ctrl } from '../ctrl'
import { el } from '../el'
import { btnClass, button, card, errorLine } from './ui'

export const chesscomField = (ctrl: Ctrl, label: string) =>
  el(
    'form',
    'flex gap-2',
    { on: { submit: e => (e.preventDefault(), ctrl.setChesscom((document.getElementById('cc-user') as HTMLInputElement).value)) } },
    [
      el('input', 'field-recessed min-h-11 min-w-0 flex-1 rounded-lg border border-line-control bg-raised px-3.5 text-base transition-colors placeholder:text-dim focus:border-accent sm:text-sm', {
        attrs: { id: 'cc-user', value: ctrl.profile?.chesscomUser ?? '', placeholder: 'Chess.com username', autocomplete: 'off', autocapitalize: 'none', spellcheck: false },
      }),
      el('button', btnClass('plain'), { attrs: { type: 'submit' } }, label),
    ],
  )

export const syncCodeField = (ctrl: Ctrl) =>
  el('div', 'space-y-2', [
    el(
      'form',
      'flex gap-2',
      { on: { submit: e => (e.preventDefault(), void ctrl.joinSyncCode((document.getElementById('sync-code') as HTMLInputElement).value)) } },
      [
        el('input', 'field-recessed min-h-11 min-w-0 flex-1 rounded-lg border border-line-control bg-raised px-3.5 font-mono text-base transition-colors placeholder:text-dim focus:border-accent sm:text-sm', {
          attrs: { id: 'sync-code', placeholder: 'Sync code', 'aria-label': 'Sync code from your other device', autocomplete: 'off', autocapitalize: 'none', spellcheck: false },
        }),
        el('button', btnClass('plain'), { attrs: { type: 'submit' } }, 'Use code'),
      ],
    ),
    ctrl.syncCodeError ? errorLine(ctrl.syncCodeError) : null,
  ])

const modeToggle = (ctrl: Ctrl, mode: 'chesscom' | 'sync', text: string) => {
  const open = ctrl.welcomeMode === mode
  return el(
    'button',
    btnClass(open ? 'plain' : 'quiet', 'sm'),
    {
      attrs: { type: 'button', 'aria-expanded': String(open) },
      class: { 'border-accent': open, 'text-fg': open },
      on: { click: () => ctrl.setWelcomeMode(mode) },
    },
    text,
  )
}

// The ways in: Lichess sign-in, a Chess.com username alone, or the sync
// code of a device that is already set up
const signIn = (ctrl: Ctrl): (VNode | null)[] => [
  el('div', 'grid', [button('Sign in with Lichess', () => ctrl.signIn())]),
  ctrl.status ? errorLine(ctrl.status) : null,
  el('p', 'text-sm text-dim', 'Your games and puzzles stay in this browser.'),
  el('div', 'flex flex-wrap gap-2', [
    modeToggle(ctrl, 'chesscom', 'Chess.com only'),
    modeToggle(ctrl, 'sync', 'I have a sync code'),
  ]),
  ctrl.welcomeMode === 'chesscom' ? el('div', 'panel-reveal', [chesscomField(ctrl, 'Import')]) : null,
  ctrl.welcomeMode === 'sync' ? el('div', 'panel-reveal', [syncCodeField(ctrl)]) : null,
]

export function welcomeView(ctrl: Ctrl): VNode {
  return el('section', 'mx-auto max-w-md pt-10 sm:pt-20', [
    card(
      [
        el('h1', 'font-display text-[1.75rem] font-semibold leading-tight tracking-[-0.03em]', 'Puzzles from your own mistakes'),
        ...signIn(ctrl),
      ],
      'p-6 sm:p-7 space-y-5',
    ),
  ])
}

// The same sign-in beside the sample puzzles
export const ownGamesCard = (ctrl: Ctrl): VNode => card([el('h2', 'font-display text-lg font-semibold tracking-[-0.02em]', 'Train on your own games'), ...signIn(ctrl)], 'space-y-4')
