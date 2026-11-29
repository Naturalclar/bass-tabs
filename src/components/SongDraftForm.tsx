import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { PATTERN_LABELS, PATTERNS, type Pattern } from '../editor/chordChart.ts'
import { MAX_MEASURES } from '../editor/model.ts'
import {
  clock,
  songBars,
  songChart,
  TEMPO_CHOICES,
  type SongAnalysis,
  type TempoChoice,
} from '../editor/songDraft.ts'
import type { ChordEngine } from '../editor/songEngine.ts'
import type { SongFileAnalysis } from '../editor/songImport.ts'
import { startTabRecording, type TabRecording, type TabRecordingStart } from '../editor/tabAudio.ts'
import { videoIdOf } from '../editor/videoLink.ts'

export type SongDraft = { text: string; pattern: Pattern; title: string; tempo: number }

type Props = {
  /** Builds a score from the confirmed chart; what happened shows in the sidebar notice. */
  onCreate: (draft: SongDraft) => void
}

type Analysed = Extract<SongAnalysis, { ok: true }>

type State =
  | { phase: 'idle' }
  | { phase: 'recording' }
  | { phase: 'working'; file: string; engine: ChordEngine }
  | { phase: 'failed'; message: string }
  | { phase: 'ready'; title: string; analysis: Analysed }

const FAILURE: Record<Exclude<SongFileAnalysis, { ok: true }>['reason'], string> = {
  undecodable: 'この音声ファイルは読めませんでした',
  'too-short': '短すぎて拍が取れません（6 秒以上の曲にしてください）',
  silent: '音が入っていません',
  'no-pulse': '拍がはっきりしないので、コードを拍に割り当てられませんでした',
  'model-unavailable': 'AI モデルを読み込めませんでした。ネットにつながっているか確かめるか、コード認識を「標準」にして試してください',
}

const RECORDING_FAILURE: Record<Extract<TabRecordingStart, { ok: false }>['reason'], string> = {
  unsupported: 'このブラウザではタブの音を録れません（デスクトップ版の Chrome か Edge を使ってください）',
  denied: 'タブの共有が始まりませんでした',
  'no-audio': '共有に音が入っていません。共有の画面で「タブの音声も共有」をオンにして、もう一度録ってください',
}

const TEMPO_LABEL: Record<TempoChoice, string> = { half: '半分', found: '推定', double: '倍' }

/**
 * 「曲から作る」 (#108): a mixed song in, a chord chart to confirm, a root-note
 * bass draft out. Separate from 「取り込む」, which transcribes an audio file
 * as a *solo bass recording* (#76) -- handing a full mix to that, or a bass
 * take to this, gives a result that looks plausible and means nothing.
 *
 * Nothing estimated goes into the score unseen: the tempo (with its half and
 * double readings), where bar 1 starts and every chord are on screen, and the
 * chart is the same editable text 「コード進行から作る」 takes, so a wrong
 * chord is fixed by typing before the score exists.
 *
 * A YouTube video is the other source (#119): it plays in an embed and the
 * person shares this tab *with its audio*, which is recorded until they stop
 * and then analysed exactly like a file. Nothing is downloaded from YouTube
 * and the recording never leaves the page (see tabAudio.ts for why).
 */
