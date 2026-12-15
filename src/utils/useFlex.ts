import { Card } from "@/types.js"

// LINE Flex 限制：輪播最多 12 張、altText 最多 400 字、圖片 10MB 以內
const MAX_CARDS = 12
const MAX_ALT_TEXT = 400
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const IMAGE_CHECK_TIMEOUT_MS = 2000

/**
 * 轉成編碼後的 https 網址，不合法或超過長度上限回傳 undefined
 * AI 給的網址常含未編碼的中文（例如 ?q=牛肉麵），LINE 會以 Invalid action URI 拒絕整則訊息
 */
const toHttpsUrl = (url: string, maxLength: number) => {
  try {
    const { protocol, href } = new URL(url)
    return protocol === "https:" && href.length <= maxLength ? href : undefined
  } catch {
    return undefined
  }
}

/**
 * 確認圖片網址實際可用：AI 常編造不存在的圖片網址，
 * 不合規格的圖片會讓整則 Flex 訊息被 LINE 拒絕，驗證失敗就不放圖片
 */
async function isUsableImage(url: string | undefined): Promise<boolean> {
  if (!url) return false
  try {
    const res = await fetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(IMAGE_CHECK_TIMEOUT_MS),
    })
    const type = res.headers.get("content-type") || ""
    const size = Number(res.headers.get("content-length") || 0)
    return (
      res.ok &&
      (type.startsWith("image/jpeg") || type.startsWith("image/png")) &&
      size <= MAX_IMAGE_BYTES
    )
  } catch {
    return false
  }
}

/**
 * 將卡片資料組成 Flex 輪播訊息，沒有有效卡片時回傳 undefined
 */
export async function buildCardsMessage(
  cards: Card[],
  altText: string
): Promise<object | undefined> {
  const validCards = cards.filter((card) => card.title).slice(0, MAX_CARDS)
  if (validCards.length === 0) return undefined

  // LINE 限制：圖片網址 2000 字、按鈕網址 1000 字
  const imageUrls = validCards.map((card) => toHttpsUrl(card.imageUrl, 2000))
  // 「查看」按鈕連到 Google 搜尋卡片標題：AI 填的網址常配錯卡片，搜尋結果的轉址連結也會過期
  // 地點卡片改連 Google 地圖，以店名加地址搜尋，避免連鎖店找到別的分店
  const linkUrls = validCards.map((card) =>
    toHttpsUrl(
      card.address
        ? `https://www.google.com/maps/search/?${new URLSearchParams({ api: "1", query: `${card.title} ${card.address}` })}`
        : `https://www.google.com/search?${new URLSearchParams({ q: card.title })}`,
      1000
    )
  )
  // 同時驗證所有圖片，避免逐一等待
  const imageOk = await Promise.all(imageUrls.map(isUsableImage))

  const bubbles = validCards.map((card, i) => ({
    type: "bubble",
    size: "kilo",
    ...(imageOk[i] && {
      hero: {
        type: "image",
        url: imageUrls[i],
        size: "full",
        aspectRatio: "20:13",
        aspectMode: "cover",
      },
    }),
    body: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: [
        { type: "text", text: card.title, weight: "bold", wrap: true },
        // Flex 的 text 不可為空字串
        ...(card.description
          ? [
              {
                type: "text",
                text: card.description,
                size: "sm",
                color: "#666666",
                wrap: true,
              },
            ]
          : []),
      ],
    },
    ...(linkUrls[i] && {
      footer: {
        type: "box",
        layout: "vertical",
        contents: [
          {
            type: "button",
            style: "link",
            height: "sm",
            action: { type: "uri", label: "查看", uri: linkUrls[i] },
          },
        ],
      },
    }),
  }))

  return {
    type: "flex",
    altText: (altText || validCards.map((card) => card.title).join("、")).slice(
      0,
      MAX_ALT_TEXT
    ),
    contents: { type: "carousel", contents: bubbles },
  }
}
