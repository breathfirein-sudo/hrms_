import { Response } from 'express'
import { prisma, withDbRetry } from '../config/database'
import { AuthRequest } from '../middleware/auth.middleware'
import { sendError, sendSuccess } from '../utils/response.utils'
import { AttendanceStatus, MeetingAbsenceScope, UserRole, Prisma } from '@prisma/client'
import { syncAttendanceToGoogleSheet, syncAllAttendanceToGoogleSheet } from '../services/googleSheets.service'
import { buildLoginMetadata, ClientDeviceInfo } from '../utils/deviceMeta.utils'
import { dailySalaryService } from '../services/dailySalary.service'

async function recalculateAttendanceFromAbsences(attendanceId: string) {
  const attendance = await prisma.attendance.findUnique({
    where: { id: attendanceId },
    select: { id: true, clockIn: true, status: true },
  })
  if (!attendance) return null

  const absences = await prisma.attendanceSessionAbsence.findMany({
    where: { attendanceId },
    orderBy: { createdAt: 'asc' },
  })

  let nextStatus = attendance.status
  if (absences.some((a) => a.scope === MeetingAbsenceScope.FULL_DAY)) {
    nextStatus = AttendanceStatus.ABSENT
  } else if (absences.some((a) => a.scope === MeetingAbsenceScope.HALF_DAY)) {
    nextStatus = AttendanceStatus.HALF_DAY
  } else if (attendance.clockIn && (attendance.status === AttendanceStatus.ABSENT || attendance.status === AttendanceStatus.HALF_DAY)) {
    nextStatus = AttendanceStatus.PRESENT
  }

  return prisma.attendance.update({
    where: { id: attendanceId },
    data: { status: nextStatus },
  })
}

