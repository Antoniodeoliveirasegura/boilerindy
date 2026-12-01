import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PAIRED_STOP_METERS, STOP_MATCH_METERS, bearingDegrees, findStopIndex, haversineMeters } from '../src/transitEta.mjs'
import { buildTransitIndex } from '../src/transitPlaces.mjs'

// Issue #549: where a bus is on its route, the stop the website's Home counts
// its stops from. (The position-based arrival estimate that also lived here
// went after #549's shadow week; src/transitArrivals.mjs says why.)

// A loop of five stops about 1.1 km apart going north, so each one is well
// outside the next one's 300 m.
const LOOP = [0, 1, 2, 3, 4].map((i) => ({ lat: 39.77 + i * 0.01, lon: -86.17 }))

test('haversineMeters measures short campus distances', () => {
  assert.equal(haversineMeters(39.77, -86.17, 39.77, -86.17), 0)
  const d = haversineMeters(39.77, -86.17, 39.78, -86.17)
  assert.ok(d > 1100 && d < 1115, `${d}`)
})

test('findStopIndex takes the nearest stop within 300 m, else -1', () => {
  assert.equal(STOP_MATCH_METERS, 300)
  assert.equal(findStopIndex(LOOP, 39.79, -86.17), 2)
  // About 200 m north of stop 2: still at it.
  assert.equal(findStopIndex(LOOP, 39.7918, -86.17), 2)
  // About 550 m north of stop 2, halfway to stop 3: between stops.
  assert.equal(findStopIndex(LOOP, 39.795, -86.17), -1)
  assert.equal(findStopIndex([], 39.79, -86.17), -1)
})

test('bearingDegrees is the compass bearing, clockwise from north', () => {
  const at = { lat: 39.77, lon: -86.17 }
  assert.ok(Math.abs(bearingDegrees(at, { lat: 39.78, lon: -86.17 }) - 0) < 0.001)
  assert.ok(Math.abs(bearingDegrees(at, { lat: 39.77, lon: -86.16 }) - 90) < 0.01)
  assert.ok(Math.abs(bearingDegrees(at, { lat: 39.76, lon: -86.17 }) - 180) < 0.001)
  assert.ok(Math.abs(bearingDegrees(at, { lat: 39.77, lon: -86.18 }) - 270) < 0.01)
})

// Yellow passes 404 Lot twice: its inbound and outbound stops are 13 m apart.
// The bus is the one the feed reported there at 09:47 UTC on 2026-10-30,
// arriving at 404 Lot-Inbound by TransLoc (297 s to Michigan and Blackford),
// 0 m from the outbound stop and 13 m from the inbound one.
const load = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
const INDEX = buildTransitIndex(load('transloc-stops.json'), load('transloc-routes.json'))
const YELLOW = INDEX.routeStops.get(32)
const at = (key) => YELLOW.findIndex((stop) => stop.placeKey === key)
const BUS_AT_404_LOT = { lat: 39.784008, lon: -86.179256 }

test("a moving bus's heading picks the pass where a route serves one spot twice", () => {
  assert.equal(PAIRED_STOP_METERS, 60)
  const inbound = at('404-lot-inbound')
  const outbound = at('404-lot-outbound')
  // Without a heading, the nearest stop: the outbound one.
  assert.equal(findStopIndex(YELLOW, BUS_AT_404_LOT.lat, BUS_AT_404_LOT.lon), outbound)
  // Heading southeast, as the bus was: the inbound pass.
  assert.equal(findStopIndex(YELLOW, BUS_AT_404_LOT.lat, BUS_AT_404_LOT.lon, 139), inbound)
  // Heading along the outbound pass's way out: the outbound stop.
  const outboundWay = bearingDegrees(YELLOW[outbound], YELLOW[(outbound + 1) % YELLOW.length])
  assert.equal(findStopIndex(YELLOW, BUS_AT_404_LOT.lat, BUS_AT_404_LOT.lon, outboundWay), outbound)
  // A spot the route serves once keeps its stop whatever the heading.
  const blackford = YELLOW[at('michigan-and-blackford')]
  assert.equal(findStopIndex(YELLOW, blackford.lat, blackford.lon, 0), at('michigan-and-blackford'))
  assert.equal(findStopIndex(YELLOW, blackford.lat, blackford.lon, 180), at('michigan-and-blackford'))
})
