import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { SentencePinyin } from "./SentencePinyin"

it("shows both pronunciations above their own character after an emoji", () => {
  const markup = renderToStaticMarkup(<SentencePinyin text="😀一行行" pronunciations={[
    { index: 2, character: "行", pinyin: "hang2" },
    { index: 3, character: "行", pinyin: "xing2" },
  ]} />)

  expect(markup).toContain('aria-label="多音字标注"')
  expect(markup).toMatch(/😀一<ruby[^>]*>行<rt[^>]*>háng<\/rt><\/ruby><ruby[^>]*>行<rt[^>]*>xíng<\/rt><\/ruby>/)
})
