/**
 * 曲の音声ファイルを解析する (#108) ブラウザ側の糸: デコードは
 * OfflineAudioContext の要る画面のスレッドで、解析は Worker で。
 */

import { decodeMonoSamples } from './audioImport.ts'
import type { ChordEngine, EngineAnalysis, SongRequest } from './songEngine.ts'

export type SongFileAnalysis = EngineAnalysis | { ok: false; reason: 'undecodable' }

async function inWorker(request: SongRequest): Promise<EngineAnalysis> {
  // Worker が作れない環境でも解析はできる: 画面が固まるだけ。
  if (typeof Worker === 'undefined') {
    const { analyzeWith } = await import('./songEngine.ts')
    return analyzeWith(request)
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./songWorker.ts', import.meta.url), { type: 'module' })
    worker.addEventListener('message', (event: MessageEvent<EngineAnalysis>) => {
      worker.terminate()
      resolve(event.data)
    })
    worker.addEventListener('error', (event) => {
      worker.terminate()
      reject(new Error(event.message))
    })
    worker.postMessage(request, [request.samples.buffer])
  })
}

/** 音声ファイルでも、タブから録った音 (#119) でも: どちらもデコードできるバイト列。 */
export async function analyzeSongFile(file: Blob, engine: ChordEngine = 'standard'): Promise<SongFileAnalysis> {
  const audio = await decodeMonoSamples(await file.arrayBuffer())
  if (!audio) return { ok: false, reason: 'undecodable' }
  return inWorker({ samples: audio.samples, sampleRate: audio.sampleRate, engine })
}
