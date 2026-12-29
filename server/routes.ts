/** An error whose message is written for the visitor. Anything else is logged and hidden. */
export class UserError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

/** Bad user input. */
export class InputError extends UserError {
  constructor(message: string) {
    super(message, 422)
  }
}

/** The routing service is down, slow or out of quota, so retrying right away is pointless. */
export class ServiceError extends UserError {
  constructor(message = 'Rutt-tjänsten svarar inte just nu. Försök igen om en stund.', status = 503) {
    super(message, status)
  }
}

export type TravelMode = 'walk' | 'run' | 'bike' | 'drive'
export type BikeType = 'regular' | 'electric' | 'road'

export type CreateRouteInput = {
  start?: { lat?: number; lng?: number }
  /** If set, build A→B taking ~durationMinutes (with scenic detours if needed). */
  end?: { lat?: number; lng?: number }
  durationMinutes?: number
  mode?: TravelMode
  bikeType?: BikeType
  seed?: string
}

const SPEED_MS: Record<TravelMode, number> = {
  walk: 5 / 3.6,
  run: 9 / 3.6,
  bike: 16 / 3.6,
  drive: 35 / 3.6,
}

const BIKE_SPEED_MS: Record<BikeType, number> = {
  regular: 16 / 3.6,
  electric: 22 / 3.6,
  road: 28 / 3.6,
}

const BIKE_PROFILE: Record<BikeType, string> = {
  regular: 'cycling-regular',
  electric: 'cycling-electric',
  road: 'cycling-road',
}

const ORS_PROFILE: Record<Exclude<TravelMode, 'bike'>, string> = {
  walk: 'foot-walking',
  run: 'foot-walking',
  drive: 'driving-car',
}

const MAX_ROUTE_ATTEMPTS = 5
const MAX_DETOUR_ATTEMPTS = 4
const ORS_TIMEOUT_MS = 10_000

type Travel = {
  profile: string
  speedMs: number
  /**
   * Time the route by our own speed instead of ORS's. ORS has no running
   * profile (it would time runs at walking pace), and the bike speeds are
   * the ones shown in the UI.
   */
  ownPace: boolean
}

type LatLng = { lat: number; lng: number }

function assertCoord(label: string, point?: { lat?: number; lng?: number }): LatLng {
  const lat = point?.lat
  const lng = point?.lng
  if (typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) {
    throw new InputError(`Ogiltig ${label === 'start' ? 'startpunkt' : 'målpunkt'}`)
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new InputError(`Ogiltig ${label === 'start' ? 'startpunkt' : 'målpunkt'}`)
  }
  return { lat, lng }
}

function assertInput(body: CreateRouteInput) {
  const start = assertCoord('start', body.start)
  const end =
    body.end &&
    typeof body.end.lat === 'number' &&
    typeof body.end.lng === 'number' &&
    !Number.isNaN(body.end.lat) &&
    !Number.isNaN(body.end.lng)
      ? assertCoord('end', body.end)
      : null

  const durationMinutes = body.durationMinutes
  const mode = body.mode
  const bikeType: BikeType =
    body.bikeType === 'electric' || body.bikeType === 'road' ? body.bikeType : 'regular'

  if (typeof durationMinutes !== 'number' || durationMinutes < 10 || durationMinutes > 180) {
    throw new InputError('Tiden måste vara mellan 10 och 180 minuter')
  }
  if (!mode || !(mode in SPEED_MS)) {
    throw new InputError('Ogiltigt färdsätt')
  }
  if (end && haversineM(start, end) < 40) {
    throw new InputError('Mål måste skilja sig från start')
  }

  return { start, end, durationMinutes, mode, bikeType }
}

function seedToInt(seed?: string): number {
  if (!seed) return Math.floor(Math.random() * 100_000)
  const n = [...seed].reduce((a, c) => a + c.charCodeAt(0), 0)
  return (n % 90_000) + 1
}

function speedFor(mode: TravelMode, bikeType: BikeType): number {
  return mode === 'bike' ? BIKE_SPEED_MS[bikeType] : SPEED_MS[mode]
}

function profileFor(mode: TravelMode, bikeType: BikeType): string {
  return mode === 'bike' ? BIKE_PROFILE[bikeType] : ORS_PROFILE[mode]
}

function haversineM(a: LatLng, b: LatLng): number {
  const R = 6371000
  const φ1 = (a.lat * Math.PI) / 180
  const φ2 = (b.lat * Math.PI) / 180
  const Δφ = ((b.lat - a.lat) * Math.PI) / 180
  const Δλ = ((b.lng - a.lng) * Math.PI) / 180
  const s =
    Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)))
}

