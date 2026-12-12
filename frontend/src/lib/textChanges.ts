/** Added/replaced ranges in current text, using UTF-16 offsets. */
export function changedTextRanges(original: string, current: string): [number, number][] {
  const before = Array.from(original), after = Array.from(current)
  const unchanged = new Set<number>()
  // Hirschberg LCS uses linear memory even for long pasted text.
  const scores = (a: string[], b: string[]) => {
    let row = new Uint32Array(b.length + 1)
    for (const char of a) {
      const next = new Uint32Array(b.length + 1)
      for (let j = 0; j < b.length; j++) next[j + 1] = char === b[j] ? row[j] + 1 : Math.max(row[j + 1], next[j])
      row = next
    }
    return row
  }
  const match = (a: string[], b: string[], offset: number) => {
    let start = 0, aEnd = a.length, bEnd = b.length
    while (start < aEnd && start < bEnd && a[start] === b[start]) unchanged.add(offset + start++)
    while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
      unchanged.add(offset + --bEnd)
      aEnd--
    }
    a = a.slice(start, aEnd); b = b.slice(start, bEnd); offset += start
    if (!a.length || !b.length) return
    if (a.length === 1) {
      const index = b.indexOf(a[0])
      if (index >= 0) unchanged.add(offset + index)
      return
    }
    const middle = Math.floor(a.length / 2)
    const left = scores(a.slice(0, middle), b)
    const right = scores(a.slice(middle).reverse(), [...b].reverse())
    let split = 0
    for (let j = 1; j <= b.length; j++) {
      if (left[j] + right[b.length - j] > left[split] + right[b.length - split]) split = j
    }
    match(a.slice(0, middle), b.slice(0, split), offset)
    match(a.slice(middle), b.slice(split), offset + split)
  }
  match(before, after, 0)
  const ranges: [number, number][] = []
  let offset = 0
  after.forEach((char, index) => {
    if (!unchanged.has(index)) {
      const last = ranges[ranges.length - 1]
      if (last?.[1] === offset) last[1] += char.length
      else ranges.push([offset, offset + char.length])
    }
    offset += char.length
  })
  return ranges
}
