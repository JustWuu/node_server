import Router, { Application, Request, Response } from "express"
import { runDueSchedules } from "@/controllers/schedule.js"

const scheduleRouter: Application = Router()

/* 由 Cloud Scheduler 定時呼叫，以 X-Scheduler-Secret 驗證，避免外部任意觸發 */
scheduleRouter.post(
  "/run",
  async (req: Request, res: Response): Promise<Response> => {
    const secret = process.env.SCHEDULER_SECRET
    if (!secret || req.get("X-Scheduler-Secret") !== secret) {
      return res.status(401).json({ status: "unauthorized" })
    }

    const result = await runDueSchedules()
    console.log(
      `schedule run：到期 ${result.total} 筆，失敗 ${result.failed} 筆`
    )
    return res.status(200).json({ status: "success", ...result })
  }
)

export default scheduleRouter
