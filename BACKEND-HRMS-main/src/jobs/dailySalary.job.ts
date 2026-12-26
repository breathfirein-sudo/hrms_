import { prisma } from '../config/database'
import { dailySalaryService } from '../services/dailySalary.service'

let lastAutoCalculatedIstDate = ''

function getIstParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date)

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    year: Number(map.year),
    month: Number(map.month),
    hour: Number(map.hour),
  }
}

export async function runDailySalary7PmJob(force = false) {
  const ist = getIstParts()

  // Trigger automatically at or after 7:00 PM IST (19:00), once per IST date
  if (!force) {
    if (ist.hour < 19) return
    if (lastAutoCalculatedIstDate === ist.dateStr) return
  }

  const tenants = await prisma.tenant.findMany({
    where: { status: 'ACTIVE' },
    select: { id: true, name: true },
  })

  let allSucceeded = true
  for (const tenant of tenants) {
    try {
      const res = await dailySalaryService.calculateForMonth(
        tenant.id,
        ist.month,
        ist.year,
        ist.dateStr
      )
      console.log(
        `[DAILY_SALARY_7PM] Tenant ${tenant.name}: updated ${res.entriesUpdated} entries for ${ist.dateStr}`
      )
    } catch (err: any) {
      allSucceeded = false
      console.error(`[DAILY_SALARY_7PM] Failed for tenant ${tenant.id}:`, err?.message || err)
    }
  }

  // Only mark date complete if all active tenants succeeded
  if (allSucceeded) {
    lastAutoCalculatedIstDate = ist.dateStr
  }
}

/**
 * Catch-up check on server startup: if yesterday (IST) is missing entries
 * (e.g. server restarted around 7 PM IST), backfill up to yesterday without
 * prematurely locking in today's incomplete shift before 7 PM IST.
 */
export async function catchUpMissedDailySalary() {
  const istNow = getIstParts()
  if (istNow.hour >= 19) {
    await runDailySalary7PmJob()
    return
  }

  const yesterdayIst = getIstParts(new Date(Date.now() - 24 * 60 * 60 * 1000))
  const yesterdayDate = new Date(`${yesterdayIst.dateStr}T00:00:00.000Z`)

  const tenants = await prisma.tenant.findMany({
    where: { status: 'ACTIVE' },
    select: { id: true, name: true },
  })

  for (const tenant of tenants) {
    try {
      const existingYesterday = await prisma.dailySalaryEntry.findFirst({
        where: { tenantId: tenant.id, date: yesterdayDate },
        select: { id: true },
      })
      if (!existingYesterday) {
        const res = await dailySalaryService.calculateForMonth(
          tenant.id,
          yesterdayIst.month,
          yesterdayIst.year,
          yesterdayIst.dateStr
        )
        console.log(
          `[DAILY_SALARY_CATCHUP] Tenant ${tenant.name}: backfilled ${res.entriesUpdated} entries up to ${yesterdayIst.dateStr}`
        )
      }
    } catch (err: any) {
      console.error(`[DAILY_SALARY_CATCHUP] Failed for tenant ${tenant.id}:`, err?.message || err)
    }
  }
}

