/**
 * 曲の音声から、ベースの下書きのもとになるコード譜を作る (#108)。
 *
 * #106 の拍と小節頭、#107 の拍ごとのコードを、#103 のコード譜
 * (`| C | Am | F G |`) にまとめる。譜面にするのは fromChordChart で、
 * ここはその手前まで。コード譜という人が読んで直せる形を挟むのは、
 * 推定が外れた所を本人が直してから作れるようにするため -- README の
 * 「推定値を黙って書き込まない」を、テンポ・小節頭・コードのどれにも通す。
 *
 * 拍の推定はテンポのオクターブ (半分・倍) を取り違えることがある
 * (beats.ts の注)。どれが正しいかは聞けば一言で済むので、解析のときに
 * 3 通りの拍の格子それぞれでコードを読んでおき、確認画面で選ばせる。
 *
 * 純関数 (PCM → 解析結果、解析結果 → コード譜)。ブラウザ抜きで検査でき、
 * Web Worker からもそのまま呼べる。
 */

import { trackSong, type BeatTrack } from './beats.ts'
import { chordSymbol, estimateChords } from './chordEstimate.ts'
import { MAX_MEASURES } from './model.ts'

/** 拍の数え方の 3 通り。found が推定どおり、half と double はその半分・倍。 */
export const TEMPO_CHOICES = ['half', 'found', 'double'] as const
export type TempoChoice = (typeof TEMPO_CHOICES)[number]

/** 1 通りの拍の格子と、その拍ごとに読んだコード。 */
export type BeatGrid = {
  /** 4 分音符の BPM。 */
  bpm: number
  /** 拍の時刻 (秒)、昇順。 */
  beats: number[]
  /** 最初の小節頭が `beats` の何番目か。 */
  downbeat: number
  /** `beats[i]` から `beats[i + 1]` のコード記号。読めない拍は null。 */
  chords: (string | null)[]
}

export type SongAnalysis =
  | {
      ok: true
      /** 小節頭の位相を決めきれたか。false なら確認画面で目立たせる。 */
      downbeatConfident: boolean
      grids: Record<TempoChoice, BeatGrid>
    }
  | { ok: false; reason: 'too-short' | 'silent' | 'no-pulse' }

/** 4/4 だけを扱う: 小節頭の推定 (beats.ts) が 4 拍の位相しか見ていない。 */
const BEATS_PER_BAR = 4

/** 推定した拍から、半分・倍の格子も作る。コードはまだ空。 */
export function beatGrids(
  bpm: number,
  beats: number[],
  downbeat: number,
): Record<TempoChoice, Omit<BeatGrid, 'chords'>> {
  // 倍: 拍の間に中点を足す。小節頭の拍の番号も倍になる。
  const doubled: number[] = []
  beats.forEach((time, index) => {
    doubled.push(time)
    if (index + 1 < beats.length) doubled.push((time + beats[index + 1]) / 2)
  })
  // 半分: 小節頭と同じ偶奇の拍だけを残す。小節頭を外すと、どの位相を
  // 選んでも 1 拍目が拍の裏になる。
  const parity = downbeat % 2
  const halved = beats.filter((_, index) => index % 2 === parity)
  return {
    half: { bpm: Math.round(bpm / 2), beats: halved, downbeat: (downbeat - parity) / 2 },
    found: { bpm, beats, downbeat },
    double: { bpm: bpm * 2, beats: doubled, downbeat: downbeat * 2 },
  }
}

/**
 * 拍の時刻から拍ごとのコード記号を読むもの (返る配列は拍の数 - 1)。
 * 標準はテンプレート照合 (#107)、もう 1 つは ChordMini のモデル (#122)。
 */
export type ChordReader = (beats: number[]) => (string | null)[]

/** #107 のテンプレート照合で読む。 */
export function templateReader(samples: Float32Array, sampleRate: number): ChordReader {
  return (beats) =>
    estimateChords(samples, sampleRate, beats).chords.map((chord) => (chord ? chordSymbol(chord) : null))
}

/** 曲の PCM を解析する。数分の曲で数秒かかるので、画面からは Worker で呼ぶ。 */
export function analyzeSong(samples: Float32Array, sampleRate: number): SongAnalysis {
  const track = trackSong(samples, sampleRate)
  if (!track.ok) return track
  return analyzeTrack(track, templateReader(samples, sampleRate))
}

/** 拍の推定が済んだ曲を、3 通りの格子それぞれで `read` に読ませる。 */
export function analyzeTrack(track: BeatTrack, read: ChordReader): SongAnalysis {
  const grids = beatGrids(track.bpm, track.beats, track.downbeat)
  const withChords = (grid: Omit<BeatGrid, 'chords'>): BeatGrid => ({ ...grid, chords: read(grid.beats) })
  return {
    ok: true,
    downbeatConfident: track.downbeatConfident,
    grids: { half: withChords(grids.half), found: withChords(grids.found), double: withChords(grids.double) },
  }
}

/** 1 小節ぶん: 始まる時刻と、拍ごとのコード。 */
export type SongBar = { start: number; chords: (string | null)[] }

/**
 * 格子を小節に分ける。`shift` は小節頭を何拍後ろへずらすか (確認画面で
 * 本人が直す分)。小節頭より前の拍 (弱起) と、最後の欠けた小節は捨てる。
 */
export function songBars(grid: BeatGrid, shift = 0): SongBar[] {
  const first = (((grid.downbeat + shift) % BEATS_PER_BAR) + BEATS_PER_BAR) % BEATS_PER_BAR
  const bars: SongBar[] = []
  for (let beat = first; beat + BEATS_PER_BAR <= grid.chords.length; beat += BEATS_PER_BAR) {
    bars.push({ start: grid.beats[beat], chords: grid.chords.slice(beat, beat + BEATS_PER_BAR) })
  }
  return bars
}

/**
 * 1 小節の拍ごとのコードを、小節を等分する最少の個数にまとめる:
 * `C C C C` → `C`、`F F G G` → `F G`。読めない拍は `N.C.`。
 */
export function barChart(chords: (string | null)[]): string {
  const symbols = chords.map((chord) => chord ?? 'N.C.')
  for (let parts = 1; parts <= symbols.length; parts++) {
    if (symbols.length % parts !== 0) continue
    const size = symbols.length / parts
    const even = symbols.every((symbol, index) => symbol === symbols[index - (index % size)])
    if (even) return symbols.filter((_, index) => index % size === 0).join(' ')
  }
  return symbols.join(' ')
}

/** 1 行に並べる小節の数。紙のコード譜と同じ 4 小節。 */
const BARS_PER_LINE = 4

/**
 * 小節の列を、`from` 小節目 (0 から) から最大 MAX_MEASURES 小節の
 * コード譜にする。それより長い曲は範囲を選んで何回かに分けて作る --
 * 譜面の上限 (model.ts) を曲の長さに合わせて上げると、印刷も編集も
 * その長さを前提にしていない所から崩れる。
 */
export function songChart(bars: SongBar[], from = 0): string {
  const chosen = bars.slice(from, from + MAX_MEASURES)
  const lines: string[] = []
  for (let index = 0; index < chosen.length; index += BARS_PER_LINE) {
    const line = chosen.slice(index, index + BARS_PER_LINE).map((bar) => barChart(bar.chords))
    lines.push(`| ${line.join(' | ')} |`)
  }
  return lines.join('\n')
}

/** 秒 → `m:ss`。確認画面で範囲の始まりを示す。 */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}
