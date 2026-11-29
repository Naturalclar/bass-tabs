/**
 * ミックスされた曲の音声から、拍の時刻と小節の頭を推定する (#106)。
 * コード推定 (#107) を小節に割り当てるための時間軸。
 *
 * `audio.ts` の `estimateGrid` はベース単体の録音を前提に「全オンセットが
 * 1 つの等間隔の格子に乗る」ことを求めるが、曲の音源はドラム・ギター・
 * 声の発音とシンコペーションが混ざるのでほぼ必ず断られる。ここでは
 * 「大半が拍に寄っている周期」を探す:
 *
 * 1. オンセット強度の包絡: 短時間スペクトルの対数振幅の正の増分の和
 *    (spectral flux)。音量ではなく「新しい音が出た量」を見るので、鳴り
 *    続けるパッドやベースの持続音に引っぱられない
 * 2. テンポ: 包絡の自己相関の山。120 BPM 付近を好む弱い事前分布を掛けて、
 *    倍・半分の取り違えを妥当な側に倒す
 * 3. 拍の位置: 動的計画法のビートトラッキング (Ellis 2007)。「包絡の強い
 *    ところに拍を置く」と「拍の間隔がテンポから外れない」の和を最大にする
 *    拍列で、ゆるやかなテンポの揺れにも追従する
 * 4. 小節の頭: 4/4 として、低音域の立ち上がり (キックとベースは小節頭に
 *    来やすい) が最も集まる位相を選ぶ。差が小さければ「決めきれない」と
 *    返し、取り込みの確認画面 (#108) で本人が選び直せるようにする
 *
 * `audio.ts` と同じく `Float32Array` を受ける純関数だけで、依存は足さない。
 */

/** 解析フレーム長とホップ (サンプル数)。44.1kHz でホップ ≈ 11.6ms。 */
const FRAME = 2048
const HOP = 512

/** 低音域の上限 (Hz)。キックの胴とベースの基音が入る。 */
const LOW_BAND_HZ = 150

/** 探すテンポの範囲 (4 分音符の BPM)。 */
export const MIN_BPM = 60
export const MAX_BPM = 200

/** テンポの事前分布: 120 BPM を中心に、オクターブ単位の幅で好む。 */
const PRIOR_CENTRE_BPM = 120
const PRIOR_WIDTH_OCTAVES = 1

/**
 * 拍の間隔のずれへの罰の強さ (Ellis の tightness)。大きいほどテンポに
 * 固く、小さいほど包絡の山に寄る。包絡を標準偏差で正規化した上での値。
 */
const TIGHTNESS = 100

/**
 * 自己相関の山の高さ (0 遅れに対する比) がこれ未満なら周期が無いとみなす。
 * 雑音や無拍子の音は包絡がどの遅れでもほぼ無相関になる。
 */
const MIN_PULSE_CLARITY = 0.15

/**
 * 小節頭の位相を「決めた」と言える、1 位と 2 位の低音の強さの比。これを
 * 下回ればどの拍も同じくらい強く、4 つのどれでもありうる。
 */
const DOWNBEAT_MARGIN = 1.2

/** 最低限の長さ (秒)。4 小節に満たない音で周期は語れない。 */
const MIN_SECONDS = 6

export type BeatTrack = {
  ok: true
  /** 推定したテンポ (4 分音符の BPM)。拍の間隔の平均から。 */
  bpm: number
  /** 拍の時刻 (秒)、昇順。 */
  beats: number[]
  /** 最初の小節頭が `beats` の何番目か (0〜3)。 */
  downbeat: number
  /** 小節頭の位相を低音で決めきれたか。false なら `downbeat` は仮の値。 */
  downbeatConfident: boolean
}

export type BeatTracking =
  | BeatTrack
  | { ok: false; reason: 'too-short' | 'silent' | 'no-pulse' }

/** 解析の途中結果。`#107` のコード推定も同じフレームの格子で使う。 */
export type OnsetEnvelope = {
  /** 1 フレームの長さ (秒)。 */
  frameSeconds: number
  /** 全帯域の spectral flux。 */
  flux: Float64Array
  /** 低音域だけの spectral flux。 */
  lowFlux: Float64Array
}

// ---------------------------------------------------------------------------
// FFT

