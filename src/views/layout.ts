import type { VNode } from 'snabbdom'
import type { Ctrl, Screen } from '../ctrl'
import { el } from '../el'
import { tabOf, type Tab } from '../routes'
import { drillView } from './drill'
import { gameView } from './review'
import { gamesView } from './games'
import { moreMenu } from './more'
import { exploreView, learnView, openingsPage, openingView, sparView } from './openings'
import { playView, setupView } from './play'
import { practiceListView, practiceView } from './practice'
import { replayView } from './replay'
import { settingsView } from './settings'
import { todayView } from './today'
import { btnClass, icon, loading } from './ui'
import { welcomeView } from './welcome'

let precisionScreen: ((ctrl: Ctrl) => VNode) | undefined

const TABS: { tab: Tab; label: string; icon: string }[] = [
  { tab: 'train', label: 'Train', icon: 'train' },
  { tab: 'openings', label: 'Openings', icon: 'openings' },
  { tab: 'more', label: 'More', icon: 'more' },
]

const DESKTOP_NAV: { href: string; label: string; active: (s: Screen) => boolean }[] = [
  { href: '#/train', label: 'Train', active: s => tabOf(s) === 'train' },
  { href: '#/openings', label: 'Openings', active: s => tabOf(s) === 'openings' },
  { href: '#/play', label: 'Play', active: s => s === 'play' || s === 'maia' },
  { href: '#/practice', label: 'Practice', active: s => s === 'practice' },
  { href: '#/games', label: 'Games', active: s => s === 'games' || s === 'game' || s === 'replay' },
]

// Board screens take the whole phone screen: no header, and no tab bar
// but on the day's puzzles
const BOARD_SCREENS: Screen[] = ['drill', 'replay', 'game', 'practice', 'maia', 'opening', 'learn', 'spar', 'explore']

// The sample puzzles of a first visit have nothing to navigate to yet
const signedIn = (ctrl: Ctrl) => !!tabOf(ctrl.screen) && !ctrl.sample

export function view(ctrl: Ctrl): VNode {
  const full = BOARD_SCREENS.includes(ctrl.screen) && (ctrl.screen !== 'practice' || !!ctrl.run)
  // The day's puzzles are where the app opens, so that board keeps the tabs
  const home = ctrl.screen === 'drill'
  const tabs = signedIn(ctrl) && (!full || home)
  return el('div', 'min-h-dvh', { class: { 'pb-tabbar': tabs } }, [
    header(ctrl, full),
    // Board screens set their own width (.board-screen)
    el('main', 'mx-auto w-full', { class: { 'max-w-5xl': !full, 'px-4': !full, 'pt-6': !full, 'sm:pt-8': !full, 'sm:px-6': true, 'pb-12': !full } }, [ctrl.loaded ? screen(ctrl) : null]),
    tabs ? tabBar(ctrl) : null,
    ctrl.moreOpen ? moreSheet(ctrl) : null,
    ctrl.notice ? notice(ctrl, tabs) : null,
  ])
}

function screen(ctrl: Ctrl): VNode {
  switch (ctrl.screen) {
    case 'welcome':
      return welcomeView(ctrl)
    case 'drill':
      return drillView(ctrl)
    case 'replay':
      return replayView(ctrl)
    case 'game':
      return gameView(ctrl)
    case 'games':
      return gamesView(ctrl)
    case 'train':
      return todayView(ctrl)
    case 'practice':
      return ctrl.run ? practiceView(ctrl) : practiceListView(ctrl)
    case 'play':
      return setupView(ctrl)
    case 'maia':
      return playView(ctrl)
    case 'settings':
      return settingsView(ctrl)
    case 'precision':
      if (!import.meta.env.DEV) return todayView(ctrl)
      if (!precisionScreen) {
        void import('./precision').then(m => {
          precisionScreen = m.precisionView
          ctrl.redraw()
        })
        return loading()
      }
      return precisionScreen(ctrl)
    case 'opening':
      return openingView(ctrl)
    case 'learn':
      return learnView(ctrl)
    case 'spar':
      return sparView(ctrl)
    case 'explore':
      return exploreView(ctrl)
    case 'openings':
      return openingsPage(ctrl)
  }
}

// The open menu takes the highlight from the tab of the screen under it
const tabClass = (ctrl: Ctrl, t: Tab) => {
  const active = (ctrl.moreOpen ? 'more' : tabOf(ctrl.screen)) === t
  return { 'text-accent': active, 'text-dim': !active, 'hover:text-fg': !active }
}

const moreAttrs = (ctrl: Ctrl) => ({ type: 'button', 'aria-haspopup': 'true', 'aria-expanded': String(ctrl.moreOpen) })

