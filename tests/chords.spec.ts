import { test, expect, type Page } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  chordXml,
  formatMeasureChords,
  normalizeChords,
  parseMeasureChords,
  rebuildBass,
  withMeasureChords,
} from '../src/editor/chords.ts'
import { fromChordChart } from '../src/editor/chordChart.ts'
import { withMeasureCount, withTime } from '../src/editor/edit.ts'
import { emptyScore, type ChordMark, type Score } from '../src/editor/model.ts'
import { toMusicXml } from '../src/editor/musicxml.ts'
import { fromVersion6, isScore } from '../src/editor/storage.ts'
import { asciiFixtureDir, openEditor } from './helpers.ts'

/**
 * 譜面に持たせたコード記号 (#105)。コードは音ではなく小節の位置に付き、
 * 8 分の格子の上にだけ置ける。書き出しは `<harmony>`、書けない綴りは文字。
 * 純関数の部分はブラウザ抜きで見て、印字と取り込みはブラウザで見る。
 */
const FOUR_FOUR = { beats: 4, beatType: 4 }
const mark = (measure: number, at: number, symbol: string): ChordMark => ({ measure, at, symbol })

test.describe('小節のコードの文字表記', () => {
  test('等分で書けるいちばん少ない区切りで出し、読むと同じ位置に戻る', () => {
    const cases: [ChordMark[], string][] = [
      [[mark(0, 0, 'C')], 'C'],
      [[mark(0, 0, 'F'), mark(0, 48, 'G')], 'F G'],
      [[mark(0, 0, 'C'), mark(0, 72, 'G7')], 'C . . G7'],
      [[mark(0, 48, 'Am')], '. Am'],
      [[mark(0, 24, 'Am')], '. Am . .'],
      [[mark(0, 84, 'B')], '. . . . . . . B'],
      [[], ''],
    ]
    for (const [marks, text] of cases) {
      expect(formatMeasureChords(marks, FOUR_FOUR)).toBe(text)
      expect(parseMeasureChords(text, 0, FOUR_FOUR)).toEqual({ ok: true, marks })
    }
  })

  test('3/4 は 6 つの 8 分に割る', () => {
    const time = { beats: 3, beatType: 4 }
    expect(parseMeasureChords('C G Am', 2, time)).toEqual({
      ok: true,
      marks: [mark(2, 0, 'C'), mark(2, 24, 'G'), mark(2, 48, 'Am')],
    })
    expect(formatMeasureChords([mark(2, 0, 'C'), mark(2, 36, 'G')], time)).toBe('C G')
  })

  test('読めない記号と、等分できない個数は断る', () => {
    expect(parseMeasureChords('C H', 0, FOUR_FOUR)).toEqual({
      ok: false,
      reason: 'unknown-chord',
      symbol: 'H',
    })
    expect(parseMeasureChords('C F G', 0, FOUR_FOUR)).toEqual({
      ok: false,
      reason: 'uneven',
      count: 3,
      slots: 8,
    })
  })
})

