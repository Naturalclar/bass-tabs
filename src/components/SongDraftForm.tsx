import { useId, useState, type ChangeEvent, type FormEvent } from 'react'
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
import type { SongFileAnalysis } from '../editor/songImport.ts'

export type SongDraft = { text: string; pattern: Pattern; title: string; tempo: number }

type Props = {
  /** Builds a score from the confirmed chart; what happened shows in the sidebar notice. */
  onCreate: (draft: SongDraft) => void
}

type Analysed = Extract<SongAnalysis, { ok: true }>

type State =
  | { phase: 'idle' }
  | { phase: 'working'; file: string }
  | { phase: 'failed'; message: string }
  | { phase: 'ready'; title: string; analysis: Analysed }

const FAILURE: Record<Exclude<SongFileAnalysis, { ok: true }>['reason'], string> = {
  undecodable: 'この音声ファイルは読めませんでした',
  'too-short': '短すぎて拍が取れません（6 秒以上の曲にしてください）',
  silent: '音が入っていません',
  'no-pulse': '拍がはっきりしないので、コードを拍に割り当てられませんでした',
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
 */
export function SongDraftForm({ onCreate }: Props) {
  const fileId = useId()
  const tempoId = useId()
  const shiftId = useId()
  const startId = useId()
  const textId = useId()
  const patternId = useId()
  const [state, setState] = useState<State>({ phase: 'idle' })
  const [tempo, setTempo] = useState<TempoChoice>('found')
  const [shift, setShift] = useState(0)
  const [start, setStart] = useState(0)
  const [text, setText] = useState('')
  const [pattern, setPattern] = useState<Pattern>('root-8')

  /** Rewrites the chart from the analysis; a hand edit is replaced, as the label says. */
  function redraw(analysis: Analysed, choice: TempoChoice, beatShift: number, from: number) {
    const bars = songBars(analysis.grids[choice], beatShift)
    const first = Math.min(Math.max(0, from), Math.max(0, bars.length - 1))
    setTempo(choice)
    setShift(beatShift)
    setStart(first)
    setText(songChart(bars, first))
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setState({ phase: 'working', file: file.name })
    // Loaded on demand: the analysis is only for this form, and the worker
    // it starts is its own chunk anyway.
    const { analyzeSongFile } = await import('../editor/songImport.ts')
    const result = await analyzeSongFile(file).catch(() => ({ ok: false, reason: 'undecodable' }) as const)
    if (!result.ok) {
      setState({ phase: 'failed', message: FAILURE[result.reason] })
      return
    }
    setState({ phase: 'ready', title: file.name.replace(/\.[^.]+$/, ''), analysis: result })
    redraw(result, 'found', 0, 0)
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
        <label className="chip" htmlFor={fileId}>
          曲の音声を選ぶ
          <input
            id={fileId}
            className="visually-hidden"
            type="file"
            accept=".wav,.mp3,.m4a,.ogg,.flac,audio/*"
            onChange={(event) => void handleFile(event)}
          />
        </label>
        {state.phase === 'working' && (
          <p className="song-draft__status" role="status">
            「{state.file}」を解析しています…（長い曲だと十数秒かかります）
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