/** その場で回す基数 2 の FFT。`re` と `im` は同じ長さの 2 のべき。 */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      ;[re[i], re[j]] = [re[j], re[i]]
      ;[im[i], im[j]] = [im[j], im[i]]
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const angle = (-2 * Math.PI) / size
    const stepRe = Math.cos(angle)
    const stepIm = Math.sin(angle)
    for (let start = 0; start < n; start += size) {
      let wRe = 1
      let wIm = 0
      for (let k = 0; k < size / 2; k++) {
        const a = start + k
        const b = a + size / 2
        const tRe = re[b] * wRe - im[b] * wIm
        const tIm = re[b] * wIm + im[b] * wRe
        re[b] = re[a] - tRe
        im[b] = im[a] - tIm
        re[a] += tRe
        im[a] += tIm
        const nextRe = wRe * stepRe - wIm * stepIm
        wIm = wRe * stepIm + wIm * stepRe
        wRe = nextRe
      }
    }
  }
}

/**
 * フレームごとの振幅スペクトルを順に渡す。窓は Hann。`visit` に渡す配列は
 * 使い回すので、残したければ写すこと。
 */
export function forEachSpectrum(
  samples: Float32Array,
  visit: (magnitude: Float64Array, frame: number) => void,
  frameSize = FRAME,
  hop = HOP,
): number {
  const frames = Math.floor((samples.length - frameSize) / hop) + 1
  if (frames < 1) return 0
  const window = new Float64Array(frameSize)
  for (let i = 0; i < frameSize; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frameSize)
  const re = new Float64Array(frameSize)
  const im = new Float64Array(frameSize)
  const magnitude = new Float64Array(frameSize / 2 + 1)
  for (let frame = 0; frame < frames; frame++) {
    const at = frame * hop
    for (let i = 0; i < frameSize; i++) {
      re[i] = samples[at + i] * window[i]
      im[i] = 0
    }
    fft(re, im)
    for (let bin = 0; bin < magnitude.length; bin++) magnitude[bin] = Math.hypot(re[bin], im[bin])
    visit(magnitude, frame)
  }
  return frames
}

// ---------------------------------------------------------------------------
// 1. オンセット強度の包絡

/**
 * 対数振幅の正の増分を帯域ごとに足す。対数を取るのは、大きな音の小さな
 * 揺れより、小さな音の立ち上がりを拾うため (ハイハットとキックを同じ
 * 物差しで見る)。
 */
export function onsetEnvelope(samples: Float32Array, sampleRate: number): OnsetEnvelope {
  const lowBins = Math.max(2, Math.round((LOW_BAND_HZ * FRAME) / sampleRate))
  let previous: Float64Array | null = null
  const flux: number[] = []
  const lowFlux: number[] = []
  forEachSpectrum(samples, (magnitude) => {
    const current = new Float64Array(magnitude.length)
    for (let bin = 0; bin < magnitude.length; bin++) current[bin] = Math.log1p(100 * magnitude[bin])
    let all = 0
    let low = 0
    if (previous) {
      for (let bin = 1; bin < current.length; bin++) {
        const rise = current[bin] - previous[bin]
        if (rise <= 0) continue
        all += rise
        if (bin <= lowBins) low += rise
      }
    }
    flux.push(all)
    lowFlux.push(low)
    previous = current
  })
  return {
    frameSeconds: HOP / sampleRate,
    flux: Float64Array.from(flux),
    lowFlux: Float64Array.from(lowFlux),
  }
}

/**
 * 局所平均を引いて負を捨て、標準偏差で割る。曲の中の音量の変化 (静かな
 * A メロ、厚いサビ) で包絡の基準線が動くのを消す。
 */
function normalized(envelope: Float64Array, frameSeconds: number): Float64Array {
  const radius = Math.max(1, Math.round(0.25 / frameSeconds))
  const out = new Float64Array(envelope.length)
  // 累積和で窓平均を O(n) に
  const prefix = new Float64Array(envelope.length + 1)
  for (let i = 0; i < envelope.length; i++) prefix[i + 1] = prefix[i] + envelope[i]
  for (let i = 0; i < envelope.length; i++) {
    const from = Math.max(0, i - radius)
    const to = Math.min(envelope.length, i + radius + 1)
    out[i] = Math.max(0, envelope[i] - (prefix[to] - prefix[from]) / (to - from))
  }
  let sum = 0
  let sumSquares = 0
  for (const value of out) {
    sum += value
    sumSquares += value * value
  }
  const mean = sum / out.length
  const deviation = Math.sqrt(Math.max(0, sumSquares / out.length - mean * mean))
  if (deviation > 0) for (let i = 0; i < out.length; i++) out[i] /= deviation
  return out
}

// ---------------------------------------------------------------------------
// 2. テンポ

