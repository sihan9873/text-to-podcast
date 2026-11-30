import { useEffect, useRef, useState } from "react"
import { Headphones } from "lucide-react"
import { newIdempotencyKey, pollTask, scriptsApi, type VoiceConfig } from "@/api"
import { AppButton } from "@/components/common/AppButton"

export function SentencePronunciation({
  scriptId, sentenceId, scriptVersion, revision, text, spokenText, voice, readOnly, onChange,
}: {
  scriptId: string
  sentenceId: string
  scriptVersion: number
  revision: number
  text: string
  spokenText: string
  voice: VoiceConfig
  readOnly: boolean
  onChange: (id: string, text: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState("")
  const [result, setResult] = useState<{ signature: string; url?: string; error?: string }>()
  const request = useRef<{ signature: string; key: string } | null>(null)
  const inFlight = useRef<AbortController | null>(null)
  useEffect(() => () => inFlight.current?.abort(), [])
  const payload = {
    expected_script_version: scriptVersion,
    expected_edit_revision: revision,
    text,
    spoken_text: spokenText.trim() || null,
    voice_config: voice,
  }
  const signature = JSON.stringify(payload)

  async function preview() {
    if (inFlight.current || !text.trim()) return
    const controller = new AbortController()
    inFlight.current = controller
    setBusy(true)
    setStatus("提交试听…")
    setResult(undefined)
    try {
      if (request.current?.signature !== signature) request.current = { signature, key: newIdempotencyKey() }
      const accepted = await scriptsApi.previewSentence(scriptId, sentenceId, payload, request.current.key)
      const task = await pollTask(accepted.task_id, {
        signal: controller.signal,
        onUpdate: task => {
          if (!controller.signal.aborted) setStatus(task.status === "queued" ? "排队中…" : "正在合成…")
        },
      })
      request.current = null
      if (task.status !== "succeeded") throw new Error(task.error_message ?? "试听失败")
      const url = task.result?.play_url
      if (typeof url !== "string") throw new Error("试听没有返回音频")
      if (!controller.signal.aborted) setResult({ signature, url })
    } catch (error) {
      if (!controller.signal.aborted) setResult({ signature, error: error instanceof Error ? error.message : "试听失败" })
    } finally {
      inFlight.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  const current = result?.signature === signature ? result : undefined
  return (
    <details className="mt-2 text-xs">
      <summary className="w-fit cursor-pointer rounded text-muted-foreground hover:text-foreground focus-visible:outline-ring">
        {spokenText.trim() ? "朗读替换已设置 · 试听" : readOnly ? "逐句试听" : "纠音与试听"}
      </summary>
      <div className="mt-2 space-y-2 rounded-md border border-border bg-secondary/20 p-3">
        {(!readOnly || spokenText) && (
          <label className="block space-y-1">
            <span className="block font-medium">朗读替换文本</span>
            <textarea
              rows={2}
              maxLength={1000}
              className="w-full rounded border border-input bg-background p-2 text-sm"
              readOnly={readOnly}
              value={spokenText}
              onChange={event => onChange(sentenceId, event.target.value)}
              placeholder="留空则按脚本原句朗读"
            />
            {!readOnly && <span className="block text-muted-foreground">把误读处写成同音字，例如把姓氏「单」写成「善」。脚本正文继续显示原句。</span>}
          </label>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {!readOnly && !spokenText && <AppButton size="sm" variant="ghost" onClick={() => onChange(sentenceId, text)}>复制原句</AppButton>}
          <AppButton size="sm" variant="outline" disabled={busy || !text.trim()} onClick={() => void preview()}>
            <Headphones className="size-4" />
            试听本句
          </AppButton>
          {busy && <span role="status">{status}</span>}
        </div>
        {current?.error && <p role="alert" className="text-destructive">{current.error}</p>}
        {current?.url && <audio controls preload="metadata" src={current.url} aria-label="本句试听音频" className="w-full" />}
      </div>
    </details>
  )
}
