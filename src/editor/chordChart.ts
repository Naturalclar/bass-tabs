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
 */

import { emptyScore, MAX_MEASURES, measureCapacity, type Entry, type Score, type TimeSignature } from './model.ts'
import { TUNINGS, type Position, type Tuning, type TuningName } from './tuning.ts'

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

/** コード進行: 小節ごとに、その小節を等分するコードの並び。 */
export type Progression = Chord[][]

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
    const chords: Chord[] = []
    for (const symbol of symbols) {
      const chord = parseChord(symbol)
      if (!chord) return { ok: false, reason: 'unknown-chord', symbol }
      chords.push(chord)
    }
    if (!Number.isInteger(steps / chords.length)) {
      return { ok: false, reason: 'uneven', bar: index + 1, count: chords.length }
    }
    bars.push(chords)
  }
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
 * 進行をルート音の 8 分刻みにする。コードは小節を等分し、それぞれの長さを
 * ベース音で埋める。押さえる位置は直前の位置から動きの少ない所。
 */
export function rootEighths(bars: Progression, time: TimeSignature, tuning: Tuning): Entry[][] {
  const steps = measureCapacity(time) / STEP_TICKS
  let hand: number | null = null
  return bars.map((chords) =>
    chords.flatMap((chord) => {
      const position = bassPosition(tuning, chord.bass, hand)
      if (position.fret > 0) hand = position.fret
      return Array.from({ length: steps / chords.length }, (): Entry => ({
        kind: 'note',
        notes: [position],
        value: 8,
        dotted: false,
        triplet: false,
      }))
    }),
  )
}

export type ChordChartImport =
  | { ok: true; score: Score; chords: number }
  | Exclude<ChartParse, { ok: true }>

/** コード譜から譜面を作る。拍子は 4/4、テンポは既定値。 */
export function fromChordChart(text: string, title: string, tuningName: TuningName = 'four'): ChordChartImport {
  const base = emptyScore()
  const time = base.time
  const parsed = parseChart(text, time)
  if (!parsed.ok) return parsed
  const measures = rootEighths(parsed.bars, time, TUNINGS[tuningName])
  return {
    ok: true,
    score: { ...base, title, tuning: tuningName, measures },
    chords: parsed.bars.reduce((sum, bar) => sum + bar.length, 0),
  }
}
