import Redis from 'ioredis'

const rawRedisUrl = process.env.REDIS_URL?.trim()
const hasValidRedisUrl = Boolean(rawRedisUrl && rawRedisUrl.length > 0 && rawRedisUrl !== 'value')

let redisReady = false

export const redis = hasValidRedisUrl
  ? new Redis(rawRedisUrl!, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
      enableOfflineQueue: false,
      ...(rawRedisUrl!.startsWith('rediss://') ? { tls: { rejectUnauthorized: false } } : {}),
      retryStrategy(times) {
        // Back off up to 30s so unreachable Redis never spams logs or CPU
        return Math.min(times * 1000, 30_000)
      },
    })
  : null

if (redis) {
  redis.on('ready', () => {
    redisReady = true
    console.log('[REDIS] Connected and ready')
  })
  redis.on('close', () => {
    redisReady = false
  })
  redis.on('error', (err) => {
    redisReady = false
    console.warn('[REDIS] Unavailable, falling back to in-memory/DB:', err.message)
  })
  redis.connect().catch(() => {
    redisReady = false
  })
}

export async function cacheGetJson<T>(key: string): Promise<T | null> {
  if (!redis || !redisReady) return null
  try {
    const raw = await redis.get(key)
    if (!raw) return null
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export async function cacheSetJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  if (!redis || !redisReady) return
  try {
    await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds)
  } catch {
    // Non-fatal: fallback to in-memory/DB
  }
}

export async function cacheDelByPrefix(prefix: string): Promise<void> {
  if (!redis || !redisReady) return
  try {
    let cursor = '0'
    do {
      const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100)
      cursor = nextCursor
      if (keys.length > 0) {
        await redis.del(...keys)
      }
    } while (cursor !== '0')
  } catch {
    // Non-fatal
  }
}