function bearingRad(a: LatLng, b: LatLng): number {
  const φ1 = (a.lat * Math.PI) / 180
  const φ2 = (b.lat * Math.PI) / 180
  const Δλ = ((b.lng - a.lng) * Math.PI) / 180
  const y = Math.sin(Δλ) * Math.cos(φ2)
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ)
  return Math.atan2(y, x)
}

function destinationPoint(lat: number, lng: number, distanceM: number, bearing: number) {
  const R = 6371000
  const δ = distanceM / R
  const φ1 = (lat * Math.PI) / 180
  const λ1 = (lng * Math.PI) / 180
  const φ2 = Math.asin(
    Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(bearing),
  )
  const λ2 =
    λ1 +
    Math.atan2(
      Math.sin(bearing) * Math.sin(δ) * Math.cos(φ1),
      Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2),
    )
  return {
    lat: (φ2 * 180) / Math.PI,
    lng: ((((λ2 * 180) / Math.PI + 540) % 360) - 180),
  }
}

/**
 * A→B along a circular arc of the given length. Slightly longer than the
 * straight line gives a gentle bow, much longer gives almost a full circle,
 * so any amount of time can be filled without out-and-back spikes.
 */
function arcCoordinates(
  start: LatLng,
  end: LatLng,
  arcLengthM: number,
  side: 1 | -1,
  viaCount: number,
): { coordinates: [number, number][]; radiusM: number } {
  const chord = haversineM(start, end)
  // Solve sin(θ)/θ = chord/arc for the half angle θ, which falls from 1 to 0 on (0, π)
  const ratio = Math.min(0.999, chord / arcLengthM)
  let lo = 0
  let hi = Math.PI
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2
    if (Math.sin(mid) / mid > ratio) lo = mid
    else hi = mid
  }
  const half = (lo + hi) / 2
  const radiusM = arcLengthM / (2 * half)
  const bearing = bearingRad(start, end)

  const coordinates: [number, number][] = [[start.lng, start.lat]]
  for (let i = 1; i <= viaCount; i++) {
    // Chord from start to a point part-way along the arc
    const swept = (2 * half * i) / (viaCount + 1)
    const p = destinationPoint(
      start.lat,
      start.lng,
      2 * radiusM * Math.sin(swept / 2),
      bearing + side * (half - swept / 2),
    )
    coordinates.push([p.lng, p.lat])
  }
  coordinates.push([end.lng, end.lat])
  return { coordinates, radiusM }
}

function bboxAspect(coords: [number, number][]): number {
  let minLng = Infinity
  let maxLng = -Infinity
  let minLat = Infinity
  let maxLat = -Infinity
  for (const [lng, lat] of coords) {
    minLng = Math.min(minLng, lng)
    maxLng = Math.max(maxLng, lng)
    minLat = Math.min(minLat, lat)
    maxLat = Math.max(maxLat, lat)
  }
  const midLat = ((minLat + maxLat) / 2) * (Math.PI / 180)
  const width = Math.max((maxLng - minLng) * 111320 * Math.cos(midLat), 1)
  const height = Math.max((maxLat - minLat) * 110540, 1)
  return Math.max(width, height) / Math.min(width, height)
}

/** Count sharp reversals (~U-turns) along a simplified sample of the path. */
function countUTurns(coords: [number, number][]): number {
  if (coords.length < 3) return 0
  const step = Math.max(1, Math.floor(coords.length / 120))
  let uturns = 0
  for (let i = step; i < coords.length - step; i += step) {
    const a = { lat: coords[i - step]![1], lng: coords[i - step]![0] }
    const b = { lat: coords[i]![1], lng: coords[i]![0] }
    const c = { lat: coords[i + step]![1], lng: coords[i + step]![0] }
    if (haversineM(a, b) < 25 || haversineM(b, c) < 25) continue
    const b1 = bearingRad(a, b)
    const b2 = bearingRad(b, c)
    let turn = Math.abs(b2 - b1)
    if (turn > Math.PI) turn = 2 * Math.PI - turn
    if (turn > (145 * Math.PI) / 180) uturns++
  }
  return uturns
}

/**
 * Sample evenly by distance along the drawn geometry.
 * Avoids ORS via-indices that often sit at dead-ends (go there → turn around).
 */
