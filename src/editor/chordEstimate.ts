/**
 * ミックスされた曲の音声から、拍ごとのコードを推定する (#107)。
 * 拍の時刻は #106 (`beats.ts`) から受け取る。
 *
 * 1. クロマ: 短時間スペクトルを 12 の音名に畳む。和音の帯域 (おおむね
 *    80〜2000 Hz) に絞り、拍ごとに平均して「拍クロマ」にする。拍単位に
 *    すると打楽器の雑音が平均で薄まる
 * 2. テンプレート照合: 12 ルート × 長・短の 3 和音、計 24 個との相関。
 *    7th やテンションは当てに行かない -- 誤りが増えるうえ、ベースの下書き
 *    にはルートと長短が合えば足りる
 * 3. 平滑化: 拍ごとの判定は 1 拍ごとにちらつくので、同じコードに留まり
 *    やすい遷移の HMM で Viterbi にかける
 * 4. ベース音: 低音域だけのクロマを別に取る。それがコードの 3 度か 5 度で、
 *    そのコードの間ずっと続くなら分数コード (`C/E`) にする
 *
 * refuse-don't-round をここにも当てる: どのテンプレートとも相関が弱い拍は
 * N (コード無し) にする。それらしいコードで埋めると、下書きを直す人が
 * 「合っている所」と「推測で埋めた所」を見分けられない。
 *
 * 純関数で依存は足さない。FFT は beats.ts のものを使う。
 */

import { forEachSpectrum } from './beats.ts'

/**
 * クロマ用の解析フレーム。低音の半音を分けるには周波数の分解能が要る
 * (80 Hz 付近の半音は 5 Hz 弱): 8192 点なら 44.1kHz で 5.4 Hz。時間の
 * 細かさは拍単位で平均するので要らない。
 */
const FRAME = 8192
const HOP = 4096

/** 和音を見る帯域 (Hz)。 */
const CHORD_BAND = { min: 80, max: 2000 }
/** ベース音を見る帯域 (Hz)。5 弦の低い B から、G 弦の 12 フレットあたりまで。 */
const BASS_BAND = { min: 30, max: 250 }

/**
 * テンプレートとの相関 (ピアソン) がこれ未満の拍は N。3 和音を鳴らした
 * 拍ならおおむね 0.7 以上、打楽器だけ・無音・クラスタは 0.3 を切る。
 */
const MIN_CORRELATION = 0.45

/**
 * 1 拍ごとに別のコードへ移るときの罰 (対数尤度の単位)。大きいほど判定が
 * 粘る。相関の差 (0〜1) を `EMISSION_SCALE` 倍したものと比べる値。1 拍だけ
 * 別のコードへ寄り道すると罰を 2 回払うので、相関の差が 1 未満 (実際には
 * いつも) なら 1 拍だけのコードには飛ばない。2 拍続けば、差が 0.5 を超える
 * 所で移る。ベースの下書きには、経過和音より小節の骨組みの方が役に立つ。
 */
const SWITCH_PENALTY = 5
const EMISSION_SCALE = 10

/** ベース音を「鳴っている」と言える、低音クロマの最大値の 2 位に対する比。 */
const BASS_MARGIN = 1.3

export type EstimatedChord = {
  /** ルートのピッチクラス (C = 0)。 */
  root: number
  minor: boolean
  /** 分数コードのベース音のピッチクラス。ルートと同じなら null。 */
  bass: number | null
}

export type ChordEstimate = {
  /** `beats[i]` から `beats[i + 1]` までのコード。読めない拍は null (N)。 */
  chords: (EstimatedChord | null)[]
  /** N にした拍の数。 */
  unread: number
}

const MAJOR = [0, 4, 7]
const MINOR = [0, 3, 7]

/** 周波数 → ピッチクラス。A4 = 440 Hz = MIDI 69。 */
function pitchClassOf(frequency: number): number {
  const midi = Math.round(12 * Math.log2(frequency / 440) + 69)
  return ((midi % 12) + 12) % 12
}

/**
 * 拍ごとのクロマを 2 本 (和音の帯域・ベースの帯域) 作る。各フレームを
 * その中心の時刻が入る拍に足し、拍ごとに平均する。
 */
