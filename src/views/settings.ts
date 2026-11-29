import type { VNode, VNodeChildren } from 'snabbdom'
import type { Ctrl } from '../ctrl'
import { el } from '../el'
import { BOARDS, DEFAULT_BOARD, DEFAULT_PIECES, PIECE_SETS } from '../look'
import { setSound, soundOn } from '../sound'
import { btnClass, button, HANG_RULE, segmented } from './ui'
import { chesscomField, syncCodeField } from './welcome'

const LEVEL_NAME = { beginner: 'Beginner', club: 'Club', advanced: 'Advanced' } as const

// Tiles rather than buttons, since each shows a preview and the border
// marks the one in use
const choice = (selected: boolean, onClick: () => void, children: (VNode | string)[]) =>
  el(
    'button',
    'flex min-h-11 flex-col items-center gap-1 rounded-lg border-2 p-2 text-xs transition-colors',
    {
      attrs: { type: 'button', 'aria-pressed': selected },
      class: { 'border-accent': selected, 'border-line': !selected, 'bg-raised': true, 'hover:bg-hover': !selected },
      on: { click: onClick },
    },
    children,
  )

const section = (title: string, children: VNodeChildren, first = false) =>
  el('section', first ? 'space-y-3' : 'space-y-3 border-t border-line pt-5', [
    el('h2', 'text-sm font-medium text-dim', title),
    ...(Array.isArray(children) ? children : [children]),
  ])

// Sync for a player with no Lichess account: this device's code, or the
// field for another device's
function devices(ctrl: Ctrl): (VNode | null)[] {
  const code = ctrl.syncCode
  if (code)
    return [
      el('p', 'text-sm text-dim', 'Enter this code on your other device to keep progress in step.'),
      el('p', 'select-all break-all rounded-lg border border-line bg-raised px-3 py-2 font-mono text-sm', code),
      button('Stop syncing on this device', () => ctrl.stopSyncCode(), 'plain'),
    ]
  return [
    el('p', 'text-sm text-dim', 'Keep puzzles and opening progress in step across devices without a Lichess account.'),
    el('div', 'grid', [button('Get a sync code', () => ctrl.startSyncCode(), 'plain')]),
    syncCodeField(ctrl),
  ]
}

export function settingsView(ctrl: Ctrl): VNode {
  const p = ctrl.profile
  const pieces = p?.pieces ?? DEFAULT_PIECES
  const boardKey = p?.board ?? DEFAULT_BOARD
  const theme = p?.theme ?? 'dark'
  const band = p?.band ?? 'club'
  return el('div', 'mx-auto max-w-xl space-y-6', [
    el('h1', 'font-display text-2xl tracking-tight', 'Settings'),
    section(
      'Look',
      [
        segmented('Theme', [['dark', 'Dark'], ['light', 'Light']], theme, t => ctrl.setLook({ theme: t })),
        el('p', 'text-sm text-dim', 'Pieces'),
        el(
          'div',
          'grid grid-cols-3 gap-2 sm:grid-cols-5',
          PIECE_SETS.map(s =>
            choice(pieces === s.key, () => ctrl.setLook({ pieces: s.key }), [
              el('span', 'flex', [
                el('span', 'piece-preview', { style: { backgroundImage: `url('/pieces/${s.key}/wN.svg')` } }),
                el('span', 'piece-preview', { style: { backgroundImage: `url('/pieces/${s.key}/bQ.svg')` } }),
              ]),
              s.name,
            ]),
          ),
        ),
        el('p', 'text-sm text-dim', 'Board'),
        el(
          'div',
          'grid grid-cols-4 gap-2',
          BOARDS.map(b =>
            choice(boardKey === b.key, () => ctrl.setLook({ board: b.key }), [el('span', `board-swatch board-${b.key}`), b.name]),
          ),
        ),
        ctrl.auth ? button('Use my Lichess look', () => ctrl.useLichessLook(), 'plain') : null,
        el('p', 'text-sm text-dim', 'Sounds'),
        segmented('Sounds', [['on', 'On'], ['off', 'Off']], soundOn() ? 'on' : 'off', v => { setSound(v === 'on'); ctrl.redraw() }),
        el('p', 'text-sm text-dim', 'Auto-continue after a solve'),
        segmented('Auto-continue after a solve', [['on', 'On'], ['off', 'Off']], ctrl.autoNext ? 'on' : 'off', v => { ctrl.setAutoNext(v === 'on'); ctrl.redraw() }),
      ],
      true,
    ),
    section('What counts', [
      el('p', 'text-sm text-dim', [
        'A clean game has no hang. ',
        el('strong', 'text-fg', `${LEVEL_NAME[band]}: `),
        `${HANG_RULE[band]}.`,
      ]),
    ]),
    ctrl.auth
      ? section('Lichess', [
          el('div', 'flex items-center justify-between gap-3', [
            el('p', 'text-sm', `Signed in as ${ctrl.auth.username}.`),
            button('Sign out', () => ctrl.signOut(), 'plain'),
          ]),
        ])
      : section('Lichess', [
          el('p', 'text-sm text-dim', 'Sign in to add your Lichess games.'),
          button('Sign in with Lichess', () => ctrl.signIn()),
        ]),
    section('Chess.com', [chesscomField(ctrl, p?.chesscomUser ? 'Save' : 'Add')]),
    ctrl.auth ? null : section('Your devices', devices(ctrl)),
    section('Your data', [
      el('p', 'text-sm text-dim', 'Stored in this browser, and synced when signed in or using a sync code. "Why?" sends the position to an AI model; analyzed moves are cached on the server.'),
      el('div', 'flex flex-wrap gap-2', [
        button('Export', () => ctrl.exportFile(), 'plain'),
        el('label', `${btnClass('plain')} cursor-pointer`, [
          'Import',
          el('input', 'hidden', {
            attrs: { type: 'file', accept: 'application/json,.json' },
            on: { change: e => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) ctrl.importFile(f) } },
          }),
        ]),
        button('Delete everything', () => ctrl.deleteEverything(), 'quiet'),
      ]),
    ]),
    el('p', 'text-xs text-dim', 'lidrill is open source under the AGPL. Stockfish 19 runs in your browser.'),
  ])
}
