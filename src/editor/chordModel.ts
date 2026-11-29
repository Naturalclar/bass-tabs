/**
 * ChordMini のコード認識モデル (#122) の、モデルの外側の純関数: 入力の窓分け、
 * 出力の平滑化と argmax、フレームから拍への割り当て、語彙からコード記号へ。
 * 推論そのもの (onnxruntime-web) は chordModelRuntime.ts。
 *
 * モデルは Hugging Face の musetric/chordmini-onnx (MIT と記載、元の重みは
 * ptnghia-j/ChordMini)。設定値はその config.json のもの。
 */

import { CQT_BINS, CQT_FRAME_SECONDS } from './cqt.ts'

/** 1 窓のフレーム数。 */
export const SEQ_LEN = 108
/** 1 回の推論に入れる窓の数。配布元のグラフは 16 窓で固定。 */
export const WINDOWS_PER_RUN = 16
export const CLASSES = 170
/** グラフ内の正規化の平均。足りないフレームはこの値で埋める (正規化後に 0 になる)。 */
export const FEATURE_MEAN = -2.2279880046844482
/** ロジットの移動平均の幅 (フレーム)。 */
const SMOOTHING = 9

/** 語彙の並び: 12 根音 × 14 種、そのあと X (不明) と N (コードなし)。 */
const QUALITY_SUFFIX = ['m', '', 'dim', 'aug', 'm6', '6', 'm7', 'mM7', 'maj7', '7', 'dim7', 'm7b5', 'sus2', 'sus4']
const QUALITIES = QUALITY_SUFFIX.length
/** chordEstimate.ts と同じ綴り: 長調系は ♭ 寄り、短調系は # 寄り。 */
const MAJOR_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']
const MINOR_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B']

/** 語彙の番号をコード記号に。X と N は null (`N.C.`)。 */
export function symbolOfClass(index: number): string | null {
  if (index < 0 || index >= 12 * QUALITIES) return null
  const root = Math.floor(index / QUALITIES)
  const suffix = QUALITY_SUFFIX[index % QUALITIES]
  return `${suffix.startsWith('m') && !suffix.startsWith('maj') ? MINOR_NAMES[root] : MAJOR_NAMES[root]}${suffix}`
}

/**
 * 特徴量 ([frames][144]) を 108 フレームの窓に切り、16 窓ずつの塊にする。
 * 最後の窓と最後の塊の足りない分は FEATURE_MEAN で埋める。
 */
export function modelBatches(data: Float32Array, frames: number): Float32Array[] {
  const windows = Math.max(1, Math.ceil(frames / SEQ_LEN))
  const runs = Math.ceil(windows / WINDOWS_PER_RUN)
  const size = WINDOWS_PER_RUN * SEQ_LEN * CQT_BINS
  const batches: Float32Array[] = []
  for (let run = 0; run < runs; run++) {
    const batch = new Float32Array(size).fill(FEATURE_MEAN)
    const from = run * size
    batch.set(data.subarray(from, Math.min(data.length, from + size)))
    batches.push(batch)
  }
  return batches
}

/**
 * ロジット ([frames][170]、塊をつないだもの) を 9 フレームの移動平均に
 * してから、フレームごとに一番大きい語彙の番号を返す。端は取れる分だけで平均。
 */
export function frameClasses(logits: Float32Array, frames: number): number[] {
  const half = Math.floor(SMOOTHING / 2)
  const labels: number[] = []
  const sums = new Float64Array(CLASSES)
  for (let t = 0; t < frames; t++) {
    sums.fill(0)
    const from = Math.max(0, t - half)
    const to = Math.min(frames - 1, t + half)
    for (let u = from; u <= to; u++) {
      for (let c = 0; c < CLASSES; c++) sums[c] += logits[u * CLASSES + c]
    }
    let best = 0
    for (let c = 1; c < CLASSES; c++) if (sums[c] > sums[best]) best = c
    labels.push(best)
  }
  return labels
}

/**
 * フレームごとの語彙を拍に割り当てる。拍 i は `beats[i]` から `beats[i + 1]`
 * (estimateChords と同じく、返る配列は拍の数 - 1)。中心がその拍に入る
 * フレームの多数決で、同数なら早い方。フレームが 1 つも入らない短い拍は、
 * 拍の中央に一番近いフレーム。
 */
export function beatChords(classes: number[], beats: number[]): (string | null)[] {
  const chords: (string | null)[] = []
  for (let i = 0; i + 1 < beats.length; i++) {
    const first = Math.max(0, Math.ceil(beats[i] / CQT_FRAME_SECONDS))
    const last = Math.min(classes.length - 1, Math.ceil(beats[i + 1] / CQT_FRAME_SECONDS) - 1)
    const votes = new Map<number, number>()
    let winner = -1
    for (let t = first; t <= last; t++) {
      const count = (votes.get(classes[t]) ?? 0) + 1
      votes.set(classes[t], count)
      if (winner < 0 || count > (votes.get(winner) ?? 0)) winner = classes[t]
    }
    if (winner < 0) {
      const middle = Math.round((beats[i] + beats[i + 1]) / 2 / CQT_FRAME_SECONDS)
      winner = classes[Math.min(classes.length - 1, Math.max(0, middle))] ?? -1
    }
    chords.push(symbolOfClass(winner))
  }
  return chords
}
