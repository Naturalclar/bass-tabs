import { useId, useState, type FormEvent } from 'react'
import { PATTERN_LABELS, PATTERNS, type Pattern } from '../editor/chordChart.ts'

type Props = {
  /** Builds a score from the chart; what happened shows in the sidebar notice. */
  onCreate: (text: string, pattern: Pattern) => void
}

/**
 * 「コード進行から作る」 (#103): a chord chart in, a root-note bass line out,
 * added to the library like an import. Folded away by default -- the sidebar
 * is mostly the score list, and this is an occasional starting point.
 *
 * The text and the pattern stay after creating, so a chart can be fixed --
 * or the same chart tried with another pattern (#104) -- without retyping it.
 */
export function ChordChartForm({ onCreate }: Props) {
  const textId = useId()
  const patternId = useId()
  const [text, setText] = useState('')
  const [pattern, setPattern] = useState<Pattern>('root-8')

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    onCreate(text, pattern)
  }

  return (
    <details className="chord-chart">
      <summary className="chord-chart__summary">コード進行から作る</summary>
      <form className="chord-chart__form" onSubmit={handleSubmit}>
        <label className="chord-chart__label" htmlFor={textId}>
          コード進行（小節は | で区切る）
        </label>
        <textarea
          id={textId}
          className="chord-chart__text"
          rows={4}
          placeholder="| C | Am | F G | C |"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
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
    </details>
  )
}
