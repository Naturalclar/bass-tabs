/**
 * 譜面に持たせたコード記号 (#105) の扱い: 並べ方、小節ごとの文字表記、
 * MusicXML の `<harmony>` との行き来。
 *
 * コードは音ではなく小節の位置に付く (`ChordMark`)。音を消しても書き換えても
 * コードは残るので、直している最中も「どのコードの上か」が見え、紙にも出る。
 *
 * 位置は 8 分 (`CHORD_STEP`) 刻み。コード進行の下書き (#103) が小節を割る
 * 単位と同じで、実際の譜面でコードが 8 分より細かく変わることはまず無い。
 */

import { bassLine, isNoChord, parseChord, type Pattern, type Progression } from './chordChart.ts'
import { CHORD_STEP, measureCapacity, type ChordMark, type Score, type TimeSignature } from './model.ts'
import { TUNINGS } from './tuning.ts'

/**
 * 譜面に置ける記号か: 読めるコードか、`N.C.` (コード無し)。N.C. も置くのは、
 * 「ここから先はコードが無い」が前のコードの続きと区別できるようにするため
 * -- 紙のコード譜と同じで、型の付け替え (#117) もそこを休符にする。
 */
export function isChordSymbol(symbol: string): boolean {
  return isNoChord(symbol) || parseChord(symbol) !== null
}

/** 小節の中でコードを置ける位置の数。4/4 なら 8。 */
export function chordSlots(time: TimeSignature): number {
  return Math.ceil(measureCapacity(time) / CHORD_STEP)
}

/**
 * 並べ直して、置けないものを外す: 小節の外、拍子に収まらない位置、
 * 8 分の格子から外れた位置、読めない記号。同じ位置に 2 つあれば後のものを
 * 残す (打ち替えは後から来る)。編集の度にこれを通すので、`Score.chords` は
 * いつもこの形になっている。
 */
export function normalizeChords(
  chords: ChordMark[],
  measureCount: number,
  time: TimeSignature,
): ChordMark[] {
  const capacity = measureCapacity(time)
  const byPlace = new Map<string, ChordMark>()
  for (const mark of chords) {
    if (!Number.isInteger(mark.measure) || mark.measure < 0 || mark.measure >= measureCount) continue
    if (!Number.isInteger(mark.at) || mark.at < 0 || mark.at >= capacity) continue
    if (mark.at % CHORD_STEP !== 0) continue
    const trimmed = mark.symbol.trim()
    if (!isChordSymbol(trimmed)) continue
    // N.C. の書き方の揺れ (NC、N) は 1 つの綴りに揃える
    const symbol = isNoChord(trimmed) ? 'N.C.' : trimmed
    byPlace.set(`${mark.measure}:${mark.at}`, { measure: mark.measure, at: mark.at, symbol })
  }
  return [...byPlace.values()].sort((a, b) => a.measure - b.measure || a.at - b.at)
}

/** その小節のコード。位置の順。 */
export function chordsInMeasure(score: Score, measure: number): ChordMark[] {
  return score.chords.filter((mark) => mark.measure === measure)
}

/**
 * 小節のコードを、エディタの入力欄に出す文字にする。
 *
 * 書き方はコード進行の入力 (#103) と同じで、空白で区切ったコードが小節を
 * 等分する。等分で書けない置き方 (1 拍目と 4 拍目だけ、など) は `.` で
 * 「ここは前のコードのまま」を埋める: `C . . G`。書けるいちばん少ない
 * 区切りを選ぶので、`C G` で入れたものは `C G` で出てくる。
 */
export function formatMeasureChords(marks: ChordMark[], time: TimeSignature): string {
  if (marks.length === 0) return ''
  const slots = chordSlots(time)
  for (let count = 1; count <= slots; count++) {
    if (slots % count !== 0) continue
    const width = (slots / count) * CHORD_STEP
    if (!marks.every((mark) => mark.at % width === 0)) continue
    const tokens = Array.from({ length: count }, () => '.')
    for (const mark of marks) tokens[mark.at / width] = mark.symbol
    return tokens.join(' ')
  }
  // 格子の上にある限りここには来ない (count = slots で必ず書ける)。
  return marks.map((mark) => mark.symbol).join(' ')
}

export type MeasureChordsParse =
  | { ok: true; marks: ChordMark[] }
  | { ok: false; reason: 'unknown-chord'; symbol: string }
  | { ok: false; reason: 'uneven'; count: number; slots: number }

/**
 * 入力欄の文字を、その小節のコードにする。`formatMeasureChords` の逆。
 * 空なら「コード無し」。読めない記号、小節を 8 分で等分できない個数は断る
 * -- 近い位置に寄せると、書いたつもりと違う拍にコードが付く。
 */
