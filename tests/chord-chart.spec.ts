import { test, expect } from '@playwright/test'
import {
  bassPosition,
  fromChordChart,
  parseChart,
  parseChord,
  PATTERNS,
  type Pattern,
} from '../src/editor/chordChart.ts'
import { importChordChart } from '../src/editor/importFile.ts'
import { measureFilled, type Entry } from '../src/editor/model.ts'
import { isScore } from '../src/editor/storage.ts'
import { FIVE_STRING, FOUR_STRING, midiFor } from '../src/editor/tuning.ts'
import { openEditor } from './helpers.ts'

/**
 * コード進行からの下書き (#103)。推定は含まないので、検査するのは
 * 「読めるコードは読み、読めないものと割り切れない置き方は理由つきで断る」
 * ことと、「ルートが小節を等分して 8 分で刻まれ、位置が跳ばない」こと。
 * 生成は純関数なのでブラウザ抜きで直接見る。
 */
test.describe('コード記号', () => {
  test('ルート・臨時記号・分数コードを読む', () => {
    expect(parseChord('C')).toMatchObject({ root: 0, bass: 0, fifth: 7 })
    expect(parseChord('F#m7')).toMatchObject({ root: 6, bass: 6 })
    expect(parseChord('Bbmaj7')).toMatchObject({ root: 10, bass: 10 })
    expect(parseChord('D♭')).toMatchObject({ root: 1 })
    expect(parseChord('C/E')).toMatchObject({ root: 0, bass: 4 })
    expect(parseChord('G7(b9)')).toMatchObject({ root: 7 })
    expect(parseChord('Asus4')).toMatchObject({ root: 9 })
  })

  test('5 度は種類から決まる', () => {
    expect(parseChord('Bm7b5')?.fifth).toBe(6)
    expect(parseChord('Cdim')?.fifth).toBe(6)
    expect(parseChord('Co7')?.fifth).toBe(6)
    expect(parseChord('Caug')?.fifth).toBe(8)
    expect(parseChord('C+')?.fifth).toBe(8)
    expect(parseChord('Cm')?.fifth).toBe(7)
  })

  test('6/9 の / はベース音ではない', () => {
    expect(parseChord('C6/9')).toMatchObject({ root: 0, bass: 0 })
  })

  test('読めない記号は null: ルートだけ拾ったりしない', () => {
    for (const symbol of ['H', 'am', 'Hello', 'C/X', 'C/E/G', 'Cxyz', 'Cmo']) {
      expect(parseChord(symbol), symbol).toBeNull()
    }
  })
})

test.describe('コード進行の解釈', () => {
  const time = { beats: 4, beatType: 4 }
  const roots = (text: string) => {
    const result = parseChart(text, time)
    return result.ok ? result.bars.map((bar) => bar.map((chord) => chord?.symbol ?? 'N.C.')) : result
  }

  test('| が小節線。行をまたいでも続き、空の小節は詰める', () => {
    expect(roots('| C | Am |\n| F G || C |')).toEqual([['C'], ['Am'], ['F', 'G'], ['C']])
  })

  test('| が無ければコード 1 つが 1 小節', () => {
    expect(roots('C Am F G')).toEqual([['C'], ['Am'], ['F'], ['G']])
  })

  test('% は直前の小節の繰り返し、[見出し] は読み飛ばす', () => {
    expect(roots('[Verse]\n| C G | % |\n[Chorus] | F |')).toEqual([['C', 'G'], ['C', 'G'], ['F']])
  })

  test('断る理由', () => {
    expect(parseChart('   ', time)).toEqual({ ok: false, reason: 'empty' })
    expect(parseChart('| C | H |', time)).toEqual({ ok: false, reason: 'unknown-chord', symbol: 'H' })
    expect(parseChart('| % | C |', time)).toEqual({ ok: false, reason: 'unknown-chord', symbol: '%' })
    expect(parseChart('| C | C D E |', time)).toEqual({ ok: false, reason: 'uneven', bar: 2, count: 3 })
    expect(parseChart(Array(65).fill('C').join(' '), time)).toEqual({ ok: false, reason: 'too-long' })
  })
})