/**
 * 包絡の自己相関から拍の周期 (フレーム数、小数) を取る。山の高さが足りな
 * ければ null。
 *
 * 事前分布を掛けた上で最大の遅れを採り、それでも 60〜200 BPM の外なら
 * 倍・半分に畳む。山の位置は放物線補間で小数まで出す -- 1 フレーム
 * (≈11.6ms) の丸めは 120 BPM で 2〜3% のテンポ誤差になり、曲の終わりまでに
 * 拍が半拍ずれる。
 */
export function beatPeriod(envelope: Float64Array, frameSeconds: number): number | null {
  // 拍の候補は 60〜200 BPM。相関はその 4 倍 (1 小節) の遅れまで要る。
  const beatMinLag = Math.max(2, Math.floor(60 / MAX_BPM / frameSeconds))
  const beatMaxLag = Math.ceil(60 / MIN_BPM / frameSeconds)
  const maxLag = Math.min(envelope.length - 2, beatMaxLag * 4 + 8)
  if (maxLag <= beatMaxLag + 2) return null

  // 平均を引いてから相関を取る。包絡は負を捨てた値なので平均が正で、
  // そのままだと雑音でもどの遅れも 0.3 前後の「相関」が出てしまう。
  //
  // 先に少しぼかす。拍の周期はフレームの整数倍とは限らず (150 BPM は
  // 34.45 フレーム)、尖ったままの包絡では山が隣り合う 2 つの遅れに割れて、
  // 割れなかった別の周期に負ける。
  const KERNEL = [1, 2, 3, 2, 1]
  const smooth = new Float64Array(envelope.length)
  for (let i = 0; i < envelope.length; i++) {
    let sum = 0
    for (let k = 0; k < KERNEL.length; k++) sum += KERNEL[k] * (envelope[i + k - 2] ?? 0)
    smooth[i] = sum / 9
  }
  let mean = 0
  for (const value of smooth) mean += value
  mean /= smooth.length
  const centred = Float64Array.from(smooth, (value) => value - mean)
  let zero = 0
  for (const value of centred) zero += value * value
  if (zero <= 0) return null

  const correlation = new Float64Array(maxLag + 2)
  for (let lag = 1; lag <= maxLag + 1; lag++) {
    let sum = 0
    for (let i = lag; i < centred.length; i++) sum += centred[i] * centred[i - lag]
    // 長い遅れほど重なる長さが短いので、その分を戻す
    correlation[lag] = sum / (centred.length - lag) / (zero / centred.length)
  }

  // 拍の候補ごとに、その周期と半分 (8 分)・2 倍 (2 拍)・4 倍 (1 小節) の
  // 周期の相関を重みつきで足し、事前分布を掛けて比べる。拍はその上下の
  // 規則性も伴うが、拍でない周期 (8 分 3 つ分、16 分 3 つ分のシンコペー
  // ション) は伴わない -- たとえば 8 分 3 つ分の半分は 8 分 1.5 個分で、
  // どの音とも揃わない。1 つの遅れの山の高さだけで選ぶと、8 分が全部鳴っている曲や
  // 刻みの多い曲で、そういう周期が 120 に近いというだけで選ばれる。
  const valueNear = (lag: number): number => {
    const radius = Math.max(2, Math.round(lag * 0.03))
    let best = 0
    for (let i = Math.max(1, Math.round(lag) - radius); i <= Math.min(maxLag, Math.round(lag) + radius); i++) {
      best = Math.max(best, correlation[i])
    }
    return best
  }
  let bestLag = -1
  let bestScore = -Infinity
  let clarity = 0
  for (let lag = beatMinLag; lag <= beatMaxLag; lag++) {
    const isPeak = correlation[lag] >= correlation[lag - 1] && correlation[lag] >= correlation[lag + 1]
    if (!isPeak || correlation[lag] <= 0) continue
    clarity = Math.max(clarity, correlation[lag])
    const bpm = 60 / (lag * frameSeconds)
    const octaves = Math.log2(bpm / PRIOR_CENTRE_BPM) / PRIOR_WIDTH_OCTAVES
    const comb =
      correlation[lag] + 0.5 * valueNear(lag / 2) + 0.5 * valueNear(lag * 2) + 0.25 * valueNear(lag * 4)
    const score = comb * Math.exp(-0.5 * octaves * octaves)
    if (score > bestScore) {
      bestScore = score
      bestLag = lag
    }
  }
  if (bestLag < 0 || clarity < MIN_PULSE_CLARITY) return null

  const [a, b, c] = [correlation[bestLag - 1], correlation[bestLag], correlation[bestLag + 1]]
  const curvature = a - 2 * b + c
  let period = bestLag + (curvature < 0 ? (0.5 * (a - c)) / curvature : 0)

  while (60 / (period * frameSeconds) > MAX_BPM) period *= 2
  while (60 / (period * frameSeconds) < MIN_BPM) period /= 2
  return period
}