export function beatChroma(
  samples: Float32Array,
  sampleRate: number,
  beats: number[],
): { chord: Float64Array[]; bass: Float64Array[] } {
  const count = Math.max(0, beats.length - 1)
  const chord = Array.from({ length: count }, () => new Float64Array(12))
  const bass = Array.from({ length: count }, () => new Float64Array(12))
  const frames = new Int32Array(count)

  const binHz = sampleRate / FRAME
  const lastBin = Math.min(FRAME / 2 - 1, Math.ceil(Math.max(CHORD_BAND.max, BASS_BAND.max) / binHz) + 1)

  let beat = 0
  forEachSpectrum(
    samples,
    (magnitude, frame) => {
      const centre = (frame * HOP + FRAME / 2) / sampleRate
      while (beat < count && centre >= beats[beat + 1]) beat++
      if (beat >= count || centre < beats[0]) return
      for (let bin = 2; bin <= lastBin; bin++) {
        // スペクトルの山 (両隣より大きい bin) だけを数える。全 bin を足すと、
        // 雑音の床と窓の裾の漏れが音名ごとの bin の数の偏りのまま積もり、
        // 鳴っている音より「bin の多い音名」が勝つ。
        const value = magnitude[bin]
        const below = magnitude[bin - 1]
        const above = magnitude[bin + 1]
        if (value <= below || value <= above) continue
        // 山の本当の周波数は bin の間にある。低音では bin の幅 (5 Hz) が半音
        // より広いので、bin の中心で音名を決めると E1 (41 Hz) が F になる。
        // 対数振幅の放物線で山の位置を補う。
        const a = Math.log(below + 1e-12)
        const b = Math.log(value + 1e-12)
        const c = Math.log(above + 1e-12)
        const curvature = a - 2 * b + c
        const shift = curvature < 0 ? (0.5 * (a - c)) / curvature : 0
        const frequency = (bin + shift) * binHz
        const pitchClass = pitchClassOf(frequency)
        if (frequency >= CHORD_BAND.min && frequency <= CHORD_BAND.max) chord[beat][pitchClass] += value
        if (frequency >= BASS_BAND.min && frequency <= BASS_BAND.max) bass[beat][pitchClass] += value
      }
      frames[beat]++
    },
    FRAME,
    HOP,
  )
  // 拍ごとに平均し、和音は平方根で縮める: 大きい 1 音 (メロディ、強い
  // 倍音) が他の構成音を消さないため。ベースは 1 音を選ぶだけなので縮めない。
  for (let i = 0; i < count; i++) {
    if (frames[i] === 0) continue
    for (let pc = 0; pc < 12; pc++) {
      chord[i][pc] = Math.sqrt(chord[i][pc] / frames[i])
      bass[i][pc] /= frames[i]
    }
  }
  return { chord, bass }
}

/** ピアソンの相関。どちらかが平らなら 0。 */
function correlation(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let meanA = 0
  let meanB = 0
  for (let i = 0; i < 12; i++) {
    meanA += a[i]
    meanB += b[i]
  }
  meanA /= 12
  meanB /= 12
  let top = 0
  let squaresA = 0
  let squaresB = 0
  for (let i = 0; i < 12; i++) {
    top += (a[i] - meanA) * (b[i] - meanB)
    squaresA += (a[i] - meanA) ** 2
    squaresB += (b[i] - meanB) ** 2
  }
  return squaresA > 0 && squaresB > 0 ? top / Math.sqrt(squaresA * squaresB) : 0
}

/** 24 個のテンプレート。状態番号 = root * 2 + (minor ? 1 : 0)、24 が N。 */
const TEMPLATES: number[][] = Array.from({ length: 24 }, (_, state) => {
  const root = state >> 1
  const shape = state & 1 ? MINOR : MAJOR
  const template = new Array<number>(12).fill(0)
  for (const interval of shape) template[(root + interval) % 12] = 1
  return template
})
const NO_CHORD = 24

/**
 * 各拍の各状態の得点 (相関)。N の得点は閾値そのもの: どのテンプレートも
 * 閾値を超えなければ N が勝つ。
 */
