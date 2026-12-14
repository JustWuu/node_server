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
 * 將毫秒轉成 TIME_ZONE 時區的時間字串，預設 YYYY-MM-DD HH:mm
 */
export function formatLocalTime(
  ms: number,
  format: string = "YYYY-MM-DD HH:mm"
): string {
  return dayjs(ms).tz(process.env.TIME_ZONE!).format(format)
}
