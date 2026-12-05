import type { Request, Response, NextFunction } from 'express'

/**
 * Tiny in-memory per-IP limiter (one server instance). Protects the
 * OpenRouteService quota from scripted abuse; normal users plan a handful
 * of routes per session.
 */
export function rateLimit({ windowMs, max }: { windowMs: number; max: number }) {
  const hits = new Map<string, { count: number; resetAt: number }>()
  setInterval(() => {
    const now = Date.now()
    for (const [ip, h] of hits) if (h.resetAt <= now) hits.delete(ip)
  }, windowMs).unref()

  return (req: Request, res: Response, next: NextFunction) => {
    // Railway's edge overwrites X-Forwarded-For, so its first entry is the real
    // client IP (req.ip with 'trust proxy' picks an internal hop instead).
    const fwd = req.headers['x-forwarded-for']
    const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim()
    const ip = first || req.socket.remoteAddress || 'unknown'
    const now = Date.now()
    let h = hits.get(ip)
    if (!h || h.resetAt <= now) {
      h = { count: 0, resetAt: now + windowMs }
      hits.set(ip, h)
    }
    h.count++
    if (h.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((h.resetAt - now) / 1000)))
      res.status(429).json({ error: 'För många förfrågningar – vänta en stund och försök igen.' })
      return
    }
    next()
  }
}
