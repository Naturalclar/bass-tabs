/**
 * このタブで鳴っている音を録る (#119): YouTube の埋め込みを再生しながら、
 * その音を「曲から作る」の解析に渡すための糸。
 *
 * URL から音声をダウンロードする道は取らない -- YouTube の規約が、YouTube の
 * 用意した手段以外でのダウンロードを禁じている。埋め込みの音はクロス
 * オリジンで Web Audio からは触れないので、動画モード (#11) が画面を読むのと
 * 同じく `getDisplayMedia` でこのタブを共有してもらい、その音声トラックを
 * `MediaRecorder` で録る。録った音はこのページの中で解析に使うだけで、
 * どこにも送らず、保存もしない。
 */

/** これを超えたら自動で止める。64 小節の上限から見て、それ以上は使い道が無い。 */
export const MAX_RECORDING_SECONDS = 10 * 60

export type TabRecordingStart =
  | { ok: true; recording: TabRecording }
  /** unsupported: getDisplayMedia か MediaRecorder が無い。 no-audio: 共有に音声が入っていない。 */
  | { ok: false; reason: 'unsupported' | 'denied' | 'no-audio' }

export type TabRecording = {
  /** 録った音。止めた理由は問わない（ボタン・共有の停止・時間切れ）。 */
  finished: Promise<Blob>
  stop: () => void
}

/** Opus を入れた webm が録れればそれ、無理ならブラウザ任せ。どちらも decodeAudioData で読める。 */
function recorderType(): string | undefined {
  const preferred = 'audio/webm;codecs=opus'
  return MediaRecorder.isTypeSupported?.(preferred) ? preferred : undefined
}

export async function startTabRecording(
  maxSeconds = MAX_RECORDING_SECONDS,
): Promise<TabRecordingStart> {
  if (!navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === 'undefined') {
    return { ok: false, reason: 'unsupported' }
  }
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      // Chrome は映像なしの共有を受け付けない。映像は録らずに捨てる。
      video: true,
      // 解析するのは曲そのものなので、通話向けの加工は全部切る。
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      // preferCurrentTab は Chromium だけ。他では選択画面が普通に開く。
      ...({ preferCurrentTab: true } as object),
    })
  } catch {
    return { ok: false, reason: 'denied' }
  }

  const audio = stream.getAudioTracks()
  if (audio.length === 0) {
    stream.getTracks().forEach((track) => track.stop())
    return { ok: false, reason: 'no-audio' }
  }

  const type = recorderType()
  const recorder = new MediaRecorder(new MediaStream(audio), type ? { mimeType: type } : undefined)
  const chunks: Blob[] = []
  recorder.addEventListener('dataavailable', (event) => {
    if (event.data.size > 0) chunks.push(event.data)
  })
  const finished = new Promise<Blob>((resolve) => {
    recorder.addEventListener('stop', () => {
      stream.getTracks().forEach((track) => track.stop())
      resolve(new Blob(chunks, { type: recorder.mimeType || type || 'audio/webm' }))
    })
  })

  let limit: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    clearTimeout(limit)
    if (recorder.state !== 'inactive') recorder.stop()
  }
  limit = setTimeout(stop, maxSeconds * 1000)
  // 共有をブラウザのバーから止められても、そこまでの録音は解析に回す。
  for (const track of stream.getTracks()) track.addEventListener('ended', stop)

  // 1 秒ごとに区切って受け取る: 長い録音を最後に一度に吐かせない。
  recorder.start(1000)
  return { ok: true, recording: { finished, stop } }
}