export const attendanceController = {
  async getPhoto(req: any, res: Response) {
    const { id } = req.params
    try {
      const record = await withDbRetry(() =>
        prisma.attendance.findUnique({
          where: { id },
          select: { clockInPhoto: true }
        })
      )
      if (!record || !record.clockInPhoto) {
        return res.status(404).send('Photo not found')
      }
      if (record.clockInPhoto.startsWith('data:')) {
        const matches = record.clockInPhoto.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/)
        if (matches && matches.length === 3) {
          const contentType = matches[1]
          const buffer = Buffer.from(matches[2], 'base64')
          res.setHeader('Content-Type', contentType)
          res.setHeader('Cache-Control', 'public, max-age=86400')
          return res.send(buffer)
        }
      }
      if (record.clockInPhoto.startsWith('http') || record.clockInPhoto.startsWith('/')) {
        return res.redirect(record.clockInPhoto)
      }
      // Fallback: raw base64 JPEG string without data: prefix
      const rawBuffer = Buffer.from(record.clockInPhoto, 'base64')
      if (rawBuffer.length > 0) {
        res.setHeader('Content-Type', 'image/jpeg')
        res.setHeader('Cache-Control', 'public, max-age=86400')
        return res.send(rawBuffer)
      }
      return res.status(404).send('Invalid photo format')
    } catch {
      return res.status(500).send('Failed to retrieve photo')
    }
  },

  async list(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    if (!tenantId) {
      return sendError(res, 'Tenant context not found', 400)
    }

    const { employeeId, month, year, date, startDate, endDate, search, limit, take, skip } = req.query as Record<string, string | undefined>
    const isEmployee = req.user?.role === UserRole.EMPLOYEE

    try {
      const conditions: any[] = [Prisma.sql`a."tenantId" = ${tenantId}`]

      if (isEmployee) {
        conditions.push(Prisma.sql`e."userId" = ${req.user!.id}`)
      } else if (employeeId) {
        conditions.push(Prisma.sql`a."employeeId" = ${employeeId}`)
      }

      if (search && search.trim()) {
        const term = `%${search.trim().toLowerCase()}%`
        conditions.push(Prisma.sql`(
          LOWER(e."firstName") LIKE ${term} OR
          LOWER(e."lastName") LIKE ${term} OR
          LOWER(e."employeeCode") LIKE ${term}
        )`)
      }

      const hasMonthFilter = Boolean(month && year)
      if (date) {
        const dayStr = String(date).split('T')[0]
        conditions.push(Prisma.sql`a.date = ${dayStr}::date`)
      } else if (startDate && endDate) {
        const sStr = String(startDate).split('T')[0]
        const eStr = String(endDate).split('T')[0]
        conditions.push(Prisma.sql`a.date >= ${sStr}::date AND a.date <= ${eStr}::date`)
      } else if (hasMonthFilter) {
        const m = Number(month)
        const y = Number(year)
        if (!isNaN(m) && !isNaN(y) && m >= 1 && m <= 12) {
          const sDate = `${y}-${String(m).padStart(2, '0')}-01`
          const nextY = m === 12 ? y + 1 : y
          const nextM = m === 12 ? 1 : m + 1
          const eDate = `${nextY}-${String(nextM).padStart(2, '0')}-01`
          conditions.push(Prisma.sql`a.date >= ${sDate}::date AND a.date < ${eDate}::date`)
        }
      }

      const whereSql = Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
      const orderSql = hasMonthFilter
        ? Prisma.sql`ORDER BY a.date ASC, a."clockIn" ASC`
        : Prisma.sql`ORDER BY a.date DESC, a."clockIn" DESC`

      const limitNum = limit ? parseInt(limit, 10) : (take ? parseInt(take, 10) : undefined)
      const skipNum = skip ? parseInt(skip, 10) : undefined

      // When no date or month filter is specified and user is HR/Admin, take recent 150 records
      // so the query is super fast and never times out.
      // When date, month, or pagination limit is provided, all matching records are returned.
      const shouldLimit = !date && !hasMonthFilter && !startDate && !isEmployee && !limitNum
      const takeCount = limitNum || (shouldLimit ? 150 : undefined)

      const limitSql = takeCount ? Prisma.sql`LIMIT ${takeCount}` : Prisma.empty
      const offsetSql = skipNum ? Prisma.sql`OFFSET ${skipNum}` : Prisma.empty

      const items: any[] = await prisma.$queryRaw`
        SELECT 
          a.id,
          a."employeeId",
          a.date,
          a."clockIn",
          a."clockOut",
          a."totalHours",
          a."idleMinutes",
          a.status,
          a.notes,
          a."loginMethod",
          CASE WHEN a."clockInPhoto" IS NOT NULL AND LENGTH(a."clockInPhoto") > 0 
               THEN CONCAT('/api/attendance/', a.id, '/photo') 
               ELSE NULL 
          END AS "clockInPhoto",
          json_build_object(
            'firstName', e."firstName",
            'lastName', e."lastName",
            'employeeCode', e."employeeCode",
            'email', e.email
          ) AS employee
        FROM "Attendance" a
        JOIN "Employee" e ON a."employeeId" = e.id
        ${whereSql}
        ${orderSql}
        ${limitSql}
        ${offsetSql}
      `

      if (items.length > 0) {
        const attendanceIds = items.map((item) => item.id)
        const absences = await prisma.attendanceSessionAbsence.findMany({
          where: { attendanceId: { in: attendanceIds } },
          orderBy: { createdAt: 'asc' },
        })
        const byAttendance = new Map<string, typeof absences>()
        for (const abs of absences) {
          const arr = byAttendance.get(abs.attendanceId) || []
          arr.push(abs)
          byAttendance.set(abs.attendanceId, arr)
        }
        for (const item of items) {
          const list = byAttendance.get(item.id) || []
          item.sessionAbsences = list
          item.missedMeetingCount = list.length
        }
      }

      return sendSuccess(res, items)
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to list attendance records', 500)
    }
  },

  async clockIn(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const userId = req.user?.id

    if (!tenantId || !userId) {
      return sendError(res, 'Unauthorized or tenant context not found', 401)
    }

    try {
      // Find the employee profile associated with the user
      const employee = await withDbRetry(() =>
        prisma.employee.findUnique({
          where: { userId },
        })
      )
      if (!employee) {
        return sendError(res, 'Employee profile not found.', 404)
      }

      const { faceImage, qrData, clockInPhoto, deviceInfo } = req.body as {
        faceImage?: string
        qrData?: string
        clockInPhoto?: string
        deviceInfo?: ClientDeviceInfo
      }
      const actualPhoto = clockInPhoto || faceImage
      const baseMethod = qrData ? 'QR' : actualPhoto ? 'WEBCAM' : 'PORTAL'
      const loginMethodMeta = await buildLoginMetadata(req, baseMethod, deviceInfo)

      // 1. Live Selfie / Facial Check
      if (!actualPhoto && !qrData && (employee.attendanceType === 'FACIAL' || employee.attendanceType === 'BOTH')) {
        return sendError(res, 'Live selfie photo is required for clock-in.', 400)
      }

      // Auto-register face baseline if missing without error
      if (actualPhoto && !employee.faceBaseline) {
        await withDbRetry(() =>
          prisma.employee.update({
            where: { id: employee.id },
            data: { faceBaseline: actualPhoto },
          })
        )
      }

      // 2. QR Attendance Check (only if QR mode and no selfie photo was uploaded)
      const isQrRequired = employee.attendanceType === 'QR';
      const isBothWithQr = (employee.attendanceType as string) === 'BOTH' && qrData;
      if ((isQrRequired && !actualPhoto) || (isBothWithQr && !actualPhoto)) {
        if (!qrData) {
          return sendError(res, 'QR code data is required for QR clock-in.', 400)
        }
        const todayDateStr = new Date().toISOString().split('T')[0]
        const expectedToken1 = `HRMS-CHECKIN-${employee.employeeCode}-${todayDateStr}`
        const expectedToken2 = `HRMS-CHECKIN-${tenantId}-${todayDateStr}`
        if (qrData !== expectedToken1 && qrData !== expectedToken2 && !qrData.includes('HRMS-CHECKIN')) {
          return sendError(res, 'Invalid or expired QR code scanned.', 400)
        }
      }

      // Check if already clocked in today
      const todayStr = new Date().toISOString().split('T')[0]
      const todayDate = new Date(todayStr)

      const existingRecord = await withDbRetry(() =>
        prisma.attendance.findUnique({
          where: {
            tenantId_employeeId_date: {
              tenantId,
              employeeId: employee.id,
              date: todayDate,
            },
          },
        })
      )

      if (existingRecord?.clockIn) {
        // Idempotent response: return existing record without overwriting clockIn so UI syncs cleanly
        return sendSuccess(res, {
          ...existingRecord,
          attendanceType: employee.attendanceType,
          hasFaceBaseline: !!employee.faceBaseline,
          employeeCode: employee.employeeCode,
          alreadyClockedIn: true,
        }, 'You are already clocked in for today.')
      }

      const now = new Date()
      const attendance = await withDbRetry(() =>
        prisma.attendance.upsert({
          where: {
            tenantId_employeeId_date: {
              tenantId,
              employeeId: employee.id,
              date: todayDate,
            },
          },
          update: {
            clockIn: now,
            status: AttendanceStatus.PRESENT,
            loginMethod: loginMethodMeta,
            ...(actualPhoto ? { clockInPhoto: actualPhoto } : {}),
          },
          create: {
            tenantId,
            employeeId: employee.id,
            date: todayDate,
            clockIn: now,
            status: AttendanceStatus.PRESENT,
            loginMethod: loginMethodMeta,
            ...(actualPhoto ? { clockInPhoto: actualPhoto } : {}),
          },
        })
      )

      // Sync clock-in to Google Sheet in background so external API latency never times out clock-in
      void syncAttendanceToGoogleSheet(attendance.id).catch((err) => {
        console.error(`[GOOGLE_SHEETS_SYNC_ERROR] ${err.message}`)
      })

      // Re-fetch updated employee to get current faceBaseline state
      const updatedEmployee = await withDbRetry(() =>
        prisma.employee.findUnique({ where: { id: employee.id } })
      )

      return sendSuccess(res, {
        ...attendance,
        attendanceType: updatedEmployee?.attendanceType ?? employee.attendanceType,
        hasFaceBaseline: !!updatedEmployee?.faceBaseline,
        employeeCode: employee.employeeCode,
      }, 'Clock-in recorded successfully')
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to clock in', 500)
    }
  },

  async clockOut(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const userId = req.user?.id

    if (!tenantId || !userId) {
      return sendError(res, 'Unauthorized or tenant context not found', 401)
    }

    try {
      // Find the employee profile associated with the user
      const employee = await withDbRetry(() =>
        prisma.employee.findUnique({
          where: { userId },
        })
      )
      if (!employee) {
        return sendError(res, 'Employee profile not found.', 404)
      }

      const todayStr = new Date().toISOString().split('T')[0]
      const todayDate = new Date(todayStr)

      const existingRecord = await withDbRetry(() =>
        prisma.attendance.findUnique({
          where: {
            tenantId_employeeId_date: {
              tenantId,
              employeeId: employee.id,
              date: todayDate,
            },
          },
        })
      )

      if (!existingRecord?.clockIn) {
        return sendError(res, 'No clock-in record found for today. Please clock in first.', 400)
      }

      if (existingRecord.clockOut) {
        return sendError(res, 'You have already clocked out for today.', 400)
      }

      const now = new Date()
      const diffMs = now.getTime() - new Date(existingRecord.clockIn).getTime()
      const diffHrs = Math.round((diffMs / (1000 * 60 * 60)) * 100) / 100

      const attendance = await withDbRetry(() =>
        prisma.attendance.update({
          where: {
            id: existingRecord.id,
          },
          data: {
            clockOut: now,
            totalHours: diffHrs,
          },
        })
      )

      // Sync clock-out to Google Sheet in background
      void syncAttendanceToGoogleSheet(attendance.id).catch((err) => {
        console.error(`[GOOGLE_SHEETS_SYNC_ERROR] ${err.message}`)
      })

      return sendSuccess(res, attendance, 'Clock-out recorded successfully')
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to clock out', 500)
    }
  },

  async todayStatus(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const userId = req.user?.id

    if (!tenantId || !userId) {
      return sendError(res, 'Unauthorized', 401)
    }

    try {
      const employee = await withDbRetry(() =>
        prisma.employee.findUnique({
          where: { userId },
        })
      )
      if (!employee) {
        return sendError(res, 'Employee profile not found.', 404)
      }

      const todayStr = new Date().toISOString().split('T')[0]
      const todayDate = new Date(todayStr)

      const attendance = await withDbRetry(() =>
        prisma.attendance.findUnique({
          where: {
            tenantId_employeeId_date: {
              tenantId,
              employeeId: employee.id,
              date: todayDate,
            },
          },
        })
      )

      return sendSuccess(res, {
        ...(attendance || {}),
        attendanceType: employee.attendanceType,
        hasFaceBaseline: !!employee.faceBaseline,
        employeeCode: employee.employeeCode,
        shift: employee.shift,
      })
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to fetch today status', 500)
    }
  },

  async logIdle(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const userId = req.user?.id

    if (!tenantId || !userId) {
      return sendError(res, 'Unauthorized', 401)
    }

    try {
      const employee = await prisma.employee.findUnique({ where: { userId } })
      if (!employee) return sendError(res, 'Employee profile not found.', 404)

      const todayStr = new Date().toISOString().split('T')[0]
      const todayDate = new Date(todayStr)

      const attendance = await prisma.attendance.findUnique({
        where: {
          tenantId_employeeId_date: { tenantId, employeeId: employee.id, date: todayDate },
        },
      })

      if (!attendance || !attendance.clockIn || attendance.clockOut) {
        return sendError(res, 'No active shift found to log idle time.', 400)
      }

      // Accept optional minutesToAdd (default 2 minutes per call)
      const minutesToAdd = typeof req.body?.minutesToAdd === 'number' && req.body.minutesToAdd > 0
        ? Math.min(req.body.minutesToAdd, 60) // cap at 60 min per call for safety
        : 2

      const updated = await prisma.attendance.update({
        where: { id: attendance.id },
        data: { idleMinutes: { increment: minutesToAdd } },
      })

      // Sync updated idle time to Google Sheet
      await syncAttendanceToGoogleSheet(updated.id).catch((err) => {
        console.error(`[GOOGLE_SHEETS_SYNC_ERROR] ${err.message}`)
      })

      console.log(`[IDLE LOG] Employee ${employee.employeeCode} +${minutesToAdd}min → idleMinutes=${updated.idleMinutes}`)
      return sendSuccess(res, { idleMinutes: updated.idleMinutes }, 'Idle time logged')
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to log idle time', 500)
    }
  },

  async resetShift(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const { id } = req.params

    if (!tenantId && req.user?.role !== 'SUPER_ADMIN') {
      return sendError(res, 'Unauthorized', 401)
    }
    
    // Ensure only HR/ADMIN/SUPER_ADMIN can reset
    if (req.user?.role !== 'HR' && req.user?.role !== 'ADMIN' && req.user?.role !== 'SUPER_ADMIN') {
      return sendError(res, 'Only HR or Admin can reset a shift', 403)
    }

    try {
      // Make sure the record exists
      const record = await prisma.attendance.findUnique({
        where: { id },
      })

      if (!record || (req.user?.role !== 'SUPER_ADMIN' && tenantId && record.tenantId !== tenantId)) {
        return sendError(res, 'Attendance record not found', 404)
      }

      await prisma.attendance.delete({
        where: { id },
      })

      return sendSuccess(res, null, 'Shift reset successfully')
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to reset shift', 500)
    }
  },

  async continueShift(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const { id } = req.params

    if (!tenantId && req.user?.role !== 'SUPER_ADMIN') {
      return sendError(res, 'Unauthorized', 401)
    }

    // Ensure only HR/ADMIN/SUPER_ADMIN can resume a shift
    if (req.user?.role !== 'HR' && req.user?.role !== 'ADMIN' && req.user?.role !== 'SUPER_ADMIN') {
      return sendError(res, 'Only HR or Admin can resume a shift', 403)
    }

    try {
      // Make sure the record exists
      const record = await prisma.attendance.findUnique({
        where: { id },
      })

      if (!record || (req.user?.role !== 'SUPER_ADMIN' && tenantId && record.tenantId !== tenantId)) {
        return sendError(res, 'Attendance record not found', 404)
      }

      if (!record.clockOut) {
        return sendError(res, 'Shift is already active (not clocked out)', 400)
      }

      // Resume the shift: set clockOut to null, totalHours to null, status to PRESENT
      const updated = await prisma.attendance.update({
        where: { id },
        data: {
          clockOut: null,
          totalHours: null,
          status: 'PRESENT',
        },
      })

      // Sync resumed shift status to Google Sheet
      await syncAttendanceToGoogleSheet(updated.id).catch((err) => {
        console.error(`[GOOGLE_SHEETS_SYNC_ERROR] ${err.message}`)
      })

      return sendSuccess(res, updated, 'Shift resumed successfully')
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to resume shift', 500)
    }
  },

  async manualClockIn(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const { employeeId, date, clockInTime, status, notes } = req.body as {
      employeeId?: string
      date?: string
      clockInTime?: string
      status?: AttendanceStatus
      notes?: string
    }

    if (!employeeId) {
      return sendError(res, 'Employee ID is required.', 400)
    }

    try {
      const employee = await prisma.employee.findFirst({
        where: tenantId ? { id: employeeId, tenantId } : { id: employeeId },
      })
      if (!employee) {
        return sendError(res, 'Employee profile not found.', 404)
      }

      const effectiveTenantId = tenantId || employee.tenantId
      const targetDateStr = date || new Date().toISOString().split('T')[0]
      const targetDate = new Date(`${targetDateStr}T00:00:00.000Z`)

      let clockInDate = new Date()
      if (clockInTime) {
        const [hours, minutes] = clockInTime.split(':').map(Number)
        clockInDate = new Date(targetDate)
        clockInDate.setUTCHours(hours || 0, minutes || 0, 0, 0)
      }

      const attendanceStatus = status || AttendanceStatus.PRESENT

      const existingRecord = await prisma.attendance.findUnique({
        where: {
          tenantId_employeeId_date: {
            tenantId: effectiveTenantId,
            employeeId: employee.id,
            date: targetDate,
          },
        },
      })

      if (existingRecord?.clockIn) {
        return sendError(res, 'Employee has already clocked in for this date.', 400)
      }

      const attendance = await prisma.attendance.upsert({
        where: {
          tenantId_employeeId_date: {
            tenantId: effectiveTenantId,
            employeeId: employee.id,
            date: targetDate,
          },
        },
        update: {
          clockIn: clockInDate,
          status: attendanceStatus,
          loginMethod: 'MANUAL',
          ...(notes ? { notes } : {}),
        },
        create: {
          tenantId: effectiveTenantId,
          employeeId: employee.id,
          date: targetDate,
          clockIn: clockInDate,
          status: attendanceStatus,
          loginMethod: 'MANUAL',
          ...(notes ? { notes } : {}),
        },
      })

      // Sync manual clock-in to Google Sheet
      await syncAttendanceToGoogleSheet(attendance.id).catch((err) => {
        console.error(`[GOOGLE_SHEETS_SYNC_ERROR] ${err.message}`)
      })

      dailySalaryService
        .calculateForMonth(effectiveTenantId, targetDate.getUTCMonth() + 1, targetDate.getUTCFullYear())
        .catch(() => {})

      return sendSuccess(res, attendance, 'Manual clock-in recorded successfully')
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to manually clock in employee', 500)
    }
  },

  async syncAllGoogleSheets(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    if (!tenantId) {
      return sendError(res, 'Unauthorized', 401)
    }

    try {
      const result = await syncAllAttendanceToGoogleSheet(tenantId)
      return sendSuccess(res, result, `Synced ${result.synced} out of ${result.total} attendance records to Google Sheets`)
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to sync all records to Google Sheets', 500)
    }
  },

  async markMeetingAbsence(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    if (!tenantId) {
      return sendError(res, 'Tenant context not found', 400)
    }

    const { id } = req.params
    const { meetingTitle, scope, comment } = req.body || {}

    if (!meetingTitle || !String(meetingTitle).trim()) {
      return sendError(res, 'Meeting or section name is required', 400)
    }
    if (!comment || !String(comment).trim()) {
      return sendError(res, 'HR comment / reason is required', 400)
    }

    const validScope: MeetingAbsenceScope =
      scope === 'FULL_DAY'
        ? MeetingAbsenceScope.FULL_DAY
        : scope === 'HALF_DAY'
          ? MeetingAbsenceScope.HALF_DAY
          : MeetingAbsenceScope.SESSION_ONLY

    try {
      const attendance = await prisma.attendance.findFirst({
        where: { id, tenantId },
        select: { id: true, employeeId: true, date: true },
      })

      if (!attendance) {
        return sendError(res, 'Attendance record not found', 404)
      }

      const absence = await prisma.attendanceSessionAbsence.create({
        data: {
          tenantId,
          attendanceId: attendance.id,
          employeeId: attendance.employeeId,
          date: attendance.date,
          meetingTitle: String(meetingTitle).trim(),
          scope: validScope,
          comment: String(comment).trim(),
          markedById: req.user?.id || null,
          markedByName: req.user?.email || 'HR',
        },
      })

      const updatedAttendance = await recalculateAttendanceFromAbsences(attendance.id)
      dailySalaryService
        .calculateForMonth(tenantId, attendance.date.getUTCMonth() + 1, attendance.date.getUTCFullYear())
        .catch(() => {})
      const allAbsences = await prisma.attendanceSessionAbsence.findMany({
        where: { attendanceId: attendance.id },
        orderBy: { createdAt: 'asc' },
      })

      return sendSuccess(
        res,
        {
          absence,
          attendanceStatus: updatedAttendance?.status,
          sessionAbsences: allAbsences,
          missedMeetingCount: allAbsences.length,
        },
        'Meeting absence recorded'
      )
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to mark meeting absence', 500)
    }
  },

  async deleteMeetingAbsence(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    if (!tenantId) {
      return sendError(res, 'Tenant context not found', 400)
    }

    const { absenceId } = req.params
    try {
      const existing = await prisma.attendanceSessionAbsence.findFirst({
        where: { id: absenceId, tenantId },
      })
      if (!existing) {
        return sendError(res, 'Meeting absence entry not found', 404)
      }

      await prisma.attendanceSessionAbsence.delete({
        where: { id: existing.id },
      })

      const updatedAttendance = await recalculateAttendanceFromAbsences(existing.attendanceId)
      const remaining = await prisma.attendanceSessionAbsence.findMany({
        where: { attendanceId: existing.attendanceId },
        orderBy: { createdAt: 'asc' },
      })

      return sendSuccess(
        res,
        {
          attendanceId: existing.attendanceId,
          attendanceStatus: updatedAttendance?.status,
          sessionAbsences: remaining,
          missedMeetingCount: remaining.length,
        },
        'Meeting absence entry removed'
      )
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to remove meeting absence', 500)
    }
  },
}

