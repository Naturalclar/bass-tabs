import { useState } from 'react'
import type { MeasureChordsParse } from '../editor/chords.ts'

type Props = {
  measure: number
  /** The measure's chords as text (`formatMeasureChords`). */
  value: string
  /** Applies what was typed; a refusal comes back so the field can say why. */
  onCommit: (measure: number, text: string) => MeasureChordsParse
}

function refusal(result: MeasureChordsParse): string | null {
  if (result.ok) return null
  return result.reason === 'unknown-chord'
    ? `「${result.symbol}」をコードとして読めませんでした`
    : `コード ${result.count} 個では小節を 8 分音符で等分できません`
}

/**
 * One measure's chord symbols, typed the way the chord-chart form takes them
 * (#103): symbols split the bar evenly, `.` keeps the previous chord. Applied
 * on Enter or on leaving the field, so half-typed symbols never reach the
 * score; Escape puts back what the score holds.
 *
 * Keystrokes stop here. The field sits inside the tab grid, whose keyboard
 * handler would otherwise read "C" or "7" as editor commands.
 */
export function ChordField({ measure, value, onCommit }: Props) {
  // null while not editing, so an undo or a new score shows straight away.
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const apply = () => {
    if (draft === null) return
    const message = refusal(onCommit(measure, draft))
    setError(message)
    if (message === null) setDraft(null)
  }

  return (
    <input
      className={`chord-field${error ? ' chord-field--invalid' : ''}`}
      type="text"
      value={draft ?? value}
      placeholder="コード"
      aria-label={`${measure + 1} 小節目のコード`}
      aria-invalid={error !== null}
      title={error ?? 'コード（空白で区切ると小節を等分、. は前のコードのまま）'}
      spellCheck={false}
      autoComplete="off"
      onFocus={() => setDraft((current) => current ?? value)}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={apply}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key === 'Enter') {
          event.preventDefault()
          apply()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          setDraft(null)
          setError(null)
          event.currentTarget.blur()
        }
      }}
    />
  )
}