test.describe('譜面のコード', () => {
  test('並べ直し、置けないものは外し、同じ位置は後のものを残す', () => {
    const chords = normalizeChords(
      [
        mark(1, 48, 'G'),
        mark(0, 0, 'C'),
        mark(1, 0, 'F'),
        mark(1, 48, 'G7'),
        mark(4, 0, 'C'), // 小節の外
        mark(0, 96, 'C'), // 拍子に収まらない
        mark(0, 6, 'C'), // 8 分の格子から外れる
        mark(0, 24, 'Hm'), // 読めない
      ],
      2,
      FOUR_FOUR,
    )
    expect(chords).toEqual([mark(0, 0, 'C'), mark(1, 0, 'F'), mark(1, 48, 'G7')])
  })

  test('小節のコードの差し替えは、ほかの小節に触らない', () => {
    const score: Score = { ...emptyScore(), chords: [mark(0, 0, 'C'), mark(1, 0, 'F')] }
    const next = withMeasureChords(score, 1, [mark(1, 0, 'Dm'), mark(1, 48, 'G')])
    expect(next.chords).toEqual([mark(0, 0, 'C'), mark(1, 0, 'Dm'), mark(1, 48, 'G')])
    expect(withMeasureChords(next, 0, []).chords).toEqual([mark(1, 0, 'Dm'), mark(1, 48, 'G')])
  })

  test('小節を減らす・拍子を縮めると、はみ出したコードは音と一緒に消える', () => {
    const score: Score = {
      ...emptyScore(),
      chords: [mark(0, 0, 'C'), mark(0, 72, 'G'), mark(3, 0, 'F')],
    }
    expect(withMeasureCount(score, { measure: 0, index: 0 }, 2).score.chords).toEqual([
      mark(0, 0, 'C'),
      mark(0, 72, 'G'),
    ])
    expect(withTime(score, { beats: 3, beatType: 4 }).chords).toEqual([
      mark(0, 0, 'C'),
      mark(3, 0, 'F'),
    ])
  })

  test('コード進行から作った譜面は、入れたコードを等分の位置に持つ', () => {
    const result = fromChordChart('| C | F G | % |', 'x')
    if (!result.ok) throw new Error(result.reason)
    expect(result.score.chords).toEqual([
      mark(0, 0, 'C'),
      mark(1, 0, 'F'),
      mark(1, 48, 'G'),
      mark(2, 0, 'F'),
      mark(2, 48, 'G'),
    ])
    expect(isScore(result.score)).toBe(true)
  })

  test('保存の検査は、コードの形が崩れたものを通さない', () => {
    const score: Score = { ...emptyScore(), chords: [mark(0, 0, 'C'), mark(0, 48, 'G')] }
    expect(isScore(score)).toBe(true)
    expect(isScore({ ...score, chords: [mark(0, 48, 'G'), mark(0, 0, 'C')] })).toBe(false)
    expect(isScore({ ...score, chords: [mark(0, 6, 'C')] })).toBe(false)
    expect(isScore({ ...score, chords: [mark(9, 0, 'C')] })).toBe(false)
    expect(isScore({ ...score, chords: [mark(0, 0, 'Hm')] })).toBe(false)
    expect(isScore({ ...score, chords: undefined })).toBe(false)
  })

  test('コードの無い版 6 の譜面と古いバックアップは、コード無しとして読める', () => {
    const { chords: _, ...old } = emptyScore()
    expect(isScore(old)).toBe(false)
    expect(fromVersion6(old)).toEqual(emptyScore())
    expect(isScore(fromVersion6(old))).toBe(true)
  })
})

test.describe('N.C. (コード無し) の印', () => {
  test('欄で打てて、書き方の揺れは N.C. に揃う', () => {
    const parsed = parseMeasureChords('C NC', 0, FOUR_FOUR)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const score = withMeasureChords(emptyScore(), 0, parsed.marks)
    expect(formatMeasureChords(score.chords, FOUR_FOUR)).toBe('C N.C.')
    expect(isScore(score)).toBe(true)
  })

  test('MusicXML には文字で書く (取り込みで同じ印として戻る)', () => {
    const xml = chordXml('N.C.', 0)
    expect(xml).toContain('<words>N.C.</words>')
    expect(xml).toContain('id="chord-text"')
  })
})

