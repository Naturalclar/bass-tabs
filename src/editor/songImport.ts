/**
 * 曲の音声ファイルを解析する (#108) ブラウザ側の糸: デコードは
 * OfflineAudioContext の要る画面のスレッドで、解析は Worker で。
 */

import { decodeMonoSamples } from './audioImport.ts'
import { analyzeSong, type SongAnalysis } from './songDraft.ts'

export type SongFileAnalysis = SongAnalysis | { ok: false; reason: 'undecodable' }

function inWorker(samples: Float32Array, sampleRate: number): Promise<SongAnalysis> {
  // Worker が作れない環境でも解析はできる: 画面が固まるだけ。
  if (typeof Worker === 'undefined') return Promise.resolve(analyzeSong(samples, sampleRate))
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./songWorker.ts', import.meta.url), { type: 'module' })
    worker.addEventListener('message', (event: MessageEvent<SongAnalysis>) => {
      worker.terminate()
      resolve(event.data)
    })
    worker.addEventListener('error', (event) => {
      worker.terminate()
      reject(new Error(event.message))
    })
    worker.postMessage({ samples, sampleRate }, [samples.buffer])
  })
}

/** 音声ファイルでも、タブから録った音 (#119) でも: どちらもデコードできるバイト列。 */
export async function analyzeSongFile(file: Blob): Promise<SongFileAnalysis> {
  const audio = await decodeMonoSamples(await file.arrayBuffer())
  if (!audio) return { ok: false, reason: 'undecodable' }
  return inWorker(audio.samples, audio.sampleRate)
}
