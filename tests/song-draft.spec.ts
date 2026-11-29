import { test, expect, type Page } from '@playwright/test'
import {
  analyzeSong,
  barChart,
  beatGrids,
  clock,
  songBars,
  songChart,
  type BeatGrid,
} from '../src/editor/songDraft.ts'
import { openEditor } from './helpers.ts'

/**
 * 曲からベースの下書きを作る (#108)。純関数 (拍の格子 → 小節 → コード譜) と、
 * 合成した「曲」を通しの解析、画面の流れ (選ぶ → 確かめる → 作る) を見る。
 *
 * 合成の曲: 120 BPM の 4/4。1・3 拍目にキック、2・4 拍目にスネア、8 分で
 * ハイハット、拍ごとに 3 和音とベースのルート。`sparse` はハイハットを抜き
 * キックを 1 拍目だけにした、拍の推定がテンポを半分に取り違える曲。
 * 乱数は固定の線形合同法。
 */

const RATE = 44100
const BEAT = 0.5
const START = 0.3

function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32 - 0.5
  }
}

const ROOTS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }

/** 小節ごとのコード (`C`、`Am`) を 4 拍ずつ鳴らした曲。 */
function song(bars: string[], sparse = false): Float32Array {
  const seconds = START + bars.length * 4 * BEAT + 0.6
  const samples = new Float32Array(Math.round(seconds * RATE))
  const noise = random(5)
  const add = (time: number, length: number, voice: (i: number) => number) => {
    const from = Math.round(time * RATE)
    for (let i = 0; i < length && from + i < samples.length; i++) samples[from + i] += voice(i)
  }
  const tone = (midi: number, time: number, amplitude: number) => {
    const frequency = 440 * 2 ** ((midi - 69) / 12)
    add(time, BEAT * RATE, (i) => {
      const envelope = Math.min(1, i / 200) * Math.exp(-i / (0.8 * RATE))
      let value = 0
      for (let harmonic = 1; harmonic <= 4; harmonic++) value += Math.sin((2 * Math.PI * frequency * harmonic * i) / RATE) / harmonic
      return amplitude * envelope * value
    })
  }
  bars.forEach((symbol, bar) => {
    const root = ROOTS[symbol[0]]
    const third = symbol.endsWith('m') ? 3 : 4
    const chord = 55 + ((root - 7 + 12) % 12)
    for (let beat = 0; beat < 4; beat++) {
      const time = START + (bar * 4 + beat) * BEAT
      if (!sparse) {
        add(time, 0.05 * RATE, (i) => 0.12 * Math.exp(-i / (0.01 * RATE)) * noise())
        add(time + BEAT / 2, 0.05 * RATE, (i) => 0.12 * Math.exp(-i / (0.01 * RATE)) * noise())
      }
      if (sparse ? beat === 0 : beat % 2 === 0) {
        add(time, 0.25 * RATE, (i) => 0.9 * Math.exp(-i / (0.06 * RATE)) * Math.sin((2 * Math.PI * 55 * i) / RATE))
      } else if (beat % 2 === 1) {
        add(time, 0.12 * RATE, (i) => 0.35 * Math.exp(-i / (0.03 * RATE)) * noise())
      }
      for (const note of [chord, chord + third, chord + 7]) tone(note, time, 0.1)
      tone(28 + ((root - 4 + 12) % 12), time, 0.2)
    }
  })
  for (let i = 0; i < samples.length; i++) samples[i] += 0.01 * noise()
  return samples
}

/** 16bit PCM モノラルの WAV。 */
function wavBytes(samples: Float32Array): Buffer {
  const data = Buffer.alloc(44 + samples.length * 2)
  data.write('RIFF', 0)
  data.writeUInt32LE(36 + samples.length * 2, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(1, 22)
  data.writeUInt32LE(RATE, 24)
  data.writeUInt32LE(RATE * 2, 28)
  data.writeUInt16LE(2, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(samples.length * 2, 40)
  samples.forEach((value, index) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, value)) * 32767), 44 + index * 2))
  return data
}

const PROGRESSION = ['C', 'Am', 'F', 'G', 'C', 'Am', 'F', 'G', 'C', 'Am', 'F', 'G']

/** 拍ごとのコードを並べただけの格子。 */
function grid(chords: (string | null)[], downbeat = 0): BeatGrid {
  return { bpm: 120, beats: chords.map((_, index) => index * BEAT).concat(chords.length * BEAT), downbeat, chords }
}

