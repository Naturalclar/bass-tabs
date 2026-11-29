/**
 * コード譜のテキストから、ルート音を刻むベースラインの下書きを作る (#103)。
 *
 *     | C | Am | F G | C/E |
 *
 * 小節は `|`、小節の中のコードは空白で区切り、コードは小節を等分する。
 * 各コードのベース音（ふつうはルート、分数コードなら `/` の後ろ）を
 * 8 分音符で刻む。正確な採譜ではなく「弾ける叩き台」で、直すのはエディタ。
 *
 * 推定はどこにも無いが、方針は他の取り込みと同じ refuse-don't-round:
 * 読めないコード記号、小節を 8 分で割り切れない個数のコードは、理由を
 * 出して断る。`H` や誤字からルートの文字だけ拾ったり、3 つのコードを
 * 拍のずれた位置に置いたりすると、それらしく見える別の曲になる。
 *
 * 純関数 (テキスト → `Score`) なので、ブラウザ抜きで直接検査できる。
 * コード記号の解釈 (`parseChord`) と、位置の選び方 (`bassPosition`) は
 * 型の選択 (#104) や音声からの推定 (#107) でも使う前提で別に出している。
 *
 * `N.C.` (No Chord) はコードの無い所で、休符になる。曲の音声からの下書き
 * (#108) は、コードが読めなかった拍をここに落とす -- 前のコードで埋めると、
 * 推測で埋めた所と読めた所の見分けがつかなくなる。
 */

import {
  clampTempo,
  emptyScore,
  MAX_MEASURES,
  measureCapacity,
  type ChordMark,
  type Duration,
  type Entry,
  type Score,
  type TimeSignature,
} from './model.ts'
import { MAX_FRET, midiFor, TUNINGS, type Position, type Tuning, type TuningName } from './tuning.ts'

/** 音名 → ピッチクラス (C = 0)。 */
const PITCH_CLASS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }

/** 臨時記号 → 半音。`♯` / `♭` は書く人がいるので受ける。 */
const ACCIDENTAL: Record<string, number> = { '#': 1, '♯': 1, b: -1, '♭': -1 }

/**
 * コードの種類として受ける綴り。長いものから試す (`maj7` を `m` + ... と
 * 読まないため)。ここに無い文字が残れば読めない記号として断る -- 何で
 * あれ受けるようにすると、歌詞や誤字が「ルートだけのコード」になる。
 */
const QUALITY_TOKENS = [
  'maj', 'Maj', 'min', 'dim', 'aug', 'sus', 'add', 'alt',
  'M', 'm', '-', '+', 'Δ', '°', 'ø',
  '13', '11', '9', '7', '6', '5', '4', '2',
  'b', '#', '♭', '♯', '(', ')', ',',
].sort((a, b) => b.length - a.length)

export type Chord = {
  /** 書かれたとおりの記号。 */
  symbol: string
  /** ルートのピッチクラス (C = 0)。 */
  root: number
  /** ベースが弾く音のピッチクラス。分数コードでなければ root と同じ。 */
  bass: number
  /** ルートから 5 度までの半音数: 完全 5 度 7、減 5 度 6、増 5 度 8。 */
  fifth: 6 | 7 | 8
}

