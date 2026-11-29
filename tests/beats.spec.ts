import { test, expect } from '@playwright/test'
import { downbeatPhase, fft, trackSong, type BeatTrack } from '../src/editor/beats.ts'

/**
 * 曲の音声の拍推定 (#106) の純関数検査。正解の分かる入力は合成で作る:
 * 拍ごとにキック (低い減衰音) かスネア/ハイハット (雑音の破裂) を置き、
 * 8 分裏に小さなハイハット、全体に薄い雑音を敷いた「曲らしい」PCM。
 * 乱数は固定の線形合同法なので、毎回同じ音になる。
 */

const RATE = 44100

function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32 - 0.5
  }
}

type Song = {
  /** 拍の時刻 (秒)。 */
  beats: number[]
  /** 何番目の拍が最初の小節頭か。 */
  downbeat: number
  seconds: number
  /** 裏拍のハイハットを入れるか。 */
  offbeats?: boolean
  /** 16 分のどこかに、拍から外れた音 (シンコペーション) を混ぜる割合。 */
  syncopation?: number
}

function render({ beats, downbeat, seconds, offbeats = true, syncopation = 0 }: Song): Float32Array {
  const samples = new Float32Array(Math.round(seconds * RATE))
  const noise = random(7)
  const add = (time: number, length: number, voice: (i: number) => number) => {
    const start = Math.round(time * RATE)
    for (let i = 0; i < length && start + i < samples.length; i++) samples[start + i] += voice(i)
  }
  const kick = (time: number) =>
    add(time, 0.25 * RATE, (i) => 0.9 * Math.exp(-i / (0.06 * RATE)) * Math.sin((2 * Math.PI * 55 * i) / RATE))
  const snare = (time: number, amplitude: number) =>
    add(time, 0.12 * RATE, (i) => amplitude * Math.exp(-i / (0.03 * RATE)) * noise())
  beats.forEach((time, index) => {
    if ((index - downbeat) % 4 === 0) kick(time)
    else snare(time, 0.35)
    if (offbeats && index + 1 < beats.length) snare((time + beats[index + 1]) / 2, 0.12)
    // 拍の 16 分あと / 16 分 3 つあとに、ギターの刻みのような音
    if (index + 1 < beats.length && noise() + 0.5 < syncopation) {
      const sixteenth = (beats[index + 1] - time) / 4
      snare(time + sixteenth * (noise() > 0 ? 1 : 3), 0.3)
    }
  })
  for (let i = 0; i < samples.length; i++) samples[i] += 0.01 * noise()
  return samples
}

/** 一定のテンポの拍列。`start` 秒から。 */
function steady(bpm: number, start: number, seconds: number): number[] {
  const beats: number[] = []
  for (let time = start; time < seconds - 0.3; time += 60 / bpm) beats.push(time)
  return beats
}

function tracked(samples: Float32Array): BeatTrack {
  const result = trackSong(samples, RATE)
  if (!result.ok) throw new Error(result.reason)
  return result
}

/** 推定した拍のうち、正解の拍から `tolerance` 秒以内にあるものの割合。 */
function hitRate(found: number[], truth: number[], tolerance = 0.05): number {
  const inner = truth.filter((time) => time > 1 && time < truth[truth.length - 1] - 1)
  const hits = inner.filter((time) => found.some((beat) => Math.abs(beat - time) < tolerance))
  return hits.length / inner.length
}

test.describe('拍の推定', () => {
  test('FFT は正弦波の周波数に山を立てる', () => {
    const n = 64
    const re = Float64Array.from({ length: n }, (_, i) => Math.cos((2 * Math.PI * 5 * i) / n))
    const im = new Float64Array(n)
    fft(re, im)
    const magnitude = Array.from(re, (value, i) => Math.hypot(value, im[i]))
    expect(magnitude[5]).toBeCloseTo(n / 2, 6)
    expect(magnitude[3]).toBeCloseTo(0, 6)
  })

  for (const bpm of [96, 120, 150]) {
    test(`${bpm} BPM の曲で拍とテンポが取れる`, () => {
      const truth = steady(bpm, 0.37, 30)
      const result = tracked(render({ beats: truth, downbeat: 0, seconds: 30 }))
      expect(result.bpm).toBeGreaterThanOrEqual(bpm - 1)
      expect(result.bpm).toBeLessThanOrEqual(bpm + 1)
      expect(hitRate(result.beats, truth)).toBeGreaterThan(0.95)
    })
  }

  test('ゆっくり速くなるテンポにも追従する', () => {
    // 108 → 116 BPM へ 30 秒かけて加速
    const truth: number[] = []
    for (let time = 0.5; time < 29.7; ) {
      truth.push(time)
      time += 60 / (108 + (8 * time) / 30)
    }
    const result = tracked(render({ beats: truth, downbeat: 0, seconds: 30 }))
    expect(hitRate(result.beats, truth)).toBeGreaterThan(0.9)
  })

  test('拍から外れた音が混ざっても、拍は拍に置く', () => {
    const truth = steady(110, 0.6, 30)
    const result = tracked(render({ beats: truth, downbeat: 0, seconds: 30, syncopation: 0.6 }))
    expect(Math.abs(result.bpm - 110)).toBeLessThanOrEqual(1)
    expect(hitRate(result.beats, truth)).toBeGreaterThan(0.9)
  })

  test('キックの来る拍を小節の頭にする', () => {
    // 曲が小節の 3 拍目から始まる: 最初の小節頭は 3 番目 (index 2) の拍
    const truth = steady(120, 0.4, 24)
    const result = tracked(render({ beats: truth, downbeat: 2, seconds: 24 }))
    expect(result.downbeatConfident).toBe(true)
    const firstKick = truth[2]
    const firstDownbeat = result.beats.slice(result.downbeat).find((time) => time > 1)
    // 推定した小節頭の列のどれかが、正解の小節頭の列と揃う
    const bar = (60 / 120) * 4
    const phase = (((firstDownbeat! - firstKick) % bar) + bar) % bar
    expect(Math.min(phase, bar - phase)).toBeLessThan(0.05)
  })

  test('どの拍も同じ強さなら、小節の頭は決めきれないと言う', () => {
    expect(downbeatPhase([1, 1, 1, 1, 1, 1, 1, 1])).toEqual({ phase: 0, confident: false })
    expect(downbeatPhase([1, 3, 1, 1, 1, 3, 1, 1])).toEqual({ phase: 1, confident: true })
  })

  test('無音・短すぎる音・拍の無い雑音は断る', () => {
    expect(trackSong(new Float32Array(10 * RATE), RATE)).toEqual({ ok: false, reason: 'silent' })
    expect(trackSong(new Float32Array(3 * RATE), RATE)).toEqual({ ok: false, reason: 'too-short' })
    const noise = random(3)
    const hiss = Float32Array.from({ length: 10 * RATE }, () => 0.3 * noise())
    expect(trackSong(hiss, RATE)).toEqual({ ok: false, reason: 'no-pulse' })
  })
})
