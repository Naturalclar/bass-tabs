import { test, expect } from '@playwright/test'
import { chordSymbol, estimateChords, type EstimatedChord } from '../src/editor/chordEstimate.ts'
import { parseChord } from '../src/editor/chordChart.ts'

/**
 * 曲の音声からのコード推定 (#107) の純関数検査。正解の分かる入力は合成で
 * 作る: 拍ごとに 3 和音 (倍音つき) と 1 オクターブ下のベース音を鳴らし、
 * 打楽器の代わりに薄い雑音を敷く。乱数は固定の線形合同法。
 */

const RATE = 44100
const BEAT = 0.5 // 120 BPM

function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32 - 0.5
  }
}

const NAMES: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }

/** `Am` `F#` `C/E` → 構成音の MIDI 番号とベース音。 */
function voicing(symbol: string): { notes: number[]; bass: number } {
  const match = /^([A-G])(#|b)?(m?)(?:\/([A-G])(#|b)?)?$/.exec(symbol)!
  const root = (NAMES[match[1]] + (match[2] === '#' ? 1 : match[2] === 'b' ? -1 : 0) + 12) % 12
  const third = match[3] ? 3 : 4
  const bassClass = match[4]
    ? (NAMES[match[4]] + (match[5] === '#' ? 1 : match[5] === 'b' ? -1 : 0) + 12) % 12
    : root
  // 和音は C4 付近、ベースは E1〜D#2
  const base = 55 + ((root - 55 % 12 + 12) % 12)
  return { notes: [base, base + third, base + 7], bass: 28 + ((bassClass - 4 + 12) % 12) }
}

/** 拍ごとのコード記号 (null は打楽器だけ) を鳴らした PCM と、拍の時刻。 */
function render(progression: (string | null)[], noise = 0.02): { samples: Float32Array; beats: number[] } {
  const seconds = progression.length * BEAT + 0.5
  const samples = new Float32Array(Math.round(seconds * RATE))
  const hiss = random(11)
  const tone = (midi: number, start: number, amplitude: number) => {
    const frequency = 440 * 2 ** ((midi - 69) / 12)
    const from = Math.round(start * RATE)
    const length = Math.round(BEAT * RATE)
    for (let i = 0; i < length && from + i < samples.length; i++) {
      const envelope = Math.min(1, i / 200) * Math.exp(-i / (0.8 * RATE))
      let value = 0
      for (let harmonic = 1; harmonic <= 4; harmonic++) {
        value += Math.sin((2 * Math.PI * frequency * harmonic * i) / RATE) / harmonic
      }
      samples[from + i] += amplitude * envelope * value
    }
  }
  const beats: number[] = []
  progression.forEach((symbol, index) => {
    const start = 0.25 + index * BEAT
    beats.push(start)
    if (symbol) {
      const { notes, bass } = voicing(symbol)
      for (const note of notes) tone(note, start, 0.12)
      tone(bass, start, 0.25)
    }
  })
  beats.push(0.25 + progression.length * BEAT)
  for (let i = 0; i < samples.length; i++) samples[i] += noise * hiss()
  return { samples, beats }
}

function symbols(chords: (EstimatedChord | null)[]): (string | null)[] {
  return chords.map((chord) => (chord ? chordSymbol(chord) : null))
}

/** 4 拍ずつ並べる。 */
function bars(...chords: (string | null)[]): (string | null)[] {
  return chords.flatMap((chord) => [chord, chord, chord, chord])
}

test.describe('コード推定', () => {
  test('長・短の 3 和音を拍ごとに当てる', () => {
    const progression = bars('C', 'Am', 'F', 'G', 'Em', 'D', 'Bb', 'C#m')
    const { samples, beats } = render(progression)
    const result = estimateChords(samples, RATE, beats)
    expect(symbols(result.chords)).toEqual(progression)
    expect(result.unread).toBe(0)
  })

  test('12 のどの調でも同じように当てる', () => {
    for (const [major, minor] of [
      ['Db', 'Bbm'],
      ['E', 'C#m'],
      ['F#', 'Ebm'],
      ['Ab', 'Fm'],
      ['B', 'G#m'],
    ]) {
      const progression = bars(major, minor)
      const { samples, beats } = render(progression)
      expect(symbols(estimateChords(samples, RATE, beats).chords)).toEqual(progression)
    }
  })

  test('ベースが 3 度か 5 度に居続けるなら分数コード', () => {
    const progression = bars('C/E', 'G/D', 'Am')
    const { samples, beats } = render(progression)
    expect(symbols(estimateChords(samples, RATE, beats).chords)).toEqual(progression)
  })

  test('1 拍だけ紛れた別の和音には飛ばない', () => {
    // 4 拍目だけ F が鳴る C の小節は、C のまま (ちらつかない)
    const { samples, beats } = render(['C', 'C', 'C', 'F', 'C', 'C', 'C', 'C'])
    expect(symbols(estimateChords(samples, RATE, beats).chords)).toEqual(Array(8).fill('C'))
  })

  test('2 拍続けば別のコードに移る', () => {
    const progression = ['C', 'C', 'F', 'F', 'G', 'G', 'C', 'C']
    const { samples, beats } = render(progression)
    expect(symbols(estimateChords(samples, RATE, beats).chords)).toEqual(progression)
  })

  test('和音の無い拍はコード無し (N) にして数える', () => {
    const progression = [...bars('G'), ...bars(null), ...bars('Em')]
    const { samples, beats } = render(progression)
    const result = estimateChords(samples, RATE, beats)
    expect(symbols(result.chords)).toEqual(progression)
    expect(result.unread).toBe(4)
  })

  test('記号は parseChord が読める綴り', () => {
    expect(chordSymbol({ root: 10, minor: false, bass: null })).toBe('Bb')
    expect(chordSymbol({ root: 1, minor: true, bass: null })).toBe('C#m')
    expect(chordSymbol({ root: 0, minor: false, bass: 4 })).toBe('C/E')
    for (let root = 0; root < 12; root++) {
      for (const minor of [false, true]) {
        for (const bass of [null, (root + (minor ? 3 : 4)) % 12, (root + 7) % 12]) {
          const symbol = chordSymbol({ root, minor, bass })
          expect(parseChord(symbol), symbol).not.toBeNull()
        }
      }
    }
  })
})