test.describe('拍の格子からコード譜へ', () => {
  test('半分・倍の格子: 倍は中点を足し、半分は小節頭と同じ偶奇の拍を残す', () => {
    const grids = beatGrids(120, [0, 0.5, 1, 1.5, 2, 2.5], 1)
    expect(grids.found).toEqual({ bpm: 120, beats: [0, 0.5, 1, 1.5, 2, 2.5], downbeat: 1 })
    expect(grids.double.bpm).toBe(240)
    expect(grids.double.beats).toEqual([0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5])
    expect(grids.double.downbeat).toBe(2)
    expect(grids.half).toEqual({ bpm: 60, beats: [0.5, 1.5, 2.5], downbeat: 0 })
  })

  test('小節は小節頭から 4 拍ずつ。弱起と最後の欠けた小節は捨てる', () => {
    const chords = ['G', 'C', 'C', 'C', 'C', 'F', 'F', 'G', 'G', 'C', 'C']
    expect(songBars(grid(chords, 1)).map((bar) => bar.chords)).toEqual([
      ['C', 'C', 'C', 'C'],
      ['F', 'F', 'G', 'G'],
    ])
    expect(songBars(grid(chords, 1))[1].start).toBe(2.5)
    // 1 拍うしろへずらすと、そこから数え直す
    expect(songBars(grid(chords, 1), 1)[0].chords).toEqual(['C', 'C', 'C', 'F'])
    // 小節頭が 5 拍目でも 4 で回る
    expect(songBars(grid(chords, 5))[0].chords).toEqual(['C', 'C', 'C', 'C'])
  })

  test('1 小節は等分できる最少の個数にまとめ、読めない拍は N.C.', () => {
    expect(barChart(['C', 'C', 'C', 'C'])).toBe('C')
    expect(barChart(['F', 'F', 'G', 'G'])).toBe('F G')
    expect(barChart(['F', 'G', 'G', 'G'])).toBe('F G G G')
    expect(barChart([null, null, 'C', 'C'])).toBe('N.C. C')
    expect(barChart(['C', 'C', 'C', null])).toBe('C C C N.C.')
  })

  test('コード譜は 4 小節で改行し、64 小節で切る', () => {
    const bars = Array.from({ length: 70 }, (_, index) => ({ start: index * 2, chords: Array(4).fill(index < 5 ? 'C' : 'G') }))
    const chart = songChart(bars)
    expect(chart.split('\n')[0]).toBe('| C | C | C | C |')
    expect(chart.split('\n')[1]).toBe('| C | G | G | G |')
    expect(chart.match(/\|/g)?.length).toBe(64 + 16)
    expect(songChart(bars, 66)).toBe('| G | G | G | G |')
  })

  test('時刻の表示', () => {
    expect(clock(0)).toBe('0:00')
    expect(clock(83.9)).toBe('1:23')
    expect(clock(600)).toBe('10:00')
  })
})

test.describe('曲の解析を通しで', () => {
  test('合成した曲のテンポ・小節頭・コードを読む', () => {
    const result = analyzeSong(song(PROGRESSION), RATE)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.grids.found.bpm).toBe(120)
    expect(result.grids.half.bpm).toBe(60)
    const chart = songChart(songBars(result.grids.found))
    expect(chart).toBe('| C | Am | F | G |\n| C | Am | F | G |\n| C | Am | F | G |')
    // 半分の格子では 1 小節に元の 2 小節が入る
    expect(songChart(songBars(result.grids.half)).split('\n')[0]).toBe('| C Am | F G | C Am | F G |')
  })

  test('テンポを半分に取り違えても、倍にして小節頭をずらせば読める', () => {
    // 確認画面で本人がする直しと同じ操作で、正しいコード譜に戻れること
    const result = analyzeSong(song(PROGRESSION, true), RATE)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.grids.found.bpm).toBe(60)
    expect(result.grids.double.bpm).toBe(120)
    // 最初の小節は、拍の推定が 2 拍目から始まるので欠ける
    const readings = [0, 1, 2, 3].map((shift) => songBars(result.grids.double, shift).map((bar) => barChart(bar.chords)))
    const right = readings.find((bars) => bars.length >= 10 && PROGRESSION.join(' | ').includes(bars.join(' | ')))
    expect(right, readings.map((bars) => bars.join(' | ')).join('\n')).toBeDefined()
  })

  test('短すぎる曲は断る', () => {
    expect(analyzeSong(new Float32Array(RATE * 3), RATE)).toEqual({ ok: false, reason: 'too-short' })
  })
})

