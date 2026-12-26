import dotenv from 'dotenv'
dotenv.config()

import http from 'node:http'
import dns from 'node:dns'

// Force IPv4 first to fix ENETUNREACH errors on Render for external services like Gmail SMTP
dns.setDefaultResultOrder('ipv4first')

import { Server as SocketServer } from 'socket.io'

import app from './app'
import { prisma } from './config/database'
import { redis } from './config/redis'
import { authService } from './services/auth.service'
import { setSocketServer } from './config/socket'
import { runAttendanceJob } from './jobs/attendance.job'
import { runDailySalary7PmJob, catchUpMissedDailySalary } from './jobs/dailySalary.job'
import { syncAllAttendanceToGoogleSheet } from './services/googleSheets.service'

// Safety handlers for uncaught exceptions and unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  // eslint-disable-next-line no-console
  console.error('[UNHANDLED_REJECTION]', reason)
})

process.on('uncaughtException', (err) => {
  // eslint-disable-next-line no-console
  console.error('[UNCAUGHT_EXCEPTION]', err)
})

const PORT = Number(process.env.PORT ?? 5000)

const bootstrap = async () => {
  // Resilient connection with retries for cloud postgres wake-up
  let retries = 5
  while (retries > 0) {
    try {
      await prisma.$connect()
      break
    } catch (err) {
      retries--
      // eslint-disable-next-line no-console
      console.warn(`[BOOTSTRAP] Prisma connect failed, retrying in 3s... (${retries} retries left)`)
      if (retries === 0) throw err
      await new Promise((res) => setTimeout(res, 3000))
    }
  }
  if (redis) {
    try {
      await redis.connect()
    } catch {
      // Redis is optional in local dev bootstrap.
    }
  }

  await authService.ensureSuperAdmin()

  // Keep PostgreSQL connection pool warm every 2 minutes to prevent idle Closed disconnects
  setInterval(() => {
    prisma.$queryRaw`SELECT 1`.catch(() => {})
  }, 2 * 60 * 1000).unref()

  // Run heavy background sync jobs only in production so local dev hot-reloads don't load the live DB
  if (process.env.NODE_ENV === 'production') {
    setTimeout(() => {
      runAttendanceJob().catch((err) => console.error('[JOBS] Initial run of attendance job failed:', err))
    }, 20 * 1000)
    setInterval(() => {
      runAttendanceJob().catch((err) => console.error('[JOBS] Periodic run of attendance job failed:', err))
    }, 5 * 60 * 1000)

    // Nightly 7:00 PM IST Daily Salary calculation check (runs every 5 minutes, triggers once at >= 19:00 IST)
    setTimeout(() => {
      catchUpMissedDailySalary().catch((err) => console.error('[DAILY_SALARY_CATCHUP] Startup check failed:', err))
    }, 25 * 1000)
    setInterval(() => {
      runDailySalary7PmJob().catch((err) => console.error('[DAILY_SALARY_7PM] Scheduled check failed:', err))
    }, 5 * 60 * 1000)

    setTimeout(() => {
      syncAllAttendanceToGoogleSheet().catch((err) => console.error('[GOOGLE_SHEETS] Startup sync failed:', err))
    }, 30 * 1000)
    setInterval(() => {
      syncAllAttendanceToGoogleSheet().catch((err) => console.error('[GOOGLE_SHEETS] Periodic daily sync failed:', err))
    }, 15 * 60 * 1000)
  }

  // Keep-alive self ping in production only (local dev should not ping live Render)
  if (process.env.NODE_ENV === 'production') {
    const KEEP_ALIVE_URL = process.env.BACKEND_PUBLIC_URL || 'https://hrms-09-2.onrender.com/api/health'

    const pingKeepAlive = () => {
      try {
        const parsedUrl = new URL(KEEP_ALIVE_URL)
        const isHttps = parsedUrl.protocol === 'https:'
        const client = isHttps ? require('node:https') : require('node:http')
        const req = client.get(KEEP_ALIVE_URL, (res: any) => {
          // eslint-disable-next-line no-console
          console.log(`[KEEP-ALIVE] Pinged ${KEEP_ALIVE_URL} - Status: ${res.statusCode}`)
        })
        req.on('error', (e: any) => {
          // eslint-disable-next-line no-console
          console.warn(`[KEEP-ALIVE] Ping warning for ${KEEP_ALIVE_URL}: ${e.message}`)
        })
        req.setTimeout(10000, () => req.destroy())
      } catch (e: any) {
        // eslint-disable-next-line no-console
        console.warn(`[KEEP-ALIVE] Error scheduling ping for ${KEEP_ALIVE_URL}:`, e.message)
      }
    }
    // Run first keep-alive ping after 2 minutes, then every 10 minutes
    setTimeout(pingKeepAlive, 2 * 60 * 1000)
    setInterval(pingKeepAlive, 10 * 60 * 1000)
  }

  const server = http.createServer(app)

  // ── Socket.IO ──────────────────────────────────────────────────────────────
  const io = new SocketServer(server, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
  })

  setSocketServer(io)

  io.on('connection', (socket) => {
    // Desktop joins a room named after the session ID to receive live updates
    socket.on('join-session', (sessionId: string) => {
      socket.join(`session:${sessionId}`)
    })
  })
  // ──────────────────────────────────────────────────────────────────────────

  server.listen(PORT, '0.0.0.0', () => {
    // eslint-disable-next-line no-console
    console.log(`HRMS backend running on http://0.0.0.0:${PORT}`)
  })
}

bootstrap().catch((error) => {
  // eslint-disable-next-line no-console
  console.error('Failed to start backend', error)
  process.exit(1)
})

