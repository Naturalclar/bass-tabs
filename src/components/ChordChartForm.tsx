import { useId, useState, type FormEvent } from 'react'

type Props = {
  /** Builds a score from the chart; what happened shows in the sidebar notice. */
  onCreate: (text: string) => void
}

/**
 * 「コード進行から作る」 (#103): a chord chart in, a root-note bass line out,
 * added to the library like an import. Folded away by default -- the sidebar
 * is mostly the score list, and this is an occasional starting point.
 *
 * The text stays after creating, so a chart can be fixed and tried again
 * without retyping it.
 */
export function ChordChartForm({ onCreate }: Props) {
  const textId = useId()
  const [text, setText] = useState('')

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    onCreate(text)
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
        <button type="submit" className="chip" disabled={text.trim() === ''}>
          作る
        </button>
      </form>
    </details>
  )
}
