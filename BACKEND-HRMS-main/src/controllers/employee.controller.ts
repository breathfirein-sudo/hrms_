import { Response } from 'express'
import { prisma, withDbRetry } from '../config/database'
import { cacheGetJson, cacheSetJson, cacheDelByPrefix } from '../config/redis'
import { AuthRequest } from '../middleware/auth.middleware'
import { sendError, sendSuccess } from '../utils/response.utils'
import { hashPassword } from '../utils/password.utils'
import { UserRole, EmployeeStatus, CreditType, EmploymentType, AttendanceType } from '@prisma/client'
import { EMPLOYEE_CREATION_COST } from '../services/tenant.service'

const EMPLOYEE_LIST_CACHE_TTL_MS = 30_000
const employeeListCache = new Map<string, { data: any[]; expiresAt: number }>()

export const invalidateEmployeeListCache = (tenantId?: string) => {
  if (!tenantId) {
    employeeListCache.clear()
    void cacheDelByPrefix('emp:list:')
    return
  }
  for (const key of employeeListCache.keys()) {
    if (key.startsWith(`${tenantId}:`)) {
      employeeListCache.delete(key)
    }
  }
  void cacheDelByPrefix(`emp:list:${tenantId}:`)
}

export const employeeController = {
  async getProfile(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const userId = req.user?.id
    if (!tenantId || !userId) {
      return sendError(res, 'Context not found', 400)
    }

    try {
      const isLite = req.query.lite === 'true'
      const employee = await prisma.employee.findUnique({
        where: { userId },
        include: {
          department: true,
          designation: true,
          manager: { select: { firstName: true, lastName: true } },
          payrollDetails: true,
          addressInfo: true,
          emergencyContact: true,
          ...(isLite ? {} : { onboardingDocs: true, documents: true }),
        }
      })

      if (!employee) {
        return sendError(res, 'Employee profile not found', 404)
      }

      return sendSuccess(res, employee)
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to fetch profile', 500)
    }
  },

  async getNextCode(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    if (!tenantId) {
      return sendError(res, 'Tenant context not found', 400)
    }

    try {
      const employees = await prisma.employee.findMany({
        where: { tenantId },
        select: { employeeCode: true }
      })

      let maxNum = 0
      const prefix = 'VRPITS'

      for (const emp of employees) {
        const code = emp.employeeCode?.trim().toUpperCase() || ''
        if (code.startsWith(prefix)) {
          const numPart = code.substring(prefix.length)
          const parsed = parseInt(numPart, 10)
          if (!isNaN(parsed) && parsed > maxNum) {
            maxNum = parsed
          }
        }
      }

      const nextNum = maxNum > 0 ? maxNum + 1 : 1
      const nextCode = `${prefix}${String(nextNum).padStart(5, '0')}`

      return sendSuccess(res, { nextCode, currentMax: maxNum })
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to generate next employee code', 500)
    }
  },

  async updateProfile(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const userId = req.user?.id
    if (!tenantId || !userId) {
      return sendError(res, 'Context not found', 400)
    }

    try {
      const employee = await prisma.employee.findUnique({
        where: { userId },
        include: { payrollDetails: true, addressInfo: true, emergencyContact: true }
      })

      if (!employee || employee.tenantId !== tenantId) {
        return sendError(res, 'Employee profile not found', 404)
      }

      const {
        phone,
        address,
        emergencyName,
        emergencyRelation,
        emergencyPhone,
        bankName,
        bankAccount,
        accountNumber,
        bankIfsc,
        ifscCode,
        bloodGroup,
        manualBloodGroup
      } = req.body

      const resolvedBankAccount = accountNumber !== undefined ? accountNumber : bankAccount
      const resolvedIfsc = ifscCode !== undefined ? ifscCode : bankIfsc
      const resolvedBankName = bankName
      const resolvedBloodGroup = bloodGroup || manualBloodGroup

      const role = req.user?.role
      const isEmployeeRole = role !== 'HR' && role !== 'ADMIN' && role !== 'SUPERADMIN'

      // Check if banking coordinates are being modified (bankName, account number & IFSC - editable up to 2 times by employee)
      const curBankName = employee.payrollDetails?.bankName || null
      const curAccountNo = employee.payrollDetails?.accountNumber || null
      const curIfsc = employee.payrollDetails?.ifscCode || null

      const nextBankName = resolvedBankName !== undefined ? (resolvedBankName ? String(resolvedBankName).trim() : null) : curBankName
      const nextAccountNo = resolvedBankAccount !== undefined ? (resolvedBankAccount ? String(resolvedBankAccount).trim() : null) : curAccountNo
      const nextIfsc = resolvedIfsc !== undefined ? (resolvedIfsc ? String(resolvedIfsc).trim().toUpperCase() : null) : curIfsc

      const isBankChanging = (
        (resolvedBankName !== undefined && nextBankName !== curBankName) ||
        (resolvedBankAccount !== undefined && nextAccountNo !== curAccountNo) ||
        (resolvedIfsc !== undefined && nextIfsc !== curIfsc)
      )

      const bankEditCount = (employee as any).bankEditCount ?? 0

      if (isEmployeeRole && isBankChanging && bankEditCount >= 2) {
        return sendError(res, 'Bank details edit limit reached. You can only edit your banking coordinates up to 2 times from the employee portal.', 400)
      }

      const updated = await prisma.$transaction(async (tx) => {
        const newBankEditCount = (isEmployeeRole && isBankChanging) ? bankEditCount + 1 : bankEditCount

        // 1. Update Employee details (phone, bloodGroup, bankEditCount)
        await tx.employee.update({
          where: { id: employee.id },
          data: {
            phone: phone !== undefined ? (phone ? String(phone).trim() : null) : employee.phone,
            bloodGroup: resolvedBloodGroup !== undefined ? (resolvedBloodGroup ? String(resolvedBloodGroup).trim() : null) : employee.bloodGroup,
            bankEditCount: newBankEditCount,
          }
        })

        if (phone !== undefined && phone) {
          await tx.user.update({
            where: { id: userId },
            data: { phone: String(phone).trim() }
          }).catch(() => {})
        }

        // 2. Upsert Payroll Details (bankName, accountNumber & ifscCode are editable up to 2 times; uanNumber is strictly HR-only)
        const updatedBankName = resolvedBankName !== undefined
          ? (resolvedBankName ? String(resolvedBankName).trim() : null)
          : (employee.payrollDetails?.bankName || null)
        const updatedAccountNo = resolvedBankAccount !== undefined ? (resolvedBankAccount ? String(resolvedBankAccount).trim() : null) : employee.payrollDetails?.accountNumber
        const updatedIfsc = resolvedIfsc !== undefined ? (resolvedIfsc ? String(resolvedIfsc).trim().toUpperCase() : null) : employee.payrollDetails?.ifscCode

        await tx.employeePayrollDetails.upsert({
          where: { employeeId: employee.id },
          update: {
            bankName: updatedBankName,
            accountNumber: updatedAccountNo,
            ifscCode: updatedIfsc,
          },
          create: {
            employeeId: employee.id,
            bankName: updatedBankName,
            accountNumber: updatedAccountNo,
            ifscCode: updatedIfsc,
            basicSalary: employee.salaryGross ? employee.salaryGross * 0.5 : 0,
            paymentType: 'Bank Transfer',
          }
        })

        // 3. Upsert Address
        if (address !== undefined) {
          await tx.employeeAddress.upsert({
            where: { employeeId: employee.id },
            update: {
              addressLine1: address ? String(address).trim() : null
            },
            create: {
              employeeId: employee.id,
              addressLine1: address ? String(address).trim() : null
            }
          })
        }

        // 4. Upsert Emergency Contact
        if (emergencyName !== undefined || emergencyRelation !== undefined || emergencyPhone !== undefined) {
          await tx.employeeEmergencyContact.upsert({
            where: { employeeId: employee.id },
            update: {
              name: emergencyName ? String(emergencyName).trim() : (employee.emergencyContact?.name || 'Emergency Contact'),
              relationship: emergencyRelation ? String(emergencyRelation).trim() : (employee.emergencyContact?.relationship || 'Contact'),
              mobile: emergencyPhone ? String(emergencyPhone).trim() : (employee.emergencyContact?.mobile || ''),
            },
            create: {
              employeeId: employee.id,
              name: emergencyName ? String(emergencyName).trim() : 'Emergency Contact',
              relationship: emergencyRelation ? String(emergencyRelation).trim() : 'Contact',
              mobile: emergencyPhone ? String(emergencyPhone).trim() : '',
            }
          })
        }

        // Return refreshed employee with relations
        return tx.employee.findUnique({
          where: { id: employee.id },
          include: {
            department: true,
            designation: true,
            manager: { select: { firstName: true, lastName: true } },
            payrollDetails: true,
            addressInfo: true,
            emergencyContact: true,
            onboardingDocs: true,
            documents: true,
          }
        })
      })

      return sendSuccess(res, updated, 'Employee profile and banking coordinates updated successfully')
    } catch (error: any) {
      console.error('[updateProfile error]', error)
      return sendError(res, error.message || 'Failed to update employee profile', 500)
    }
  },

  async uploadSignature(req: AuthRequest, res: Response) {
    const userId = req.user?.id
    const { signature } = req.body

    if (!userId) {
      return sendError(res, 'User context not found', 400)
    }
    
    if (!signature) {
      return sendError(res, 'Signature data is required', 400)
    }

    try {
      const existingEmployee = await prisma.employee.findUnique({
        where: { userId },
        select: { id: true, email: true, employeeCode: true, signature: true, signatureUploadCount: true }
      })

      if (!existingEmployee) {
        return sendError(res, 'Employee not found', 404)
      }

      const isUnlimitedUser =
        existingEmployee.employeeCode?.toUpperCase() === 'VRPITS00232' ||
        existingEmployee.email?.toLowerCase() === 'shiva.kanapuram@vrpitechsolutions.com'

      let currentCount = existingEmployee.signatureUploadCount ?? 0
      if (currentCount === 0 && existingEmployee.signature) {
        currentCount = 1
      }

      if (!isUnlimitedUser && currentCount >= 2) {
        return sendError(res, 'Signature upload limit reached. You can only upload your signature up to 2 times.', 400)
      }

      const updatedEmployee = await prisma.employee.update({
        where: { userId },
        data: { 
          signature,
          signatureUploadCount: currentCount + 1
        }
      })

      return sendSuccess(res, { 
        signature: updatedEmployee.signature,
        signatureUploadCount: updatedEmployee.signatureUploadCount
      })
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to update signature', 500)
    }
  },

  async uploadPhoto(req: AuthRequest, res: Response) {
    const userId = req.user?.id
    const { photo } = req.body

    if (!userId) {
      return sendError(res, 'User context not found', 400)
    }
    
    if (!photo) {
      return sendError(res, 'Photo data is required', 400)
    }

    try {
      const existingEmployee = await prisma.employee.findUnique({
        where: { userId },
        select: { id: true, email: true, employeeCode: true, photo: true, photoUploadCount: true }
      })

      if (!existingEmployee) {
        return sendError(res, 'Employee not found', 404)
      }

      const isUnlimitedUser =
        existingEmployee.employeeCode?.toUpperCase() === 'VRPITS00232' ||
        existingEmployee.email?.toLowerCase() === 'shiva.kanapuram@vrpitechsolutions.com'

      let currentCount = existingEmployee.photoUploadCount ?? 0
      if (currentCount === 0 && existingEmployee.photo) {
        currentCount = 1
      }

      if (!isUnlimitedUser && currentCount >= 2) {
        return sendError(res, 'Photo upload limit reached. You can only upload your photo up to 2 times.', 400)
      }

      const updatedEmployee = await prisma.employee.update({
        where: { userId },
        data: { 
          photo,
          photoUploadCount: currentCount + 1
        }
      })

      return sendSuccess(res, { 
        photo: updatedEmployee.photo,
        photoUploadCount: updatedEmployee.photoUploadCount
      })
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to update photo', 500)
    }
  },

  async uploadDocumentSelf(req: AuthRequest, res: Response) {
    const userId = req.user?.id
    const { documentType } = req.body
    const file = req.file

    if (!userId) {
      return sendError(res, 'User context not found', 400)
    }
    if (!documentType || !file) {
      return sendError(res, 'Document type and file are required', 400)
    }

    try {
      const employee = await prisma.employee.findUnique({
        where: { userId }
      })
      if (!employee) {
        return sendError(res, 'Employee profile not found', 404)
      }

      const fileUrl = `/uploads/employees/${file.filename}`

      // Also copy to HR document folder and create prisma.document record
      const fs = require('fs')
      const path = require('path')
      const dirName = `${employee.firstName.replace(/\\s+/g, '')}${employee.lastName.replace(/\\s+/g, '')}_${employee.employeeCode}`
      const hrEmployeeDir = path.join(process.cwd(), 'uploads', 'documents', dirName)
      
      if (!fs.existsSync(hrEmployeeDir)) {
        fs.mkdirSync(hrEmployeeDir, { recursive: true })
      }
      
      const hrFilePath = path.join(hrEmployeeDir, file.filename)
      fs.copyFileSync(file.path, hrFilePath)
      const hrFileUrl = `/uploads/documents/${dirName}/${file.filename}`

      await prisma.document.create({
        data: {
          tenantId: employee.tenantId,
          employeeId: employee.id,
          name: file.originalname,
          type: documentType,
          fileUrl: hrFileUrl,
          fileSize: file.size,
          verified: false,
        }
      })

      // Update or create document entry
      await prisma.employeeDocument.deleteMany({
        where: { employeeId: employee.id, documentType }
      })

      const doc = await prisma.employeeDocument.create({
        data: {
          employeeId: employee.id,
          documentType,
          fileName: file.originalname,
          fileUrl,
        }
      })

      // If it's profilePhoto, also update employee.photo
      if (documentType === 'profilePhoto') {
        await prisma.employee.update({
          where: { id: employee.id },
          data: { photo: fileUrl }
        })
      }

      return sendSuccess(res, doc, 'Document uploaded successfully')
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to upload document', 500)
    }
  },

  async list(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    if (!tenantId) {
      return sendError(res, 'Tenant context not found', 400)
    }

    try {
      const cacheKey = `${tenantId}:${JSON.stringify(req.query || {})}`
      if (req.query.includeMedia !== 'true') {
        const cached = employeeListCache.get(cacheKey)
        if (cached && cached.expiresAt > Date.now()) {
          return sendSuccess(res, cached.data)
        }
        const redisCached = await cacheGetJson<any[]>(`emp:list:${cacheKey}`)
        if (redisCached) {
          employeeListCache.set(cacheKey, { data: redisCached, expiresAt: Date.now() + EMPLOYEE_LIST_CACHE_TTL_MS })
          return sendSuccess(res, redisCached)
        }
      }

      const whereClause: any = { tenantId }

      // Support optional query filters and pagination if specified
      const { search, status, departmentId, limit, take, skip, page } = req.query as Record<string, string | undefined>

      if (status && status !== 'ALL') {
        whereClause.status = status
      }

      if (departmentId && departmentId !== 'ALL') {
        whereClause.departmentId = departmentId
      }

      if (search && search.trim()) {
        const query = search.trim()
        whereClause.OR = [
          { employeeCode: { contains: query, mode: 'insensitive' } },
          { firstName: { contains: query, mode: 'insensitive' } },
          { lastName: { contains: query, mode: 'insensitive' } },
          { email: { contains: query, mode: 'insensitive' } },
          { personalEmail: { contains: query, mode: 'insensitive' } },
          { phone: { contains: query, mode: 'insensitive' } },
        ]
      }

      const takeNum = limit ? parseInt(limit, 10) : (take ? parseInt(take, 10) : undefined)
      const skipNum = skip ? parseInt(skip, 10) : (page && takeNum ? (parseInt(page, 10) - 1) * takeNum : undefined)

      const isCompact = req.query.compact === 'true'
      const employees = await withDbRetry(() =>
        prisma.employee.findMany({
          where: whereClause,
          select: isCompact
            ? {
                id: true,
                employeeCode: true,
                firstName: true,
                lastName: true,
                phone: true,
                bloodGroup: true,
                status: true,
                shift: true,
                department: { select: { id: true, name: true } },
                designation: { select: { id: true, title: true } },
              }
            : {
                id: true,
                employeeCode: true,
                firstName: true,
                lastName: true,
                email: true,
                personalEmail: true,
                phone: true,
                gender: true,
                bloodGroup: true,
                ...(req.query.includeMedia === 'true' ? { photo: true, signature: true } : {}),
                // Exclude large base64 strings (photo & signature exceed 85MB combined) from bulk roster
                // to prevent Node.js Out-Of-Memory, timeouts, and 502 Bad Gateway crashes.
                // Single employee details/cards fetch on-demand via GET /employees/:id or /employees/me.
                joiningDate: true,
                salaryGross: true,
                status: true,
                shift: true,
                createdAt: true,
                department: {
                  select: { id: true, name: true }
                },
                designation: {
                  select: { id: true, title: true }
                },
                manager: {
                  select: { id: true, firstName: true, lastName: true },
                },
                hrUser: {
                  select: { id: true, firstName: true, lastName: true, email: true },
                },
              },
          orderBy: { createdAt: 'desc' },
          ...(takeNum ? { take: takeNum } : {}),
          ...(skipNum ? { skip: skipNum } : {}),
        })
      )

      if (req.query.includeMedia !== 'true') {
        if (employeeListCache.size > 100) employeeListCache.clear()
        const cacheKey = `${tenantId}:${JSON.stringify(req.query || {})}`
        employeeListCache.set(cacheKey, { data: employees, expiresAt: Date.now() + EMPLOYEE_LIST_CACHE_TTL_MS })
        void cacheSetJson(`emp:list:${cacheKey}`, employees, Math.ceil(EMPLOYEE_LIST_CACHE_TTL_MS / 1000))
      }

      return sendSuccess(res, employees)
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to list employee directory', 500)
    }
  },

  async create(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    if (!tenantId) {
      return sendError(res, 'Tenant context not found', 400)
    }

    const employeeCode = req.body.employeeCode?.trim()
    const firstName = req.body.firstName?.trim()
    const lastName = req.body.lastName?.trim()
    const email = req.body.email?.trim().toLowerCase()
    const personalEmail = req.body.personalEmail ? req.body.personalEmail.trim().toLowerCase() : null
    const phone = req.body.phone ? req.body.phone.trim() : null
    const {
      gender,
      departmentName,
      designationTitle,
      salaryGross,
      hrUserId,
    } = req.body

    if (!employeeCode || !firstName || !lastName || !email) {
      return sendError(res, 'Required fields employeeCode, firstName, lastName, email are missing.', 400)
    }

    const employeeCost = EMPLOYEE_CREATION_COST // Cost defined in tenant.service.ts

    try {
      // 1. Verify employee code/email doesn't already exist
      const [existingEmpCode, existingUser] = await Promise.all([
        prisma.employee.findUnique({
          where: { tenantId_employeeCode: { tenantId, employeeCode } },
        }),
        prisma.user.findUnique({
          where: { email },
          include: { employeeProfile: true, tenant: true },
        }),
      ])

      if (existingEmpCode) {
        return sendError(res, `Employee Code "${employeeCode}" is already in use.`, 400)
      }
      if (existingUser) {
        if (existingUser.employeeProfile) {
          return sendError(res, `An employee account with work email "${email}" already exists.`, 400)
        }
        if (existingUser.role === UserRole.SUPER_ADMIN) {
          return sendError(res, `Super Admin account with email "${email}" cannot be onboarded as an employee.`, 400)
        }
        if (existingUser.role === UserRole.ADMIN && existingUser.tenant && existingUser.tenant.status === 'ACTIVE' && existingUser.tenantId !== tenantId) {
          return sendError(res, `An active administrator account with email "${email}" exists in another organization.`, 400)
        }
      }

      // 2. Validate tenant balance
      const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } })
      if (!tenant) {
        return sendError(res, 'Tenant company not found.', 404)
      }
      if (tenant.credits < employeeCost) {
        return sendError(res, `Insufficient credits. Adding an employee requires 🪙 ${employeeCost} credits / ₹${employeeCost} (current balance: 🪙 ${tenant.credits.toLocaleString()}).`, 400)
      }

      // Fetch HR users to assign automatically based on rule: 1-50 HR 1, 51-100 HR 2
      const hrUsers = await prisma.user.findMany({
        where: { tenantId, role: UserRole.HR },
        orderBy: { createdAt: 'asc' },
      })
      const currentEmployeeCount = await prisma.employee.count({
        where: { tenantId },
      })
      const nextIndex = currentEmployeeCount + 1

      let resolvedHrUserId = hrUserId || null
      if (req.user?.role === 'HR') {
        resolvedHrUserId = req.user.id
      } else if (!resolvedHrUserId && hrUsers.length > 0) {
        if (nextIndex <= 50) {
          resolvedHrUserId = hrUsers[0]?.id || null
        } else {
          resolvedHrUserId = hrUsers[1]?.id || hrUsers[0]?.id || null
        }
      }

      // Generate a secure temporary password
      const crypto = require('crypto')
      const tempPassword = crypto.randomBytes(6).toString('hex').toUpperCase().slice(0, 4)
        + '@' + crypto.randomBytes(4).toString('hex').slice(0, 4)
      const hashedPassword = await hashPassword(tempPassword)

      // 3. Provision User & Employee Profile in transaction with credit deduction
      const result = await prisma.$transaction(async (tx) => {
        // Resolve or create department
        let departmentId = null
        if (departmentName) {
          const dept = await tx.department.upsert({
            where: { tenantId_name: { tenantId, name: departmentName } },
            update: {},
            create: { tenantId, name: departmentName },
          })
          departmentId = dept.id
        }

        // Resolve or create designation
        let designationId = null
        if (designationTitle) {
          const des = await tx.designation.upsert({
            where: { tenantId_title_grade: { tenantId, title: designationTitle, grade: 'Standard' } },
            update: {},
            create: { tenantId, title: designationTitle, grade: 'Standard' },
          })
          designationId = des.id
        }

        // Create or adopt User (login account)
        let user
        if (existingUser) {
          user = await tx.user.update({
            where: { id: existingUser.id },
            data: {
              email,
              password: hashedPassword,
              role: UserRole.EMPLOYEE,
              firstName,
              lastName,
              phone,
              tenantId,
              isActive: true,
            },
          })
          if (existingUser.tenantId && existingUser.tenantId !== tenantId && existingUser.tenant?.status === 'PENDING') {
            const pendingEmpCount = await tx.employee.count({ where: { tenantId: existingUser.tenantId } })
            if (pendingEmpCount === 0) {
              await tx.tenant.delete({ where: { id: existingUser.tenantId } }).catch(() => {})
            }
          }
        } else {
          user = await tx.user.create({
            data: {
              email,
              password: hashedPassword,
              role: UserRole.EMPLOYEE,
              firstName,
              lastName,
              phone,
              tenantId,
            },
          })
        }

        // Create Employee Profile
        const employee = await tx.employee.create({
          data: {
            tenantId,
            userId: user.id,
            employeeCode,
            firstName,
            lastName,
            email,
            personalEmail: personalEmail || null,
            phone,
            gender: gender || 'AGNOSTIC',
            joiningDate: new Date(),
            salaryGross: Number(salaryGross) || 30000,
            status: EmployeeStatus.ACTIVE,
            departmentId,
            designationId,
            hrUserId: resolvedHrUserId,
          },
        })

        // Debit credits
        const nextBalance = tenant.credits - employeeCost
        await tx.tenant.update({
          where: { id: tenantId },
          data: { credits: nextBalance },
        })

        await tx.creditTransaction.create({
          data: {
            tenantId,
            type: CreditType.DEBIT,
            amount: employeeCost,
            description: `Onboarded employee: ${employeeCode} (${email})`,
            balanceAfter: nextBalance,
          },
        })

        return employee
      })

      // Send credentials to personal email after successful creation
      if (personalEmail) {
        try {
          const { notificationService } = await import('../services/notification.service')
          const tenantRecord = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true, subdomain: true } })
          const companyName = tenantRecord?.name || 'Your Company'
          const { onboardingService } = await import('../services/onboarding.service')
          const origin = req.headers.origin || (req.headers.referer ? new URL(req.headers.referer).origin : undefined)
          const loginUrl = onboardingService.buildCompanyPortalUrl(tenantRecord?.subdomain || undefined, origin)

          const emailHtml = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; margin: 0; padding: 0; }
    .wrapper { padding: 40px 20px; }
    .container { max-width: 600px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 20px rgba(0,0,0,0.06); }
    .header { background: linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%); padding: 40px; text-align: center; }
    .header h1 { color: #fff; margin: 0; font-size: 26px; font-weight: 800; }
    .header p { color: rgba(255,255,255,0.85); margin: 8px 0 0; font-size: 15px; }
    .content { padding: 40px; }
    .greeting { font-size: 16px; color: #334155; line-height: 1.6; margin-bottom: 24px; }
    .creds-box { background: #f8fafc; border: 1.5px solid #e2e8f0; border-radius: 12px; padding: 24px; margin: 24px 0; }
    .creds-title { font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; color: #64748b; margin-bottom: 18px; }
    .cred-row { display: flex; justify-content: space-between; align-items: center; padding: 12px 0; border-bottom: 1px solid #f1f5f9; }
    .cred-row:last-child { border-bottom: none; }
    .cred-label { font-size: 13px; color: #64748b; font-weight: 600; }
    .cred-value { font-family: 'Courier New', monospace; font-size: 14px; font-weight: 700; color: #0f172a; background: #fff; padding: 5px 12px; border-radius: 7px; border: 1px solid #e2e8f0; }
    .pass-highlight { background: #fef3c7; border: 2px solid #fcd34d; border-radius: 12px; padding: 20px 24px; margin: 20px 0; }
    .pass-label { font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.06em; color: #92400e; margin-bottom: 8px; }
    .pass-value { font-family: 'Courier New', monospace; font-size: 24px; font-weight: 800; color: #78350f; letter-spacing: 0.12em; }
    .warning { background: #fff1f2; border: 1px solid #fecdd3; border-radius: 10px; padding: 14px 18px; margin: 20px 0; font-size: 13px; color: #9f1239; font-weight: 600; }
    .btn { display: block; background: linear-gradient(135deg, #4f46e5, #7c3aed); color: #fff !important; text-decoration: none; padding: 16px 32px; border-radius: 10px; font-size: 15px; font-weight: 700; text-align: center; margin: 28px 0 0; }
    .footer { background: #f8fafc; padding: 24px 40px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; }
  </style>
</head>
<body>
  <div class="wrapper">
    <div class="container">
      <div class="header">
        <h1>🎉 Welcome to ${companyName}</h1>
        <p>Your employee account has been created</p>
      </div>
      <div class="content">
        <p class="greeting">Hello <strong>${firstName} ${lastName}</strong>,</p>
        <p class="greeting">Your employee account has been successfully set up. Use the credentials below to log in to the HRMS portal.</p>
        <div class="creds-box">
          <div class="creds-title">Your Account Details</div>
          <div class="cred-row">
            <span class="cred-label">Employee ID</span>
            <span class="cred-value">${result.employeeCode}</span>
          </div>
          <div class="cred-row">
            <span class="cred-label">Work Email (Login)</span>
            <span class="cred-value">${email}</span>
          </div>
          <div class="cred-row">
            <span class="cred-label">Company</span>
            <span class="cred-value">${companyName}</span>
          </div>
        </div>
        <div class="pass-highlight">
          <div class="pass-label">🔑 Your Temporary Password</div>
          <div class="pass-value">${tempPassword}</div>
        </div>
        <div class="warning">⚠️ Change this password immediately after your first login.</div>
        <a href="${loginUrl}" class="btn" target="_blank">Login to HRMS Portal →</a>
      </div>
      <div class="footer">
        <p>Use your <strong>Work Email</strong> and the temporary password above to log in.</p>
        <p>&copy; 2026 ${companyName} · HRMS Enterprise</p>
      </div>
    </div>
  </div>
</body>
</html>`

          await notificationService.sendEmail(
            personalEmail,
            `Welcome to ${companyName} — Your Login Credentials`,
            emailHtml
          )
        } catch (emailErr) {
          console.error('[EMPLOYEE CREDENTIALS EMAIL ERROR]', emailErr)
        }
      }

      invalidateEmployeeListCache(tenantId)
      return sendSuccess(res, result, 'Employee profile provisioned successfully', 201)
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to onboard employee', 500)
    }
  },

  async getById(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const { id } = req.params

    if (!tenantId || !id) {
      return sendError(res, 'Context not found', 400)
    }

    try {
      if (req.query.idCard === 'true') {
        const cardEmp = await withDbRetry(() =>
          prisma.employee.findUnique({
            where: { id },
            select: {
              id: true,
              tenantId: true,
              employeeCode: true,
              firstName: true,
              lastName: true,
              phone: true,
              bloodGroup: true,
              photo: true,
              signature: true,
              designation: { select: { title: true } },
            },
          })
        )
        if (!cardEmp || cardEmp.tenantId !== tenantId) {
          return sendError(res, 'Employee not found', 404)
        }
        return sendSuccess(res, cardEmp)
      }

      const employee = await withDbRetry(() =>
        req.query.forEdit === 'true'
          ? prisma.employee.findUnique({
              where: { id },
              select: {
                id: true,
                tenantId: true,
                employeeCode: true,
                firstName: true,
                lastName: true,
                gender: true,
                dateOfBirth: true,
                phone: true,
                personalEmail: true,
                email: true,
                maritalStatus: true,
                employmentType: true,
                status: true,
                branchId: true,
                shift: true,
                managerId: true,
                joiningDate: true,
                salaryGross: true,
                attendanceType: true,
                geoFencing: true,
                twoFactor: true,
                experienceLevel: true,
                department: true,
                designation: true,
                manager: { select: { id: true, firstName: true, lastName: true } },
                payrollDetails: true,
                addressInfo: true,
                emergencyContact: true,
                onboardingDocs: true,
              },
            })
          : prisma.employee.findUnique({
              where: { id },
              include: {
                department: true,
                designation: true,
                manager: { select: { id: true, firstName: true, lastName: true } },
                payrollDetails: true,
                addressInfo: true,
                emergencyContact: true,
                onboardingDocs: true,
              },
            })
      )

      if (!employee || employee.tenantId !== tenantId) {
        return sendError(res, 'Employee not found', 404)
      }

      return sendSuccess(res, employee)
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to fetch employee details', 500)
    }
  },

  async update(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const { id } = req.params

    if (!tenantId || !id) {
      return sendError(res, 'Context not found', 400)
    }

    try {
      const employee = await withDbRetry(() =>
        prisma.employee.findUnique({
          where: { id },
        })
      )

      if (!employee || employee.tenantId !== tenantId) {
        return sendError(res, 'Employee not found', 404)
      }

      const data = req.body

      // Validation for UAN removed

      // Validation
      if (!data.firstName || !data.lastName || !data.workEmail) {
        return sendError(res, 'First name, last name, and work email are required.', 400)
      }

      // Check if email changed and is in use
      if (data.workEmail !== employee.email) {
        const emailInUse = await prisma.user.findFirst({
          where: {
            email: data.workEmail,
            NOT: { id: employee.userId || undefined }
          }
        })
        if (emailInUse) {
          return sendError(res, `Email "${data.workEmail}" is already in use by another account.`, 400)
        }
      }

      // Check if employeeCode changed and is in use
      if (data.employeeCode && data.employeeCode !== employee.employeeCode) {
        const empCodeInUse = await prisma.employee.findUnique({
          where: {
            tenantId_employeeCode: { tenantId, employeeCode: data.employeeCode }
          }
        })
        if (empCodeInUse) {
          return sendError(res, `Employee Code "${data.employeeCode}" is already in use by another employee.`, 400)
        }
      }

      const updated = await prisma.$transaction(async (tx) => {
        // Department upsert
        let departmentId = employee.departmentId
        if (data.departmentName) {
          const dept = await tx.department.upsert({
            where: { tenantId_name: { tenantId, name: data.departmentName } },
            update: {},
            create: { tenantId, name: data.departmentName },
          })
          departmentId = dept.id
        }

        // Designation upsert
        let designationId = employee.designationId
        if (data.designationTitle) {
          const des = await tx.designation.upsert({
            where: { tenantId_title_grade: { tenantId, title: data.designationTitle, grade: 'Standard' } },
            update: {},
            create: { tenantId, title: data.designationTitle, grade: 'Standard' },
          })
          designationId = des.id
        }

        // Determine status and portal active state
        const newStatus = (data.status || data.employmentStatus || employee.status || 'ACTIVE') as any
        const isPortalActive = (newStatus === 'ACTIVE' || newStatus === 'PROBATION')

        let targetUserId = employee.userId
        if (!targetUserId && (data.workEmail || employee.email)) {
          const matchedUser = await tx.user.findUnique({
            where: { email: data.workEmail || employee.email }
          })
          if (matchedUser) targetUserId = matchedUser.id
        }

        // Update User
        if (targetUserId) {
          await tx.user.update({
            where: { id: targetUserId },
            data: {
              email: data.workEmail || employee.email,
              firstName: data.firstName || employee.firstName,
              lastName: data.lastName || employee.lastName,
              phone: data.mobileNumber || employee.phone || null,
              isActive: isPortalActive,
            }
          })
        }

        // Update Employee
        const emp = await tx.employee.update({
          where: { id },
          data: {
            employeeCode: data.employeeCode || employee.employeeCode,
            firstName: data.firstName,
            lastName: data.lastName,
            email: data.workEmail,
            personalEmail: (data.personalEmail && String(data.personalEmail).trim())
              ? String(data.personalEmail).trim().toLowerCase()
              : (employee.personalEmail || null),
            phone: data.mobileNumber || null,
            dateOfBirth: data.dateOfBirth ? new Date(data.dateOfBirth) : null,
            gender: data.gender || null,
            maritalStatus: data.maritalStatus || null,
            departmentId,
            designationId,
            managerId: data.reportingManagerId || null,
            salaryGross: parseFloat(data.basicSalary) || 0,
            joiningDate: data.joiningDate ? new Date(data.joiningDate) : new Date(),
            employmentType: data.employmentType || 'FULL_TIME',
            status: newStatus,
            userId: targetUserId || employee.userId,
            branchId: data.branchId || null,
            shift: data.shift || null,
            attendanceType: data.attendanceType || 'FACIAL',
            geoFencing: data.geoFencingEnabled === 'true',
            twoFactor: data.twoFactorEnabled === 'true',
            experienceLevel: data.experienceLevel || 'fresher',
          }
        })

        // Update EmployeeCredentialsAudit if it exists and code changed
        if (data.employeeCode && data.employeeCode !== employee.employeeCode) {
          await tx.employeeCredentialsAudit.updateMany({
            where: { employeeId: id },
            data: { employeeCode: data.employeeCode }
          })
        }

        // Upsert Payroll Details
        await tx.employeePayrollDetails.upsert({
          where: { employeeId: id },
          update: {
            salaryStructure: data.salaryStructure !== undefined ? (data.salaryStructure || null) : undefined,
            basicSalary: data.basicSalary !== undefined ? (parseFloat(data.basicSalary) || 0) : undefined,
            monthlySalary: data.monthlySalary !== undefined ? (parseFloat(data.monthlySalary) || null) : undefined,
            pfAmount: data.pfAmount !== undefined ? (parseFloat(data.pfAmount) || null) : undefined,
            paymentType: data.paymentType !== undefined ? (data.paymentType || null) : undefined,
            bankName: data.bankName !== undefined ? (data.bankName ? String(data.bankName).trim() : null) : undefined,
            accountNumber: data.accountNumber !== undefined ? (data.accountNumber ? String(data.accountNumber).trim() : null) : undefined,
            ifscCode: data.ifscCode !== undefined ? (data.ifscCode ? String(data.ifscCode).trim().toUpperCase() : null) : undefined,
            panNumber: data.panNumber !== undefined ? (data.panNumber ? String(data.panNumber).trim().toUpperCase() : null) : undefined,
            uanNumber: data.uanNumber !== undefined ? (data.uanNumber ? String(data.uanNumber).trim() : null) : undefined,
            pfEnabled: data.pfEnabled === 'true',
            esiEnabled: data.esiEnabled === 'true',
          },
          create: {
            employeeId: id,
            salaryStructure: data.salaryStructure || null,
            basicSalary: parseFloat(data.basicSalary) || 0,
            monthlySalary: parseFloat(data.monthlySalary) || null,
            pfAmount: parseFloat(data.pfAmount) || null,
            paymentType: data.paymentType || null,
            bankName: data.bankName ? String(data.bankName).trim() : null,
            accountNumber: data.accountNumber ? String(data.accountNumber).trim() : null,
            ifscCode: data.ifscCode ? String(data.ifscCode).trim().toUpperCase() : null,
            panNumber: data.panNumber ? String(data.panNumber).trim().toUpperCase() : null,
            uanNumber: data.uanNumber ? String(data.uanNumber).trim() : null,
            pfEnabled: data.pfEnabled === 'true',
            esiEnabled: data.esiEnabled === 'true',
          }
        })

        // Upsert Address
        await tx.employeeAddress.upsert({
          where: { employeeId: id },
          update: {
            country: data.country || null,
            state: data.state || null,
            city: data.city || null,
            addressLine1: data.addressLine1 || null,
            addressLine2: data.addressLine2 || null,
            postalCode: data.postalCode || null,
          },
          create: {
            employeeId: id,
            country: data.country || null,
            state: data.state || null,
            city: data.city || null,
            addressLine1: data.addressLine1 || null,
            addressLine2: data.addressLine2 || null,
            postalCode: data.postalCode || null,
          }
        })

        // Upsert Emergency Contact
        if (data.emergencyContactName && data.emergencyMobile) {
          await tx.employeeEmergencyContact.upsert({
            where: { employeeId: id },
            update: {
              name: data.emergencyContactName,
              relationship: data.emergencyRelationship || 'N/A',
              mobile: data.emergencyMobile,
            },
            create: {
              employeeId: id,
              name: data.emergencyContactName,
              relationship: data.emergencyRelationship || 'N/A',
              mobile: data.emergencyMobile,
            }
          })
        }

        // Handle File Uploads (Multer req.files)
        const uploadedFiles = (req.files || {}) as { [fieldname: string]: Express.Multer.File[] }
        for (const key of Object.keys(uploadedFiles)) {
          if (uploadedFiles[key] && uploadedFiles[key][0]) {
            const file = uploadedFiles[key][0]
            const fileUrl = `/uploads/employees/${file.filename}`

            // Delete old doc of this type
            await tx.employeeDocument.deleteMany({
              where: { employeeId: id, documentType: key }
            })

            // Create new doc of this type
            await tx.employeeDocument.create({
              data: {
                employeeId: id,
                documentType: key,
                fileName: file.originalname,
                fileUrl,
              }
            })

            // If it's profilePhoto, also update employee.photo
            if (key === 'profilePhoto') {
              await tx.employee.update({
                where: { id },
                data: { photo: fileUrl }
              })
            }
          }
        }

        return emp
      })

      invalidateEmployeeListCache(tenantId)
      return sendSuccess(res, updated, 'Employee updated successfully')
    } catch (error: any) {
      console.error('[updateEmployee error]', error)
      return sendError(res, error.message || 'Failed to update employee', 500)
    }
  },

  async delete(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    if (!tenantId) {
      return sendError(res, 'Tenant context not found', 400)
    }

    const { id } = req.params
    if (!id) return sendError(res, 'Employee ID is required', 400)

    try {
      const employee = await withDbRetry(() =>
        prisma.employee.findUnique({
          where: { id },
        })
      )
      
      if (!employee || employee.tenantId !== tenantId) {
        return sendError(res, 'Employee not found', 404)
      }

      // Delete physical folder from disk if it exists
      try {
        const fs = require('fs')
        const path = require('path')
        const dirName = `${employee.firstName.replace(/\s+/g, '')}${employee.lastName.replace(/\s+/g, '')}_${employee.employeeCode}`
        const employeeDir = path.join(process.cwd(), 'uploads', 'documents', dirName)
        if (fs.existsSync(employeeDir)) {
          fs.rmSync(employeeDir, { recursive: true, force: true })
        }
      } catch (dirErr) {
        console.error('[DELETE EMPLOYEE FOLDER ERROR]', dirErr)
      }

      await prisma.$transaction(
        async (tx) => {
          // Delete heavy relations first if present for faster cascade
          await tx.screenshot.deleteMany({ where: { employeeId: id } }).catch(() => {})
          await tx.attendance.deleteMany({ where: { employeeId: id } }).catch(() => {})

          // Delete the employee
          await tx.employee.delete({
            where: { id },
          })

          // Also delete the linked user account if it exists
          if (employee.userId) {
            await tx.user.deleteMany({
              where: { id: employee.userId },
            })
          }
        },
        { timeout: 60000, maxWait: 15000 }
      )

      invalidateEmployeeListCache(tenantId)
      return sendSuccess(res, null, 'Employee deleted successfully')
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to delete employee', 500)
    }
  },

  async updateShift(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const { id } = req.params
    const { shift } = req.body

    if (!tenantId || !id) {
      return sendError(res, 'Context not found', 400)
    }

    try {
      const employee = await withDbRetry(() =>
        prisma.employee.findUnique({
          where: { id },
        })
      )

      if (!employee || employee.tenantId !== tenantId) {
        return sendError(res, 'Employee not found', 404)
      }

      const updated = await prisma.employee.update({
        where: { id },
        data: { shift: shift || null }
      })

      invalidateEmployeeListCache(tenantId)
      return sendSuccess(res, updated, 'Employee shift updated successfully')
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to update employee shift', 500)
    }
  },

  async updateStatus(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const { id } = req.params
    const { status } = req.body

    if (!tenantId || !id) {
      return sendError(res, 'Context not found', 400)
    }

    if (!status || !['ACTIVE', 'INACTIVE'].includes(status)) {
      return sendError(res, 'Invalid status. Status must be ACTIVE or INACTIVE', 400)
    }

    try {
      const employee = await prisma.employee.findUnique({
        where: { id },
        include: { user: true }
      })

      if (!employee || employee.tenantId !== tenantId) {
        return sendError(res, 'Employee not found', 404)
      }

      const isPortalActive = (status === 'ACTIVE')

      let targetUserId = employee.userId
      if (!targetUserId && employee.email) {
        const u = await prisma.user.findUnique({ where: { email: employee.email } })
        if (u) targetUserId = u.id
      }

      const updated = await prisma.$transaction(async (tx) => {
        if (targetUserId) {
          await tx.user.update({
            where: { id: targetUserId },
            data: { isActive: isPortalActive }
          })
        }

        return tx.employee.update({
          where: { id },
          data: {
            status: status as any,
            userId: targetUserId || employee.userId
          },
          include: {
            user: { select: { id: true, email: true, isActive: true } },
            department: true,
            designation: true,
          }
        })
      })

      invalidateEmployeeListCache(tenantId)
      return sendSuccess(
        res,
        updated,
        `Employee portal is now ${status === 'ACTIVE' ? 'Active (login enabled)' : 'Inactive (login blocked)'}`
      )
    } catch (error: any) {
      console.error('[updateStatus error]', error)
      return sendError(res, error.message || 'Failed to update employee status', 500)
    }
  },
  async updateIdCard(req: AuthRequest, res: Response) {
    const tenantId = req.tenantId ?? req.user?.tenantId
    const { id } = req.params
    const { fullName, designation, employeeCode, phone, bloodGroup, photo, signature } = req.body as {
      fullName?: string
      designation?: string
      employeeCode?: string
      phone?: string
      bloodGroup?: string
      photo?: string | null
      signature?: string | null
    }

    if (!tenantId || !id) {
      return sendError(res, 'Context not found', 400)
    }

    try {
      const existing = await prisma.employee.findUnique({
        where: { id },
        include: { designation: true },
      })

      if (!existing || existing.tenantId !== tenantId) {
        return sendError(res, 'Employee not found', 404)
      }

      const updateData: any = {}

      if (typeof fullName === 'string' && fullName.trim()) {
        const parts = fullName.trim().split(/\s+/)
        updateData.firstName = parts[0]
        updateData.lastName = parts.slice(1).join(' ') || ''
      }
      if (typeof employeeCode === 'string' && employeeCode.trim()) {
        updateData.employeeCode = employeeCode.trim()
      }
      if (typeof phone === 'string') {
        updateData.phone = phone.trim() || null
      }
      if (typeof bloodGroup === 'string') {
        updateData.bloodGroup = bloodGroup.trim() || null
      }
      if (photo !== undefined) {
        updateData.photo = photo && photo.trim() ? photo.trim() : null
      }
      if (signature !== undefined) {
        updateData.signature = signature && signature.trim() ? signature.trim() : null
      }

      if (typeof designation === 'string' && designation.trim()) {
        const title = designation.trim()
        let desig = await prisma.designation.findFirst({
          where: { tenantId, title: { equals: title, mode: 'insensitive' } },
        })
        if (!desig) {
          desig = await prisma.designation.create({
            data: { tenantId, title },
          })
        }
        updateData.designationId = desig.id
      }

      const updated = await prisma.employee.update({
        where: { id },
        data: updateData,
        include: {
          department: { select: { name: true } },
          designation: { select: { title: true } },
        },
      })

      if (existing.userId && (updateData.firstName !== undefined || updateData.phone !== undefined)) {
        await prisma.user.update({
          where: { id: existing.userId },
          data: {
            ...(updateData.firstName !== undefined ? { firstName: updateData.firstName, lastName: updateData.lastName } : {}),
            ...(updateData.phone !== undefined ? { phone: updateData.phone } : {}),
          },
        }).catch(() => {})
      }

      invalidateEmployeeListCache(tenantId)
      return sendSuccess(res, updated, 'Employee ID card and profile updated successfully')
    } catch (error: any) {
      return sendError(res, error.message || 'Failed to update employee ID card', 500)
    }
  },
}

export async function generateNextEmployeeCode(tenantId: string, prefix = 'VRPITS'): Promise<string> {
  const employees = await prisma.employee.findMany({
    where: { tenantId },
    select: { employeeCode: true }
  })

  let maxNum = 0
  for (const emp of employees) {
    const code = emp.employeeCode?.trim().toUpperCase() || ''
    if (code.startsWith(prefix)) {
      const numPart = code.substring(prefix.length)
      const parsed = parseInt(numPart, 10)
      if (!isNaN(parsed) && parsed > maxNum) {
        maxNum = parsed
      }
    }
  }

  const nextNum = maxNum > 0 ? maxNum + 1 : 1
  return `${prefix}${String(nextNum).padStart(5, '0')}`
}