export function SongDraftForm({ onCreate }: Props) {
  const fileId = useId()
  const tempoId = useId()
  const shiftId = useId()
  const startId = useId()
  const textId = useId()
  const patternId = useId()
  const linkId = useId()
  const engineId = useId()
  const [state, setState] = useState<State>({ phase: 'idle' })
  const [tempo, setTempo] = useState<TempoChoice>('found')
  const [shift, setShift] = useState(0)
  const [start, setStart] = useState(0)
  const [text, setText] = useState('')
  const [pattern, setPattern] = useState<Pattern>('root-8')
  const [link, setLink] = useState('')
  const [engine, setEngine] = useState<ChordEngine>('standard')
  const [elapsed, setElapsed] = useState(0)
  const recording = useRef<TabRecording | null>(null)
  const alive = useRef(true)
  const videoId = videoIdOf(link)

  // Closing the sidebar or leaving the editor ends the share: nobody expects
  // a page they moved away from to keep listening to their tab.
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      recording.current?.stop()
    }
  }, [])

  /** Rewrites the chart from the analysis; a hand edit is replaced, as the label says. */
  function redraw(analysis: Analysed, choice: TempoChoice, beatShift: number, from: number) {
    const bars = songBars(analysis.grids[choice], beatShift)
    const first = Math.min(Math.max(0, from), Math.max(0, bars.length - 1))
    setTempo(choice)
    setShift(beatShift)
    setStart(first)
    setText(songChart(bars, first))
  }

  /** A file or a recording: both are bytes decodeAudioData can read. */
  async function analyze(source: Blob, title: string, label: string, undecodable = FAILURE.undecodable) {
    setState({ phase: 'working', file: label, engine })
    // Loaded on demand: the analysis is only for this form, and the worker
    // it starts is its own chunk anyway.
    const { analyzeSongFile } = await import('../editor/songImport.ts')
    const result = await analyzeSongFile(source, engine).catch(() => ({ ok: false, reason: 'undecodable' }) as const)
    if (!alive.current) return
    if (!result.ok) {
      setState({ phase: 'failed', message: result.reason === 'undecodable' ? undecodable : FAILURE[result.reason] })
      return
    }
    setState({ phase: 'ready', title, analysis: result })
    redraw(result, 'found', 0, 0)
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    await analyze(file, file.name.replace(/\.[^.]+$/, ''), file.name)
  }

  async function handleRecord() {
    const started = await startTabRecording()
    if (!alive.current) {
      if (started.ok) started.recording.stop()
      return
    }
    if (!started.ok) {
      setState({ phase: 'failed', message: RECORDING_FAILURE[started.reason] })
      return
    }
    recording.current = started.recording
    const begin = Date.now()
    setElapsed(0)
    setState({ phase: 'recording' })
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - begin) / 1000)), 1000)
    // Ends on the button, on the browser's own "stop sharing", or at the
    // time limit -- whatever was recorded until then is analysed.
    const audio = await started.recording.finished
    clearInterval(timer)
    recording.current = null
    if (!alive.current) return
    await analyze(audio, 'YouTube の曲', 'YouTube の録音', '録音が読めませんでした（音が録れていないかもしれません）')
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (state.phase !== 'ready') return
    onCreate({ text, pattern, title: state.title, tempo: state.analysis.grids[tempo].bpm })
  }

  const ready = state.phase === 'ready' ? state : null
  const bars = ready ? songBars(ready.analysis.grids[tempo], shift) : []
  const unread = ready ? bars.reduce((sum, bar) => sum + bar.chords.filter((chord) => chord === null).length, 0) : 0

  return (
    <details className="chord-chart song-draft">
      <summary className="chord-chart__summary">曲から作る</summary>
      <div className="chord-chart__form">
        <p className="song-draft__hint">
          バンドの音が入った曲から、コードを読んでベースの下書きを作ります。ベースだけの録音は「取り込む」へ。
        </p>
        <label className="chord-chart__label" htmlFor={engineId}>
          コード認識
        </label>
        <select
          id={engineId}
          className="chord-chart__pattern"
          value={engine}
          disabled={state.phase === 'working' || state.phase === 'recording'}
          onChange={(event) => setEngine(event.target.value as ChordEngine)}
        >
          <option value="standard">標準（3 和音と分数コード）</option>
          <option value="model">AI モデル（7th なども読む・初回に約 17 MB）</option>
        </select>
        <label className="chip" htmlFor={fileId}>
          曲の音声を選ぶ
          <input
            id={fileId}
            className="visually-hidden"
            type="file"
            accept=".wav,.mp3,.m4a,.ogg,.flac,audio/*"
            disabled={state.phase === 'recording' || state.phase === 'working'}
            onChange={(event) => void handleFile(event)}
          />
        </label>
        <label className="chord-chart__label" htmlFor={linkId}>
          曲の YouTube リンク
        </label>
        <input
          id={linkId}
          className="chord-chart__pattern"
          value={link}
          disabled={state.phase === 'recording'}
          onChange={(event) => setLink(event.target.value)}
          placeholder="https://www.youtube.com/watch?v=…"
        />
        {link.trim() !== '' && !videoId && <p className="song-draft__hint">YouTube のリンクとして読めません</p>}
        {videoId && (
          <>
            <iframe
              className="song-draft__player"
              src={`https://www.youtube-nocookie.com/embed/${videoId}`}
              title="YouTube"
              allow="autoplay; encrypted-media; picture-in-picture"
              allowFullScreen
            />
            {state.phase === 'recording' ? (
              <button type="button" className="chip" onClick={() => recording.current?.stop()}>
                止めて解析する
              </button>
            ) : (
              <>
                <p className="song-draft__hint">
                  「このタブの音を録る」で共有の画面が開きます。「タブの音声も共有」をオンにして共有し、動画を頭から再生してください。曲の長さだけ時間がかかります
                </p>
                <button
                  type="button"
                  className="chip"
                  disabled={state.phase === 'working'}
                  onClick={() => void handleRecord()}
                >
                  このタブの音を録る
                </button>
              </>
            )}
          </>
        )}
        {state.phase === 'recording' && (
          <p className="song-draft__status" role="status">
            録音中 {clock(elapsed)}。曲が終わったら「止めて解析する」を押してください
          </p>
        )}
        {state.phase === 'working' && (
          <p className="song-draft__status" role="status">
            「{state.file}」を解析しています…
            {state.engine === 'model'
              ? '（AI モデルは初回に約 17 MB を読み込みます。長い曲だと数十秒かかります）'
              : '（長い曲だと十数秒かかります）'}
          </p>
        )}
        {state.phase === 'failed' && (
          <p className="song-draft__status" role="status">
            {state.message}
          </p>
        )}
        {ready && (
          <form className="song-draft__confirm" onSubmit={handleSubmit}>
            <p className="song-draft__status" role="status">
              「{ready.title}」: 全 {bars.length} 小節。推定を確かめて、違う所は直してから作ってください
            </p>
            <label className="chord-chart__label" htmlFor={tempoId}>
              テンポ
            </label>
            <select
              id={tempoId}
              className="chord-chart__pattern"
              value={tempo}
              onChange={(event) => redraw(ready.analysis, event.target.value as TempoChoice, 0, 0)}
            >
              {TEMPO_CHOICES.map((choice) => (
                <option key={choice} value={choice}>
                  {ready.analysis.grids[choice].bpm} BPM（{TEMPO_LABEL[choice]}）
                </option>
              ))}
            </select>
            <label className="chord-chart__label" htmlFor={shiftId}>
              1 小節目の頭
            </label>
            <select
              id={shiftId}
              className="chord-chart__pattern"
              value={shift}
              onChange={(event) => redraw(ready.analysis, tempo, Number(event.target.value), start)}
            >
              {[0, 1, 2, 3].map((beats) => (
                <option key={beats} value={beats}>
                  {beats === 0 ? '推定どおり' : `${beats} 拍うしろへ`}
                </option>
              ))}
            </select>
            {!ready.analysis.downbeatConfident && (
              <p className="song-draft__hint">小節の頭ははっきりしませんでした。コードの変わり目が小節の途中なら、ずらしてください</p>
            )}
            {bars.length > MAX_MEASURES && (
              <>
                <label className="chord-chart__label" htmlFor={startId}>
                  開始小節（ここから {MAX_MEASURES} 小節まで）
                </label>
                <input
                  id={startId}
                  className="chord-chart__pattern"
                  type="number"
                  min={1}
                  max={bars.length}
                  value={start + 1}
                  onChange={(event) => redraw(ready.analysis, tempo, shift, Number(event.target.value) - 1)}
                />
                <p className="song-draft__hint">
                  {clock(bars[start]?.start ?? 0)} から。1 つの譜面は {MAX_MEASURES} 小節までなので、残りは開始小節を変えてもう一度作ってください
                </p>
              </>
            )}
            <label className="chord-chart__label" htmlFor={textId}>
              コード進行
            </label>
            <textarea
              id={textId}
              className="chord-chart__text"
              rows={6}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
            <p className="song-draft__hint">違うコードは打ち直してから作れます。上の設定を変えると読み直します</p>
            {unread > 0 && (
              <p className="song-draft__hint">コードが読めなかった拍は N.C.（休符）にしてあります</p>
            )}
            <label className="chord-chart__label" htmlFor={patternId}>
              型
            </label>
            <select
              id={patternId}
              className="chord-chart__pattern"
              value={pattern}
              onChange={(event) => setPattern(event.target.value as Pattern)}
            >
              {PATTERNS.map((name) => (
                <option key={name} value={name}>
                  {PATTERN_LABELS[name]}
                </option>
              ))}
            </select>
            <button type="submit" className="chip" disabled={text.trim() === ''}>
              作る
            </button>
          </form>
        )}
      </div>
    </details>
  )
}