// ---------------------------------------------------------------------------
// 3. 拍の位置

/**
 * Ellis (2007) の動的計画法。各フレームに「ここを拍にしたときの、そこまで
 * の最良の拍列の得点」を持たせ、前の拍は周期の 0.5〜2 倍の範囲から、包絡の
 * 強さと間隔のずれ (対数比の 2 乗) の罰の和が最大のものを選ぶ。最後に
 * 終端付近の最良の拍から辿り戻す。
 */
export function trackBeats(envelope: Float64Array, period: number): number[] {
  const n = envelope.length
  const score = new Float64Array(n)
  const back = new Int32Array(n).fill(-1)
  const from = Math.max(1, Math.round(period / 2))
  const to = Math.round(period * 2)
  for (let t = 0; t < n; t++) {
    let best = 0
    let bestPrevious = -1
    for (let gap = from; gap <= to && t - gap >= 0; gap++) {
      const deviation = Math.log(gap / period)
      const candidate = score[t - gap] - TIGHTNESS * deviation * deviation
      if (bestPrevious < 0 || candidate > best) {
        best = candidate
        bestPrevious = t - gap
      }
    }
    score[t] = envelope[t] + (bestPrevious < 0 ? 0 : Math.max(0, best))
    back[t] = bestPrevious >= 0 && best > 0 ? bestPrevious : -1
  }

  // 終端の 1 周期のうち最良の点から辿る。最後のフレームそのものだと、
  // 音の切れ目にある弱い点を拍にしてしまう。
  let end = n - 1
  for (let t = Math.max(0, n - Math.round(period)); t < n; t++) if (score[t] > score[end]) end = t
  const frames: number[] = []
  for (let t = end; t >= 0; t = back[t]) frames.push(t)
  return frames.reverse()
}

// ---------------------------------------------------------------------------
// 4. 小節の頭

/**
 * 各拍の強さ (`strength[i]` が i 番目の拍) から、4 拍ごとの位相のうち最も
 * 強いものを選ぶ。#107 のコードの変わり目を足し込んで呼ぶこともできる
 * よう、包絡から切り離してある。
 */
export function downbeatPhase(strength: number[]): { phase: number; confident: boolean } {
  const totals = [0, 0, 0, 0]
  strength.forEach((value, index) => (totals[index % 4] += value))
  const order = [0, 1, 2, 3].sort((a, b) => totals[b] - totals[a])
  const [first, second] = [totals[order[0]], totals[order[1]]]
  return { phase: order[0], confident: first > 0 && first >= second * DOWNBEAT_MARGIN }
}

/** 拍の時刻のあたりの包絡の最大値 (前後 2 フレーム)。発音とフレームのずれを吸う。 */
function strengthAt(envelope: Float64Array, frame: number): number {
  let max = 0
  for (let i = Math.max(0, frame - 2); i <= Math.min(envelope.length - 1, frame + 2); i++) {
    max = Math.max(max, envelope[i])
  }
  return max
}

/**
 * 曲の音声から拍と小節頭を推定する。断るのは 3 通り: 短すぎる、無音、
 * 周期が見えない。それらしい拍を無理に打つと、#107 のコードがそれらしく
 * 見える別の位置に割り当てられる。
 */
export function trackSong(samples: Float32Array, sampleRate: number): BeatTracking {
  if (samples.length < MIN_SECONDS * sampleRate) return { ok: false, reason: 'too-short' }
  const raw = onsetEnvelope(samples, sampleRate)
  if (!raw.flux.some((value) => value > 1e-6)) return { ok: false, reason: 'silent' }

  const envelope = normalized(raw.flux, raw.frameSeconds)
  const period = beatPeriod(envelope, raw.frameSeconds)
  if (period === null) return { ok: false, reason: 'no-pulse' }

  const frames = trackBeats(envelope, period)
  if (frames.length < 8) return { ok: false, reason: 'no-pulse' }
  const beats = frames.map((frame) => frame * raw.frameSeconds)

  const low = normalized(raw.lowFlux, raw.frameSeconds)
  const { phase, confident } = downbeatPhase(frames.map((frame) => strengthAt(low, frame)))

  // 拍の間隔はフレームの整数に丸まっている (150 BPM は 34 と 35 の交互)
  // ので、1 つずつの間隔の中央値ではなく全体の平均で出す。
  const meanGap = (beats[beats.length - 1] - beats[0]) / (beats.length - 1)
  return {
    ok: true,
    bpm: Math.round(60 / meanGap),
    beats,
    downbeat: phase,
    downbeatConfident: confident,
  }
}
