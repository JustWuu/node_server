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