function sampleAlongRoute(coords: [number, number][], samples = 7): LatLng[] {
  if (coords.length === 0) return []
  if (coords.length <= samples) {
    return coords.map(([lng, lat]) => ({ lat, lng }))
  }

  const seg: number[] = [0]
  for (let i = 1; i < coords.length; i++) {
    const a = { lat: coords[i - 1]![1], lng: coords[i - 1]![0] }
    const b = { lat: coords[i]![1], lng: coords[i]![0] }
    seg.push(seg[i - 1]! + haversineM(a, b))
  }
  const total = seg[seg.length - 1]!
  if (total < 1) return [{ lat: coords[0]![1], lng: coords[0]![0] }]

  const out: LatLng[] = []
  for (let s = 0; s < samples; s++) {
    const target = (total * s) / (samples - 1)
    let i = 1
    while (i < seg.length && seg[i]! < target) i++
    const i0 = Math.max(0, i - 1)
    const i1 = Math.min(coords.length - 1, i)
    const t0 = seg[i0]!
    const t1 = seg[i1]!
    const f = t1 > t0 ? (target - t0) / (t1 - t0) : 0
    const [lng0, lat0] = coords[i0]!
    const [lng1, lat1] = coords[i1]!
    out.push({
      lat: lat0 + (lat1 - lat0) * f,
      lng: lng0 + (lng1 - lng0) * f,
    })
  }
  return out
}

function exportMids(waypoints: LatLng[]): LatLng[] {
  const mids = waypoints.slice(1, -1).slice(0, 8)
  if (mids.length > 0) return mids
  if (waypoints.length <= 2) return []
  return waypoints.slice(1, -1)
}

function googleMapsUrl(start: LatLng, end: LatLng, waypoints: LatLng[], mode: TravelMode) {
  const mids = exportMids(waypoints)
  const modeCode = mode === 'drive' ? '0' : mode === 'bike' ? '1' : '2'
  const stops = [
    `${start.lat},${start.lng}`,
    ...mids.map((p) => `${p.lat},${p.lng}`),
    `${end.lat},${end.lng}`,
  ]
  return `https://www.google.com/maps/dir/${stops.join('/')}/data=!4m2!4m1!3e${modeCode}`
}

function appleMapsUrl(start: LatLng, end: LatLng, waypoints: LatLng[], mode: TravelMode) {
  const dirflg = mode === 'drive' ? 'd' : mode === 'bike' ? 'c' : 'w'
  const mids = exportMids(waypoints)
  const saddr = `${start.lat},${start.lng}`
  const daddr = [...mids.map((p) => `${p.lat},${p.lng}`), `${end.lat},${end.lng}`].join('+to:')
  return `https://maps.apple.com/?saddr=${saddr}&daddr=${daddr}&dirflg=${dirflg}`
}

type OrsFeature = {
  geometry?: { coordinates?: [number, number][] }
  properties?: {
    summary?: { distance?: number; duration?: number }
    way_points?: number[]
  }
}

async function orsDirections(
  apiKey: string,
  travel: Travel,
  body: Record<string, unknown>,
): Promise<OrsFeature> {
  const url = `https://api.heigit.org/openrouteservice/v2/directions/${travel.profile}/geojson`
  let status: number
  let text: string
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ORS_TIMEOUT_MS),
    })
    status = res.status
    text = await res.text()
  } catch (err) {
    console.error('ORS unreachable:', err)
    throw new ServiceError()
  }
  if (status !== 200) {
    console.error(`ORS ${status}: ${text.slice(0, 300)}`)
    if (status === 429) {
      throw new ServiceError('Många vill sajtsa just nu. Vänta en minut och försök igen.')
    }
    // ORS answers 404 when a point is not near any road, or no route connects them
    if (status === 404) {
      throw new UserError('Hittar ingen väg där. Prova en punkt närmare en väg.', 422)
    }
    if (status === 401 || status === 403 || status === 410 || status >= 500) {
      throw new ServiceError()
    }
    throw new Error(`Routing failed (${status})`)
  }
  const geojson = JSON.parse(text) as { features?: OrsFeature[] }
  const feature = geojson.features?.[0]
  if (!feature?.geometry?.coordinates?.length) {
    throw new Error('Routing returned no geometry')
  }
  const summary = feature.properties?.summary
  if (travel.ownPace && summary?.distance) {
    summary.duration = summary.distance / travel.speedMs
  }
  return feature
}

async function routeOrsRoundTrip(
  apiKey: string,
  travel: Travel,
  lat: number,
  lng: number,
  lengthM: number,
  seed: number,
  points: number,
): Promise<OrsFeature> {
  return orsDirections(apiKey, travel, {
    coordinates: [[lng, lat]],
    instructions: false,
    options: {
      round_trip: {
        length: lengthM,
        points,
        seed,
      },
    },
  })
}

