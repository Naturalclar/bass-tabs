/**
 * 「曲から作る」の解析を、選んだコードの読み方で走らせる (#122)。Worker の
 * 中から呼ぶのが普通で、Worker の無い環境では画面のスレッドから呼ぶ。
 */

import { trackSong } from './beats.ts'
import { beatChords } from './chordModel.ts'
import { analyzeTrack, templateReader, type SongAnalysis } from './songDraft.ts'

/** standard: テンプレート照合 (#107)。model: ChordMini のモデル (#122)。 */
export type ChordEngine = 'standard' | 'model'

export type SongRequest = { samples: Float32Array; sampleRate: number; engine: ChordEngine }

export type EngineAnalysis = SongAnalysis | { ok: false; reason: 'model-unavailable' }

export async function analyzeWith({ samples, sampleRate, engine }: SongRequest): Promise<EngineAnalysis> {
  // 拍が取れない曲は、モデルを読み込む前に断る。
  const track = trackSong(samples, sampleRate)
  if (!track.ok) return track
  if (engine === 'standard') return analyzeTrack(track, templateReader(samples, sampleRate))
  try {
    const { modelFrameClasses } = await import('./chordModelRuntime.ts')
    const classes = await modelFrameClasses(samples, sampleRate)
    return analyzeTrack(track, (beats) => beatChords(classes, beats))
  } catch (error) {
    console.error(error)
    return { ok: false, reason: 'model-unavailable' }
  }
}