export function parseMeasureChords(
  text: string,
  measure: number,
  time: TimeSignature,
): MeasureChordsParse {
  const tokens = text.replace(/\|/g, ' ').split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return { ok: true, marks: [] }
  const slots = chordSlots(time)
  if (slots % tokens.length !== 0) return { ok: false, reason: 'uneven', count: tokens.length, slots }
  const width = (slots / tokens.length) * CHORD_STEP
  const marks: ChordMark[] = []
  for (const [index, token] of tokens.entries()) {
    if (token === '.') continue
    if (!isChordSymbol(token)) return { ok: false, reason: 'unknown-chord', symbol: token }
    marks.push({ measure, at: index * width, symbol: token })
  }
  return { ok: true, marks }
}

/** 1 小節のコードを差し替える。ほかの小節には触らない。 */
export function withMeasureChords(score: Score, measure: number, marks: ChordMark[]): Score {
  const others = score.chords.filter((mark) => mark.measure !== measure)
  return {
    ...score,
    chords: normalizeChords([...others, ...marks], score.measures.length, score.time),
  }
}

// ---------------------------------------------------------------------------
// MusicXML

/**
 * 種類の綴り → MusicXML の `<kind>`。OSMD は `<kind>` の値から自分の表で
 * 文字を作り (`text` 属性は見ない)、知らない値は種類の無いルートだけに
 * なる。なので印字できる値に写せる綴りだけをここに置き、それ以外
 * (`add9`、`7sus4`、`6/9`、テンション付き) は `<harmony>` にせず、記号を
 * そのまま文字で上に書く (`chordDirectionXml`)。紙に出る文字が書いたものと
 * 違う方が、出ないより悪い。
 *
 * 綴りの揺れ (`M7` `Δ7` `maj7`) は同じ `<kind>` になり、印字は OSMD の
 * 表記にそろう。
 */
const KIND_OF_QUALITY: Record<string, string> = {
  '': 'major',
  m: 'minor', min: 'minor', '-': 'minor',
  aug: 'augmented', '+': 'augmented',
  dim: 'diminished', '°': 'diminished', o: 'diminished',
  '7': 'dominant',
  maj7: 'major-seventh', Maj7: 'major-seventh', M7: 'major-seventh', 'Δ7': 'major-seventh', 'Δ': 'major-seventh',
  m7: 'minor-seventh', min7: 'minor-seventh', '-7': 'minor-seventh',
  dim7: 'diminished-seventh', '°7': 'diminished-seventh', o7: 'diminished-seventh',
  aug7: 'augmented-seventh', '+7': 'augmented-seventh', '7#5': 'augmented-seventh',
  m7b5: 'half-diminished', 'ø': 'half-diminished', 'ø7': 'half-diminished', min7b5: 'half-diminished', '-7b5': 'half-diminished',
  mMaj7: 'major-minor', mmaj7: 'major-minor', mM7: 'major-minor', 'm(maj7)': 'major-minor', '-Δ7': 'major-minor',
  '6': 'major-sixth',
  m6: 'minor-sixth', min6: 'minor-sixth', '-6': 'minor-sixth',
  '9': 'dominant-ninth',
  maj9: 'major-ninth', Maj9: 'major-ninth', M9: 'major-ninth', 'Δ9': 'major-ninth',
  m9: 'minor-ninth', min9: 'minor-ninth', '-9': 'minor-ninth',
  '11': 'dominant-11th',
  maj11: 'major-11th', M11: 'major-11th',
  m11: 'minor-11th', min11: 'minor-11th', '-11': 'minor-11th',
  '13': 'dominant-13th',
  maj13: 'major-13th', M13: 'major-13th',
  m13: 'minor-13th', min13: 'minor-13th', '-13': 'minor-13th',
  sus2: 'suspended-second',
  sus4: 'suspended-fourth', sus: 'suspended-fourth',
  '5': 'power',
}

/** `<kind>` → 取り込んだときの綴り。`parseChord` が読める形。 */
const QUALITY_OF_KIND: Record<string, string> = {
  major: '', minor: 'm', augmented: 'aug', diminished: 'dim',
  dominant: '7', 'major-seventh': 'maj7', 'minor-seventh': 'm7',
  'diminished-seventh': 'dim7', 'augmented-seventh': 'aug7',
  'half-diminished': 'm7b5', 'major-minor': 'mMaj7',
  'major-sixth': '6', 'minor-sixth': 'm6',
  'dominant-ninth': '9', 'major-ninth': 'maj9', 'minor-ninth': 'm9',
  'dominant-11th': '11', 'major-11th': 'maj11', 'minor-11th': 'm11',
  'dominant-13th': '13', 'major-13th': 'maj13', 'minor-13th': 'm13',
  'suspended-second': 'sus2', 'suspended-fourth': 'sus4', power: '5',
}

