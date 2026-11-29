import { test, expect } from '@playwright/test'
import { parseChord } from '../src/editor/chordChart.ts'
import { beatChords, CLASSES, FEATURE_MEAN, frameClasses, modelBatches, SEQ_LEN, symbolOfClass, WINDOWS_PER_RUN } from '../src/editor/chordModel.ts'
import { binFrequency, CQT_BINS, CQT_FRAME_SECONDS, CQT_SAMPLE_RATE, cqtFeatures, halveRate } from '../src/editor/cqt.ts'

/**
 * ChordMini のコード認識モデル (#122) の、モデルの外側。モデル本体は
 * Hugging Face から読むので、通しの確認は song-draft.spec.ts の画面のテスト
 * (CI がモデルを取りに行く)。ここは手元で回る純関数: CQT の特徴量、
 * 間引き、窓分け、平滑化、拍への割り当て、語彙の綴り。
 */

function sine(frequency: number, seconds: number, rate: number, amplitude = 0.5): Float32Array {
  const samples = new Float32Array(Math.round(seconds * rate))
  for (let i = 0; i < samples.length; i++) samples[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / rate)
  return samples
}

function rms(samples: Float32Array, from = 0, to = samples.length): number {
  let sum = 0
  for (let i = from; i < to; i++) sum += samples[i] * samples[i]
  return Math.sqrt(sum / (to - from))
}

test.describe('間引き', () => {
  test('長さは半分 (切り上げ)、直流と低い音はそのまま、新しいナイキストより上は消える', () => {
    expect(halveRate(new Float32Array(11)).length).toBe(6)
    const dc = halveRate(new Float32Array(2000).fill(1))
    expect(dc[500]).toBeCloseTo(1, 4)
    const low = halveRate(sine(1000, 1, 44100))
    expect(rms(low, 1000, 21000)).toBeCloseTo(0.5 / Math.SQRT2, 2)
    const high = halveRate(sine(15000, 1, 44100))
    expect(rms(high, 1000, 21000)).toBeLessThan(1e-4)
  })

  test('gain を掛けられる (librosa の scale=True の √2)', () => {
    const doubled = halveRate(new Float32Array(2000).fill(1), Math.SQRT2)
    expect(doubled[500]).toBeCloseTo(Math.SQRT2, 4)
  })
})

test.describe('CQT の特徴量', () => {
  test('フレーム数は 1 + floor(長さ / hop)、bin は 144', () => {
    const seconds = 5
    const { frames, data } = cqtFeatures(new Float32Array(seconds * CQT_SAMPLE_RATE))
    expect(frames).toBe(1 + Math.floor((seconds * CQT_SAMPLE_RATE) / 2048))
    expect(data.length).toBe(frames * CQT_BINS)
    expect(CQT_FRAME_SECONDS).toBeCloseTo(0.0929, 4)
  })

  test('無音は log(1e-6) にそろう', () => {
    const { data } = cqtFeatures(new Float32Array(3 * CQT_SAMPLE_RATE))
    for (const value of data) expect(value).toBeCloseTo(Math.log(1e-6), 6)
  })

  test('正弦波はその音の bin で一番大きい (どのオクターブでも)', () => {
    for (const bin of [6, 30, 57, 81, 100, 130]) {
      const { frames, data } = cqtFeatures(sine(binFrequency(bin), 4, CQT_SAMPLE_RATE))
      const t = Math.floor(frames / 2)
      const row = data.subarray(t * CQT_BINS, (t + 1) * CQT_BINS)
      const peak = row.indexOf(Math.max(...row))
      expect(peak, `bin ${bin}`).toBe(bin)
    }
  })

  test('scale=True の大きさ: 振幅 A の正弦波は A/2 × √(22,050 Hz でのフィルタ長)', () => {
    // librosa の scale=True は各 bin をフィルタ長の平方根で割る (FFT の
    // norm='ortho' と同じ考え)。白色雑音が平らになる代わりに、正弦波は低い
    // ほど大きい。間引いた段の √2 と長さの取り直しで、間引かない計算と一致する。
    const r = 2 ** (2 / 24)
    const q = (r + 1) / (r - 1)
    for (const bin of [0, 36, 84, 143]) {
      const { frames, data } = cqtFeatures(sine(binFrequency(bin), 4, CQT_SAMPLE_RATE))
      const t = Math.floor(frames / 2)
      const expected = 0.25 * Math.sqrt((q * CQT_SAMPLE_RATE) / binFrequency(bin))
      expect(Math.exp(data[t * CQT_BINS + bin]) / expected, `bin ${bin}`).toBeCloseTo(1, 1)
    }
  })
})

test.describe('モデルの入出力', () => {
  test('108 フレームの窓を 16 窓ずつに詰め、足りない分は平均で埋める', () => {
    const frames = SEQ_LEN * WINDOWS_PER_RUN + 10
    const data = new Float32Array(frames * CQT_BINS).fill(1)
    const batches = modelBatches(data, frames)
    expect(batches).toHaveLength(2)
    expect(batches[0].length).toBe(WINDOWS_PER_RUN * SEQ_LEN * CQT_BINS)
    expect(batches[0].every((value) => value === 1)).toBe(true)
    expect(batches[1][10 * CQT_BINS - 1]).toBe(1)
    expect(batches[1][10 * CQT_BINS]).toBeCloseTo(FEATURE_MEAN, 6)
  })

  test('ロジットは 9 フレームで均してから一番大きいもの: 1 フレームだけの跳ねは消える', () => {
    const frames = 30
    const logits = new Float32Array(frames * CLASSES)
    for (let t = 0; t < frames; t++) logits[t * CLASSES + (t < 15 ? 1 : 71)] = 5
    logits[7 * CLASSES + 29] = 9
    const classes = frameClasses(logits, frames)
    expect(classes[7]).toBe(1)
    expect(classes[0]).toBe(1)
    expect(classes[29]).toBe(71)
  })

  test('拍には中心が入るフレームの多数決。拍の数 - 1 だけ返る', () => {
    const step = CQT_FRAME_SECONDS
    // 0〜9 が C、10〜19 が Am (語彙 9 × 14 + 0)
    const classes = [...Array(10).fill(1), ...Array(10).fill(126)]
    expect(beatChords(classes, [0, 10 * step - 0.001, 20 * step - 0.001])).toEqual(['C', 'Am'])
    // フレームが入らない短い拍は、中央に一番近いフレーム
    expect(beatChords(classes, [12.2 * step, 12.4 * step])).toEqual(['Am'])
    // X と N は N.C.
    expect(beatChords([168, 168, 169], [0, 3 * step])).toEqual([null])
  })
})

test('語彙はどれも parseChord で読め、根音が合う', () => {
  for (let index = 0; index < 168; index++) {
    const symbol = symbolOfClass(index)
    expect(symbol, `class ${index}`).not.toBeNull()
    const chord = parseChord(symbol as string)
    expect(chord, symbol as string).not.toBeNull()
    expect(chord?.root, symbol as string).toBe(Math.floor(index / 14))
  }
  expect([0, 1, 11, 14, 15, 102].map(symbolOfClass)).toEqual(['Cm', 'C', 'Cm7b5', 'C#m', 'Db', 'Gm6'])
  expect(symbolOfClass(168)).toBeNull()
  expect(symbolOfClass(169)).toBeNull()
})