// Desktop: logo, direct top-level links, and the account plus settings.
// Phone: logo and sync state, and none at all on board screens, upright or
// sideways.
function header(ctrl: Ctrl, full: boolean): VNode | null {
  const nav = signedIn(ctrl)
  return el('header', 'sticky top-0 z-20 pt-safe border-b border-line bg-bg/85 backdrop-blur-md', { class: { 'max-sm:hidden': full, 'short:hidden': full } }, [
    el('div', 'mx-auto flex h-13 w-full max-w-6xl items-center gap-6 px-4 sm:h-14 sm:px-6', [
      el('a', 'flex h-11 items-center font-display text-[1.125rem] font-semibold tracking-[-0.03em]', { attrs: { href: nav ? '#/train' : '#' } }, 'lidrill'),
      nav
        ? el(
            'nav',
            'hidden items-center gap-1 md:flex',
            DESKTOP_NAV.map(item => {
              const active = item.active(ctrl.screen)
              return el(
                'a',
                'flex h-8 items-center rounded-lg px-3 text-sm font-medium transition-colors duration-150',
                {
                  attrs: { href: item.href, 'aria-current': active ? 'page' : false },
                  class: {
                    'bg-surface': active,
                    'text-accent': active,
                    'shadow-[inset_0_0_0_1px_var(--color-line)]': active,
                    'text-dim': !active,
                    'hover:bg-hover': !active,
                    'hover:text-fg': !active,
                  },
                },
                item.label,
              )
            }),
          )
        : null,
      el('div', 'ml-auto flex items-center gap-3 text-sm text-dim', [
        ctrl.syncing && ctrl.progress?.total
          ? el('a', 'flex items-center gap-2 tabular-nums', { attrs: { href: '#/games' } }, [
              el('span', 'size-2 animate-pulse rounded-full bg-accent'),
              `Analyzing ${ctrl.progress.done} of ${ctrl.progress.total}`,
            ])
          : null,
        ctrl.auth ? el('span', 'hidden sm:inline', ctrl.auth.username) : null,
        nav
          ? el(
              'a',
              'hidden size-8 items-center justify-center rounded-lg transition-colors duration-150 md:inline-flex',
              {
                attrs: { href: '#/settings', 'aria-label': 'Settings', title: 'Settings', 'aria-current': ctrl.screen === 'settings' ? 'page' : false },
                class: {
                  'bg-surface': ctrl.screen === 'settings',
                  'text-accent': ctrl.screen === 'settings',
                  'shadow-[inset_0_0_0_1px_var(--color-line)]': ctrl.screen === 'settings',
                  'text-dim': ctrl.screen !== 'settings',
                  'hover:bg-hover': ctrl.screen !== 'settings',
                  'hover:text-fg': ctrl.screen !== 'settings',
                  'active:bg-press': true,
                },
              },
              [icon('settings', 19)],
            )
          : null,
      ]),
    ]),
  ])
}

function tabBar(ctrl: Ctrl): VNode {
  const TAB = 'flex h-14 flex-col items-center justify-center gap-1 text-xs font-medium transition-colors'
  return el(
    'nav',
    'pb-safe fixed inset-x-0 bottom-0 z-20 border-t border-line bg-surface/95 backdrop-blur-md md:hidden',
    [
      el(
        'div',
        'grid grid-cols-3',
        TABS.map(t =>
          t.tab === 'more'
            ? el('button', TAB, { attrs: moreAttrs(ctrl), class: tabClass(ctrl, t.tab), on: { click: () => void ctrl.toggleMore() } }, [icon(t.icon), t.label])
            : el('a', TAB, { attrs: { href: `#/${t.tab}`, 'aria-current': tabOf(ctrl.screen) === t.tab ? 'page' : false }, class: tabClass(ctrl, t.tab) }, [icon(t.icon), t.label]),
        ),
      ),
    ],
  )
}

// What is under the open menu closes it when tapped. On a phone the menu
// is a sheet that rises from the tab bar, which stays in reach above the
// dimmed page.
function moreSheet(ctrl: Ctrl): VNode {
  return el('div', 'md:hidden', [
    el('div', 'fixed inset-0 z-10 bg-black/50 backdrop-blur-[2px]', { on: { click: () => ctrl.closeMore() } }),
    el('div', 'panel-reveal bottom-tabbar fixed inset-x-0 z-30 max-h-[80dvh] overflow-y-auto rounded-t-2xl border-t border-line-strong bg-surface/95 shadow-xl backdrop-blur-md', { attrs: { role: 'dialog', 'aria-label': 'More' } }, [moreMenu(ctrl)]),
  ])
}

function notice(ctrl: Ctrl, tabs: boolean): VNode {
  const n = ctrl.notice!
  return el(
    'div',
    'panel-reveal fixed inset-x-4 z-30 mx-auto flex max-w-md items-center gap-3 rounded-xl border border-line-strong bg-raised/95 py-1 pl-4 pr-1 shadow-xl backdrop-blur-md',
    { attrs: { role: 'status' }, class: { 'bottom-notice-tabs': tabs, 'bottom-notice': !tabs } },
    [
      el('p', 'flex-1 py-2 text-sm', n.text),
      n.href ? el('a', 'text-sm font-medium text-accent', { attrs: { href: n.href, target: '_blank', rel: 'noopener' } }, 'Open') : null,
      n.undo ? el('button', `${btnClass('quiet', 'sm')} text-accent`, { attrs: { type: 'button' }, on: { click: n.undo } }, 'Undo') : null,
      el('button', btnClass('quiet', 'sm'), { attrs: { type: 'button' }, on: { click: () => ctrl.dismissNotice() } }, 'OK'),
    ],
  )
}
