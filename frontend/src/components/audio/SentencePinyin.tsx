import type { Pronunciation } from "@/api"
import type { ReactNode } from "react"

const toneMarks = ["", "\u0304", "\u0301", "\u030c", "\u0300"]

function displayPinyin(pinyin: string) {
  const tone = Number(pinyin.at(-1))
  const syllable = pinyin.slice(0, -1).replaceAll("v", "ü")
  if (tone === 5) return syllable
  const vowel = syllable.match(/[aeê]|ou/)?.index ?? syllable.search(/[iouü](?!.*[iouü])/)
  const position = vowel >= 0 ? vowel : syllable.search(/[mn]/)
  if (!toneMarks[tone] || position < 0) return pinyin
  return `${syllable.slice(0, position + 1)}${toneMarks[tone]}${syllable.slice(position + 1)}`.normalize("NFC")
}

export function SentencePinyin({ text, pronunciations }: { text: string; pronunciations: Pronunciation[] }) {
  const characters = [...text]
  const parts: ReactNode[] = []
  let start = 0
  for (const mark of pronunciations) {
    if (mark.index < start || characters[mark.index] !== mark.character) continue
    parts.push(characters.slice(start, mark.index).join(""))
    parts.push(
      <ruby key={mark.index} className="font-medium text-foreground">
        {mark.character}<rt className="text-[0.72em] text-primary">{displayPinyin(mark.pinyin)}</rt>
      </ruby>,
    )
    start = mark.index + 1
  }
  if (!parts.length) return null
  parts.push(characters.slice(start).join(""))
  return <p aria-label="多音字标注" className="mt-2 whitespace-pre-wrap rounded-md bg-secondary/40 px-2 py-1.5 text-sm leading-loose text-muted-foreground">{parts}</p>
}
