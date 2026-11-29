/**
 * 曲の解析 (#108) を画面のスレッドから外す Worker。数分の曲の FFT は
 * 数秒〜十数秒かかり、その間に画面が固まると「止まった」と区別がつかない。
 *
 * コードの読み方は 2 通り (#122): 標準 (テンプレート照合) と、ChordMini の
 * モデル。モデルの側 (onnxruntime-web と 17 MB のモデル) は選んだときだけ
 * 読み込む。
 */

import { analyzeWith, type SongRequest } from './songEngine.ts'

addEventListener('message', (event: MessageEvent<SongRequest>) => {
  void analyzeWith(event.data).then((result) => postMessage(result))
})
