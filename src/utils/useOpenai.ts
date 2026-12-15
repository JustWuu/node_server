import OpenAI, { toFile } from "openai"
import { ChannelData } from "@/types.js"

// 延遲建立，避免 AI_PROVIDER=gemini 且未設定 OPENAI_API_KEY 時啟動失敗
let openai: OpenAI | undefined
const getOpenai = () =>
  (openai ??= new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
    // 與 Gemini 一致：單次 25 秒、SDK 不自動重試，改由 useAi 的 withRetry 統一重試一次
    timeout: 25_000,
    maxRetries: 0,
  }))

/**
 * 以 OpenAI Responses API 產生符合 schema 的 JSON 字串，並回傳實際搜尋的關鍵字
 */
export async function openaiJsonResponse(params: {
  model: string
  instructions: string
  input: Array<{ role: "user" | "assistant"; content: string }>
  name: string
  schema: { [key: string]: unknown }
  webSearch?: boolean
}): Promise<{ text?: string; searches: string[] }> {
  const response = await getOpenai().responses.create({
    model: params.model,
    instructions: params.instructions,
    input: params.input,
    tools: params.webSearch ? [{ type: "web_search" }] : undefined,
    text: {
      format: {
        type: "json_schema",
        name: params.name,
        strict: true,
        schema: params.schema,
      },
    },
  })

  // 有開搜尋工具不代表有搜，由模型自行決定；以實際的搜尋動作為準
  const searches = response.output.flatMap((item) =>
    item.type === "web_search_call" && item.action.type === "search"
      ? item.action.queries ?? [item.action.query]
      : []
  )
  return { text: response.output_text?.trim(), searches }
}

/**
 * 將圖片交給 OpenAI，依 prompt 回傳文字（圖片描述）
 */
export async function openaiImageText(params: {
  model: string
  prompt: string
  data: Buffer
  mimeType: string
  // 看圖時一併上網查證圖片出處（作品、角色等）
  webSearch?: boolean
}): Promise<string | undefined> {
  const response = await getOpenai().responses.create({
    model: params.model,
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: params.prompt },
          {
            type: "input_image",
            image_url: `data:${params.mimeType};base64,${params.data.toString("base64")}`,
            detail: "auto",
          },
        ],
      },
    ],
    tools: params.webSearch ? [{ type: "web_search" }] : undefined,
  })
  return response.output_text?.trim()
}

/**
 * 語音轉逐字稿；Responses API 不支援音訊輸入，改用轉寫 API
 */
export async function openaiTranscribe(
  data: Buffer,
  mimeType: string
): Promise<string> {
  const transcription = await getOpenai().audio.transcriptions.create({
    file: await toFile(data, "audio.m4a", { type: mimeType }),
    model: "gpt-4o-mini-transcribe",
  })
  return transcription.text
}

/**
 * 以 DALL-E 產生圖片，回傳圖片網址
 */
export async function openaiImage(params: {
  model: ChannelData["dallModel"]
  prompt: string
  size: ChannelData["dallSize"]
  quality: ChannelData["dallQuality"]
}): Promise<string | undefined> {
  const response = await getOpenai().images.generate({
    model: params.model,
    prompt: params.prompt,
    size: params.size,
    quality: params.quality,
    n: 1,
  })
  return response.data?.[0]?.url
}

/**
 * 以 OpenAI 語音模型產生 mp3；style 為語氣指示
 */
export async function openaiSpeech(params: {
  model: string
  text: string
  voice: string
  style: string
}): Promise<Buffer> {
  const response = await getOpenai().audio.speech.create({
    model: params.model,
    input: params.text,
    voice: params.voice,
    instructions: params.style,
    response_format: "mp3",
  })
  return Buffer.from(await response.arrayBuffer())
}
