import type { Progress } from './analysis/queue'
import { finishSignIn, signOut, startSignIn } from './auth'
import { deleteAllData, exportData, importData, sameUser } from './backup'
import { db, type Auth, type Game, type JournalEntry, type MaiaSpeed, type Opening, type OpeningCard, type Practice, type PracticeKind, type Profile, type Puzzle } from './db'
import { Drill, SessionReview, type Outcome } from './drill'
import { GameView } from './gameview'
import { drillAction, isTypingTarget } from './keys'
import { fetchLook, PREFERENCE_SCOPE } from './lichess/api'
import { fetchStudyLines, listStudies, STUDY_READ_SCOPE, type StudyInfo } from './lichess/repertoire'
import { STUDY_SCOPE, sendToStudy } from './lichess/study'
import { applyLook, BOARDS, PIECE_SETS } from './look'
import { clampLevel, estimateFor, estimates, levelFor, ownStarts, speedOf, startAt, startEstimate, updateEstimate, type Start } from './maia'
import { openingTable, streak, type OpeningRow, type Streak } from './metrics'
import { nextAction, type Due, type Next } from './next'
import { addCards, dueCards, freshLeft, learnedKeys, NEW_PER_DAY, openingsDue, REVIEW_CAP, saveTreeCards } from './openings/cards'
import { OpeningExplorer } from './openings/explore'
import { cachedPolicy, treeLevel } from './openings/policy'
import { mastersFor, recommend } from './openings/recommend'
import { BUILTIN, gamesOpenings, openingArg, posKey, rebuildRepertoire } from './openings/repertoire'
import { clearLearn, LearnRun, learnSet, readLearn } from './openings/learn'
import { OpeningSession } from './openings/session'
import { SparRun } from './openings/spar'
import { buildTree, coverage, gameCards, unlearned, wentWrong, type Recommend, type TreeNode } from './openings/tree'
import { analyzePending, forgetLichessAccount, getEngine, precertifyDue, prefetchPuzzles, saveProfile, syncAndAnalyze, warmEngine } from './pipeline'
import { clearGame, clockOf, PlayRun, readChoices, readGame, rematch, writeChoices, type Choices } from './play'
import { nextOpen, PRACTICE_CAP, practiceDoneToday, PracticeRun } from './practice'
import { Replay } from './replay'
import { movedTo, pageOf, type Moved, type Screen } from './routes'
import { weeklyZeroHang, weekReport, type WeekReport } from './report'
import { SAMPLES } from './samples'
import type { Mark, Marks } from './precision'
import { sound } from './sound'
import { timeProfiles, type TimeProfile } from './time'
import { SignInExpired } from './sync/lichess'
import { codeOf, keyOf, newSyncKey, readSyncKey, saveSyncKey } from './sync/key'
import { serverSync as syncWithServer, syncedRows } from './sync/server'
import { bury, dueQueue, dueToday, topLeaks, unbury } from './train'

export type { Screen } from './routes'

// A trained opening: coverage and the positions still to learn are filled
// in once its tree is counted, and walked shows how far a count has got
export interface OpeningStat {
  opening: Opening
  coverage?: number
  left?: number
  due: number
  walked?: number
  error?: string
}

export interface Counts {
  games: number
  analyzed: number
  puzzles: number
}

export interface TodayData {
  streak: Streak
  weeks: { games: number; clean: number }[]
  leaks: { label: string; count: number }[]
  week: {
    report: WeekReport
    blunders: number
    drills: number
    solved: number
  }
}

// What is due now, for Train, the More menu and the Next button after a session
export interface DueNow extends Due {
  puzzlesDone: number
  openingsDone: number
}

export interface ReviewRow {
  game: Game
  journal?: JournalEntry
  puzzles: number
  inaccuracy: number
  mistake: number
  blunder: number
}

export class Ctrl {
  screen: Screen = 'train'
  auth?: Auth
  profile?: Profile
  loaded = false
  counts: Counts = { games: 0, analyzed: 0, puzzles: 0 }
  status = ''
  progress?: Progress
  syncing = false
  error?: string
  notice?: { text: string; href?: string; undo?: () => void }
  moreOpen = false
  keysOpen = false // the list of puzzle keys
  syncCodeError?: string
  today?: TodayData
  due?: DueNow
  nextUp?: Next
  reviewList?: ReviewRow[]
  openingRows: OpeningRow[] = [] // the record per opening, under the games
  timeProfiles: TimeProfile[] = [] // blitz and rapid, the one with more games first
  practiceList?: Practice[]
  practiceGames = new Map<string, Game>() // the games those positions are from
  drill?: Drill
  drills: Drill[] = [] // this session's completed puzzles, kept for review
  review = new SessionReview()
  session: Outcome[] = [] // today's run so far
  sessionDone = false // the run is over and its summary is on screen
  answered = false // the live puzzle is over and counted in the run
  // A first visit: no account and no games, so the run on screen is the
  // stored sample puzzles, and ownGames is whether the sign-in is open
  sample = false
  ownGames = false
  autoNext = readFlag('lidrill.autoNext')
  queueLeft = 0
  drillFromMaia?: string | true
  practiceFilter: PracticeKind = 'conversion'
  gamesLimit = 25
  welcomeMode?: 'chesscom' | 'sync'
  replay?: Replay
  gameView?: GameView
  private gamePly?: number // where the next game opens, when not at the start
  run?: PracticeRun
  // Positions played one after another with Try again or Next position,
  // for the squares at the end
  practiceRun: { practice: Practice; won: boolean }[] = []
  private keepPracticeRun = false
  play?: PlayRun
  playStarts: Start[] = [] // positions from the player's own games a Maia game can start from
  maiaGames: Game[] = [] // for the level history on Play
  playLevel?: number // a level picked by hand; undefined follows the estimate
  playChoices = readChoices()
  playPuzzles?: string[] // ids of the puzzles the last finished Maia game produced, once analyzed
  private playFrom: Start | boolean = false
  private playUntimed = false
  private maiaStart = 1000
  studies?: StudyInfo[]
  openingStats: OpeningStat[] = []
  openingsToday = { due: 0, fresh: 0 }
  openingPicking = false
  gamesOpenings: Opening[] = [] // the player's most played openings, offered beside the built-in ones
  openingSet?: OpeningSession
  openingRound = 0
  learn?: LearnRun
  learnRound = 0
  learnCards = new Map<string, OpeningCard>()
  learnError?: string
  learnWalked?: number
  spar?: SparRun
  sparRound = 0
  explorer?: OpeningExplorer
  exploreRound = 0
  repertoireMap = new Map<string, string>()
  private openingsTouched = 0 // bumped when an opening screen closes, so the card recounts
  private counting?: Promise<void>
  private countAgain?: Game[]
  private trees = new Map<string, TreeNode[]>() // by openingArg, from the last count
  // The human precision pass: claim index and the reviewer's marks
  precisionIndex = 0
  precisionMarks?: Marks
  private precisionMod?: typeof import('./precision')
  private queue: string[] = []
  private secondLookIds = new Set<string>()
  private abort?: AbortController
  private refreshing?: Promise<void>
  private lastRefresh = 0
  private depth = 0
  private goingBack = 0
  private replacing = false
  private lastHash = ''
  private gamesCacheKey = ''
  private loadedKey = ''
  // First load finished: until then screens show placeholders, not "no data"
  ready = false
  readonly redraw: () => void