/** `C#m7` の `C#` の部分。読めなければ null。 */
function readNote(text: string): { pitchClass: number; rest: string } | null {
  const match = /^([A-G])([#♯b♭]?)(.*)$/s.exec(text)
  if (!match) return null
  const [, letter, accidental, rest] = match
  const pitchClass = (PITCH_CLASS[letter] + (accidental ? ACCIDENTAL[accidental] : 0) + 12) % 12
  return { pitchClass, rest }
}

/**
 * 種類の綴りが QUALITY_TOKENS だけで書けているか。`o` (減和音) は
 * `Co` `Co7` の形だけ受ける -- 部品として許すと、`o` の混じった誤字
 * (`Cmo` など) まで通ってしまう。
 */
function isQuality(text: string): boolean {
  if (/^o7?$/.test(text)) return true
  let rest = text
  while (rest.length > 0) {
    const token = QUALITY_TOKENS.find((candidate) => rest.startsWith(candidate))
    if (!token) return false
    rest = rest.slice(token.length)
  }
  return true
}

/**
 * コード記号を読む。読めなければ null。
 *
 * ルートは大文字の A〜G に臨時記号。小文字始まりは受けない -- `am` は
 * コード表記として普通でなく、文章の単語と見分けられなくなる。
 */
export function parseChord(symbol: string): Chord | null {
  // `C6/9` の `/9` はベース音ではなく種類の一部。数字だけの `/` の後ろは
  // 種類に戻してから読む。
  const [head, bassText, extra] = symbol.replace(/\/(\d+)/g, '$1').split('/')
  if (extra !== undefined) return null

  const root = readNote(head)
  if (!root || !isQuality(root.rest)) return null

  let bass = root.pitchClass
  if (bassText !== undefined) {
    const bassNote = readNote(bassText)
    if (!bassNote || bassNote.rest !== '') return null
    bass = bassNote.pitchClass
  }

  const quality = root.rest
  const fifth = /dim|°|^o|ø|b5|♭5/.test(quality) ? 6 : /aug|\+|#5|♯5/.test(quality) ? 8 : 7
  return { symbol, root: root.pitchClass, bass, fifth }
}

/**
 * コード進行: 小節ごとに、その小節を等分するコードの並び。null は `N.C.`
 * (コード無し) で、その長さは休符になる。
 */
export type Progression = (Chord | null)[][]

/** `N.C.` の書き方。`N.C`、`NC`、`N` も受ける。 */
const NO_CHORD = /^N\.?C?\.?$/i

/** 記号がコード無し (`N.C.`) か。 */
export function isNoChord(symbol: string): boolean {
  return NO_CHORD.test(symbol)
}

export type ChartParse =
  | { ok: true; bars: Progression }
  | { ok: false; reason: 'empty' }
  | { ok: false; reason: 'unknown-chord'; symbol: string }
  | { ok: false; reason: 'uneven'; bar: number; count: number }
  | { ok: false; reason: 'too-long' }

/** 下書きが刻む音価。8 分 = 12 tick。 */
const STEP_TICKS = 12

/**
 * コード譜を小節ごとのコードに分ける。
 *
 * - `|` があれば小節線。行をまたいでも続けて読み、空の小節 (`||`) は詰める
 * - `|` が 1 つも無ければ、コード 1 つが 1 小節 (`C Am F G` の書き方)
 * - `%` は直前の小節の繰り返し
 * - `[Verse]` のような角括弧の見出しは読み飛ばす
 */
export function parseChart(text: string, time: TimeSignature): ChartParse {
  const body = text.replace(/\[[^\]\n]*\]/g, ' ')
  const segments = body.includes('|') ? body.split('|') : body.split(/\s+/)
  const tokens = segments.map((segment) => segment.split(/\s+/).filter(Boolean)).filter((bar) => bar.length > 0)
  if (tokens.length === 0) return { ok: false, reason: 'empty' }
  if (tokens.length > MAX_MEASURES) return { ok: false, reason: 'too-long' }

  const steps = measureCapacity(time) / STEP_TICKS
  const bars: Progression = []
  for (const [index, symbols] of tokens.entries()) {
    if (symbols.length === 1 && symbols[0] === '%') {
      const previous = bars.at(-1)
      if (!previous) return { ok: false, reason: 'unknown-chord', symbol: '%' }
      bars.push(previous)
      continue
    }
    const chords: (Chord | null)[] = []
    for (const symbol of symbols) {
      if (isNoChord(symbol)) {
        chords.push(null)
        continue
      }
      const chord = parseChord(symbol)
      if (!chord) return { ok: false, reason: 'unknown-chord', symbol }
      chords.push(chord)
    }
    if (!Number.isInteger(steps / chords.length)) {
      return { ok: false, reason: 'uneven', bar: index + 1, count: chords.length }
    }
    bars.push(chords)
  }
  // N.C. だけの譜は、休符しかない譜面になる。作っても直す所が無い。
  if (bars.every((bar) => bar.every((chord) => chord === null))) return { ok: false, reason: 'empty' }
  return { ok: true, bars }
}

/** ルートを置く音域の下端: 4 弦の開放 E (E1)。この 1 オクターブの中に置く。 */
const LOW_REGISTER = 28

/** 押さえる位置の上限。低い音域の 1 オクターブなら 12 フレットまでで足りる。 */
const MAX_ROOT_FRET = 12

/**
 * 開放弦のコスト。手を動かさずに鳴るので安いが、0 にするとどこからでも
 * 開放弦に飛びつき、同じフォームで押さえられる音まで開放にしてしまう。
 */
const OPEN_COST = 1.5

/**
 * このピッチクラスを、低い音域 (E1〜D#2) のどこで押さえるか。
 *
 * `hand` は直前に押さえたフレット (開放弦しか弾いていなければ null)。
 * そこからの移動が最も少ない位置を選び、開放弦は OPEN_COST として数える。
 * 手の位置が無いとき (先頭など) は、低いフレット -- 開放弦を含む -- を
 * 選ぶ。同じコストならフレットの低い方。
 */
export function bassPosition(tuning: Tuning, pitchClass: number, hand: number | null): Position {
  const midi = LOW_REGISTER + ((pitchClass - (LOW_REGISTER % 12) + 12) % 12)
  let best: { position: Position; cost: number } | null = null
  for (const string of tuning) {
    const fret = midi - string.midi
    if (fret < 0 || fret > MAX_ROOT_FRET) continue
    const cost = hand === null ? fret : fret === 0 ? OPEN_COST : Math.abs(fret - hand)
    if (!best || cost < best.cost || (cost === best.cost && fret < best.position.fret)) {
      best = { position: { string: string.number, fret }, cost }
    }
  }
  // E1〜D#2 は 4 弦でも E 弦の 0〜11 フレットに必ずある。
  if (!best) throw new Error(`no position for pitch class ${pitchClass}`)
  return best.position
}

/**
 * ベースラインの型 (#104)。どれも型であって推定ではない: 型どおりに並ぶ
 * ことは画面で見えて、直せる。
 */
export const PATTERNS = ['root-8', 'root-4', 'root-fifth', 'octave', 'approach'] as const
export type Pattern = (typeof PATTERNS)[number]

export const PATTERN_LABELS: Record<Pattern, string> = {
  'root-8': 'ルート 8 分',
  'root-4': 'ルート 4 分',
  'root-fifth': 'ルート＋5 度',
  octave: 'オクターブ',
  approach: 'ルート＋経過音',
}

/** 8 分いくつぶんの長さを 1 つの音価で書く。型が作る長さは 1・2・4・8 だけ (下記)。 */
const DURATION_OF_EIGHTHS: Record<number, Duration> = {
  1: { value: 8, dotted: false, triplet: false },
  2: { value: 4, dotted: false, triplet: false },
  4: { value: 2, dotted: false, triplet: false },
  8: { value: 1, dotted: false, triplet: false },
}

/** 1 つのコードが受け持つ長さを、音高の列 (8 分いくつぶん) にした型の中身。 */
type Figure = { midi: number; eighths: number }[]

/**
 * コード 1 つぶんの型。`share` はそのコードの長さ (8 分の数)。parseChart が
 * 小節を 8 分で等分できる個数しか通さないので、4/4 では 1・2・4・8 のどれか。
 * `next` は次のコードのベース音 (曲の最後なら null) で、経過音だけが見る。
 */
function figure(pattern: Pattern, chord: Chord, bass: number, share: number, next: number | null): Figure {
  const eighths = (midi: number, count: number) => Array.from({ length: count }, () => ({ midi, eighths: 1 }))
  // 5 度はコードのルートの 5 度を、ベース音より上の最も近い高さに置く。
  // 分数コード C/E でも G を弾く -- ベース音 E の 5 度 (B) はコードの外の音。
  const interval = (((chord.root + chord.fifth - bass) % 12) + 12) % 12
  const fifth = bass + (interval || 12)
  switch (pattern) {
    case 'root-8':
      return eighths(bass, share)
    case 'root-4':
      return share === 1 ? [{ midi: bass, eighths: 1 }] : Array.from({ length: share / 2 }, () => ({ midi: bass, eighths: 2 }))
    case 'root-fifth':
      return share === 1 ? [{ midi: bass, eighths: 1 }] : [{ midi: bass, eighths: share / 2 }, { midi: fifth, eighths: share / 2 }]
    case 'octave':
      return Array.from({ length: share }, (_, index) => ({ midi: index % 2 === 0 ? bass : bass + 12, eighths: 1 }))
    case 'approach': {
      // 最後の 8 分で次のベース音に半音で寄る: 上がるなら下から、下がるなら上から。
      // 同じ音へ進むとき・曲の最後・8 分 1 つぶんしか無いときは寄らない。
      if (next === null || next === bass || share === 1) return eighths(bass, share)
      return [...eighths(bass, share - 1), { midi: next > bass ? next - 1 : next + 1, eighths: 1 }]
    }
  }
}

/**
 * 型の中の音 (5 度・オクターブ・経過音) を、ルートを押さえた手の形のまま
 * 届く位置に置く: ルートからのフレットの差と、弦の差 (半分の重み) が最小の
 * 所。オクターブなら「2 弦上の 2 フレット上」、5 度なら「1 弦上の 2 フレット
 * 上」という定番の形がここから出る。
 */
function nearPosition(tuning: Tuning, midi: number, from: Position): Position | null {
  let best: { position: Position; cost: number } | null = null
  for (const string of tuning) {
    const fret = midi - string.midi
    if (fret < 0 || fret > MAX_FRET) continue
    const cost = Math.abs(fret - from.fret) + Math.abs(string.number - from.string) / 2
    if (!best || cost < best.cost) best = { position: { string: string.number, fret }, cost }
  }
  return best?.position ?? null
}

/**
 * 進行をベースラインにする。コードは小節を等分し、それぞれの長さを型で
 * 埋める。ルートの位置は直前の位置から動きの少ない所 (`bassPosition`)、
 * 型の中の音はそのルートの手の形から届く所。
 */
export function bassLine(
  bars: Progression,
  time: TimeSignature,
  tuning: Tuning,
  pattern: Pattern = 'root-8',
): Entry[][] {
  const steps = measureCapacity(time) / STEP_TICKS
  const flat = bars.flatMap((chords, bar) => chords.map((chord) => ({ chord, bar, share: steps / chords.length })))

  // ルートの位置は先に全部決める: 経過音は次のコードの実際の高さを見る。
  let hand: number | null = null
  const roots = flat.map(({ chord }) => {
    if (!chord) return null
    const position = bassPosition(tuning, chord.bass, hand)
    if (position.fret > 0) hand = position.fret
    return position
  })

  const measures: Entry[][] = bars.map(() => [])
  flat.forEach(({ chord, bar, share }, index) => {
    const root = roots[index]
    if (!chord || !root) {
      measures[bar].push(...rests(share))
      return
    }
    const bass = midiFor(tuning, root.string, root.fret)
    const nextRoot = roots[index + 1]
    const next = nextRoot ? midiFor(tuning, nextRoot.string, nextRoot.fret) : null
    for (const { midi, eighths } of figure(pattern, chord, bass, share, next)) {
      const position = midi === bass ? root : (nearPosition(tuning, midi, root) ?? root)
      measures[bar].push({ kind: 'note', notes: [position], ...DURATION_OF_EIGHTHS[eighths] })
    }
  })
  return measures
}

/** 8 分いくつぶんの休符を、長い音価から順に。 */
function rests(eighths: number): Entry[] {
  const entries: Entry[] = []
  for (const size of [8, 4, 2, 1]) {
    for (; eighths >= size; eighths -= size) entries.push({ kind: 'rest', ...DURATION_OF_EIGHTHS[size] })
  }
  return entries
}

export type ChordChartImport =
  | { ok: true; score: Score; chords: number }
  | Exclude<ChartParse, { ok: true }>

/**
 * 入力したコード進行を、譜面に残すコード記号にする (#105)。小節の中の
 * コードは小節を等分した位置に付く -- 音を刻んだのと同じ割り方。`N.C.` も
 * 残す: 消すと、休符の所が前のコードの続きに見える。
 */
function chordMarks(bars: Progression, time: TimeSignature): ChordMark[] {
  const capacity = measureCapacity(time)
  return bars.flatMap((bar, measure) =>
    bar.map((chord, index) => ({ measure, at: (capacity / bar.length) * index, symbol: chord?.symbol ?? 'N.C.' })),
  )
}

/**
 * コード譜から譜面を作る。拍子は 4/4。テンポは渡されなければ既定値 --
 * 曲の音声からの下書き (#108) は、本人が確かめたテンポを渡す。
 */
export function fromChordChart(
  text: string,
  title: string,
  pattern: Pattern = 'root-8',
  tuningName: TuningName = 'four',
  tempo?: number,
): ChordChartImport {
  const base = emptyScore()
  const time = base.time
  const parsed = parseChart(text, time)
  if (!parsed.ok) return parsed
  const measures = bassLine(parsed.bars, time, TUNINGS[tuningName], pattern)
  return {
    ok: true,
    score: {
      ...base,
      title,
      tuning: tuningName,
      tempo: tempo === undefined ? base.tempo : clampTempo(Math.round(tempo)),
      measures,
      chords: chordMarks(parsed.bars, time),
    },
    chords: parsed.bars.reduce((sum, bar) => sum + bar.filter(Boolean).length, 0),
  }
}