test('曲を選んで、推定を確かめて直し、下書きを作る', async ({ page }) => {
  await openEditor(page)
  await page.getByText('曲から作る').click()
  await page.setInputFiles('.song-draft input[type="file"]', {
    name: 'テスト曲.wav',
    mimeType: 'audio/wav',
    buffer: wavBytes(song(PROGRESSION)),
  })
  const form = page.locator('.song-draft__confirm')
  await expect(form.getByRole('status')).toContainText('「テスト曲」: 全 12 小節', { timeout: 30_000 })
  const tempo = form.getByLabel('テンポ', { exact: true })
  await expect(tempo.locator('option:checked')).toHaveText('120 BPM（推定）')
  const chart = form.getByLabel('コード進行', { exact: true })
  await expect(chart).toHaveValue('| C | Am | F | G |\n| C | Am | F | G |\n| C | Am | F | G |')

  // テンポを変えると読み直す。戻せば元どおり
  await tempo.selectOption({ label: '60 BPM（半分）' })
  await expect(chart).toHaveValue(/^\| C Am \| F G \|/)
  await tempo.selectOption({ label: '120 BPM（推定）' })
  await form.getByLabel('1 小節目の頭').selectOption({ label: '2 拍うしろへ' })
  await expect(chart).toHaveValue(/^\| C Am \| Am F \|/)
  await form.getByLabel('1 小節目の頭').selectOption({ label: '推定どおり' })

  // 推定が外れた所は文字で直してから作る
  await chart.fill('| C | Am | F | G7 |')
  await form.getByRole('button', { name: '作る', exact: true }).click()
  await expect(page.locator('.sidebar__notice')).toContainText('1 曲を作りました（コード 4 個')
  await expect(page.getByLabel('曲名')).toHaveValue('テスト曲')
  await expect(page.getByLabel('BPM')).toHaveValue('120')
  await expect(page.getByLabel('4 小節目のコード')).toHaveValue('G7')
})

test('読めない音声ファイルは理由を出して断る', async ({ page }) => {
  await openEditor(page)
  await page.getByText('曲から作る').click()
  await page.setInputFiles('.song-draft input[type="file"]', {
    name: 'broken.wav',
    mimeType: 'audio/wav',
    buffer: Buffer.from('not audio'),
  })
  await expect(page.locator('.song-draft').getByRole('status')).toHaveText('この音声ファイルは読めませんでした')
  await expect(page.locator('.score-row')).toHaveCount(1)
})

/**
 * YouTube から (#119)。headless では getDisplayMedia が使えないので、動画モードの
 * テストと同じく差し替える: 偽の共有は、合成した曲を AudioContext で鳴らした
 * 音声トラック（とキャンバスの映像）を返す。録音・デコード・解析・確認画面は
 * 本物の道で、共有の許可ダイアログだけがテストの外。埋め込みは空のページにする。
 */
async function stubTabShare(page: Page, withAudio: boolean) {
  await page.route('https://www.youtube-nocookie.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>player</title>' }),
  )
  await page.route('**/fake-song.wav', (route) =>
    route.fulfill({ contentType: 'audio/wav', body: wavBytes(song(PROGRESSION.slice(0, 8))) }),
  )
  await page.addInitScript((audio) => {
    const state = window as unknown as { songDone: boolean }
    state.songDone = false
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 16
      canvas.height = 16
      ;(canvas.getContext('2d') as CanvasRenderingContext2D).fillRect(0, 0, 16, 16)
      const video = canvas.captureStream(5)
      if (!audio) return video
      const context = new AudioContext()
      await context.resume()
      const buffer = await context.decodeAudioData(await (await fetch('fake-song.wav')).arrayBuffer())
      const destination = context.createMediaStreamDestination()
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(destination)
      source.addEventListener('ended', () => {
        state.songDone = true
      })
      // 録音が始まってから鳴らす: 曲の頭が欠けないように。
      source.start(context.currentTime + 0.5)
      return new MediaStream([...video.getVideoTracks(), ...destination.stream.getAudioTracks()])
    }
  }, withAudio)
}

