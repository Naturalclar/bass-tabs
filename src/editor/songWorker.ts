/**
 * 曲の解析 (#108) を画面のスレッドから外す Worker。数分の曲の FFT は
 * 数秒〜十数秒かかり、その間に画面が固まると「止まった」と区別がつかない。
 */

import { analyzeSong } from './songDraft.ts'

addEventListener('message', (event: MessageEvent<{ samples: Float32Array; sampleRate: number }>) => {
  postMessage(analyzeSong(event.data.samples, event.data.sampleRate))
})
