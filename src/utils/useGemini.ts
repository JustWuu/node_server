import { GoogleGenAI } from "@google/genai"
import { ChannelData } from "@/types.js"

// 延遲建立，避免 AI_PROVIDER=openai 且未設定 GEMINI_API_KEY 時啟動失敗
let ai: GoogleGenAI | undefined
const getAi = () =>
  (ai ??= new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
  }))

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

  const interaction = await getAi().interactions.create({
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
    store: false,
  })

  return interaction.output_text?.trim()
}