const ALTER_OF: Record<string, number> = { '#': 1, '♯': 1, b: -1, '♭': -1 }

type Spelled = { step: string; alter: number }

function spell(text: string): Spelled | null {
  const match = /^([A-G])([#♯b♭]?)$/.exec(text)
  if (!match) return null
  return { step: match[1], alter: match[2] ? ALTER_OF[match[2]] : 0 }
}

/** 記号を、ルート・種類の綴り・ベースに分ける。`parseChord` を通った記号が前提。 */
function splitSymbol(symbol: string): { root: Spelled; quality: string; bass: Spelled | null } | null {
  const slash = /^(.*?)\/([A-G][#♯b♭]?)$/.exec(symbol)
  const head = slash ? slash[1] : symbol
  const match = /^([A-G][#♯b♭]?)(.*)$/s.exec(head)
  if (!match) return null
  const root = spell(match[1])
  const bass = slash ? spell(slash[2]) : null
  if (!root || (slash && !bass)) return null
  return { root, quality: match[2], bass }
}

function alterXml(tag: string, alter: number): string {
  return alter === 0 ? '' : `<${tag}>${alter}</${tag}>`
}

function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, (c) =>
    c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '&' ? '&amp;' : c === '"' ? '&quot;' : '&apos;',
  )
}

/**
 * 1 つのコードを、記譜の段 (staff 1) に置く MusicXML にする。`offset` は
 * 直後の音の頭からのずれ (divisions)。OSMD はずれを見ず音の頭に描くが、
 * ファイルとしての位置は正しく残る。
 */
export function chordXml(symbol: string, offset: number): string {
  const offsetXml = offset > 0 ? `<offset>${offset}</offset>` : ''
  const parts = splitSymbol(symbol)
  const kind = parts ? KIND_OF_QUALITY[parts.quality.replace(/♯/g, '#').replace(/♭/g, 'b')] : undefined
  if (parts && kind !== undefined) {
    const bass = parts.bass
      ? `<bass><bass-step>${parts.bass.step}</bass-step>${alterXml('bass-alter', parts.bass.alter)}</bass>`
      : ''
    return (
      `<harmony print-frame="no"><root><root-step>${parts.root.step}</root-step>` +
      `${alterXml('root-alter', parts.root.alter)}</root>` +
      `<kind text="${escapeXml(parts.quality)}">${kind}</kind>${bass}${offsetXml}<staff>1</staff></harmony>`
    )
  }
  // `<harmony>` で書けない綴り。印字は文字で、取り込みは id の印で見分ける。
  return (
    `<direction placement="above" id="${CHORD_DIRECTION_ID}"><direction-type>` +
    `<words>${escapeXml(symbol)}</words></direction-type>${offsetXml}<staff>1</staff></direction>`
  )
}

/**
 * `<harmony>` で書けないコードを文字で書いたときの印。取り込みはこの id の
 * 付いた文字だけをコードとして読む -- ほかのファイルの「Intro」や
 * 「rit.」をコードと取り違えないため。MusicXML の id は文書内で一意で
 * あるべきなので、書くときに連番を付ける (`chord-text-3`)。
 */
const CHORD_DIRECTION_ID = 'chord-text'

export function isChordDirection(element: Element): boolean {
  return (element.getAttribute('id') ?? '').startsWith(CHORD_DIRECTION_ID)
}

/** 同じ文書の中で id を一意にする。`chordXml` の出力を書き出す最後に通す。 */
export function numberChordDirections(xml: string): string {
  let next = 0
  return xml.replace(new RegExp(`id="${CHORD_DIRECTION_ID}"`, 'g'), () => `id="${CHORD_DIRECTION_ID}-${++next}"`)
}

/**
 * `<harmony>` から記号を組み立てる。`<kind>` が `none` なら `N.C.`。書けない
 * 形 (ルートが無い、`<kind>` が `other`、`text` 無しの `<degree>` 付き) は null。
 *
 * `text` 属性があって読める記号になるなら、その綴りを使う。このアプリが
 * 書いたファイルは `text` に元の綴りを残しているので、`CM7` は `CM7` の
 * まま戻る。MuseScore なども `text` に表示どおりの綴りを書く。
 */
export function symbolOfHarmony(harmony: Element): string | null {
  // `<kind>none</kind>` は MusicXML の N.C.。ルートは形だけなので見ない。
  if (harmony.querySelector('kind')?.textContent?.trim() === 'none') return 'N.C.'
  const root = harmony.querySelector('root')
  const step = root?.querySelector('root-step')?.textContent?.trim() ?? ''
  if (!/^[A-G]$/.test(step)) return null
  const rootText = step + accidentalText(root?.querySelector('root-alter')?.textContent)
  if (rootText === null) return null

  const bassElement = harmony.querySelector('bass')
  let bassText = ''
  if (bassElement) {
    const bassStep = bassElement.querySelector('bass-step')?.textContent?.trim() ?? ''
    const accidental = accidentalText(bassElement.querySelector('bass-alter')?.textContent)
    if (!/^[A-G]$/.test(bassStep) || accidental === null) return null
    bassText = `/${bassStep}${accidental}`
  }

  const kind = harmony.querySelector('kind')
  const written = kind?.getAttribute('text')
  if (written !== null && written !== undefined) {
    const symbol = `${rootText}${written.trim()}${bassText}`
    if (parseChord(symbol) !== null) return symbol
  }
  if (harmony.querySelector('degree')) return null
  const quality = QUALITY_OF_KIND[kind?.textContent?.trim() ?? '']
  if (quality === undefined) return null
  const symbol = `${rootText}${quality}${bassText}`
  return parseChord(symbol) === null ? null : symbol
}

/** `<root-alter>` の値 → `#` / `b`。無ければ ''、半音 1 つ以外は null。 */
function accidentalText(alter: string | null | undefined): string | null {
  const value = alter === null || alter === undefined || alter.trim() === '' ? 0 : Number(alter)
  return value === 0 ? '' : value === 1 ? '#' : value === -1 ? 'b' : null
}

// ---------------------------------------------------------------------------
// 型の付け替え (#117)

export type BassRebuild =
  | { ok: true; score: Score; measures: number }
  | { ok: false; reason: 'no-chords' | 'time' }

/**
 * 譜面に残ったコードから、ベースを型 (#104) で作り直す。`only` を渡せば
 * その小節だけ、渡さなければコードのある小節すべて。
 *
 * 小節の頭にコードが無ければ前から続くコードを使う -- コード譜を読む
 * のと同じ。`N.C.` の所と、曲の頭でまだコードが無い所は休符。コードが 1 つも付いていない小節は
 * 触らない: 作り直す手がかりが無く、手で入れた音を消すだけになる。
 *
 * ルートの位置と経過音は前後の小節を見て決まるので、生成はいつも曲の
 * 頭から通してやり、作り直す小節だけを差し替える。1 小節だけ作り直しても、
 * 全部作り直したときのその小節と同じ形になる。
 *
 * 4/4 だけ: 型の音価が 8 分 1・2・4・8 個ぶんで書けるのは 4/4 の等分だけで、
 * 3/4 の半分 (8 分 3 つ) は 1 つの音価で書けない。
 */
export function rebuildBass(score: Score, pattern: Pattern, only?: number): BassRebuild {
  if (score.time.beats !== 4 || score.time.beatType !== 4) return { ok: false, reason: 'time' }
  const slots = chordSlots(score.time)
  const progression: Progression = []
  const targets: number[] = []
  let carried: string | null = null
  score.measures.forEach((_, measure) => {
    const marks = chordsInMeasure(score, measure)
    const symbols: (string | null)[] = []
    for (let slot = 0; slot < slots; slot++) {
      const mark = marks.find((candidate) => candidate.at === slot * CHORD_STEP)
      if (mark) carried = mark.symbol
      symbols.push(carried)
    }
    progression.push(fewestParts(symbols).map((symbol) => (symbol === null || isNoChord(symbol) ? null : parseChord(symbol))))
    if (marks.length > 0 && (only === undefined || only === measure)) targets.push(measure)
  })
  if (targets.length === 0) return { ok: false, reason: 'no-chords' }
  const lines = bassLine(progression, score.time, TUNINGS[score.tuning], pattern)
  const measures = score.measures.map((entries, measure) => (targets.includes(measure) ? lines[measure] : entries))
  return { ok: true, score: { ...score, measures }, measures: targets.length }
}

/** 位置ごとの記号を、小節を等分する最少の個数にまとめる (`C C C C` → `C`)。 */
function fewestParts<T>(symbols: T[]): T[] {
  for (let parts = 1; parts <= symbols.length; parts++) {
    if (symbols.length % parts !== 0) continue
    const size = symbols.length / parts
    if (symbols.every((symbol, index) => symbol === symbols[index - (index % size)])) {
      return symbols.filter((_, index) => index % size === 0)
    }
  }
  return symbols
}
