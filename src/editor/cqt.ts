/**
 * 定 Q 変換 (CQT) の特徴量 (#122)。ChordMini のコード認識モデルの入力。
 *
 * モデルは librosa 0.11 の `cqt` (sr 22050, hop 2048, fmin C1, 144 bin,
 * 1 オクターブ 24 bin, norm 1, sparsity 0.01, hann, scale, pad constant)
 * の log(|CQT| + 1e-6) で学習されているので、その手順をそのままなぞる:
 *
 * 1. 一度だけ先に 2 分の 1 に間引く (early downsample)。最上段のフィルタの
 *    遮断周波数 (約 2.08 kHz) がナイキストの 1/4 を下回るため
 * 2. 最上段のオクターブから順に、512 点の FFT とカーネルの積で 24 bin ずつ
 *    求め、1 オクターブ下りるたびに信号を 2 分の 1 に間引いてホップも半分に
 *    する。周波数とサンプリング周波数が一緒に半分になるので、カーネルは
 *    全オクターブで同じもの (大きさだけ √2 ずつ補正)
 * 3. 各 bin をフィルタ長の平方根で割る (scale)
 *
 * 間引きのローパスは librosa 既定の soxr ではなく、モデル配布元がブラウザ用に
 * 使っている Kaiser 窓 (255 タップ、β 12、新しいナイキストの 96% で遮断) の
 * sinc。数値は soxr と完全には一致しないが、配布元の WebGPU 実装と同じ近似。
 *
 * 純関数。Worker からそのまま呼べ、ブラウザ抜きで検査できる。
 */

import { fft } from './beats.ts'

/** モデルが学習された特徴量の設定 (配布元の config.json)。 */
export const CQT_SAMPLE_RATE = 22050
export const CQT_HOP = 2048
export const CQT_BINS = 144
const BINS_PER_OCTAVE = 24
const OCTAVES = CQT_BINS / BINS_PER_OCTAVE
const FMIN = 32.70319566257483
const N_FFT = 512
const SPARSITY = 0.01
const LOG_FLOOR = 1e-6

/** 1 フレームの長さ (秒)。フレーム t の中心は t × これ。 */
export const CQT_FRAME_SECONDS = CQT_HOP / CQT_SAMPLE_RATE

// --- 2 分の 1 の間引き -------------------------------------------------------

const TAPS = 255
const BETA = 12
/** 入力のサンプリング周波数に対する遮断 (サイクル/サンプル)。新しいナイキスト 0.25 の 96%。 */
const CUTOFF = 0.24

/** 第 1 種変形ベッセル関数 I0 (Kaiser 窓用)。級数で十分収束する。 */
function besselI0(x: number): number {
  let sum = 1
  let term = 1
  const half = x / 2
  for (let k = 1; k < 50; k++) {
    term *= (half / k) * (half / k)
    sum += term
    if (term < sum * 1e-16) break
  }
  return sum
}

const LOWPASS = (() => {
  const center = (TAPS - 1) / 2
  const taps = new Float64Array(TAPS)
  const norm = besselI0(BETA)
  let total = 0
  for (let n = 0; n < TAPS; n++) {
    const m = n - center
    const x = 2 * CUTOFF * m
    const sinc = m === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)
    const r = m / center
    const window = besselI0(BETA * Math.sqrt(Math.max(0, 1 - r * r))) / norm
    taps[n] = 2 * CUTOFF * sinc * window
    total += taps[n]
  }
  // 直流の利得を 1 に。
  for (let n = 0; n < TAPS; n++) taps[n] /= total
  return taps
})()

/**
 * サンプリング周波数を半分にする。長さは ceil(n / 2)、位相は揃える
 * (出力 m が入力 2m に対応)。`gain` は librosa の resample(scale=True) の
 * √2 を掛けるときに使う。
 */
export function halveRate(samples: Float32Array, gain = 1): Float32Array {
  const out = new Float32Array(Math.ceil(samples.length / 2))
  const center = (TAPS - 1) / 2
  for (let m = 0; m < out.length; m++) {
    const at = 2 * m - center
    let sum = 0
    const from = Math.max(0, -at)
    const to = Math.min(TAPS, samples.length - at)
    for (let k = from; k < to; k++) sum += LOWPASS[k] * samples[at + k]
    out[m] = sum * gain
  }
  return out
}

// --- カーネル -----------------------------------------------------------------

/** librosa の __bpo_to_alpha: 隣の bin との比から決まる相対帯域幅。 */
const ALPHA = (2 ** (2 / BINS_PER_OCTAVE) - 1) / (2 ** (2 / BINS_PER_OCTAVE) + 1)
const Q = 1 / ALPHA

/** bin k の中心周波数。 */
export function binFrequency(bin: number): number {
  return FMIN * 2 ** (bin / BINS_PER_OCTAVE)
}

/** librosa の wavelet_lengths (gamma 0): フィルタの長さ (サンプル、小数)。 */
function filterLength(frequency: number, sampleRate: number): number {
  return (Q * sampleRate) / frequency
}

type Kernel = { re: Float64Array; im: Float64Array; nonzero: Int32Array }[]

/**
 * 最上段オクターブの 24 本のフィルタを FFT したもの (正の周波数 0..256)。
 * librosa の __vqt_filter_fft と同じく、長さで正規化してから FFT し、
 * 大きさの小さい方から合計 1% までの係数を捨てる (sparsify_rows)。
 */
