import { GoogleGenAI } from "@google/genai"
import { ChannelData } from "@/types.js"

// 延遲建立，避免 AI_PROVIDER=openai 且未設定 GEMINI_API_KEY 時啟動失敗
let ai: GoogleGenAI | undefined
const getAi = () =>
  (ai ??= new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
  }))

// 單次呼叫上限，避免 Gemini 卡住時 webhook 請求一直掛著
const TIMEOUT_MS = 25_000

/**
 * 降低思考等級：思考會拉長回應時間，且思考 token 依輸出單價計費
 * Gemini 2.5 不接受 thinking_level，gemini-3.8 不接受 minimal（只能設 low）
 */
function thinkingLevel(model: string): "minimal" | "low" | undefined {
  if (model.startsWith("gemini-2.5")) return undefined
  if (model.startsWith("gemini-3.8")) return "low"
  return "minimal"
}

/**
 * 以 Gemini Interactions API 產生符合 schema 的 JSON 字串
 */
export async function geminiJsonResponse(params: {
  model: string
  instructions: string
  input: Array<{ role: "user" | "assistant"; content: string }>
  schema: { [key: string]: unknown }
  webSearch?: boolean
  safetySettings?: ChannelData["safetySettings"]
}): Promise<string | undefined> {
  const safetySettings = Object.entries(params.safetySettings || {}).map(
    ([type, threshold]) => ({ type, threshold: threshold! })
  )

  const level = thinkingLevel(params.model)
  const startedAt = Date.now()
  const interaction = await getAi().interactions.create(
    {
      model: params.model,
      system_instruction: params.instructions,
      input: params.input.map((item) => ({
        type: item.role === "user" ? "user_input" : "model_output",
        content: [{ type: "text", text: item.content }],
      })),
      tools: params.webSearch ? [{ type: "google_search" }] : undefined,
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: params.schema,
      },
      safety_settings: safetySettings.length > 0 ? safetySettings : undefined,
      generation_config: level ? { thinking_level: level } : undefined,
      store: false,
    },
    // 不重試：模型過載（503）時 SDK 預設會退避重試，實測會拖到數分鐘才回應
    { timeout_ms: TIMEOUT_MS, retries: { strategy: "none" } }
  )
  console.log(
    `gemini ${params.model} ${Date.now() - startedAt}ms${params.webSearch ? " (搜尋)" : ""}`
  )

  return interaction.output_text?.trim()
}

/**
 * 將圖片或音訊交給 Gemini，依 prompt 回傳文字（圖片描述、語音逐字稿）
 */
export async function geminiMediaText(params: {
  model: string
  prompt: string
  kind: "image" | "audio"
  data: Buffer
  mimeType: string
  // 看圖時一併上網查證圖片出處（作品、角色等）
  webSearch?: boolean
}): Promise<string | undefined> {
  const level = thinkingLevel(params.model)
  const startedAt = Date.now()
  const interaction = await getAi().interactions.create(
    {
      model: params.model,
      input: [
        { type: "text", text: params.prompt },
        {
          type: params.kind,
          data: params.data.toString("base64"),
          mime_type: params.mimeType,
        },
      ],
      tools: params.webSearch ? [{ type: "google_search" }] : undefined,
      generation_config: level ? { thinking_level: level } : undefined,
      store: false,
    },
    { timeout_ms: TIMEOUT_MS, retries: { strategy: "none" } }
  )
  console.log(
    `gemini ${params.model} ${Date.now() - startedAt}ms (${params.kind}${params.webSearch ? "，搜尋" : ""})`
  )

  return interaction.output_text?.trim()
}
