import { NextFunction, Request, Response } from "express"

/**
 * 開放 WEB_ORIGIN 列出的網域（逗號分隔）跨網域呼叫，供 Firebase Hosting 上的網頁使用
 * /speech 也需要：網頁以 AudioContext 分析語音做對嘴，跨網域音訊沒有 CORS 標頭時會被靜音
 */
export function webCors(req: Request, res: Response, next: NextFunction) {
  const origin = req.get("Origin")
  const allowed = (process.env.WEB_ORIGIN || "").split(",").map((o) => o.trim())
  if (origin && allowed.includes(origin)) {
    res.set({
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST",
      Vary: "Origin",
    })
  }
  if (req.method === "OPTIONS") {
    res.sendStatus(204)
    return
  }
  next()
}