function emissions(chroma: Float64Array[]): Float64Array[] {
  return chroma.map((vector) => {
    const scores = new Float64Array(25)
    for (let state = 0; state < 24; state++) scores[state] = correlation(vector, TEMPLATES[state])
    scores[NO_CHORD] = MIN_CORRELATION
    return scores
  })
}

/** 同じ状態に留まりやすい遷移での Viterbi。得点は相関 × EMISSION_SCALE。 */
function viterbi(scores: Float64Array[]): number[] {
  if (scores.length === 0) return []
  let previous = Float64Array.from(scores[0], (value) => value * EMISSION_SCALE)
  const back: Int8Array[] = []
  for (let t = 1; t < scores.length; t++) {
    let bestState = 0
    for (let state = 1; state < 25; state++) if (previous[state] > previous[bestState]) bestState = state
    const current = new Float64Array(25)
    const from = new Int8Array(25)
    for (let state = 0; state < 25; state++) {
      const stay = previous[state]
      const move = previous[bestState] - SWITCH_PENALTY
      from[state] = stay >= move ? state : bestState
      current[state] = Math.max(stay, move) + scores[t][state] * EMISSION_SCALE
    }
    back.push(from)
    previous = current
  }
  let state = 0
  for (let s = 1; s < 25; s++) if (previous[s] > previous[state]) state = s
  const path = [state]
  for (let t = back.length - 1; t >= 0; t--) {
    state = back[t][state]
    path.push(state)
  }
  return path.reverse()
}

/** 低音クロマで、はっきり 1 つの音名が勝っていればそれ。 */
function bassNote(vector: Float64Array): number | null {
  let first = 0
  for (let pc = 1; pc < 12; pc++) if (vector[pc] > vector[first]) first = pc
  let second = -1
  for (let pc = 0; pc < 12; pc++) {
    if (pc === first) continue
    if (second < 0 || vector[pc] > vector[second]) second = pc
  }
  return vector[first] > 0 && vector[first] >= vector[second] * BASS_MARGIN ? first : null
}

/**
 * 拍の時刻から、拍ごとのコードを推定する。`beats` は昇順の秒で、
 * `beats[i]` から `beats[i + 1]` が 1 拍。返る配列は拍の数 - 1 の長さ。
 */
export function estimateChords(
  samples: Float32Array,
  sampleRate: number,
  beats: number[],
): ChordEstimate {
  const { chord, bass } = beatChroma(samples, sampleRate, beats)
  const path = viterbi(emissions(chord))

  const chords: (EstimatedChord | null)[] = path.map((state) =>
    state === NO_CHORD ? null : { root: state >> 1, minor: (state & 1) === 1, bass: null },
  )

  // 分数コード: 同じコードが続く区間ごとに、ベース音の多数決を取る。
  // 拍ごとに決めると、ベースのフレーズの経過音でコードが割れる。
  for (let start = 0; start < path.length; ) {
    let end = start + 1
    while (end < path.length && path[end] === path[start]) end++
    const estimate = chords[start]
    if (estimate) {
      const votes = new Map<number, number>()
      for (let i = start; i < end; i++) {
        const note = bassNote(bass[i])
        if (note !== null) votes.set(note, (votes.get(note) ?? 0) + 1)
      }
      const [winner, count] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0] ?? [null, 0]
      const third = (estimate.root + (estimate.minor ? 3 : 4)) % 12
      const fifth = (estimate.root + 7) % 12
      if (winner !== null && count * 2 > end - start && (winner === third || winner === fifth)) {
        for (let i = start; i < end; i++) chords[i] = { ...estimate, bass: winner }
      }
    }
    start = end
  }

  return { chords, unread: chords.filter((value) => value === null).length }
}

/** 推定に使う綴り。長調は ♭ 寄り、短調は # 寄り (`Bb` と `C#m` がよく見る形)。 */
const MAJOR_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']
const MINOR_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B']
const BASS_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B']

/** 推定したコードの記号。`parseChord` が読める形 (`Am`、`C/E`)。 */
export function chordSymbol(chord: EstimatedChord): string {
  const head = chord.minor ? `${MINOR_NAMES[chord.root]}m` : MAJOR_NAMES[chord.root]
  return chord.bass === null ? head : `${head}/${BASS_NAMES[chord.bass]}`
}
