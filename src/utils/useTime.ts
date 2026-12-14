import dayjs from "dayjs"
import utc from "dayjs/plugin/utc.js"
import timezone from "dayjs/plugin/timezone.js"

dayjs.extend(utc)
dayjs.extend(timezone)

/**
 * 回傳毫秒
 */
export function time(): number {
  return dayjs().valueOf()
}
/**
 * 回傳 TIME_ZONE 時區的 YYYY-MM-DD HH:mm
 */
export function date(): string {
  return dayjs().tz(process.env.TIME_ZONE!).format("YYYY-MM-DD HH:mm")
}
/**
 * 將 TIME_ZONE 時區的 YYYY-MM-DD HH:mm 轉成毫秒，格式不符回傳 undefined
 */
export function parseLocalTime(value: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value)) return undefined
  const parsed = dayjs.tz(value, process.env.TIME_ZONE!)
  return parsed.isValid() ? parsed.valueOf() : undefined
}
/**
 * 每個鐘點（1～12 點）距離現在最近的未來時間對照表，供 AI 查表決定排程時間
 * AI 自行推算「晚上 11 點說 12 點」常算成隔天中午，因此由程式先算好
 */
export function nearestHourTable(): string {
  const now = dayjs().tz(process.env.TIME_ZONE!)
  return Array.from({ length: 12 }, (_, i) => {
    const hour = i + 1
    // 上午與下午各一個時間點（12 點為 00:00 與 12:00），取今天或明天最近的未來時間
    const nearest = [hour % 12, (hour % 12) + 12]
      .flatMap((h) => [0, 1].map((d) => now.add(d, "day").hour(h).minute(0)))
      .filter((t) => t.isAfter(now))
      .sort((a, b) => a.valueOf() - b.valueOf())[0]!
    return `${hour}點→${nearest.format("YYYY-MM-DD HH:mm")}`
  }).join("、")
}
/**
 * 將毫秒轉成 TIME_ZONE 時區的時間字串，預設 YYYY-MM-DD HH:mm
 */
export function formatLocalTime(
  ms: number,
  format: string = "YYYY-MM-DD HH:mm"
): string {
  return dayjs(ms).tz(process.env.TIME_ZONE!).format(format)
}