test.describe('コードから型で作り直す (#117)', () => {
  const made = (text: string, pattern: Parameters<typeof fromChordChart>[2] = 'root-8') => {
    const result = fromChordChart(text, 'x', pattern)
    if (!result.ok) throw new Error(result.reason)
    return result.score
  }

  test('全部作り直すと、その型でコード譜から作ったのと同じ', () => {
    // 同じコードを繰り返し書いた小節 (`C C`) はコードの位置には残らないので、
    // 最少の区切りで書いた譜で比べる
    const chart = '| C | Am | F G | C/E N.C. | E7 F#m7b5 B7 Em |'
    for (const pattern of ['root-4', 'root-fifth', 'octave', 'approach'] as const) {
      const rebuilt = rebuildBass(made(chart), pattern)
      expect(rebuilt.ok && rebuilt.measures).toBe(5)
      expect(rebuilt.ok && rebuilt.score.measures, pattern).toEqual(made(chart, pattern).measures)
      expect(rebuilt.ok && isScore(rebuilt.score)).toBe(true)
    }
  })

  test('1 小節だけでも、全部作り直したときのその小節と同じ形。ほかは触らない', () => {
    const score = made('| C | Am | F | G |')
    const one = rebuildBass(score, 'approach', 1)
    const all = rebuildBass(score, 'approach')
    expect(one.ok && one.measures).toBe(1)
    if (!one.ok || !all.ok) return
    expect(one.score.measures[1]).toEqual(all.score.measures[1])
    expect(one.score.measures[0]).toEqual(score.measures[0])
    expect(one.score.measures[2]).toEqual(score.measures[2])
  })

  test('小節の頭に無いコードは前から続け、コードの無い小節は触らない', () => {
    const base = withMeasureCount(made('| C | G |'), { measure: 0, index: 0 }, 3).score
    // 2 小節目は後半にだけ G、3 小節目はコード無しで手で入れた音のまま
    const score: Score = { ...base, chords: [mark(0, 0, 'C'), mark(1, 48, 'G')] }
    const rebuilt = rebuildBass(score, 'root-4')
    expect(rebuilt.ok && rebuilt.measures).toBe(2)
    if (!rebuilt.ok) return
    expect(rebuilt.score.measures[1]).toEqual(made('| C | C G |', 'root-4').measures[1])
    expect(rebuilt.score.measures[2]).toEqual(score.measures[2])
  })

  test('作れないときは理由を返す', () => {
    expect(rebuildBass(emptyScore(), 'root-8')).toEqual({ ok: false, reason: 'no-chords' })
    expect(rebuildBass(made('| C | G |'), 'root-8', 5)).toEqual({ ok: false, reason: 'no-chords' })
    const waltz = withTime(made('| C |'), { beats: 3, beatType: 4 })
    expect(rebuildBass(waltz, 'root-8')).toEqual({ ok: false, reason: 'time' })
  })
})

test.describe('MusicXML のコード', () => {
  test('書ける綴りは <harmony>: ルート・種類・ベース、元の綴りは text に残す', () => {
    const xml = chordXml('C#m7/G#', 0)
    expect(xml).toContain('<root-step>C</root-step><root-alter>1</root-alter>')
    expect(xml).toContain('<kind text="m7">minor-seventh</kind>')
    expect(xml).toContain('<bass><bass-step>G</bass-step><bass-alter>1</bass-alter></bass>')
    expect(xml).toContain('<staff>1</staff>')
    expect(xml).not.toContain('<offset>')
    expect(chordXml('Bb', 0)).toContain('<root-step>B</root-step><root-alter>-1</root-alter>')
    expect(chordXml('C', 0)).toContain('<kind text="">major</kind>')
    expect(chordXml('C6', 0)).toContain('major-sixth')
    expect(chordXml('CM7', 0)).toContain('<kind text="M7">major-seventh</kind>')
    expect(chordXml('Bø', 0)).toContain('half-diminished')
  })

  test('書けない綴りは記号のまま文字で上に書く', () => {
    for (const symbol of ['Cadd9', 'G7sus4', 'C6/9', 'G7(b9)']) {
      const xml = chordXml(symbol, 0)
      expect(xml).not.toContain('<harmony')
      expect(xml).toContain('placement="above"')
      expect(xml).toContain(`<words>${symbol}</words>`)
    }
  })

  test('コードは記譜の段だけに、そのコードがかかる音の前に書き、途中なら offset を付ける', () => {
    const result = fromChordChart('| C | Cadd9 |', 'x', 'root-4')
    if (!result.ok) throw new Error(result.reason)
    // 2 拍目の後ろ半分 (8 分 3 つ目) から G。4 分の刻みなので 2 拍目の音の途中。
    const score: Score = {
      ...result.score,
      chords: [mark(0, 0, 'C'), mark(0, 36, 'G'), mark(1, 0, 'Cadd9')],
    }
    const xml = toMusicXml(score)
    const first = xml.slice(xml.indexOf('<measure number="1"'), xml.indexOf('<measure number="2"'))
    const notation = first.slice(0, first.indexOf('<backup>'))
    const tab = first.slice(first.indexOf('<backup>'))
    expect(notation.match(/<harmony/g)).toHaveLength(2)
    expect(tab).not.toContain('<harmony')
    expect(notation).toContain('<offset>12</offset>')
    // G は 2 つ目の音の前 (1 つ目の後)
    const notes = notation.split('<note>')
    expect(notes[1]).toContain('<root-step>G</root-step>')
    // 文字で書いたコードは文書内で一意な id を持つ
    expect(xml).toContain('id="chord-text-1"')
  })
})

