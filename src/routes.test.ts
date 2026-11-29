import { describe, expect, it } from 'vitest'
import { movedTo, pageOf, tabOf, type Screen } from './routes'

// Where a bare name in the URL hash lands, old bookmarks included, and
// which of the three tabs each screen lights.

describe('routes', () => {
  it('sends old pages to their current homes', () => {
    expect([movedTo('review'), movedTo('drills'), movedTo('today'), movedTo('conversion'), movedTo('defense')]).toEqual([
      'games', 'train', 'train/day', 'practice', 'practice',
    ])
  })

  it('leaves current pages and unknown names alone', () => {
    expect(['games', 'train', 'play', 'practice', 'toString', ''].map(movedTo)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined])
  })

  it('opens a known page by name and anything else on Train', () => {
    expect(['train', 'play', 'games', 'settings', 'openings', 'practice', 'nowhere', ''].map(n => pageOf(n))).toEqual([
      'train', 'play', 'games', 'settings', 'openings', 'practice', 'train', 'train',
    ])
  })

  it('gates precision behind dev mode', () => {
    expect(pageOf('precision', true)).toBe('precision')
    expect(pageOf('precision', false)).toBe('train')
  })

  it('never redirects to a name that redirects again or opens nothing', () => {
    for (const name of ['review', 'drills', 'today', 'conversion', 'defense']) {
      const to = movedTo(name)!.split('/')[0]
      expect(movedTo(to)).toBeUndefined()
      expect(pageOf(to)).toBe(to)
    }
  })
})

describe('tabOf', () => {
  it('lights Train for the day and its puzzles', () => {
    expect([tabOf('train'), tabOf('drill')]).toEqual(['train', 'train'])
  })

  it('lights Openings for the page and its board screens', () => {
    expect((['openings', 'opening', 'learn', 'spar', 'explore'] as Screen[]).map(tabOf)).toEqual(Array(5).fill('openings'))
  })

  it('lights More for every screen its menu leads to', () => {
    const more: Screen[] = ['replay', 'play', 'maia', 'practice', 'games', 'game', 'settings', 'precision']
    expect(more.map(tabOf)).toEqual(Array(more.length).fill('more'))
  })

  it('lights no tab before sign-in', () => {
    expect(tabOf('welcome')).toBeUndefined()
  })
})