test.describe('ルート音の 8 分刻み', () => {
  const eighth = (string: number, fret: number): Entry => ({
    kind: 'note',
    notes: [{ string, fret }],
    value: 8,
    dotted: false,
    triplet: false,
  })
  const repeat = (entry: Entry, count: number) => Array.from({ length: count }, () => entry)

  test('コードは小節を等分し、ベース音を 8 分で刻む', () => {
    const result = fromChordChart('| C | Am | F G | C/E |', '例')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.chords).toBe(5)
    expect(result.score.title).toBe('例')
    expect(result.score.time).toEqual({ beats: 4, beatType: 4 })
    expect(result.score.measures).toEqual([
      repeat(eighth(3, 3), 8), // C: A 弦 3f
      repeat(eighth(3, 0), 8), // Am: A 弦開放 (E 弦 5f より手が動かない)
      [...repeat(eighth(4, 1), 4), ...repeat(eighth(4, 3), 4)], // F, G
      repeat(eighth(4, 0), 8), // C/E はベース音の E
    ])
    expect(isScore(result.score)).toBe(true)
  })

  test('ルートは低い音域 (E1〜D#2) に置く', () => {
    for (let pitchClass = 0; pitchClass < 12; pitchClass++) {
      for (const tuning of [FOUR_STRING, FIVE_STRING]) {
        for (const hand of [null, 1, 5, 9]) {
          const position = bassPosition(tuning, pitchClass, hand)
          const midi = midiFor(tuning, position.string, position.fret)
          expect(midi % 12).toBe(pitchClass)
          expect(midi).toBeGreaterThanOrEqual(28)
          expect(midi).toBeLessThanOrEqual(39)
        }
      }
    }
  })

  test('手の位置から近い方を選ぶ', () => {
    // D: E 弦 10f / A 弦 5f / D 弦開放。5 フレット付近なら A 弦 5f
    expect(bassPosition(FOUR_STRING, 2, 5)).toEqual({ string: 3, fret: 5 })
    // 2 フレット離れるくらいなら、手を動かさない開放弦の方が安い
    expect(bassPosition(FOUR_STRING, 2, 7)).toEqual({ string: 2, fret: 0 })
    // 10 フレット付近なら E 弦 10f
    expect(bassPosition(FOUR_STRING, 2, 10)).toEqual({ string: 4, fret: 10 })
    // 先頭は低いフレット (開放弦を含む)
    expect(bassPosition(FOUR_STRING, 2, null)).toEqual({ string: 2, fret: 0 })
  })

  test('5 弦の譜面にも作れる', () => {
    const result = fromChordChart('| F |', 'x', 'root-8', 'five')
    expect(result.ok && result.score.tuning).toBe('five')
    expect(result.ok && isScore(result.score)).toBe(true)
  })

  test('通知文', () => {
    expect(importChordChart('| C | G |').notice).toContain('コード 2 個')
    expect(importChordChart('| C | Hm |').notice).toContain('「Hm」をコードとして読めませんでした')
    expect(importChordChart('| C D E |').notice).toContain('1 小節目のコード 3 個')
    expect(importChordChart('| C D E |').scores).toHaveLength(0)
  })
})

test.describe('ベースラインの型 (#104)', () => {
  /** 「弦:フレット/音価」を小節ごとに。付点は `.`。 */
  const written = (text: string, pattern: Pattern) => {
    const result = fromChordChart(text, 'x', pattern)
    if (!result.ok) throw new Error(result.reason)
    expect(isScore(result.score)).toBe(true)
    return result.score.measures.map((measure) =>
      measure
        .map((entry) =>
          entry.kind === 'note'
            ? `${entry.notes[0].string}:${entry.notes[0].fret}/${entry.value}${entry.dotted ? '.' : ''}`
            : 'rest',
        )
        .join(' '),
    )
  }

  test('ルート 4 分', () => {
    expect(written('| C | F G |', 'root-4')).toEqual(['3:3/4 3:3/4 3:3/4 3:3/4', '4:1/4 4:1/4 4:3/4 4:3/4'])
  })

  test('ルート＋5 度: 長さの半分ずつ、5 度はルートの 1 弦上', () => {
    expect(written('| C | F G | Bdim |', 'root-fifth')).toEqual([
      '3:3/2 2:5/2', // C → G
      '4:1/4 3:3/4 4:3/4 3:5/4', // F → C、G → D
      '3:2/2 2:3/2', // B → F（減 5 度）
    ])
  })

  test('分数コードの 5 度はコードのルートの 5 度を、ベース音の上に置く', () => {
    // C/E: E のあとは B ではなく G
    expect(written('| C/E |', 'root-fifth')).toEqual(['4:0/2 4:3/2'])
  })

  test('オクターブ: 2 弦上の 2 フレット上と交互', () => {
    expect(written('| C |', 'octave')).toEqual(['3:3/8 1:5/8 3:3/8 1:5/8 3:3/8 1:5/8 3:3/8 1:5/8'])
  })

  test('経過音: 最後の 8 分で次のベース音に半音で寄る', () => {
    expect(written('| C | Am | Am | E |', 'approach')).toEqual([
      '3:3/8 3:3/8 3:3/8 3:3/8 3:3/8 3:3/8 3:3/8 3:1/8', // C から A へ下がる: 上の A#
      '3:0/8 3:0/8 3:0/8 3:0/8 3:0/8 3:0/8 3:0/8 3:0/8', // 同じ音へは寄らない
      '3:0/8 3:0/8 3:0/8 3:0/8 3:0/8 3:0/8 3:0/8 4:1/8', // A から E へ下がる: 上の F
      '4:0/8 4:0/8 4:0/8 4:0/8 4:0/8 4:0/8 4:0/8 4:0/8', // 曲の最後は寄らない
    ])
  })

  test('どの型でも、どの区切り方でも小節がちょうど埋まる', () => {
    for (const pattern of PATTERNS) {
      const result = fromChordChart('| C | F G | Am Em F G | C D E F G A B C |', 'x', pattern)
      expect(result.ok && result.score.measures.length).toBe(4)
      expect(result.ok && isScore(result.score)).toBe(true)
      if (!result.ok) continue
      for (const measure of result.score.measures) expect(measureFilled(measure)).toBe(96)
    }
  })
})