function topKernel(sampleRate: number): Kernel {
  const kernel: Kernel = []
  const half = N_FFT / 2 + 1
  for (let filter = 0; filter < BINS_PER_OCTAVE; filter++) {
    const frequency = binFrequency(CQT_BINS - BINS_PER_OCTAVE + filter)
    const length = filterLength(frequency, sampleRate)
    // np.arange(-L // 2, L // 2): floor(-L/2) から floor(L/2) の手前まで。
    const first = Math.floor(-length / 2)
    const count = Math.floor(length / 2) - first
    const re = new Float64Array(N_FFT)
    const im = new Float64Array(N_FFT)
    const pad = Math.floor((N_FFT - count) / 2)
    let windowSum = 0
    const window = new Float64Array(count)
    for (let j = 0; j < count; j++) {
      // scipy の get_window('hann', N) は周期版。
      window[j] = 0.5 - 0.5 * Math.cos((2 * Math.PI * j) / count)
      windowSum += window[j]
    }
    // norm=1 (L1) で割り、さらに length / n_fft を掛ける。
    const scale = length / N_FFT / windowSum
    for (let j = 0; j < count; j++) {
      const phase = (2 * Math.PI * frequency * (first + j)) / sampleRate
      re[pad + j] = Math.cos(phase) * window[j] * scale
      im[pad + j] = Math.sin(phase) * window[j] * scale
    }
    fft(re, im)
    const mags = new Float64Array(half)
    let total = 0
    for (let k = 0; k < half; k++) {
      mags[k] = Math.hypot(re[k], im[k])
      total += mags[k]
    }
    const sorted = Float64Array.from(mags).sort()
    let cumulative = 0
    let threshold = sorted[half - 1]
    for (let k = 0; k < half; k++) {
      cumulative += sorted[k] / total
      if (cumulative >= SPARSITY) {
        threshold = sorted[k]
        break
      }
    }
    const nonzero: number[] = []
    for (let k = 0; k < half; k++) if (mags[k] >= threshold) nonzero.push(k)
    kernel.push({ re: re.slice(0, half), im: im.slice(0, half), nonzero: Int32Array.from(nonzero) })
  }
  return kernel
}

/**
 * 1 オクターブぶんの応答の大きさ: 中心合わせ (両端に n_fft/2 のゼロ) の
 * 矩形窓 STFT と、カーネルの積和 (librosa の __cqt_response)。
 * 返すのは [フレーム][24] の |応答|。
 */
function octaveResponse(signal: Float32Array, hop: number, kernel: Kernel, gain: number): Float64Array[] {
  const frames = 1 + Math.floor(signal.length / hop)
  const out: Float64Array[] = []
  const re = new Float64Array(N_FFT)
  const im = new Float64Array(N_FFT)
  for (let t = 0; t < frames; t++) {
    const start = t * hop - N_FFT / 2
    for (let n = 0; n < N_FFT; n++) {
      const at = start + n
      re[n] = at >= 0 && at < signal.length ? signal[at] : 0
      im[n] = 0
    }
    fft(re, im)
    const row = new Float64Array(BINS_PER_OCTAVE)
    for (let filter = 0; filter < BINS_PER_OCTAVE; filter++) {
      const { re: kr, im: ki, nonzero } = kernel[filter]
      let sumRe = 0
      let sumIm = 0
      for (const k of nonzero) {
        sumRe += kr[k] * re[k] - ki[k] * im[k]
        sumIm += kr[k] * im[k] + ki[k] * re[k]
      }
      row[filter] = Math.hypot(sumRe, sumIm) * gain
    }
    out.push(row)
  }
  return out
}

export type CqtFeatures = {
  /** フレーム数。 */
  frames: number
  /** [frames][144] を行優先で並べた log(|CQT| + 1e-6)。bin 0 が C1。 */
  data: Float32Array
}

/** 22,050 Hz モノラルの PCM から、モデルの入力になる特徴量を作る。 */
export function cqtFeatures(samples: Float32Array): CqtFeatures {
  // early downsample: 22050 → 11025、ホップ 2048 → 1024。
  let signal = halveRate(samples, Math.SQRT2)
  let sampleRate = CQT_SAMPLE_RATE / 2
  let hop = CQT_HOP / 2
  const baseRate = sampleRate
  const kernel = topKernel(baseRate)

  const octaves: Float64Array[][] = []
  for (let octave = 0; octave < OCTAVES; octave++) {
    // fft_basis *= sqrt(sr / my_sr)
    octaves.push(octaveResponse(signal, hop, kernel, Math.sqrt(baseRate / sampleRate)))
    if (hop % 2 === 0 && octave + 1 < OCTAVES) {
      hop /= 2
      sampleRate /= 2
      signal = halveRate(signal, Math.SQRT2)
    }
  }

  const frames = Math.min(...octaves.map((rows) => rows.length))
  const data = new Float32Array(frames * CQT_BINS)
  const norms = Array.from({ length: CQT_BINS }, (_, bin) => Math.sqrt(filterLength(binFrequency(bin), baseRate)))
  octaves.forEach((rows, octave) => {
    const firstBin = CQT_BINS - BINS_PER_OCTAVE * (octave + 1)
    for (let t = 0; t < frames; t++) {
      for (let filter = 0; filter < BINS_PER_OCTAVE; filter++) {
        const bin = firstBin + filter
        data[t * CQT_BINS + bin] = Math.log(rows[t][filter] / norms[bin] + LOG_FLOOR)
      }
    }
  })
  return { frames, data }
}
