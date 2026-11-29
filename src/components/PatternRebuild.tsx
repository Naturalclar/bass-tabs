import { useId, useState } from 'react'
import { PATTERN_LABELS, PATTERNS, type Pattern } from '../editor/chordChart.ts'
import type { BassRebuild } from '../editor/chords.ts'

type Props = {
  /** 1-based, for the button label: which measure "この小節" means right now. */
  measure: number
  hasChords: boolean
  onRebuild: (pattern: Pattern, scope: 'measure' | 'all') => BassRebuild
}

const REFUSAL: Record<Extract<BassRebuild, { ok: false }>['reason'], string> = {
  'no-chords': 'コードの付いた小節がありません（小節の上の欄にコードを入れると作り直せます）',
  time: '作り直せるのは 4/4 の譜面だけです',
}

/**
 * 「コードから作り直す」 (#117): the bass rewritten from the chords the score
 * keeps (#105), in a pattern picked here (#104). Only measures with chords
 * change, and it is one undo step, so trying another pattern costs nothing.
 */
export function PatternRebuild({ measure, hasChords, onRebuild }: Props) {
  const patternId = useId()
  const [pattern, setPattern] = useState<Pattern>('root-8')
  const [message, setMessage] = useState<string | null>(null)

  function rebuild(scope: 'measure' | 'all') {
    const result = onRebuild(pattern, scope)
    setMessage(
      result.ok
        ? `${result.measures} 小節を「${PATTERN_LABELS[pattern]}」で作り直しました（取り消しで戻せます）`
        : scope === 'measure' && result.reason === 'no-chords'
          ? `${measure} 小節目にはコードがありません`
          : REFUSAL[result.reason],
    )
  }

  // Nothing to rebuild from: the row would only be a disabled control
  // taking a line above the tab editor.
  if (!hasChords) return null

  return (
    <div className="pattern-rebuild">
      <label className="editor-field" htmlFor={patternId}>
        コードから作り直す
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
      <button type="button" className="chip" onClick={() => rebuild('measure')}>
        {measure} 小節目
      </button>
      <button type="button" className="chip" onClick={() => rebuild('all')}>
        全部
      </button>
      {message && (
        <span className="pattern-rebuild__message" role="status">
          {message}
        </span>
      )}
    </div>
  )
}