async function saveDownload(page: Page, button: string, name: string) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: button }).click(),
  ])
  const path = join(asciiFixtureDir(), name)
  await download.saveAs(path)
  return path
}

async function fromChart(page: Page, chart: string) {
  await page.getByText('コード進行から作る').click()
  await page.getByLabel('コード進行（').fill(chart)
  await page.getByRole('button', { name: '作る', exact: true }).click()
  await expect(page.locator('.sidebar__notice')).toContainText('1 曲を作りました')
}

test('作ったコードがタブ譜の欄と印字に出て、音を消しても残る', async ({ page }) => {
  await openEditor(page)
  await fromChart(page, '| C | F G |')
  await expect(page.getByLabel('1 小節目のコード')).toHaveValue('C')
  await expect(page.getByLabel('2 小節目のコード')).toHaveValue('F G')
  const printed = page.locator('svg.score-page text')
  await expect(printed.filter({ hasText: /^F$/ })).toHaveCount(1)
  await expect(printed.filter({ hasText: /^G$/ })).toHaveCount(1)

  // 1 小節目の音を全部消してもコードは残る
  await page.locator('.tab-editor').focus()
  for (let i = 0; i < 8; i++) await page.keyboard.press('Backspace')
  await expect(page.getByLabel('1 小節目のコード')).toHaveValue('C')
})

test('欄でコードを打ち替え・消し、取り消しで戻せる', async ({ page }) => {
  await openEditor(page)
  const field = page.getByLabel('1 小節目のコード')
  // 1 文字ずつ打つ: 欄の中のキーがエディタの操作に取られないことも見る
  await field.pressSequentially('C6 . . Am')
  await field.press('Enter')
  await expect(field).toHaveValue('C6 . . Am')
  // OSMD の既定の「maj6」ではなく、書いたとおり 6 で印字する
  const printed = page.locator('svg.score-page text')
  await expect(printed.filter({ hasText: /^C6$/ })).toHaveCount(1)
  await expect(printed.filter({ hasText: /^Am$/ })).toHaveCount(1)
  // 欄の中の文字はエディタの操作にならない (「6」でフレットが入らない)
  await expect(page.locator('.tab-cell--note')).toHaveCount(0)

  await field.fill('C F G')
  await field.press('Enter')
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(field).toHaveAttribute('title', /等分できません/)
  await field.press('Escape')
  await expect(field).toHaveValue('C6 . . Am')

  await field.fill('')
  await field.press('Enter')
  await expect(field).toHaveValue('')
  await page.locator('.tab-editor').focus()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(field).toHaveValue('C6 . . Am')
})

test('書き出した MusicXML を取り込むとコードも戻る', async ({ page }) => {
  await openEditor(page)
  await fromChart(page, '| C | F G | Cadd9 | Bbmaj7/D | C N.C. |')
  const saved = await saveDownload(page, 'MusicXML を書き出す', 'chords.musicxml')
  await page.setInputFiles('.sidebar input[type="file"]', saved)
  await expect(page.locator('.sidebar__notice')).toHaveText('1 曲を取り込みました')
  await expect(page.locator('.score-row')).toHaveCount(3)
  await expect(page.getByLabel('1 小節目のコード')).toHaveValue('C')
  await expect(page.getByLabel('2 小節目のコード')).toHaveValue('F G')
  await expect(page.getByLabel('3 小節目のコード')).toHaveValue('Cadd9')
  await expect(page.getByLabel('4 小節目のコード')).toHaveValue('Bbmaj7/D')
  await expect(page.getByLabel('5 小節目のコード')).toHaveValue('C N.C.')
})