test.describe('コード無し (N.C.)', () => {
  const time = { beats: 4, beatType: 4 }
  const shapes = (text: string, pattern: Pattern = 'root-8') => {
    const result = fromChordChart(text, 'x', pattern)
    if (!result.ok) throw new Error(result.reason)
    expect(isScore(result.score)).toBe(true)
    return result.score.measures.map((measure) =>
      measure.map((entry) => (entry.kind === 'note' ? `${entry.notes[0].string}:${entry.notes[0].fret}` : `r${entry.value}`)).join(' '),
    )
  }

  test('N.C. と書き方の揺れを読む', () => {
    for (const symbol of ['N.C.', 'N.C', 'NC', 'N', 'n.c.']) {
      const result = parseChart(`| C | ${symbol} |`, time)
      expect(result.ok && result.bars[1], symbol).toEqual([null])
    }
  })

  test('N.C. の長さは休符になり、コード記号は N.C. で残る', () => {
    expect(shapes('| C | N.C. | F N.C. | N.C. G N.C. N.C. |')).toEqual([
      '3:3 3:3 3:3 3:3 3:3 3:3 3:3 3:3',
      'r1',
      '4:1 4:1 4:1 4:1 r2',
      'r4 4:3 4:3 r4 r4',
    ])
    const result = fromChordChart('| C | N.C. | F N.C. |', 'x')
    expect(result.ok && result.chords).toBe(2)
    expect(result.ok && result.score.chords.map((mark) => `${mark.measure}@${mark.at}:${mark.symbol}`)).toEqual([
      '0@0:C',
      '1@0:N.C.',
      '2@0:F',
      '2@48:N.C.',
    ])
  })

  test('経過音は N.C. へは寄らない', () => {
    expect(shapes('| C | N.C. |', 'approach')[0]).toBe('3:3 3:3 3:3 3:3 3:3 3:3 3:3 3:3')
  })

  test('N.C. だけの譜は作らない', () => {
    expect(parseChart('| N.C. | N.C. |', time)).toEqual({ ok: false, reason: 'empty' })
  })

  test('テンポを渡せば譜面に入る (範囲に収める)', () => {
    const found = fromChordChart('| C |', 'x', 'root-8', 'four', 97.4)
    expect(found.ok && found.score.tempo).toBe(97)
    const slow = fromChordChart('| C |', 'x', 'root-8', 'four', 1)
    expect(slow.ok && slow.score.tempo).toBeGreaterThan(1)
  })
})

test('サイドバーのコード進行から譜面を作って、そのまま直せる', async ({ page }) => {
  await openEditor(page)
  await page.getByText('コード進行から作る').click()
  const field = page.getByLabel('コード進行')
  await field.fill('| C | H |')
  await page.getByRole('button', { name: '作る', exact: true }).click()
  await expect(page.locator('.sidebar__notice')).toContainText('「H」をコードとして読めませんでした')
  await expect(page.locator('.score-row')).toHaveCount(1)

  await field.fill('| E | A |')
  await page.getByRole('button', { name: '作る', exact: true }).click()
  await expect(page.locator('.sidebar__notice')).toContainText('1 曲を作りました')
  await expect(page.locator('.score-row')).toHaveCount(2)
  await expect(page.getByLabel('曲名')).toHaveValue('コード進行から')
  await expect(page.locator('.tab-cell--note')).toHaveText([...Array(16).fill('0')])
  // 取り込んだ譜面と同じ経路で組版される
  await expect(page.getByRole('status').first()).toContainText('ページ (A4 縦)')
})

test('型を選んで作れる', async ({ page }) => {
  await openEditor(page)
  await page.getByText('コード進行から作る').click()
  await page.getByLabel('コード進行').fill('| C |')
  await page.getByLabel('型').selectOption({ label: 'ルート＋5 度' })
  await page.getByRole('button', { name: '作る', exact: true }).click()
  await expect(page.locator('.sidebar__notice')).toContainText('「ルート＋5 度」の型')
  await expect(page.locator('.tab-cell--note')).toHaveText(['3', '5'])
})
