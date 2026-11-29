/**
 * ChordMini のモデルを onnxruntime-web (WASM) で動かす (#122)。Worker の中で
 * だけ読み込む: ランタイムの JS と 15 MB の WASM、17 MB のモデルは、
 * 「AI モデル」を選んで曲を解析した人だけが払う。
 *
 * モデルはリポジトリに入れず、Hugging Face からリビジョンを固定して読み、
 * SHA-256 を確かめてから使う。2 回目からは Cache Storage から読む。
 */

import * as ort from 'onnxruntime-web/wasm'
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'
import { CQT_BINS, CQT_SAMPLE_RATE, cqtFeatures, halveRate } from './cqt.ts'
import { CLASSES, frameClasses, modelBatches, SEQ_LEN, WINDOWS_PER_RUN } from './chordModel.ts'

const REVISION = '8ab85fc0f61439900cd07ac21257a43eac57075c'
export const MODEL_URL = `https://huggingface.co/musetric/chordmini-onnx/resolve/${REVISION}/chordnet.onnx`
const MODEL_SHA256 = '1faee8e1cf168300afe0f47517e76836ac200c3841b0fb430fad7dfea5ad6394'
const CACHE_NAME = 'bass-tabs-chord-model'

ort.env.wasm.wasmPaths = { wasm: wasmUrl }
// GitHub Pages はクロスオリジン分離のヘッダを出せないので、SharedArrayBuffer が
// 無い。スレッドを作ろうとさせない。
ort.env.wasm.numThreads = 1

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function modelBytes(): Promise<ArrayBuffer> {
  const cache = typeof caches === 'undefined' ? null : await caches.open(CACHE_NAME).catch(() => null)
  const cached = await cache?.match(MODEL_URL)
  if (cached) {
    const bytes = await cached.arrayBuffer()
    if ((await sha256(bytes)) === MODEL_SHA256) return bytes
    await cache?.delete(MODEL_URL)
  }
  const response = await fetch(MODEL_URL)
  if (!response.ok) throw new Error(`model: HTTP ${response.status}`)
  const bytes = await response.arrayBuffer()
  const digest = await sha256(bytes)
  if (digest !== MODEL_SHA256) throw new Error(`model: unexpected SHA-256 ${digest}`)
  await cache?.put(MODEL_URL, new Response(bytes.slice(0))).catch(() => undefined)
  return bytes
}

let session: Promise<ort.InferenceSession> | null = null

function loadSession(): Promise<ort.InferenceSession> {
  session ??= modelBytes()
    .then((bytes) => ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] }))
    .catch((error: unknown) => {
      session = null
      throw error
    })
  return session
}

/**
 * 曲の PCM から、フレームごとの語彙の番号を読む。フレーム t の中心は
 * t × CQT_FRAME_SECONDS 秒。`sampleRate` は decodeMonoSamples の 44.1 kHz を
 * 想定し、22.05 kHz に半分にしてから特徴量を作る。
 */
export async function modelFrameClasses(samples: Float32Array, sampleRate: number): Promise<number[]> {
  if (Math.abs(sampleRate - 2 * CQT_SAMPLE_RATE) > 1) throw new Error(`model: sample rate ${sampleRate}`)
  const features = cqtFeatures(halveRate(samples))
  const model = await loadSession()
  const logits = new Float32Array(features.frames * CLASSES)
  const batches = modelBatches(features.data, features.frames)
  const perRun = WINDOWS_PER_RUN * SEQ_LEN
  for (const [run, batch] of batches.entries()) {
    const input = new ort.Tensor('float32', batch, [WINDOWS_PER_RUN, SEQ_LEN, CQT_BINS])
    const output = await model.run({ [model.inputNames[0]]: input })
    const values = output[model.outputNames[0]].data as Float32Array
    const from = run * perRun
    const frames = Math.min(perRun, features.frames - from)
    if (frames > 0) logits.set(values.subarray(0, frames * CLASSES), from * CLASSES)
  }
  return frameClasses(logits, features.frames)
}