test('YouTube のリンクから、タブの音を録って下書きを作る', async ({ page }) => {
  test.setTimeout(120_000)
  await stubTabShare(page, true)
  await openEditor(page)
  await page.getByText('曲から作る').click()
  const panel = page.locator('.song-draft')
  const link = panel.getByLabel('曲の YouTube リンク')
  await link.fill('YouTube じゃない')
  await expect(panel).toContainText('YouTube のリンクとして読めません')
  await link.fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  await expect(panel.locator('iframe.song-draft__player')).toHaveAttribute(
    'src',
    'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
  )

  await panel.getByRole('button', { name: 'このタブの音を録る' }).click()
  await expect(panel.getByRole('status')).toContainText('録音中')
  await expect(panel.locator('input[type="file"]')).toBeDisabled()
  await page.waitForFunction(() => (window as unknown as { songDone: boolean }).songDone, null, { timeout: 60_000 })
  await panel.getByRole('button', { name: '止めて解析する' }).click()

  const form = page.locator('.song-draft__confirm')
  await expect(form.getByRole('status')).toContainText('「YouTube の曲」: 全 8 小節', { timeout: 30_000 })
  await expect(form.getByLabel('テンポ', { exact: true }).locator('option:checked')).toHaveText('120 BPM（推定）')
  await expect(form.getByLabel('コード進行', { exact: true })).toHaveValue('| C | Am | F | G |\n| C | Am | F | G |')
  await form.getByRole('button', { name: '作る', exact: true }).click()
  await expect(page.locator('.sidebar__notice')).toContainText('1 曲を作りました')
  await expect(page.getByLabel('曲名')).toHaveValue('YouTube の曲')
})

test('共有に音が入っていなければ、音声の共有をオンにするよう出して止める', async ({ page }) => {
  await stubTabShare(page, false)
  await openEditor(page)
  await page.getByText('曲から作る').click()
  const panel = page.locator('.song-draft')
  await panel.getByLabel('曲の YouTube リンク').fill('https://youtu.be/dQw4w9WgXcQ')
  await panel.getByRole('button', { name: 'このタブの音を録る' }).click()
  await expect(panel.getByRole('status')).toContainText('「タブの音声も共有」をオンにして')
  await expect(panel.getByRole('button', { name: 'このタブの音を録る' })).toBeEnabled()
})

/**
 * コード認識を「AI モデル」にしたとき (#122)。モデル (17 MB) は Hugging Face
 * から本物を読む -- WASM の読み込み、特徴量、推論、拍への割り当てを通しで
 * 確かめられるのはここだけなので、このテストはネットにつながっている必要がある。
 * 合成の曲は 3 和音とルートだけなので、根音が合っていることを見る
 * (7th などが付くかはモデル次第)。
 */
test('コード認識を AI モデルにして、曲のコードを読む', async ({ page }) => {
  test.setTimeout(180_000)
  await openEditor(page)
  await page.getByText('曲から作る').click()
  await page.locator('.song-draft').getByLabel('コード認識').selectOption({ label: 'AI モデル（7th なども読む・初回に約 17 MB）' })
  await page.setInputFiles('.song-draft input[type="file"]', {
    name: 'テスト曲.wav',
    mimeType: 'audio/wav',
    buffer: wavBytes(song(PROGRESSION)),
  })
  const form = page.locator('.song-draft__confirm')
  await expect(form.getByRole('status')).toContainText('「テスト曲」: 全 12 小節', { timeout: 150_000 })
  const chart = form.getByLabel('コード進行', { exact: true })
  const text = await chart.inputValue()
  const roots = text
    .split(/[|\n]/)
    .map((cell) => cell.trim())
    .filter((cell) => cell !== '')
    .map((cell) => /^[A-G][#b]?(m(?!aj))?/.exec(cell)?.[0])
  expect(roots, text).toEqual(PROGRESSION)
})

test('AI モデルが読み込めなければ、理由を出して標準を勧める', async ({ page }) => {
  await page.route('https://huggingface.co/**', (route) => route.fulfill({ status: 503, body: '' }))
  await openEditor(page)
  await page.getByText('曲から作る').click()
  await page.locator('.song-draft').getByLabel('コード認識').selectOption('model')
  await page.setInputFiles('.song-draft input[type="file"]', {
    name: 'テスト曲.wav',
    mimeType: 'audio/wav',
    buffer: wavBytes(song(PROGRESSION.slice(0, 4))),
  })
  await expect(page.locator('.song-draft').getByRole('status')).toContainText('AI モデルを読み込めませんでした', {
    timeout: 60_000,
  })
})