  constructor(redraw: () => void) {
    this.redraw = redraw
    // Not before boot has read the account: a route would take the player
    // for a first visitor, and boot routes to the current hash anyway
    window.addEventListener('hashchange', () => {
      if (!this.loaded) return
      const next = location.hash
      const stateDepth = readDepth()
      if (this.goingBack > 0) {
        this.goingBack--
      } else if (this.replacing) {
        this.replacing = false
        stampDepth(this.depth)
      } else if (stateDepth !== undefined) {
        this.depth = stateDepth
      } else if (next !== this.lastHash) {
        this.depth++
        stampDepth(this.depth)
      }
      this.lastHash = next
      void this.route()
    })
    window.addEventListener('keydown', e => this.onKey(e))
    window.addEventListener('online', () => void this.serverSync())
    this.boot()
  }

  private async boot() {
    let after: string | undefined
    try {
      const fresh = await finishSignIn()
      const old = await db.profile.get('me')
      if (fresh && old?.lichessUser && !sameUser(old.lichessUser, fresh.username)) await forgetLichessAccount()
      after = fresh?.after
    } catch (e) {
      this.status = (e as Error).message
    }
    this.auth = await db.auth.get('lichess')
    this.profile = await db.profile.get('me')
    applyLook(this.profile)
    this.lastHash = location.hash
    this.depth = 0
    stampDepth(0)
    this.loaded = true
    await this.route()
    if (after?.startsWith('study:')) this.sendStudy(after.slice(6))
    if (after === 'look') this.useLichessLook()
    if (after === 'studies') {
      this.go('openings')
      this.loadStudies()
    }
    if (this.auth || this.profile?.chesscomUser) this.sync()
    this.startServerSync()
    // Warm the interactive engine in the background so drills and practice
    // don't pay the wasm startup cost on the first move.
    warmEngine()
  }

  get signedOut() {
    return !this.auth && !this.profile?.chesscomUser
  }

  private replaceHash(hash: string) {
    if (location.hash === hash) return
    this.replacing = true
    this.lastHash = hash
    location.replace(hash)
  }