async function routeDirect(
  apiKey: string,
  travel: Travel,
  start: LatLng,
  end: LatLng,
): Promise<OrsFeature> {
  return orsDirections(apiKey, travel, {
    coordinates: [
      [start.lng, start.lat],
      [end.lng, end.lat],
    ],
    instructions: false,
  })
}

async function routeDetour(
  apiKey: string,
  travel: Travel,
  start: LatLng,
  end: LatLng,
  arcLengthM: number,
  side: 1 | -1,
  viaCount: number,
): Promise<OrsFeature> {
  const { coordinates, radiusM } = arcCoordinates(start, end, arcLengthM, side, viaCount)
  // Limit snap distance so unreachable vias fail instead of 100km spikes
  const snapM = Math.round(Math.min(2000, Math.max(450, radiusM * 0.3)))
  return orsDirections(apiKey, travel, {
    coordinates,
    radiuses: coordinates.map(() => snapM),
    instructions: false,
    continue_straight: true,
  })
}

function durationSecOf(feature: OrsFeature, fallback: number) {
  return feature.properties?.summary?.duration ?? fallback
}

function distanceMOf(feature: OrsFeature, fallback: number) {
  return feature.properties?.summary?.distance ?? fallback
}

/** Higher is better. Rejects absurdly long/short routes. */
function scoreRoute(
  feature: OrsFeature,
  targetSec: number,
  speedMs: number,
  preferRound = true,
): number {
  const coords = feature.geometry?.coordinates
  if (!coords?.length) return -Infinity

  const dur = durationSecOf(feature, 0)
  const dist = distanceMOf(feature, 0)
  if (dur <= 0 || dist <= 0) return -Infinity

  const ratio = dur / targetSec
  // Hard reject wild outliers (the 30h / 170km bug class)
  if (ratio > 2.2 || ratio < 0.4) return -Infinity
  if (dist > speedMs * targetSec * 3.5) return -Infinity

  const durationScore = 1 - Math.min(1, Math.abs(dur - targetSec) / targetSec)
  const uturns = countUTurns(coords)
  const uturnPenalty = Math.min(0.6, uturns * 0.08)
  const aspect = bboxAspect(coords)
  const roundBonus = preferRound ? (aspect <= 2.4 ? 0.15 : aspect <= 3.2 ? 0.05 : -0.15) : 0

  return durationScore + roundBonus - uturnPenalty
}

async function createLoopRoute(
  apiKey: string,
  travel: Travel,
  start: LatLng,
  totalDistanceM: number,
  seed: number,
  durationMinutes: number,
) {
  const targetSec = durationMinutes * 60
  let best: OrsFeature | null = null
  let bestScore = -Infinity
  let lastError: Error | null = null

  // Prefer native ORS round_trip — fewer spike/turnaround artifacts than custom vias
  const pointOptions = [5, 6, 7, 4]
  // ORS round trips tend to come back 10–20% longer than requested
  let lengthM = totalDistanceM * 0.88

  for (let attempt = 0; attempt < MAX_ROUTE_ATTEMPTS; attempt++) {
    const attemptSeed = seed + attempt * 53
    const points = pointOptions[attempt % pointOptions.length]!
    try {
      const feature = await routeOrsRoundTrip(
        apiKey,
        travel,
        start.lat,
        start.lng,
        Math.round(lengthM),
        attemptSeed,
        points,
      )
      const score = scoreRoute(feature, targetSec, travel.speedMs, true)
      if (score > bestScore) {
        best = feature
        bestScore = score
      }
      if (score >= 0.75) break
      // Aim the next attempt by how far off this one was
      const ratio = targetSec / durationSecOf(feature, targetSec)
      lengthM *= Math.min(2, Math.max(0.5, ratio))
    } catch (err) {
      lastError = err instanceof Error ? err : new Error('Routing failed')
      if (err instanceof ServiceError) break
    }
  }

  if (!best?.geometry?.coordinates?.length || bestScore === -Infinity) {
    throw lastError ?? new UserError('Kunde inte skapa en bra runda här. Försök igen eller ändra tiden.', 422)
  }

  return {
    feature: best,
    kind: 'loop' as const,
    note: null as string | null,
    durationFallback: targetSec,
    distanceFallback: totalDistanceM,
  }
}

