import policy from '../../../rules/spatial_supplement.json'
import book from '../../../rules/spatial.json'
import type { Decisions } from './state'

export const spatialBook = { ...book, supplement: policy }
export const included = (code: string) => Object.hasOwn(book.labels, code)

export function scoreOptions(left: string[], right: string[]) {
  function labels(values: string[]) {
    const set = new Set(values)
    if (set.has('无') && set.size > 1) throw Error('无不能与其他标签并存')
    set.delete('无')
    if ([...set].some(code => !included(code))) throw Error('问题标签无效')
    return set
  }
  const a = labels(left), b = labels(right)
  const key = !a.size ? (b.size ? 'onlyB' : 'empty') : !b.size ? 'onlyA'
    : a.size === b.size && [...a].every(x => b.has(x)) ? 'equal'
    : a.size === 1 && b.size === 1 ? 'singles' : 'distinct'
  const scenario = policy.matrix[key]
  const margins: Record<string, number[]> = policy.margins
  return { ...scenario, margins: (gsb: string) => scenario.allow.includes(gsb) ? margins[gsb] : [] }
}

export function comparisonOptions(data: Decisions) {
  const codes = (id: string) => data.videos.find(v => v.id === id)!.items.map(i => i.ruleId).filter(code => included(code) || code === '无')
  return scoreOptions(codes('A'), codes('B'))
}

export function checkComparison(data: Decisions) {
  const p = data.comparison
  if (p && !comparisonOptions(data).margins(p.gsb).includes(p.margin))
    throw Error('GSB、Margin 与 A/B 问题标签不符合比较白名单')
}