  // Screens are routed through the URL hash so the phone's back button
  // works: #/games, #/game/<id>, #/replay/<id>, #/practice/<id>, #/drill, #/play
  private async route() {
    const [name, ...rest] = location.hash.replace(/^#\/?/, '').split('/')
    const arg = decodeURIComponent(rest.join('/'))
    const moved = movedTo(name)
    if (moved) return this.replaceHash(`#/${moved}`)
    if (!import.meta.env.DEV && name === 'precision') return this.replaceHash('#/train')
    this.moreOpen = false
    this.teardown()
    const first = this.signedOut && name !== 'welcome' && !(await db.games.count())
    // The sample run is not carried into the player's own puzzles
    if (this.sample && !first) this.newRun([])
    this.sample = first
    if (first) await this.openSample()
    else if (this.signedOut) this.screen = 'welcome'
    else if (name === 'game' && arg) await this.openGame(arg)
    else if (name === 'replay' && arg) await this.openReplay(arg)
    else if (name === 'practice' && arg) await this.openPractice(arg)
    else if (name === 'drill') await this.openDrill()
    else if (name === 'maia') await this.openMaia()
    else if (name === 'opening') await this.openOpenings(arg || undefined)
    else if (name === 'learn' && arg) await this.openLearn(arg)
    else if (name === 'spar' && arg) await this.openSpar(arg)
    else if (name === 'explore' && arg) await this.openExplore(arg)
    // Train opens on the board while puzzles are due. Its overview stays
    // open at #/train/day, and after a run that has just ended.
    else if (pageOf(name) === 'train' && arg !== 'day' && !this.sessionDone && (await dueToday()).remaining) return this.replaceHash('#/drill')
    else this.screen = pageOf(name)
    if (this.screen !== 'drill') this.drillFromMaia = undefined
    if (import.meta.env.DEV && this.screen === 'precision') await this.loadPrecision()
    this.redraw()
    window.scrollTo(0, 0)
    await this.refresh(true)
  }

  go(screen: Screen | Moved, arg?: string) {
    const hash = `#/${screen}${arg ? `/${encodeURIComponent(arg)}` : ''}`
    if (location.hash === hash) this.route()
    else location.hash = hash
  }

  // Back within the app, or to `fallback` when the screen was opened directly
  back(fallback: Screen | Moved = 'train') {
    if (this.depth > 0) {
      this.depth--
      this.goingBack++
      history.back()
    } else this.go(fallback)
  }

  private teardown() {
    // A puzzle left before any try goes back to the front of its run, so
    // coming back to the board, or pressing Train on it, shows it again
    if (this.drill && !this.answered && !this.drill.failed) this.queueLeft = this.queue.unshift(this.drill.puzzle.id)
    for (const d of this.drills) d.destroy()
    this.drill?.destroy()
    this.drill = undefined
    this.replay?.destroy()
    this.replay = undefined
    this.gameView?.destroy()
    this.gameView = undefined
    this.run?.destroy()
    this.run = undefined
    this.play?.destroy()
    this.play = undefined
    if (this.openingSet || this.learn || this.spar || this.explorer) this.openingsTouched++
    this.openingSet?.destroy()
    this.openingSet = undefined
    this.learn?.destroy()
    this.learn = undefined
    this.learnCards = new Map()
    this.learnError = undefined
    this.spar?.destroy()
    this.spar = undefined
    this.explorer?.destroy()
    this.explorer = undefined
  }

  // Cheap enough to run often, but analysis reports progress per game, so
  // it's throttled while syncing
  async refresh(force = false) {
    if (!force && Date.now() - this.lastRefresh < 1500) return
    if (this.refreshing) return this.refreshing
    this.lastRefresh = Date.now()
    this.refreshing = this.load().finally(() => (this.refreshing = undefined))
    return this.refreshing
  }

  // Counts are cheap (indexes); the full game list and the stats built on
  // it are only re-read when something changed since the last look, so
  // switching tabs during a long analysis stays instant.
  private async load() {
    this.profile = await db.profile.get('me')
    const [games, analyzed, puzzles, reviews, journal, practice, repertoire] = await Promise.all([
      db.games.count(),
      db.games.where('analyzedAt').above(0).count(),
      db.puzzles.count(),
      db.reviews.count(),
      db.journal.count(),
      db.practice.count(),
      db.repertoire.count(),
    ])
    this.counts = { games, analyzed, puzzles }
    const openings = this.profile?.openings?.map(o => `${o.color}:${o.name}`).join()
    const version = [games, analyzed, puzzles, reviews, journal, practice, repertoire, openings, this.profile?.band, this.profile?.repertoire?.join(), this.profile?.repertoireStudy?.id, this.openingsTouched, new Date().toDateString()].join('|')
    const key = `${this.screen}:${version}`
    if (key !== this.loadedKey) {
      const needGames = ['games', 'train', 'openings', 'play'].includes(this.screen)
      const all = needGames ? await db.games.toArray() : []
      const done = all.filter(g => g.analyzedAt !== undefined)
      if (needGames) {
        this.maiaStart = startEstimate(this.profile?.ratings, all)
        this.gamesCacheKey = this.gamesKey(games, analyzed)
      }
      if (this.screen === 'train') await this.loadToday(all)
      if (this.screen === 'games') {
        await this.loadGames(all, done)
        this.timeProfiles = timeProfiles(all)
      }
      if (this.screen === 'play') {
        this.playStarts = ownStarts(all)
        this.maiaGames = all.filter(g => g.site === 'maia')
      }
      if (this.screen === 'openings') {
        this.gamesOpenings = gamesOpenings(all)
        void this.countOpenings(all)
      }
      this.loadedKey = key
      if (this.screen !== 'welcome' && !this.sample) await this.loadDue()
    }
    // Streaks change without the count changing, and the list is small
    if (this.screen === 'practice') {
      this.practiceList = await db.practice.toArray()
      const from = await db.games.bulkGet([...new Set(this.practiceList.map(p => p.gameId))])
      this.practiceGames = new Map(from.filter(g => g !== undefined).map(g => [g.id, g]))
    }
    this.ready = true
    this.redraw()
  }

  private gamesKey(games: number, analyzed: number): string {
    const r = this.profile?.ratings
    return `${games}|${analyzed}|${r?.blitz ?? ''}|${r?.rapid ?? ''}|${r?.classical ?? ''}`
  }

  private async loadToday(games: Game[]) {
    const now = new Date()
    const [journal, puzzles, reviews] = await Promise.all([db.journal.toArray(), db.puzzles.toArray(), db.reviews.toArray()])
    const profile = this.profile ?? { id: 'me' as const, band: 'club' as const, bandHistory: [], swingThresholdCp: 200, marginCp: 100 }
    const report = weekReport(games, journal, reviews, profile, now)
    const from = +now - 7 * 24 * 3600 * 1000
    const drills = reviews.filter(r => r.at >= from && r.at < +now + 1).length
    const blunders = Math.round(report.thisWeek.games * report.thisWeek.hangRate)
    const solved = report.thisWeek.solveRate !== undefined ? Math.round(drills * report.thisWeek.solveRate) : 0
    this.today = {
      streak: streak(journal),
      weeks: weeklyZeroHang(journal, now),
      leaks: topLeaks(puzzles),
      week: { report, blunders, drills, solved },
    }
  }

  private async loadDue() {
    const now = new Date()
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    const [day, open, practice, openingsDone] = await Promise.all([
      dueToday(now),
      openingsDue(now),
      db.practice.toArray(),
      db.openingCards.filter(c => !!c.card.last_review && +new Date(c.card.last_review) >= startOfDay).count(),
    ])
    const openOf = (kind: PracticeKind) => practice.filter(p => p.kind === kind && !p.cleared).length
    const openPractice = openOf('conversion') + (this.profile?.band === 'beginner' ? 0 : openOf('defense'))
    const reviewsLeft = Math.max(0, Math.min(open.due, REVIEW_CAP - openingsDone))
    const practiceForNext = practiceDoneToday(now) >= PRACTICE_CAP ? 0 : Math.min(PRACTICE_CAP, openPractice)
    this.due = {
      game: !!readGame(),
      puzzles: day.remaining,
      puzzlesDone: day.doneToday,
      reviews: reviewsLeft,
      fresh: open.fresh,
      openingsDone,
      practice: openPractice,
    }
    this.nextUp = nextAction({ ...this.due, practice: practiceForNext })
  }

  // After a graded puzzle only the puzzle counts have moved
  private async countDue() {
    const day = await dueToday()
    if (!this.due) return
    Object.assign(this.due, { puzzles: day.remaining, puzzlesDone: day.doneToday })
    const practiceForNext = practiceDoneToday() >= PRACTICE_CAP ? 0 : Math.min(PRACTICE_CAP, this.due.practice)
    this.nextUp = nextAction({ ...this.due, practice: practiceForNext })
    this.redraw()
  }

  // Starts what nextAction says is next. Read again first, since the
  // session that just ended may have changed it.
  async goNext() {
    await this.loadDue()
    switch (this.nextUp!.go) {
      case 'game':
        return this.go('maia')
      case 'puzzles':
        return this.startDrill()
      case 'reviews':
        return this.go('opening')
      case 'learn': {
        const o = this.openingStats.find(r => r.left)?.opening
        return o ? this.go('learn', `${o.color}:${o.name}`) : this.go('openings')
      }
      case 'practice':
        if (await this.nextPosition('conversion')) return
        if (this.profile?.band !== 'beginner' && (await this.nextPosition('defense'))) return
        return this.go('practice')
      case 'play':
        return this.startPlay(false)
    }
  }

  // --- openings ---

  get openingNames(): string[] {
    return (this.profile?.openings ?? []).map(o => o.name)
  }

  // The trees are built against Maia at the player's rapid estimate, else
  // their estimate at any speed
  get openingLevel(): number {
    return treeLevel(estimateFor(estimates(this.profile?.maia), 'rapid', this.maiaStart).rating)
  }

  // Masters' moves when signed in to Lichess, else Stockfish's alone
  private get recommender(): Recommend {
    const masters = mastersFor(this.auth?.token)
    return moves => recommend(moves, masters, getEngine())
  }

  // Rebuilds the repertoire, makes cards from the player's games and counts
  // each opening's tree. Maia's answers and the recommended moves are
  // stored, so after the first time this is mostly local. The due counts
  // come first and each opening fills in as its tree is walked, keeping
  // what the last count found until then.
  private async countOpenings(games: Game[]): Promise<void> {
    // A change while counting (an opening added) is counted straight after
    if (this.counting) return void (this.countAgain = games)
    this.counting = (async () => {
      const openings = this.profile?.openings ?? []
      const old = new Map(this.openingStats.map(r => [openingArg(r.opening), r]))
      this.openingStats = openings.map(opening => ({ ...old.get(openingArg(opening)), opening, due: 0 }))
      for (const row of this.openingStats) row.due = (await dueCards([row.opening.name])).length
      this.openingsToday = await openingsDue()
      this.redraw()
      const rep = await rebuildRepertoire(openings, this.profile?.repertoireStudy?.lines ?? [], games.filter(g => g.site !== 'maia'))
      const analyzed = games.filter(g => g.analyzedAt !== undefined)
      const wrong = wentWrong(analyzed)
      await addCards(analyzed.flatMap(g => gameCards(g, rep, openings, wrong)))
      const policy = cachedPolicy(this.openingLevel)
      const rec = this.recommender
      for (const row of this.openingStats) {
        try {
          const tree = await buildTree(row.opening, rep, policy, rec, share => {
            row.walked = share
            this.redraw()
          })
          this.trees.set(openingArg(row.opening), tree.nodes)
          await db.repertoire.bulkPut(tree.recs)
          await saveTreeCards(tree.nodes, row.opening.name, wrong)
          const learned = await learnedKeys(tree.nodes.map(n => posKey(n.fen)))
          row.coverage = coverage(tree.nodes, learned)
          row.left = new Set(unlearned(tree.nodes, learned).map(n => posKey(n.fen))).size
          row.error = undefined
        } catch (e) {
          row.error = (e as Error).message
        }
        row.walked = undefined
        row.due = (await dueCards([row.opening.name])).length
        // A new tree's cards are new positions on offer
        this.openingsToday = await openingsDue()
        this.redraw()
      }
    })().finally(() => {
      this.counting = undefined
      const again = this.countAgain
      this.countAgain = undefined
      if (again) void this.countOpenings(again)
    })
  }

  toggleOpeningPicking() {
    this.openingPicking = !this.openingPicking
    this.redraw()
  }

  async toggleOpening(o: Opening) {
    const now = this.profile?.openings ?? []
    const has = now.some(x => x.name === o.name && x.color === o.color)
    const openings = has ? now.filter(x => x.name !== o.name || x.color !== o.color) : [...now, o]
    this.profile = await saveProfile({ openings })
    this.refresh(true)
  }

  private async readRepertoire(): Promise<Map<string, string>> {
    return new Map((await db.repertoire.toArray()).map(r => [r.fen, r.uci]))
  }

  // Due cards for every trained opening, or for one ('white:Italian Game'),
  // or a single position again, ungraded ('pos:<id>')
  private async openOpenings(arg?: string) {
    this.screen = 'opening'
    this.openingRound++
    const rep = await this.readRepertoire()
    if (arg?.startsWith('pos:')) {
      const c = await db.openingCards.get(arg.slice(4))
      this.openingSet = new OpeningSession(c && rep.has(c.id) ? [c] : [], rep, getEngine(), this.redraw, false)
      return
    }
    const names = arg ? (this.profile?.openings ?? []).filter(o => openingArg(o) === arg).map(o => o.name) : this.openingNames
    const cards = (await dueCards(names)).filter(c => rep.has(c.id))
    this.openingSet = new OpeningSession(cards, rep, getEngine(), this.redraw)
  }

  // Today's set of an opening's new positions. The tree from the last count
  // is used when there is one; a count still running is waited for, since
  // it may be finding the recommended moves the walk needs.
  private async openLearn(arg: string) {
    const opening = this.profile?.openings?.find(o => openingArg(o) === arg)
    if (!opening) return void (this.screen = 'openings')
    this.screen = 'learn'
    this.learnError = undefined
    // A new board each time, even on the same route
    this.learnRound++
    this.redraw()
    try {
      const allCards = await db.openingCards.where('opening').equals(opening.name).toArray()
      this.learnCards = new Map(allCards.map(c => [c.id, c]))
      // A set left earlier today goes on where it stopped, with no tree to walk
      const saved = readLearn(arg)
      if (saved) {
        this.learn = new LearnRun(opening, saved, await learnedKeys(saved.fresh), this.redraw, saved)
        return
      }
      const room = (await freshLeft()) || NEW_PER_DAY
      let nodes = this.trees.get(arg)
      if (!nodes) {
        // The whole tree can take minutes to count the first time, so walk
        // only until there is one set's worth of new positions. Maia's and
        // the recommender's answers are cached, so the full count reuses them.
        const before = await learnedKeys(allCards.map(c => c.id))
        const tree = await buildTree(opening, await this.readRepertoire(), cachedPolicy(this.openingLevel), this.recommender, share => {
          this.learnWalked = share
          this.redraw()
        }, found => unlearned(found, before).length >= room)
        await db.repertoire.bulkPut(tree.recs)
        await saveTreeCards(tree.nodes, opening.name)
        nodes = tree.nodes
      }
      const rep = await this.readRepertoire()
      const learned = await learnedKeys([...nodes.map(n => posKey(n.fen)), ...allCards.map(c => c.id)])
      this.learn = new LearnRun(opening, learnSet(opening, nodes, learned, room, allCards, rep), learned, this.redraw)
    } catch (e) {
      this.learnError = (e as Error).message
    }
    this.learnWalked = undefined
  }

  // arg is 'white:Italian Game'
  private async openSpar(arg: string) {
    const opening = this.profile?.openings?.find(o => openingArg(o) === arg)
    if (!opening) return void (this.screen = 'openings')
    if (!this.profile?.maia) this.maiaStart = startEstimate(this.profile?.ratings, await db.games.toArray())
    this.screen = 'spar'
    const cards = await db.openingCards.where('opening').equals(opening.name).toArray()
    this.spar = new SparRun(opening, await this.readRepertoire(), cards, cachedPolicy(this.openingLevel), getEngine(), this.redraw)
  }

  // Interactive opening tree explorer for one opening ('white:Italian Game')
  private async openExplore(arg: string) {
    const opening = this.profile?.openings?.find(o => openingArg(o) === arg) ?? BUILTIN.find(o => openingArg(o) === arg)
    if (!opening) return void (this.screen = 'openings')
    if (!this.profile?.maia) this.maiaStart = startEstimate(this.profile?.ratings, await db.games.toArray())
    this.screen = 'explore'
    this.exploreRound++
    const [repRows, cards] = await Promise.all([
      db.repertoire.toArray(),
      db.openingCards.where('opening').equals(opening.name).toArray(),
    ])
    const rep = new Map(repRows.map(r => [r.fen, r.uci]))
    const notes = new Map(repRows.filter(r => r.note).map(r => [r.fen, r.note!]))
    this.explorer = new OpeningExplorer({
      opening,
      engine: getEngine(),
      level: this.openingLevel,
      cards,
      rep,
      notes,
      treeNodes: this.trees.get(arg) ?? [],
      token: this.auth?.token,
      redraw: this.redraw,
    })
  }

  // A new game on a new board: the round is part of the board's key
  async sparAgain() {
    const o = this.spar?.opening
    this.spar?.destroy()
    this.spar = undefined
    this.sparRound++
    if (o) await this.openSpar(openingArg(o))
    this.redraw()
  }

  // Games against Maia stay out of the opening table
  private async loadGames(all: Game[], analyzed: Game[]) {
    const journal = new Map((await db.journal.toArray()).map(j => [j.gameId, j]))
    this.openingRows = openingTable(all.filter(g => g.site !== 'maia'), journal).slice(0, 8)
    const puzzles = new Map<string, number>()
    for (const p of await db.puzzles.toArray()) if (p.gameId) puzzles.set(p.gameId, (puzzles.get(p.gameId) ?? 0) + 1)
    this.reviewList = [...analyzed]
      .sort((a, b) => b.playedAt - a.playedAt)
      .map(game => {
        const mine = game.moves.filter((_, i) => (i % 2 === 0) === (game.color === 'white'))
        const count = (j: string) => mine.filter(m => m.judg === j).length
        return {
          game,
          journal: journal.get(game.id),
          puzzles: puzzles.get(game.id) ?? 0,
          inaccuracy: count('inaccuracy'),
          mistake: count('mistake'),
          blunder: count('blunder'),
        }
      })
  }

  // --- server sync ---

  private serverSyncTimer?: ReturnType<typeof setInterval>
  private serverSyncing?: Promise<void>

  // Push dirty rows and pull newer ones on sign-in, after every game sync,
  // every 5 minutes, and when the network comes back. Fire-and-forget:
  // failures wait for the next pass, only an expired sign-in propagates.
  private startServerSync() {
    if (this.syncToken) void this.serverSync()
    if (!this.syncToken || this.serverSyncTimer) return
    this.serverSyncTimer = setInterval(() => void this.serverSync(), 5 * 60 * 1000)
  }

  private stopServerSync() {
    clearInterval(this.serverSyncTimer)
    this.serverSyncTimer = undefined
  }

  private async serverSync(): Promise<void> {
    const token = this.syncToken
    if (!token || this.serverSyncing) return this.serverSyncing
    this.serverSyncing = (async () => {
      const r = await syncWithServer(token)
      if (r.pulled) await this.refresh(true)
    })()
      .catch(async e => {
        await this.signInExpired(e)
        if (!(e instanceof SignInExpired)) console.warn('server sync:', e)
      })
      .finally(() => (this.serverSyncing = undefined))
    return this.serverSyncing
  }

  // The Lichess account when there is one, else this browser's sync key
  private get syncToken(): string | undefined {
    return this.auth?.token ?? readSyncKey()
  }

  // The code to give another device, when this one syncs by key
  get syncCode(): string | undefined {
    const key = this.auth ? undefined : readSyncKey()
    return key && codeOf(key)
  }

  // This device starts a store of its own. Everything it has is already
  // queued, so the first pass pushes all of it.
  startSyncCode() {
    if (this.auth || readSyncKey()) return
    saveSyncKey(newSyncKey())
    this.startServerSync()
    this.redraw()
  }

  // This device joins another's store. A code nobody has synced under is
  // most likely mistyped, and taking it would start an empty store that
  // looks like a sync that worked.
  async joinSyncCode(code: string) {
    const key = keyOf(code)
    this.syncCodeError = undefined
    if (!key) this.syncCodeError = "That isn't a sync code. It is 26 letters and digits."
    else {
      try {
        if (!(await syncedRows(key))) this.syncCodeError = 'Nothing is synced under that code. Check it against the other device.'
      } catch {
        this.syncCodeError = "Sync isn't available right now. Try again in a minute."
      }
    }
    if (!key || this.syncCodeError) return this.redraw()
    saveSyncKey(key)
    // Everything under the code is new to this device
    await db.serverMeta.delete('pullSince')
    this.stopServerSync()
    this.startServerSync()
    await this.serverSyncing
    // The pulled profile names the accounts; their newer games are fetched
    if (this.profile?.chesscomUser) void this.sync()
    if (this.screen === 'welcome' || this.sample) this.go('train')
    else this.redraw()
  }

  // The rows stay on the server for the other devices
  stopSyncCode() {
    saveSyncKey(undefined)
    this.stopServerSync()
    this.redraw()
  }

  // --- account ---

  signIn() {
    startSignIn()
  }

  async signOut() {
    this.stopSync()
    this.stopServerSync()
    await signOut()
    this.auth = undefined
    this.status = ''
    this.go(this.profile?.chesscomUser ? 'train' : 'welcome')
  }

  // Chess.com is optional and username-only: its API has no sign-in
  async setChesscom(user: string) {
    const chesscomUser = user.trim() || undefined
    const before = this.signedOut
    this.profile = await saveProfile({ lichessUser: this.auth?.username, chesscomUser })
    if (chesscomUser) {
      if (before) this.go('games')
      this.sync()
    } else this.refresh(true)
  }

  async sync() {
    if (this.syncing) return
    this.syncing = true
    this.error = undefined
    this.abort = new AbortController()
    try {
      await syncAndAnalyze(
        { lichessUser: this.auth?.username, lichessToken: this.auth?.token, chesscomUser: this.profile?.chesscomUser },
        s => ((this.status = s), this.redraw()),
        p => {
          this.progress = p
          this.refresh()
        },
        this.abort.signal,
      )
    } catch (e) {
      await this.signInExpired(e)
      this.status = this.error = (e as Error).message
    }
    this.syncing = false
    this.refresh(true)
    this.startServerSync()
    if (!this.abort.signal.aborted) void precertifyDue(this.abort.signal)
  }

  private async signInExpired(e: unknown) {
    if (!(e instanceof SignInExpired)) return
    await db.auth.delete('lichess')
    this.auth = undefined
    if (!this.profile?.chesscomUser) this.go('welcome')
  }

  stopSync() {
    if (!this.syncing) return
    this.abort?.abort()
    this.status = 'Stopped. The next sync resumes the analysis.'
    this.redraw()
  }

  // --- daily puzzles ---

  async startDrill() {
    this.newRun((await dueQueue()).puzzles.map(p => p.id))
    this.go('drill')
  }

  private async openDrill() {
    this.screen = 'drill'
    // Back from a game opened off the summary: the run stays over, where a
    // fresh queue would backfill past the day's cap
    if (this.sessionDone) return
    if (!this.queue.length) {
      this.drillFromMaia = undefined
      this.secondLookIds.clear()
      this.queue = (await dueQueue()).puzzles.map(p => p.id)
    }
    await this.nextPuzzle()
  }

  // The three stored puzzles, ungraded. Coming back to the page mid-run
  // starts them over, since the board on screen was closed.
  private async openSample() {
    this.screen = 'drill'
    if (this.sessionDone) return
    this.newRun(SAMPLES.map(s => s.puzzle.id))
    await this.nextPuzzle()
  }

  // Nothing of the last run is carried into a new one, the puzzle on the
  // board included
  private newRun(ids: string[]) {
    for (const d of this.drills) d.destroy()
    this.drill?.destroy()
    this.drill = undefined
    this.drillFromMaia = undefined
    this.queue = ids
    this.secondLookIds.clear()
    this.session = []
    this.sessionDone = false
    this.drills = []
    this.review.reset()
  }

  toggleOwnGames() {
    this.ownGames = !this.ownGames
    this.redraw()
  }

  async next() {
    if (this.notice?.undo) this.notice = undefined
    if (this.drill) {
      if (this.drills.includes(this.drill)) this.drill.suspend()
      else this.drill.destroy()
    }
    this.drill = undefined
    await this.nextPuzzle()
    this.redraw()
  }

  private async nextPuzzle() {
    const id = this.queue.shift()
    this.queueLeft = this.queue.length
    const sample = SAMPLES.find(s => s.puzzle.id === id)
    const puzzle = sample?.puzzle ?? (id ? await db.puzzles.get(id) : undefined)
    if (!puzzle) {
      if (!this.session.length) return this.go('train', 'day')
      sound.notify()
      this.sessionDone = true
      return this.loadDue()
    }
    const secondLook = this.secondLookIds.has(puzzle.id)
    this.answered = false
    this.drill = new Drill(puzzle, this.redraw, {
      record: !sample && !secondLook,
      secondLook,
      engine: getEngine(),
      note: sample?.why,
      arrows: sample?.arrows,
      onFinish: outcome => {
        this.session.push(outcome)
        this.answered = true
        if (sample && (outcome === 'clean' || outcome === 'hinted')) this.ownGames = true
        if (!sample && !secondLook) {
          void this.countDue()
          if ((outcome === 'missed' || outcome === 'shown') && this.queue.length > 0 && !this.secondLookIds.has(puzzle.id)) {
            this.secondLookIds.add(puzzle.id)
            this.queue.push(puzzle.id)
            this.queueLeft = this.queue.length
          }
        }
        const drill = this.drill
        if (drill) {
          this.drills.push(drill)
          this.review.onComplete()
        }
        if (this.autoNext && (outcome === 'clean' || outcome === 'hinted'))
          setTimeout(() => this.drill === drill && this.next(), 700)
      },
    })
    if (!sample) {
      prefetchPuzzles([puzzle])
      const upcomingIds = this.queue.slice(0, 2).filter(q => !q.startsWith('sample:'))
      if (upcomingIds.length) {
        void db.puzzles.bulkGet(upcomingIds).then(rows => {
          if (this.drill?.puzzle.id !== puzzle.id) return
          prefetchPuzzles([puzzle, ...rows.filter((r): r is Puzzle => !!r)])
        })
      }
    }
  }

  // Takes the live puzzle out of the deck for good and moves on. One not
  // yet answered leaves the run too, and Undo puts it back as the next.
  // The offer lasts until the puzzle after it is left.
  async bury() {
    const d = this.drill
    if (!this.canBury || !d) return
    const id = d.puzzle.id
    const open = d.state === 'playing'
    await bury(id)
    await this.next()
    this.notice = { text: 'Buried.', undo: () => void this.unbury(id, open) }
    this.redraw()
  }

  // The live puzzle again from its first move, once it is over. It has been
  // graded, so the second go is practice and counts nowhere.
  retry() {
    const old = this.drill
    if (!this.canRetry || !old) return
    if (this.drills.includes(old)) old.suspend()
    else old.destroy()
    this.drill = new Drill(old.puzzle, this.redraw, { ...old.opts, record: false, onFinish: undefined })
    this.redraw()
  }

  // An earlier puzzle is only being looked at
  private get live() {
    return this.screen === 'drill' && !!this.drill && this.review.viewing === undefined
  }

  get canRetry() {
    return this.live && this.drill?.state === 'view' && this.drill.outcome !== 'clean'
  }

  // A sample is not in the deck
  get canBury() {
    return this.live && !this.sample
  }

  private async unbury(id: string, requeue: boolean) {
    await unbury(id)
    if (requeue) this.queueLeft = this.queue.unshift(id)
    this.notice = undefined
    await this.loadDue()
    this.redraw()
  }

  // The puzzle on screen: the live one, or the completed one being reviewed
  get displayDrill(): Drill | undefined {
    return this.review.viewing === undefined ? this.drill : this.drills[this.review.viewing]
  }

  // Read-only step back through the session's completed puzzles
  private switchReview(step: () => void) {
    const prev = this.displayDrill
    step()
    const next = this.displayDrill
    if (next === prev) return
    prev?.suspend()
    if (next?.state === 'view') next.resumeCeval()
    this.redraw()
  }

  sessionBack() {
    this.switchReview(() => this.review.back())
  }

  sessionForward() {
    this.switchReview(() => this.review.forward())
  }

  // A missed puzzle from the summary, read-only; Next steps on from it and
  // back to the summary after the last
  viewPuzzle(i: number) {
    this.switchReview(() => (this.review.viewing = i))
  }

  setAutoNext(on: boolean) {
    this.autoNext = on
    writeFlag('lidrill.autoNext', on)
  }

  // The key map is in keys.ts. Stepping, flipping, the hint and "Why?" work
  // on any puzzle, a turning point included; moving on, Retry and Bury
  // belong to a run of puzzles, and on its summary Space and Enter press Next.
  private onKey(e: KeyboardEvent) {
    if (this.moreOpen && e.key === 'Escape') return this.closeMore()
    if (e.key === '?' && !isTypingTarget(e) && this.screen === 'drill') return this.toggleKeys()
    if (this.keysOpen && e.key === 'Escape') return this.toggleKeys()
    const action = drillAction(e, (e.target as Element | null)?.tagName)
    // The summary of a run has no puzzle under it, and its Next is the key's
    if (action === 'next' && this.screen === 'drill' && this.sessionDone && this.review.viewing === undefined) {
      if (this.sample || !this.nextUp) return
      e.preventDefault()
      return void this.goNext()
    }
    if (this.screen === 'explore' && this.explorer) {
      if (!isTypingTarget(e) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const ex = this.explorer
        if (action === 'back') ex.back()
        else if (action === 'forward') ex.forward()
        else if (action === 'first' || e.key === 'ArrowUp') ex.first()
        else if (action === 'last' || e.key === 'ArrowDown') ex.last()
        else if (action === 'flip') ex.flip()
        else if (action === 'engine') ex.toggleEngine()
        else if (action === 'threat') ex.toggleThreat()
        else return
        e.preventDefault()
      }
      return
    }
    const d = this.screen === 'drill' ? this.displayDrill : this.screen === 'replay' ? this.replay?.drill : undefined
    if (!action || !d) return
    const over = d.state === 'view'
    const run = this.screen === 'drill'
    if (over && action === 'back') d.go(d.cursor - 1)
    else if (over && action === 'forward') d.go(d.cursor + 1)
    else if (over && action === 'first') d.go(d.start)
    else if (over && action === 'last') d.go(d.nodes.length - 1)
    else if (action === 'flip') d.flip()
    else if (action === 'hint' && d.hintReady) d.hint()
    else if (over && action === 'why') d.toggleWhy()
    else if (over && action === 'engine') d.toggleEngine()
    else if (over && action === 'threat') d.toggleThreat()
    else if (run && over && action === 'next') {
      if (this.review.viewing !== undefined) this.sessionForward()
      else void this.next()
    }
    else if (run && action === 'retry' && this.canRetry) this.retry()
    else if (run && action === 'bury' && this.canBury) void this.bury()
    else return
    e.preventDefault()
  }

  // --- games, replay, practice ---

  private async openGame(id: string) {
    const game = await db.games.get(id)
    if (!game) return void (this.screen = 'games')
    this.screen = 'game'
    this.gameView = new GameView(game, this.redraw, this.gamePly, getEngine())
    this.gamePly = undefined
    const [puzzles, rep] = await Promise.all([db.puzzles.where('gameId').equals(id).toArray(), this.readRepertoire()])
    this.gameView.puzzles = puzzles
    this.repertoireMap = rep
  }

  openGameAt(id: string, ply: number) {
    this.gamePly = ply
    this.go('game', id)
  }

  private async openReplay(id: string) {
    const game = await db.games.get(id)
    const stops = await db.puzzles.where('gameId').equals(id).toArray()
    if (!game) return void (this.screen = 'games')
    this.screen = 'replay'
    this.replay = new Replay(game, stops, this.redraw, getEngine())
  }

  // The replay's own session is saved by the last stop, so by the time the
  // score shows the turning points are no longer next
  continueReplay() {
    const r = this.replay!
    r.continue()
    if (r.state === 'done') void this.loadDue().then(this.redraw)
  }

  private async openPractice(id: string) {
    const practice = await db.practice.get(id)
    if (!practice) return void (this.screen = 'train')
    const game = await db.games.get(practice.gameId)
    const maia = game && { level: this.maiaLevel, moves: game.moves.slice(0, practice.ply).map(m => m.uci) }
    this.screen = 'practice'
    if (!this.keepPracticeRun) this.practiceRun = []
    this.keepPracticeRun = false
    this.run = new PracticeRun(practice, getEngine(), this.redraw, maia)
  }

  // A finished position joins the run when the next one is started from it
  private chainPractice() {
    const r = this.run
    if (!r) return
    if (r.state === 'won' || r.state === 'lost') this.practiceRun.push({ practice: r.practice, won: r.state === 'won' })
    this.keepPracticeRun = true
  }

  setPracticeFilter(kind: PracticeKind) {
    this.practiceFilter = kind
    this.redraw()
  }

  moreGames() {
    this.gamesLimit += 25
    this.redraw()
  }

  setWelcomeMode(mode?: 'chesscom' | 'sync') {
    this.welcomeMode = this.welcomeMode === mode ? undefined : mode
    this.redraw()
  }

  // The next open position of a kind after the one on screen
  async nextPosition(kind: PracticeKind): Promise<boolean> {
    const p = nextOpen(await db.practice.toArray(), kind, this.run?.practice.id)
    if (!p) return false
    this.chainPractice()
    this.go('practice', p.id)
    return true
  }

  async retryPractice() {
    const id = this.run?.practice.id
    this.chainPractice()
    this.run?.destroy()
    this.run = undefined
    this.redraw()
    if (id) {
      await this.openPractice(id)
      this.redraw()
    }
  }

  // --- games against Maia ---

  // The speed of the time control picked on Play, and its estimate
  get maiaSpeed(): MaiaSpeed {
    return speedOf(this.playChoices.time)
  }

  get maiaEstimate(): { rating: number; from?: MaiaSpeed; games: number } {
    const all = estimates(this.profile?.maia)
    const from = estimateFor(all, this.maiaSpeed, this.maiaStart)
    return { ...from, games: from.from ? all[from.from]!.games : 0 }
  }

  get maiaRating(): number {
    return this.maiaEstimate.rating
  }

  // The estimate at the speed of a given time control ("10+0", "untimed"),
  // which after a game can differ from the one picked on Play
  maiaRatingAt(time: string): number {
    return estimateFor(estimates(this.profile?.maia), speedOf(time), this.maiaStart).rating
  }

  get maiaLevel(): number {
    return this.playLevel ?? levelFor(this.maiaRating)
  }

  // Moves the level by hand; 0 goes back to following the estimate
  stepMaiaLevel(by: number) {
    this.playLevel = by === 0 ? undefined : clampLevel(this.maiaLevel + by)
    this.redraw()
  }

  setPlayChoice(c: Partial<Choices>) {
    this.playChoices = { ...this.playChoices, ...c }
    writeChoices(this.playChoices)
    this.redraw()
  }

  // A new game from Play replaces one left unfinished. from is a start from
  // the player's games, true for any of them, false for move 1.
  startPlay(from: Start | boolean, untimed = false) {
    clearGame()
    this.playUntimed = untimed
    this.playFrom = from
    this.go('maia')
  }

  // A game from a puzzle's position, on the player's side, at the level
  // and pace set on Play. It has no clock: the player came to try a
  // position, and a clock would already be running as the board appears.
  sparFrom(d: Drill) {
    if (d.game) this.startPlay(startAt(d.game, d.puzzle.ply), true)
  }

  private async openMaia() {
    this.screen = 'maia'
    this.playPuzzles = undefined
    if (!this.profile?.maia) this.maiaStart = startEstimate(this.profile?.ratings, await db.games.toArray())
    const saved = readGame()
    if (saved) {
      this.play = new PlayRun(saved.opts, this.redraw, run => void this.finishPlay(run), fetch, Date.now, saved)
      return
    }
    const start = this.playFrom === true ? this.playStarts[Math.floor(Math.random() * this.playStarts.length)] : this.playFrom || undefined
    const { time, color: side, pace } = this.playChoices
    // A position from an own game keeps its side whatever was chosen
    const color = start?.color ?? (side === 'random' ? (Math.random() < 0.5 ? 'white' : 'black') : side)
    this.play = new PlayRun({ level: this.maiaLevel, color, rating: this.maiaRating, start, clock: clockOf(this.playUntimed ? 'unlimited' : time), pace }, this.redraw, run => void this.finishPlay(run))
  }

  // A game given up in the first few moves is thrown away. Any other is
  // stored, moves the estimate, and goes through the same analysis as an
  // imported game, which is where its puzzles come from.
  private async finishPlay(run: PlayRun) {
    if (run.tooShort) return void this.loadDue().then(this.redraw)
    const game = run.toGame(Date.now())
    await db.games.add(game)
    const score = run.result === 'win' ? 1 : run.result === 'draw' ? 0.5 : 0
    const all = estimates(this.profile?.maia)
    const speed = speedOf(game.speed)
    const games = all[speed]?.games ?? 0
    const next = { rating: updateEstimate(run.opts.rating, run.opts.level, score, games), games: games + 1 }
    this.profile = await saveProfile({ maia: { ...all, [speed]: next } })
    // Set once the profile has the new estimate, which the screen shows
    run.saved = game
    await this.loadDue()
    this.redraw()
    await this.analyzeNow()
    if (this.play !== run) return
    const done = await db.games.get(game.id)
    if (done?.analyzedAt) {
      run.saved = done
      this.playPuzzles = (await db.puzzles.where('gameId').equals(game.id).sortBy('ply')).map(p => p.id)
    }
    this.redraw()
  }

  // Straight from the finished game, without going back to Play
  rematch() {
    const o = this.play!.opts
    const opts = rematch(o, this.maiaRatingAt(o.clock ? `${o.clock.base / 60}+${o.clock.inc}` : 'untimed'))
    this.play!.destroy()
    this.playPuzzles = undefined
    this.play = new PlayRun(opts, this.redraw, run => void this.finishPlay(run))
    this.redraw()
    window.scrollTo(0, 0)
  }

  // A session of just these puzzles on the daily drill screen
  solvePuzzles(ids: string[], gameId?: string) {
    this.newRun([...ids])
    this.drillFromMaia = gameId ?? true
    this.go('drill')
  }

  // Analysis without a sync, which would first have to reach Lichess or
  // Chess.com. While a sync is running the game waits for the next one.
  private async analyzeNow() {
    if (this.syncing || !this.profile) return
    this.syncing = true
    this.abort = new AbortController()
    try {
      await analyzePending(this.profile, this.auth?.token, p => ((this.progress = p), this.refresh()), this.abort.signal)
    } catch (e) {
      await this.signInExpired(e)
      console.warn(e)
    }
    this.syncing = false
    await this.refresh(true)
  }

  // --- Lichess extras that need one more scope ---

  hasScope(scope: string) {
    return !!this.auth?.scopes.includes(scope)
  }

  async sendStudy(gameId: string) {
    if (!this.auth) return
    if (!this.hasScope(STUDY_SCOPE)) return void startSignIn([...this.auth.scopes, STUDY_SCOPE], `study:${gameId}`)
    const game = await db.games.get(gameId)
    const stops = (await db.puzzles.where('gameId').equals(gameId).toArray()).sort((a, b) => a.ply - b.ply)
    if (!game || !stops.length) return
    this.notice = { text: 'Creating the study...' }
    this.redraw()
    try {
      const href = await sendToStudy(game, stops, this.auth.token)
      this.notice = { text: 'Study created on Lichess.', href }
    } catch (e) {
      await this.signInExpired(e)
      this.notice = { text: (e as Error).message }
    }
    this.redraw()
  }

  async useLichessLook() {
    if (!this.auth) return
    if (!this.hasScope(PREFERENCE_SCOPE)) return void startSignIn([...this.auth.scopes, PREFERENCE_SCOPE], 'look')
    try {
      const look = await fetchLook(this.auth.token)
      const pieces = PIECE_SETS.find(p => p.key === look.pieceSet)?.key
      const board = look.theme?.startsWith('wood') ? 'walnut' : BOARDS.find(b => look.theme?.startsWith(b.key))?.key
      await this.setLook({ pieces, board, theme: look.dark === false ? 'light' : 'dark' })
      const missing = !pieces && look.pieceSet ? ` Piece set "${look.pieceSet}" is not in lidrill, so the pieces are unchanged.` : ''
      this.notice = { text: `Using your Lichess look.${missing}` }
    } catch (e) {
      await this.signInExpired(e)
      this.notice = { text: (e as Error).message }
    }
    this.redraw()
  }

  async loadStudies() {
    if (!this.auth) return
    if (!this.hasScope(STUDY_READ_SCOPE)) return void startSignIn([...this.auth.scopes, STUDY_READ_SCOPE], 'studies')
    try {
      this.studies = await listStudies(this.auth.username, this.auth.token)
      if (!this.studies.length) this.notice = { text: 'No studies on Lichess.' }
    } catch (e) {
      await this.signInExpired(e)
      this.notice = { text: (e as Error).message }
    }
    this.redraw()
  }

  async useStudy(study: StudyInfo | undefined) {
    if (!study) {
      this.profile = await saveProfile({ repertoireStudy: undefined })
      return this.refresh(true)
    }
    if (!this.auth) return
    try {
      const lines = await fetchStudyLines(study.id, this.auth.token)
      if (!lines.length) return void ((this.notice = { text: `"${study.name}" has no chapters that start from the opening position.` }), this.redraw())
      this.profile = await saveProfile({ repertoireStudy: { ...study, lines } })
      this.studies = undefined
      this.notice = { text: `Using "${study.name}": ${lines.length} lines.` }
    } catch (e) {
      await this.signInExpired(e)
      this.notice = { text: (e as Error).message }
    }
    this.refresh(true)
  }

  // --- settings ---

  async setLook(patch: Partial<Pick<Profile, 'theme' | 'pieces' | 'board'>>) {
    const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))
    this.profile = await saveProfile(clean)
    applyLook(this.profile)
    this.redraw()
  }

  async exportFile() {
    const data = await exportData()
    const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `lidrill-${data.exportedAt.slice(0, 10)}.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async importFile(file: File) {
    try {
      await importData(await file.text(), this.auth?.username)
      this.profile = await db.profile.get('me')
      applyLook(this.profile)
      this.notice = { text: 'Imported.' }
    } catch (e) {
      this.notice = { text: e instanceof SyntaxError ? "That file isn't a lidrill export." : (e as Error).message }
    }
    this.refresh(true)
  }

  async deleteEverything() {
    if (!confirm("Delete all games, puzzles and history from this browser? This can't be undone.")) return
    this.stopSync()
    await deleteAllData()
    clearLearn()
    this.profile = undefined
    applyLook()
    this.notice = { text: 'Deleted.' }
    this.go(this.auth ? 'train' : 'welcome')
  }

  // The menu's counts are cached on game counts, so opening More doesn't
  // rescan the games table when nothing has changed
  async toggleMore() {
    this.moreOpen = !this.moreOpen
    this.redraw()
    if (!this.moreOpen) return
    const [games, analyzed] = await Promise.all([db.games.count(), db.games.where('analyzedAt').above(0).count()])
    const key = this.gamesKey(games, analyzed)
    let changed = false
    if (key !== this.gamesCacheKey) {
      const all = await db.games.toArray()
      this.counts.games = games
      this.counts.analyzed = analyzed
      this.maiaStart = startEstimate(this.profile?.ratings, all)
      this.gamesCacheKey = key
      changed = true
    }
    if (!this.due || changed) {
      await this.loadDue()
      changed = true
    }
    if (changed) this.redraw()
  }

  toggleKeys() {
    this.keysOpen = !this.keysOpen
    this.redraw()
  }

  closeMore() {
    this.moreOpen = false
    this.redraw()
  }

  dismissNotice() {
    this.notice = undefined
    this.redraw()
  }

  // --- human precision pass (dev only) ---

  private async loadPrecision() {
    if (!import.meta.env.DEV) return
    if (!this.precisionMod) this.precisionMod = await import('./precision')
    if (this.precisionMarks === undefined) this.precisionMarks = this.precisionMod.loadMarks()
  }

  precisionMark(id: string, mark: Mark) {
    if (!import.meta.env.DEV || !this.precisionMod) return
    const marks = { ...(this.precisionMarks ?? this.precisionMod.loadMarks()) }
    if (marks[id] === mark) delete marks[id] // the same verdict again clears it
    else marks[id] = mark
    this.precisionMarks = marks
    this.precisionMod.saveMarks(marks)
    this.redraw()
  }

  precisionReset() {
    if (!import.meta.env.DEV || !this.precisionMod) return
    if (!confirm('Clear every mark and start the pass over?')) return
    this.precisionMarks = {}
    this.precisionMod.saveMarks({})
    this.precisionIndex = 0
    this.redraw()
  }

  precisionExport() {
    if (!import.meta.env.DEV || !this.precisionMod) return
    const data = this.precisionMod.exportMarks(this.precisionMod.corpus, this.precisionMarks ?? {})
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `lidrill-precision-${data.generatedAt.slice(0, 10)}.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

// Per-browser preferences; storage can be off (private mode), which just
// means the default
function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function writeFlag(key: string, on: boolean) {
  try {
    localStorage.setItem(key, on ? '1' : '0')
  } catch {
    // not saved; fine
  }
}

function readDepth(): number | undefined {
  const d = (history.state as { lidrillDepth?: unknown } | null)?.lidrillDepth
  return typeof d === 'number' ? d : undefined
}

function stampDepth(depth: number) {
  try {
    const base = history.state && typeof history.state === 'object' ? history.state : {}
    history.replaceState({ ...base, lidrillDepth: depth }, '')
  } catch {
    // restricted environment; fine
  }
}
