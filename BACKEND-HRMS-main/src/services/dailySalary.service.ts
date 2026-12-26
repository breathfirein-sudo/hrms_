import { prisma, withDbRetry } from '../config/database'

const round2 = (n: number) => Math.round(n * 100) / 100

const getIstTodayString = () => {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

const getWeekendSaturdayKey = (date: Date) => {
  // Map Friday (5) -> +1 day (Saturday), Monday (1) -> -2 days (Saturday)
  // so Friday and Monday sharing the same Sat-Sun weekend never double-cut Sat & Sun.
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const dow = d.getUTCDay()
  if (dow === 5) {
    d.setUTCDate(d.getUTCDate() + 1)
  } else if (dow === 1) {
    d.setUTCDate(d.getUTCDate() - 2)
  }
  return d.toISOString().slice(0, 10)
}

export const dailySalaryService = {
  async calculateForMonth(tenantId: string, month: number, year: number, upToDateStr?: string) {
    const daysInMonth = new Date(year, month, 0).getDate()
    const startStr = `${year}-${String(month).padStart(2, '0')}-01`
    const endStr = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`
    const todayIst = upToDateStr || getIstTodayString()

    const [employees, attendances, workSchedule, holidays, sessionAbsences] = await withDbRetry(() =>
      Promise.all([
        prisma.employee.findMany({
          where: { tenantId, status: { notIn: ['INACTIVE', 'TERMINATED'] } },
          orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            salaryGross: true,
            joiningDate: true,
          },
        }),
        prisma.attendance.findMany({
          where: {
            tenantId,
            date: {
              gte: new Date(`${startStr}T00:00:00.000Z`),
              lte: new Date(`${endStr}T00:00:00.000Z`),
            },
          },
          select: {
            employeeId: true,
            date: true,
            status: true,
            loginMethod: true,
            notes: true,
          },
        }),
        prisma.workSchedule.findUnique({
          where: { tenantId },
          select: {
            sunday: true,
            monday: true,
            tuesday: true,
            wednesday: true,
            thursday: true,
            friday: true,
            saturday: true,
          },
        }),
        prisma.calendarHoliday.findMany({
          where: {
            tenantId,
            date: {
              gte: new Date(`${startStr}T00:00:00.000Z`),
              lte: new Date(`${endStr}T00:00:00.000Z`),
            },
          },
          select: { date: true, type: true },
        }),
        prisma.attendanceSessionAbsence.findMany({
          where: {
            tenantId,
            date: {
              gte: new Date(`${startStr}T00:00:00.000Z`),
              lte: new Date(`${endStr}T00:00:00.000Z`),
            },
          },
          orderBy: { createdAt: 'asc' },
          select: {
            employeeId: true,
            date: true,
            meetingTitle: true,
            comment: true,
          },
        }),
      ])
    )

    const workingDaysSet = new Set<number>()
    if (workSchedule) {
      if (workSchedule.sunday) workingDaysSet.add(0)
      if (workSchedule.monday) workingDaysSet.add(1)
      if (workSchedule.tuesday) workingDaysSet.add(2)
      if (workSchedule.wednesday) workingDaysSet.add(3)
      if (workSchedule.thursday) workingDaysSet.add(4)
      if (workSchedule.friday) workingDaysSet.add(5)
      if (workSchedule.saturday) workingDaysSet.add(6)
    } else {
      ;[1, 2, 3, 4, 5].forEach((d) => workingDaysSet.add(d))
    }

    const holidayMap = new Map<string, { isHoliday: boolean; isWorkingDay: boolean }>()
    for (const h of holidays) {
      const typeStr = String(h.type)
      const isWorkingOverride = typeStr === 'WORKING_OVERRIDE' || typeStr === 'SPECIAL_WORKING'
      holidayMap.set(h.date.toISOString().slice(0, 10), {
        isHoliday: !isWorkingOverride,
        isWorkingDay: isWorkingOverride,
      })
    }

    const attMap = new Map<string, { status: string; loginMethod: string | null; notes: string | null }>()
    for (const a of attendances) {
      const key = `${a.employeeId}_${a.date.toISOString().slice(0, 10)}`
      attMap.set(key, { status: a.status, loginMethod: a.loginMethod, notes: a.notes })
    }

    const absenceCommentMap = new Map<string, string>()
    for (const sa of sessionAbsences) {
      const key = `${sa.employeeId}_${sa.date.toISOString().slice(0, 10)}`
      const entryText = `${sa.meetingTitle}: ${sa.comment}`
      const existing = absenceCommentMap.get(key)
      absenceCommentMap.set(key, existing ? `${existing} | ${entryText}` : entryText)
    }

    const rowsToCreate: Array<{
      tenantId: string
      employeeId: string
      date: Date
      month: number
      year: number
      monthlySalary: number
      daysInMonth: number
      dailyRate: number
      attendanceStatus: string
      earnedAmount: number
      penaltyAmount: number
      netDayAmount: number
      remark: string
    }> = []

    for (const emp of employees) {
      const monthlySalary = round2(emp.salaryGross && emp.salaryGross > 0 ? emp.salaryGross / 12 : 0)
      const dailyRate = round2(monthlySalary / daysInMonth)
      const joiningStr = emp.joiningDate ? emp.joiningDate.toISOString().slice(0, 10) : '1970-01-01'
      const penalizedWeekends = new Set<string>()

      for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
        const dateObj = new Date(`${dateStr}T00:00:00.000Z`)
        const dow = dateObj.getUTCDay() // 0=Sun ... 5=Fri, 6=Sat

        if (dateStr > todayIst) {
          continue
        }

        const calOverride = holidayMap.get(dateStr)
        const isWorkingDay = calOverride ? calOverride.isWorkingDay && !calOverride.isHoliday : workingDaysSet.has(dow)
        const attRec = attMap.get(`${emp.id}_${dateStr}`)
        const attStatus = attRec?.status
        const isManual = attRec?.loginMethod === 'MANUAL'

        let finalStatus = 'ABSENT'
        let earnedAmount = 0
        let penaltyAmount = 0
        let remark = ''

        if (dateStr < joiningStr) {
          finalStatus = 'NOT_JOINED'
          earnedAmount = 0
          remark = 'Before joining date'
        } else if (attStatus === 'PRESENT' || attStatus === 'LATE') {
          finalStatus = attStatus
          earnedAmount = dailyRate
          remark = isManual
            ? `Manual Attendance${attRec?.notes ? ` — ${attRec.notes}` : ''}`
            : 'Attended HRMS'
        } else if (attStatus === 'HALF_DAY') {
          finalStatus = 'HALF_DAY'
          earnedAmount = round2(dailyRate * 0.5)
          remark = isManual
            ? `Manual Attendance (Half-day 50% cut)${attRec?.notes ? ` — ${attRec.notes}` : ''}`
            : 'Half-day absent (50% salary cut)'
        } else if (attStatus === 'ON_LEAVE') {
          // Casual & Emergency leaves are NOT paid for daily salary
          finalStatus = 'ON_LEAVE'
          earnedAmount = 0
          remark = 'Leave excluded (HRMS attendance only)'
        } else if (!isWorkingDay) {
          finalStatus = calOverride?.isHoliday ? 'HOLIDAY' : 'WEEKEND'
          earnedAmount = dailyRate
          remark = calOverride?.isHoliday ? 'Holiday' : 'Weekend'
        } else {
          finalStatus = 'ABSENT'
          earnedAmount = 0
          remark = isManual && attRec?.notes ? `Manual Absent — ${attRec.notes}` : 'Not attended HRMS'
        }

        // Friday (5) absent -> cut Fri + Sat + Sun (0 earned on Fri + 2 days penalty = 3 days cut)
        // Monday (1) absent -> cut Sat + Sun + Mon (0 earned on Mon + 2 days penalty = 3 days cut)
        if (
          dateStr >= joiningStr &&
          (dow === 5 || dow === 1) &&
          isWorkingDay &&
          (finalStatus === 'ABSENT' || finalStatus === 'ON_LEAVE')
        ) {
          const wkKey = getWeekendSaturdayKey(dateObj)
          if (!penalizedWeekends.has(wkKey)) {
            penalizedWeekends.add(wkKey)
            penaltyAmount = round2(dailyRate * 2)
            remark =
              dow === 5
                ? 'Friday absent — Fri, Sat & Sun salary cut (3 days)'
                : 'Monday absent — Sat, Sun & Mon salary cut (3 days)'
          }
        }

        const netDayAmount = round2(earnedAmount - penaltyAmount)
        const hrReason = absenceCommentMap.get(`${emp.id}_${dateStr}`)
        if (hrReason) {
          remark = `${remark ? `${remark} — ` : ''}${hrReason}`
        }

        rowsToCreate.push({
          tenantId,
          employeeId: emp.id,
          date: dateObj,
          month,
          year,
          monthlySalary,
          daysInMonth,
          dailyRate,
          attendanceStatus: finalStatus,
          earnedAmount,
          penaltyAmount,
          netDayAmount,
          remark,
        })
      }
    }

    await withDbRetry(async () => {
      await prisma.dailySalaryEntry.deleteMany({
        where: { tenantId, month, year },
      })
      if (rowsToCreate.length > 0) {
        await prisma.dailySalaryEntry.createMany({
          data: rowsToCreate,
          skipDuplicates: true,
        })
      }
    })

    return { employeesCount: employees.length, entriesUpdated: rowsToCreate.length }
  },

  async getMonthMatrix(tenantId: string, month: number, year: number) {
    const daysInMonth = new Date(year, month, 0).getDate()

    let entries = await withDbRetry(() =>
      prisma.dailySalaryEntry.findMany({
        where: { tenantId, month, year },
        orderBy: { date: 'asc' },
      })
    )

    const employees = await withDbRetry(() =>
      prisma.employee.findMany({
        where: { tenantId, status: { notIn: ['INACTIVE', 'TERMINATED'] } },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
        select: {
          id: true,
          firstName: true,
          lastName: true,
          employeeCode: true,
          salaryGross: true,
        },
      })
    )

    // Auto-calculate if no entries exist yet OR if previous completed days (up to yesterday IST) are missing
    if (employees.length > 0) {
      const todayIst = getIstTodayString()
      const yesterdayIst = new Date(Date.now() - 24 * 60 * 60 * 1000).toLocaleDateString('en-CA', {
        timeZone: 'Asia/Kolkata',
      })
      const targetMonthPrefix = `${year}-${String(month).padStart(2, '0')}-`
      const expectedLatestStr =
        yesterdayIst.startsWith(targetMonthPrefix)
          ? yesterdayIst
          : todayIst > `${targetMonthPrefix}${String(daysInMonth).padStart(2, '0')}`
          ? `${targetMonthPrefix}${String(daysInMonth).padStart(2, '0')}`
          : ''

      const latestEntryDateStr =
        entries.length > 0 ? entries[entries.length - 1].date.toISOString().slice(0, 10) : ''

      if (entries.length === 0 || (expectedLatestStr && latestEntryDateStr < expectedLatestStr)) {
        const capDateStr =
          todayIst.startsWith(targetMonthPrefix) && expectedLatestStr
            ? expectedLatestStr
            : undefined
        await this.calculateForMonth(tenantId, month, year, capDateStr)
        entries = await withDbRetry(() =>
          prisma.dailySalaryEntry.findMany({
            where: { tenantId, month, year },
            orderBy: { date: 'asc' },
          })
        )
      }
    }

    const byEmp = new Map<string, typeof entries>()
    for (const entry of entries) {
      const arr = byEmp.get(entry.employeeId) || []
      arr.push(entry)
      byEmp.set(entry.employeeId, arr)
    }

    const rows = employees.map((emp) => {
      const empEntries = byEmp.get(emp.id) || []
      const monthlySalary = round2(emp.salaryGross && emp.salaryGross > 0 ? emp.salaryGross / 12 : 0)
      const dailyRate = round2(monthlySalary / daysInMonth)

      const days: Record<number, { status: string; netDayAmount: number; earnedAmount: number; penaltyAmount: number; remark: string | null }> = {}
      let totalEarned = 0
      let totalPenalty = 0
      let netPayable = 0

      for (const e of empEntries) {
        const d = e.date.getUTCDate()
        days[d] = {
          status: e.attendanceStatus,
          netDayAmount: e.netDayAmount,
          earnedAmount: e.earnedAmount,
          penaltyAmount: e.penaltyAmount,
          remark: e.remark,
        }
        totalEarned += e.earnedAmount
        totalPenalty += e.penaltyAmount
        netPayable += e.netDayAmount
      }

      return {
        employeeId: emp.id,
        employeeCode: emp.employeeCode,
        employeeName: `${emp.firstName} ${emp.lastName}`.trim(),
        monthlySalary,
        dailyRate,
        days,
        totalEarned: round2(totalEarned),
        totalPenalty: round2(totalPenalty),
        netPayable: round2(Math.max(0, netPayable)),
      }
    })

    const lastCalculatedAt =
      entries.length > 0
        ? entries.reduce((latest, e) => (e.calculatedAt > latest ? e.calculatedAt : latest), entries[0].calculatedAt)
        : null

    return {
      month,
      year,
      daysInMonth,
      lastCalculatedAt,
      rows,
    }
  },
}