async function createToRoute(
  apiKey: string,
  travel: Travel,
  start: LatLng,
  end: LatLng,
  targetDistanceM: number,
  seed: number,
  durationMinutes: number,
) {
  const direct = await routeDirect(apiKey, travel, start, end)
  const directSec = durationSecOf(direct, 0)
  const directM = distanceMOf(direct, haversineM(start, end))
  const targetSec = durationMinutes * 60

  if (directSec >= targetSec * 0.92) {
    return {
      feature: direct,
      kind: 'to' as const,
      note:
        directSec > targetSec * 1.15
          ? `Kortaste vägen tar redan ca ${Math.round(directSec / 60)} min`
          : null,
      durationFallback: directSec || targetSec,
      distanceFallback: directM,
    }
  }

  let best = direct
  let bestScore = scoreRoute(direct, targetSec, travel.speedMs, false)
  const crowM = haversineM(start, end)
  // Roads are longer than the arc drawn on the map; the direct route tells by how much
  const roadFactor = Math.min(1.8, Math.max(1.15, directM / crowM))
  const targetM = directSec > 0 ? (directM / directSec) * targetSec : targetDistanceM
  let arcLengthM = targetM / roadFactor
  let side: 1 | -1 = seed % 2 === 0 ? 1 : -1
  const viaCount = 3 + (Math.floor(seed / 2) % 2)

  for (let attempt = 0; attempt < MAX_DETOUR_ATTEMPTS; attempt++) {
    try {
      const feature = await routeDetour(
        apiKey,
        travel,
        start,
        end,
        Math.max(arcLengthM, crowM * 1.02),
        side,
        viaCount,
      )
      const score = scoreRoute(feature, targetSec, travel.speedMs, false)
      if (score > bestScore) {
        best = feature
        bestScore = score
      }
      if (score >= 0.8) break
      // Aim the next attempt by how far off this one was
      const ratio = targetSec / durationSecOf(feature, targetSec)
      arcLengthM *= Math.min(2, Math.max(0.5, ratio))
      // Right length but still a poor route (sharp turns): try the other side
      if (Math.abs(ratio - 1) < 0.15) side = side === 1 ? -1 : 1
    } catch (err) {
      if (err instanceof ServiceError) break
      // No road near a via point (often water): other side, slightly smaller
      side = side === 1 ? -1 : 1
      if (attempt % 2 === 1) arcLengthM *= 0.8
    }
  }

  // If detours were all bad, fall back to direct rather than a spike route
  if (bestScore === -Infinity) {
    return {
      feature: direct,
      kind: 'to' as const,
      note: `Kunde inte fylla tiden jämnt — kortaste vägen ca ${Math.round(directSec / 60)} min`,
      durationFallback: directSec || targetSec,
      distanceFallback: directM,
    }
  }

  return {
    feature: best,
    kind: 'to' as const,
    note:
      durationSecOf(best, targetSec) < targetSec * 0.75
        ? 'Hittade ingen omväg som fyller hela tiden'
        : null,
    durationFallback: targetSec,
    distanceFallback: targetDistanceM,
  }
}

export async function createRoute(body: CreateRouteInput) {
  const { start, end, durationMinutes, mode, bikeType } = assertInput(body)
  const apiKey = process.env.ORS_API_KEY
  if (!apiKey) {
    throw new Error('ORS_API_KEY is not configured')
  }

  const totalDistanceM = Math.round(speedFor(mode, bikeType) * durationMinutes * 60)
  const travel: Travel = {
    profile: profileFor(mode, bikeType),
    speedMs: speedFor(mode, bikeType),
    ownPace: mode === 'run' || mode === 'bike',
  }
  const seed = seedToInt(body.seed)

  const result = end
    ? await createToRoute(
        apiKey,
        travel,
        start,
        end,
        totalDistanceM,
        seed,
        durationMinutes,
      )
    : await createLoopRoute(apiKey, travel, start, totalDistanceM, seed, durationMinutes)

  const coordinates = result.feature.geometry!.coordinates!
  const distanceMeters = distanceMOf(result.feature, result.distanceFallback)
  const durationSec = durationSecOf(result.feature, result.durationFallback)
  // Even spacing along the actual path → smoother Maps export, fewer turnarounds
  const waypoints = sampleAlongRoute(coordinates, 7)
  const dest = end ?? start

  return {
    id: `rt_${Date.now().toString(36)}`,
    kind: result.kind,
    mode,
    bikeType: mode === 'bike' ? bikeType : undefined,
    durationMinutes: Math.round(durationSec / 60),
    distanceMeters: Math.round(distanceMeters),
    note: result.note,
    geometry: { type: 'LineString' as const, coordinates },
    waypoints,
    start,
    end: dest,
    export: {
      googleMapsUrl: googleMapsUrl(start, dest, waypoints, mode),
      appleMapsUrl: appleMapsUrl(start, dest, waypoints, mode),
    },
  }
}