test('コード入りの見本はコードネームを印字する', async ({ page }) => {
  await openEditor(page)
  // 「ファイルを開く」(表示だけ) の経路。見本の staff-tuning は実音の
  // オクターブで書かれていて、一覧への取り込みは別の理由で断られる。
  await page.setInputFiles('input[type="file"]', 'public/samples/bass-tab-chords.musicxml')
  await expect(page.getByRole('status').first()).toContainText('ページ (A4 縦)')
  const texts = await page.locator('svg.score-page text').allTextContents()
  expect(texts).toContain('Em')
  expect(texts).toContain('Am7')
  // <harmony> で書けない綴りは文字で、書いたとおりに出る
  expect(texts).toContain('Dadd9')
  expect(texts.some((text) => text.includes('/B'))).toBe(true)
})

/**
 * ほかのソフトが書いた形: divisions 4、<harmony> の text 無し、<kind> が
 * other のもの、8 分の格子から外れた位置のもの。
 */
function foreignMusicXml(): string {
  const note = (fret: number) =>
    `<note><pitch><step>E</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice>` +
    `<type>quarter</type><staff>2</staff><notations><technical><string>4</string><fret>${fret}</fret>` +
    `</technical></notations></note>`
  const harmony = (step: string, kind: string, offset = 0) =>
    `<harmony><root><root-step>${step}</root-step></root><kind>${kind}</kind>` +
    (offset ? `<offset>${offset}</offset>` : '') +
    '</harmony>'
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Bass</part-name></score-part></part-list>
<part id="P1">
<measure number="1"><attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time>
<staves>2</staves><clef number="2"><sign>TAB</sign><line>5</line></clef></attributes>
${harmony('A', 'minor-seventh')}${note(0)}${note(0)}${harmony('D', 'dominant')}${note(5)}${note(5)}</measure>
<measure number="2">${harmony('G', 'major', 1)}${note(3)}${note(3)}${harmony('C', 'other')}${note(3)}${note(3)}</measure>
</part></score-partwise>`
}

test('ほかのソフトの MusicXML のコードも、置ける位置のものは読む', async ({ page }) => {
  await openEditor(page)
  const path = join(asciiFixtureDir(), 'foreign.musicxml')
  writeFileSync(path, foreignMusicXml())
  await page.setInputFiles('.sidebar input[type="file"]', path)
  // 16 分ずれた G と、種類の読めない C は寄せずに外す
  await expect(page.locator('.sidebar__notice')).toHaveText(
    '1 曲を取り込みました（置けないコード 2 個は外しました）',
  )
  await expect(page.getByLabel('1 小節目のコード')).toHaveValue('Am7 D7')
  await expect(page.getByLabel('2 小節目のコード')).toHaveValue('')
})

test('コードから別の型で作り直し、取り消しで戻せる', async ({ page }) => {
  await openEditor(page)
  await fromChart(page, '| C | F |')
  await expect(page.locator('.tab-cell--note')).toHaveText([...Array(8).fill('3'), ...Array(8).fill('1')])

  await page.getByLabel('コードから作り直す').selectOption({ label: 'ルート 4 分' })
  await page.getByRole('button', { name: '全部', exact: true }).click()
  await expect(page.locator('.pattern-rebuild [role="status"]')).toHaveText(
    '2 小節を「ルート 4 分」で作り直しました（取り消しで戻せます）',
  )
  await expect(page.locator('.tab-cell--note')).toHaveText([...Array(4).fill('3'), ...Array(4).fill('1')])
  // コードはそのまま
  await expect(page.getByLabel('2 小節目のコード')).toHaveValue('F')

  await page.locator('.tab-editor').focus()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.locator('.tab-cell--note')).toHaveCount(16)
})
