import { GoogleGenAI } from "@google/genai"
import { ChannelData } from "@/types.js"

// 延遲建立，避免 AI_PROVIDER=openai 且未設定 GEMINI_API_KEY 時啟動失敗
let ai: GoogleGenAI | undefined
const getAi = () =>
  (ai ??= new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
  }))

// 語音模型（*-tts）目前只在 v1beta 提供，v1 會回 404
let aiBeta: GoogleGenAI | undefined
const getAiBeta = () =>
  (aiBeta ??= new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    apiVersion: "v1beta",
  }))

// 單次呼叫上限，避免 Gemini 卡住時 webhook 請求一直掛著
const TIMEOUT_MS = 25_000

type ThinkingLevel = "minimal" | "low" | undefined

/**
 * 降低思考等級：思考會拉長回應時間，且思考 token 依輸出單價計費
 * Gemini 2.5 不接受 thinking_level，gemini-3.8、gemini-4 不接受 minimal（只能設 low）
 */
function thinkingLevel(model: string): ThinkingLevel {
  if (model.startsWith("gemini-2.5")) return undefined
  if (model.startsWith("gemini-3.8") || model.startsWith("gemini-4")) {
    return "low"
  }
  return "minimal"
}

/**
 * 以模型對應的思考等級呼叫；模型不支援該等級（400）時改用 low 重試一次，
 * 避免換成新模型時因不支援 minimal 而完全無法回覆
 */
async function withThinkingLevel<T>(
  model: string,
  call: (level: ThinkingLevel) => Promise<T>
): Promise<T> {
  const level = thinkingLevel(model)
  try {
    return await call(level)
  } catch (error) {
    const { status, message } = (error || {}) as {
      status?: number
      message?: string
    }
    if (
      status === 400 &&
      /thinking level/i.test(message ?? "") &&
      level !== "low"
    ) {
      console.log(`${model} 不支援思考等級 ${level}，改用 low 重試`)
      return call("low")
    }
    throw error
  }
}

/**
 * 以 Gemini Interactions API 產生符合 schema 的 JSON 字串，並回傳實際搜尋的關鍵字
 */
export async function geminiJsonResponse(params: {
  model: string
  instructions: string
  input: Array<{ role: "user" | "assistant"; content: string }>
  schema: { [key: string]: unknown }
  webSearch?: boolean
  safetySettings?: ChannelData["safetySettings"]
}): Promise<{ text?: string; searches: string[] }> {
  const safetySettings = Object.entries(params.safetySettings || {}).map(
    ([type, threshold]) => ({ type, threshold: threshold! })
  )

  const startedAt = Date.now()
  const interaction = await withThinkingLevel(params.model, (level) =>
    getAi().interactions.create(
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
  )
  // 有開搜尋工具不代表有搜，由模型自行決定；以實際的搜尋步驟為準
  const searches = (interaction.steps ?? []).flatMap((step) =>
    step.type === "google_search_call" ? step.arguments.queries ?? [] : []
  )
  console.log(
    `gemini ${params.model} ${Date.now() - startedAt}ms${searches.length ? ` (搜尋：${searches.join("、")})` : ""}`
  )

  return { text: interaction.output_text?.trim(), searches }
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
  const startedAt = Date.now()
  const interaction = await withThinkingLevel(params.model, (level) =>
    getAi().interactions.create(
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
  )
  console.log(
    `gemini ${params.model} ${Date.now() - startedAt}ms (${params.kind}${params.webSearch ? "，搜尋" : ""})`
  )

  return interaction.output_text?.trim()
}

/**
 * 以 Google 地圖工具查詢位置附近的真實地點，回傳文字清單
 * 地圖工具不能與 JSON 回覆格式、搜尋工具同時使用，因此在對話前另外查詢
 */
export async function geminiNearbyPlaces(params: {
  model: string
  prompt: string
  latitude: number
  longitude: number
}): Promise<string | undefined> {
  const startedAt = Date.now()
  const interaction = await withThinkingLevel(params.model, (level) =>
    getAi().interactions.create(
      {
        model: params.model,
        input: params.prompt,
        tools: [
          {
            type: "google_maps",
            latitude: params.latitude,
            longitude: params.longitude,
          },
        ],
        generation_config: level ? { thinking_level: level } : undefined,
        store: false,
      },
      { timeout_ms: TIMEOUT_MS, retries: { strategy: "none" } }
    )
  )
  console.log(`gemini ${params.model} ${Date.now() - startedAt}ms (地圖)`)

  return interaction.output_text?.trim()
}

/**
 * 以 Gemini 語音模型產生 mp3（LINE 語音訊息可直接使用）
 * style 為語氣指示（例如「活潑可愛、撒嬌」），以 speech_metadata 帶入，不會被念出來
 */
export async function geminiSpeech(params: {
  model: string
  text: string
  voice: string
  style: string
}): Promise<Buffer> {
  const startedAt = Date.now()
  const interaction = await getAiBeta().interactions.create(
    {
      model: params.model,
      input: [
        {
          type: "text",
          text: params.text,
          annotations: [{ type: "speech_metadata", style: params.style }],
        },
      ],
      response_format: { type: "audio", mime_type: "audio/mp3" },
      generation_config: {
        speech_config: [{ voice: params.voice, language: "cmn-TW" }],
      },
      store: false,
    },
    { timeout_ms: TIMEOUT_MS, retries: { strategy: "none" } }
  )
  console.log(`gemini ${params.model} ${Date.now() - startedAt}ms (語音)`)

  const audio = (interaction.steps ?? [])
    .flatMap((step) => ("content" in step ? step.content ?? [] : []))
    .find((content) => content.type === "audio")
  if (!audio || !("data" in audio) || !audio.data) {
    throw new Error(`${params.model} 沒有回傳語音`)
  }
  return Buffer.from(audio.data, "base64")
}
