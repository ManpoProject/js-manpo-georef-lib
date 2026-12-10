/**
 * Regression tests for bug fixes, among them:
 *   1. GeometryLib.geoDistancePointToSegmentArc  (undefined R, lat1, lon1)
 *   2. GeometryLib.getSimilarPoint               (undefined rotateSegmentWithMatrix)
 *   …
 *   0.2.0: nearestTriangleInTIN, NoTrianglesError, SingularMatrixError rank
 *          checks, polynomial conditioning, exact dependency versions
 *   0.2.1: degeneracy up to input rounding (sliver TIN triangles, polynomial
 *          order 1, TPS)
 */

import { GeometryLib, Crs } from './index.js'

let passed = 0
let failed = 0

function assert (description, condition) {
  if (condition) {
    console.log(`  ✅ PASS: ${description}`)
    passed++
  } else {
    console.error(`  ❌ FAIL: ${description}`)
    failed++
  }
}

function assertClose (description, actual, expected, tol = 1e-6) {
  const ok = Math.abs(actual - expected) <= tol
  if (ok) {
    console.log(`  ✅ PASS: ${description}  (got ${actual.toFixed(8)})`)
    passed++
  } else {
    console.error(`  ❌ FAIL: ${description}  expected ≈ ${expected}, got ${actual}`)
    failed++
  }
}

function assertPointClose (description, actual, expected, tol = 1e-6) {
  const ok = Math.abs(actual[0] - expected[0]) <= tol && Math.abs(actual[1] - expected[1]) <= tol
  if (ok) {
    console.log(`  ✅ PASS: ${description}  (got [${actual[0].toFixed(8)}, ${actual[1].toFixed(8)}])`)
    passed++
  } else {
    console.error(`  ❌ FAIL: ${description}  expected [${expected[0]}, ${expected[1]}], got [${actual[0]}, ${actual[1]}]`)
    failed++
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. geoDistancePointToSegmentArc
// ─────────────────────────────────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: geoDistancePointToSegmentArc')
console.log('══════════════════════════════════════════════════')

// Segment: roughly east-west along the equator from lon=0 to lon=1, lat=0
const segStart = [0, 0]   // [lon, lat]
const segEnd = [1, 0]

// --- Test 1a: point is before segment start (closest point should be segStart) ---
// p is due west of segStart — the perpendicular foot falls before the segment
{
  const p = [-0.5, 0]
  const [dist, pm] = GeometryLib.geoDistancePointToSegmentArc(p, segStart, segEnd)
  const refDist = GeometryLib.geoDistance(p, segStart)
  assertClose('1a: point before start  — dist matches geoDistance(p, segStart)', dist, refDist, 1)
  assertPointClose('1a: point before start  — nearest point is segStart', pm, segStart, 1e-9)
}

// --- Test 1b: point is past segment end (closest point should be segEnd) ---
{
  const p = [1.5, 0]
  const [dist, pm] = GeometryLib.geoDistancePointToSegmentArc(p, segStart, segEnd)
  const refDist = GeometryLib.geoDistance(p, segEnd)
  assertClose('1b: point past end      — dist matches geoDistance(p, segEnd)', dist, refDist, 1)
  assertPointClose('1b: point past end      — nearest point is segEnd', pm, segEnd, 1e-9)
}

// --- Test 1c: point is to the side of the middle of the segment (the previously broken branch) ---
// p is directly north of the midpoint lon=0.5, at lat=0.01 (~1.1 km north)
// The nearest point on the segment should be approximately [0.5, 0]
// and the distance should be ~geoDistance([0.5, 0.01], [0.5, 0]) ≈ 1111 m
{
  const p = [0.5, 0.01]
  let dist, pm
  try {
    ;[dist, pm] = GeometryLib.geoDistancePointToSegmentArc(p, segStart, segEnd)
    assert('1c: mid-segment branch  — does not throw', true)
    // The cross-track distance to the equator segment should be close to geoDistance([0.5,0.01],[0.5,0])
    const approxExpected = GeometryLib.geoDistance([0.5, 0.01], [0.5, 0])
    assertClose('1c: mid-segment branch  — dist ≈ cross-track distance', dist, approxExpected, 500) // within 500m
    // Nearest point should have lat ≈ 0
    assertClose('1c: mid-segment branch  — nearest point lat ≈ 0', pm[1], 0, 0.001)
    // Nearest point lon should be between 0 and 1
    assert('1c: mid-segment branch  — nearest point lon in [0, 1]', pm[0] >= 0 && pm[0] <= 1)
  } catch (e) {
    assert(`1c: mid-segment branch  — does not throw (got: ${e.message})`, false)
    failed++  // also count the sub-assertions as failed
    failed += 3
  }
}

// --- Test 1d: degenerate — point exactly on the segment (dist should be ~0) ---
{
  const p = [0.5, 0]
  const [dist, pm] = GeometryLib.geoDistancePointToSegmentArc(p, segStart, segEnd)
  assertClose('1d: point on segment   — dist ≈ 0', dist, 0, 100) // within 100m (spherical approx)
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. getSimilarPoint
// ─────────────────────────────────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: getSimilarPoint')
console.log('══════════════════════════════════════════════════')

// --- Test 2a: p === seg1[0]  →  result should be seg2[0] ---
{
  const seg1 = [[0, 0], [1, 0]]
  const seg2 = [[10, 20], [20, 20]]
  let res
  try {
    res = GeometryLib.getSimilarPoint([0, 0], seg1, seg2)
    assert('2a: p at seg1 start     — does not throw', true)
    assertPointClose('2a: p at seg1 start     — returns seg2[0]', res, [10, 20], 1e-9)
  } catch (e) {
    assert(`2a: p at seg1 start     — does not throw (got: ${e.message})`, false)
  }
}

// --- Test 2b: p === seg1[1]  (collinear forward, ratio=1)  →  result should be seg2[1] ---
{
  const seg1 = [[0, 0], [2, 0]]
  const seg2 = [[10, 20], [14, 20]]
  let res
  try {
    res = GeometryLib.getSimilarPoint([2, 0], seg1, seg2)
    assert('2b: p at seg1 end       — does not throw', true)
    assertPointClose('2b: p at seg1 end       — returns seg2[1]', res, [14, 20], 1e-8)
  } catch (e) {
    assert(`2b: p at seg1 end       — does not throw (got: ${e.message})`, false)
  }
}

// --- Test 2c: p is the midpoint of seg1  →  result should be midpoint of seg2 ---
{
  const seg1 = [[0, 0], [2, 0]]
  const seg2 = [[0, 0], [4, 0]]
  let res
  try {
    res = GeometryLib.getSimilarPoint([1, 0], seg1, seg2)
    assert('2c: p midpoint of seg1  — does not throw', true)
    assertPointClose('2c: p midpoint of seg1  — returns midpoint of seg2', res, [2, 0], 1e-8)
  } catch (e) {
    assert(`2c: p midpoint of seg1  — does not throw (got: ${e.message})`, false)
  }
}

// --- Test 2d: 90° rotation — p is perpendicular to seg1 above seg1[0] ---
// seg1: from (0,0) to (1,0).  v1 = [1,0].
// p = (0,1) → v2 = [0,1] → angle = 90°, norm2/norm1 = 1.
// Applying to seg2 = [[0,0],[0,1]] (pointing up):
//   sCos = dot(v1,v2)/|v1|² = 0/1 = 0
//   sSin = cross(v1,v2)/|v1|² = 1/1 = 1
//   w = seg2[1]-seg2[0] = [0,1]
//   result = seg2[0] + [0*0-1*1, 0*1+1*0] = [0,0] + [-1, 0] = [-1, 0]
{
  const seg1 = [[0, 0], [1, 0]]
  const seg2 = [[0, 0], [0, 1]]
  let res
  try {
    res = GeometryLib.getSimilarPoint([0, 1], seg1, seg2)
    assert('2d: 90° rotation        — does not throw', true)
    assertPointClose('2d: 90° rotation        — result = [-1, 0]', res, [-1, 0], 1e-8)
  } catch (e) {
    assert(`2d: 90° rotation        — does not throw (got: ${e.message})`, false)
  }
}

// --- Test 2e: same-scale, no rotation — p is collinear beyond seg1[1] ---
// seg1: (0,0)→(1,0), p=(3,0) → ratio=3, angle=0
// seg2: (10,0)→(12,0) len=2 → expected = (10 + 3*2, 0) = (16, 0)
{
  const seg1 = [[0, 0], [1, 0]]
  const seg2 = [[10, 0], [12, 0]]
  let res
  try {
    res = GeometryLib.getSimilarPoint([3, 0], seg1, seg2)
    assert('2e: collinear beyond p  — does not throw', true)
    assertPointClose('2e: collinear beyond p  — result = [16, 0]', res, [16, 0], 1e-8)
  } catch (e) {
    assert(`2e: collinear beyond p  — does not throw (got: ${e.message})`, false)
  }
}

// --- Test 2f: identical seg1 points should throw ---
{
  try {
    GeometryLib.getSimilarPoint([1, 0], [[0, 0], [0, 0]], [[10, 0], [20, 0]])
    assert('2f: identical seg1 pts  — throws Error', false)
  } catch (e) {
    assert('2f: identical seg1 pts  — throws Error', e instanceof Error)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Summary
// ─────────────────────────────────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: georefTriangleForPoint (console.log removed)')
console.log('══════════════════════════════════════════════════')

// Setup: four control points forming a simple quadrilateral,
// giving two triangles via manual triangulation:
//   Triangle 0: pts[0], pts[1], pts[2]  →  [[0,0],[2,0],[1,2]]
//   Triangle 1: pts[0], pts[2], pts[3]  →  [[0,0],[1,2],[0,2]]
const triPts = [[0, 0], [2, 0], [1, 2], [0, 2]]
const triangles = [[0, 1, 2], [0, 2, 3]]
const centroids = triangles.map(t => GeometryLib.triangleCentroid(triPts.map((_, i) => triPts[t[i]])))

// --- Test 3a: point clearly inside triangle 0 — returns [0, true], no console output ---
{
  const p = [1, 0.5] // well inside triangle 0
  // Capture console.log to detect any rogue logging
  const logs = []
  const origLog = console.log
  console.log = (...args) => logs.push(args.join(' '))

  const [idx, inside] = GeometryLib.georefTriangleForPoint(triangles, triPts, centroids, p, Crs.Simple)

  console.log = origLog
  assert('3a: inside tri0 — inside = true', inside === true)
  assert('3a: inside tri0 — idx = 0', idx === 0)
  assert('3a: inside tri0 — no console.log output', logs.length === 0)
}

// --- Test 3b: point clearly inside triangle 1 — returns [1, true], no console output ---
{
  const p = [0.3, 1.8] // well inside triangle 1
  const logs = []
  const origLog = console.log
  console.log = (...args) => logs.push(args.join(' '))

  const [idx, inside] = GeometryLib.georefTriangleForPoint(triangles, triPts, centroids, p, Crs.Simple)

  console.log = origLog
  assert('3b: inside tri1 — inside = true', inside === true)
  assert('3b: inside tri1 — idx = 1', idx === 1)
  assert('3b: inside tri1 — no console.log output', logs.length === 0)
}

// --- Test 3c: point outside all triangles — returns [nearestIdx, false], no console output ---
{
  const p = [5, 5] // far outside
  const logs = []
  const origLog = console.log
  console.log = (...args) => logs.push(args.join(' '))

  const [idx, inside] = GeometryLib.georefTriangleForPoint(triangles, triPts, centroids, p, Crs.Simple)

  console.log = origLog
  assert('3c: outside all — inside = false', inside === false)
  assert('3c: outside all — idx is valid index (0 or 1)', idx === 0 || idx === 1)
  assert('3c: outside all — no console.log output', logs.length === 0)
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. affineTransformInversePoint — cached matrix inverse
// ─────────────────────────────────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: affineTransformInversePoint (cached inv)')
console.log('══════════════════════════════════════════════════')

// Build a simple affine matrix: 45° rotation + translation
// tri1: (0,0),(2,0),(0,2)  →  tri2: (10,10),(14,10),(10,14)
const tri1 = [[0, 0], [2, 0], [0, 2]]
const tri2 = [[10, 10], [14, 10], [10, 14]]
const affineMatrix = GeometryLib.affineParamsOfTriangle(tri1, tri2)

// --- Test 4a: forward then inverse returns original point ---
{
  const original = [1, 0.5]
  const forward = GeometryLib.affineTransformPoint(original, affineMatrix)
  const back = GeometryLib.affineTransformInversePoint(forward, affineMatrix)
  assertPointClose('4a: forward then inverse — recovers original point', back, original, 1e-8)
}

// --- Test 4b: cache is populated after the first call ---
{
  // Start clean
  if (GeometryLib._invCache) GeometryLib._invCache.delete(affineMatrix)

  assert('4b: before 1st call — cache has no entry', !GeometryLib._invCache?.has(affineMatrix))
  GeometryLib.affineTransformInversePoint([1, 0.5], affineMatrix)
  assert('4b: after 1st call  — cache has entry', GeometryLib._invCache?.has(affineMatrix))
}

// --- Test 4c: repeated calls return the exact same cached object (no recomputation) ---
{
  if (GeometryLib._invCache) GeometryLib._invCache.delete(affineMatrix)

  GeometryLib.affineTransformInversePoint([1, 0.5], affineMatrix)
  const cachedInv = GeometryLib._invCache.get(affineMatrix)

  GeometryLib.affineTransformInversePoint([0.5, 1], affineMatrix)
  GeometryLib.affineTransformInversePoint([0.8, 0.8], affineMatrix)
  const cachedInvAgain = GeometryLib._invCache.get(affineMatrix)

  assert('4c: same matrix, 3 calls — cached object is identical (===)', cachedInv === cachedInvAgain)
}

// --- Test 4d: two distinct matrix objects each get their own cache entry ---
{
  const tri3 = [[0, 0], [3, 0], [0, 3]]
  const tri4 = [[5, 5], [8, 5], [5, 8]]
  const otherMatrix = GeometryLib.affineParamsOfTriangle(tri3, tri4)

  if (GeometryLib._invCache) GeometryLib._invCache.delete(affineMatrix)
  if (GeometryLib._invCache) GeometryLib._invCache.delete(otherMatrix)

  GeometryLib.affineTransformInversePoint([1, 1], affineMatrix)
  GeometryLib.affineTransformInversePoint([1, 1], otherMatrix)

  const inv1 = GeometryLib._invCache.get(affineMatrix)
  const inv2 = GeometryLib._invCache.get(otherMatrix)

  assert('4d: two matrices — both have cache entries', inv1 != null && inv2 != null)
  assert('4d: two matrices — cached inverses are different objects', inv1 !== inv2)
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. TPS kernel — pow(norm()) replaced with dx*dx+dy*dy
// ─────────────────────────────────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: TPS kernel (dx*dx+dy*dy)')
console.log('══════════════════════════════════════════════════')

import { PointGeoreferencer, NoTrianglesError, SingularMatrixError, householderLeastSquares } from './index.js'
import fs from 'node:fs'

// Control points: a simple warping from a unit square to a slightly skewed quad
const srcPts = [[0, 0], [1, 0], [1, 1], [0, 1], [0.5, 0.5]]
const dstPts = [[0, 0], [2, 0], [2.1, 2], [0.1, 2], [1.05, 1.0]]
const georef = new PointGeoreferencer(srcPts, dstPts, Crs.Simple, Crs.Simple)

// --- Test 5a: TPS interpolates exactly through all control points ---
// TPS is an exact interpolant: transforming a control point must return its target exactly.
for (let i = 0; i < srcPts.length; i++) {
  const result = georef.georefTPS(srcPts[i])
  assertPointClose(
    `5a[${i}]: TPS exact at control point ${JSON.stringify(srcPts[i])}`,
    result, dstPts[i], 1e-6
  )
}

// --- Test 5b: TPS inverse interpolates exactly through all control points ---
for (let i = 0; i < dstPts.length; i++) {
  const result = georef.georefInverseTPS(dstPts[i])
  assertPointClose(
    `5b[${i}]: inverse TPS exact at control point ${JSON.stringify(dstPts[i])}`,
    result, srcPts[i], 1e-6
  )
}

// --- Test 5c: TPS forward+inverse round-trip for a non-control point ---
{
  const p = [0.3, 0.7]
  const forward = georef.georefTPS(p)
  const back = georef.georefInverseTPS(forward)
  assert('5c: round-trip non-control point — does not return null', back !== null)
  assertPointClose('5c: round-trip non-control point — recovers original', back, p, 1e-6)
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. trianglesInTIN — loop condition i < len (was i < len - 2)
// ─────────────────────────────────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: trianglesInTIN (loop condition)')
console.log('══════════════════════════════════════════════════')

// For N points in general position, Delaunay triangulation produces 2N-2-h
// triangles (h = hull points). For a simple convex set, h = N, so T = N-2.
// We just verify count > 0 and every index is valid.

// --- Test 6a: 4 points → 2 triangles (square corners) ---
{
  const pts = [[0, 0], [1, 0], [1, 1], [0, 1]]
  const tin = GeometryLib.generateTIN(pts)
  const triangles = GeometryLib.trianglesInTIN(tin)
  assert('6a: 4 pts — triangle count > 0', triangles.length > 0)
  assert('6a: 4 pts — each triangle has 3 vertices', triangles.every(t => t.length === 3))
  assert('6a: 4 pts — all indices in [0, 3]', triangles.every(t => t.every(idx => idx >= 0 && idx <= 3)))
  // trianglesLen must equal 3 × triangle count
  assert('6a: 4 pts — trianglesLen = 3 × count', tin.trianglesLen === triangles.length * 3)
}

// --- Test 6b: 5 points — verify count and completeness ---
{
  const pts = [[0, 0], [2, 0], [2, 2], [0, 2], [1, 1]]
  const tin = GeometryLib.generateTIN(pts)
  const triangles = GeometryLib.trianglesInTIN(tin)
  assert('6b: 5 pts — triangle count > 0', triangles.length > 0)
  assert('6b: 5 pts — trianglesLen = 3 × count', tin.trianglesLen === triangles.length * 3)
  assert('6b: 5 pts — all indices in [0, 4]', triangles.every(t => t.every(idx => idx >= 0 && idx <= 4)))
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. propOfPointOnLinestring — lodashsum called once (not twice)
// ─────────────────────────────────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: propOfPointOnLinestring')
console.log('══════════════════════════════════════════════════')

// Polyline: (0,0) → (1,0) → (2,0) — two equal segments each length 1, total length 2
const line = [[0, 0], [1, 0], [2, 0]]

// --- Test 7a: point at the very start of segment 0 → prop = 0 ---
{
  const prop = GeometryLib.propOfPointOnLinestring([0, 0], line, 0, Crs.Simple)
  assertClose('7a: point at line start → prop = 0', prop, 0, 1e-10)
}

// --- Test 7b: point at the midpoint of segment 0 (x=0.5) → prop = 0.25 ---
{
  const prop = GeometryLib.propOfPointOnLinestring([0.5, 0], line, 0, Crs.Simple)
  assertClose('7b: midpoint of seg 0  → prop = 0.25', prop, 0.25, 1e-10)
}

// --- Test 7c: point at the join of seg 0 and seg 1 (x=1) → prop = 0.5 ---
{
  const prop = GeometryLib.propOfPointOnLinestring([1, 0], line, 0, Crs.Simple)
  assertClose('7c: junction (x=1)     → prop = 0.5', prop, 0.5, 1e-10)
}

// --- Test 7d: point at the midpoint of segment 1 (x=1.5) → prop = 0.75 ---
{
  const prop = GeometryLib.propOfPointOnLinestring([1.5, 0], line, 1, Crs.Simple)
  assertClose('7d: midpoint of seg 1  → prop = 0.75', prop, 0.75, 1e-10)
}

// --- Test 7e: point at the very end (x=2) → prop = 1 ---
{
  const prop = GeometryLib.propOfPointOnLinestring([2, 0], line, 1, Crs.Simple)
  assertClose('7e: point at line end  → prop = 1', prop, 1, 1e-10)
}

// ─────────────────────────────────────────────────────────────────────────────
// B2. nearestPointOnSegment — degenerate segment (p1 === p2) no longer returns NaN
// ─────────────────────────────────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: nearestPointOnSegment (degenerate segment)')
console.log('══════════════════════════════════════════════════')

// --- Test B2a: p1 === p2 — returns p1, no NaN ---
{
  const result = GeometryLib.nearestPointOnSegment([3, 4], [1, 2], [1, 2])
  assert('B2a: degenerate segment — result is not NaN', !isNaN(result[0]) && !isNaN(result[1]))
  assertPointClose('B2a: degenerate segment — returns p1', result, [1, 2], 1e-10)
}

// --- Test B2b: normal segment still works correctly ---
{
  const result = GeometryLib.nearestPointOnSegment([0, 1], [0, 0], [2, 0])
  assertPointClose('B2b: normal segment — nearest is foot of perpendicular', result, [0, 0], 1e-10)
}

// --- Test B2c: point past the end of segment — clamps to p2 ---
{
  const result = GeometryLib.nearestPointOnSegment([5, 0], [0, 0], [2, 0])
  assertPointClose('B2c: past end — clamps to p2', result, [2, 0], 1e-10)
}

console.log('\n══════════════════════════════════════════════════')
// ─────────────────────────────────────────────────────────────────────────────
// P1. farthestTwoPoints — squared distance for Simple CRS (no sqrt)
// ─────────────────────────────────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: farthestTwoPoints (Simple CRS)')
console.log('══════════════════════════════════════════════════')

// --- Test P1a: obvious farthest pair is the diagonal ---
{
  // Points at corners of a rectangle; farthest = (0,0)↔(3,4) (dist=5), not (0,0)↔(3,0) (dist=3)
  const pts = [[0, 0], [3, 0], [3, 4], [0, 4]]
  const [i, j] = GeometryLib.farthestTwoPoints(pts, Crs.Simple)
  const d = Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1])
  assertClose('P1a: farthest distance = 5 (diagonal of 3×4 rect)', d, 5, 1e-10)
}

// --- Test P1b: collinear points — farthest is first and last ---
{
  const pts = [[0, 0], [1, 0], [2, 0], [5, 0]]
  const [i, j] = GeometryLib.farthestTwoPoints(pts, Crs.Simple)
  const d = Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1])
  assertClose('P1b: collinear — farthest distance = 5', d, 5, 1e-10)
}

// --- Test P1c: result indices are valid ---
{
  const pts = [[1, 2], [3, 4], [5, 6], [7, 8]]
  const [i, j] = GeometryLib.farthestTwoPoints(pts, Crs.Simple)
  assert('P1c: indices are distinct', i !== j)
  assert('P1c: indices are in range', i >= 0 && i < 4 && j >= 0 && j < 4)
}

// ─────────────────────────────────────────────────────────────────────────────
// 0.2.0 fixes (found while porting to Swift; see CHANGELOG)
// ─────────────────────────────────────────────────────────────────────────────

function thrown (fn) {
  try { fn(); return null } catch (e) { return e }
}

function assertThrows (description, fn, ErrorClass, check = () => true) {
  const e = thrown(fn)
  assert(`${description} (got ${e === null ? 'no error' : `${e.name}: ${e.message}`})`,
    e instanceof ErrorClass && check(e))
}

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: nearestTriangleInTIN (0.2.0 item 1)')
console.log('══════════════════════════════════════════════════')

// --- Test N1: returns a triangle index, the same one nearestTriangleIndex returns ---
// (0.1.7 always threw a TypeError)
{
  const pts = [[0, 0], [10, 0], [10, 10], [0, 10], [4, 6]]
  const tin = GeometryLib.generateTIN(pts)
  const tris = GeometryLib.trianglesInTIN(tin)
  for (const crs of [Crs.Simple, Crs.Geographic]) {
    const label = crs === Crs.Simple ? 'Simple' : 'Geographic'
    for (const p of [[1, 1], [9, 2], [5, 9], [-3, 5], [20, 20]]) {
      let idx = null
      const e = thrown(() => { idx = GeometryLib.nearestTriangleInTIN(p, tin, crs) })
      assert(`N1: ${label} [${p}] — no throw, integer index in range${e ? ` (threw ${e.name})` : ''}`,
        e === null && Number.isInteger(idx) && idx >= 0 && idx < tris.length)
      assert(`N1: ${label} [${p}] — matches nearestTriangleIndex`,
        e === null && idx === GeometryLib.nearestTriangleIndex(p, tris, GeometryLib.pointsInTIN(tin), crs))
    }
  }
}

// --- Test N2: a point at a triangle's centroid picks that triangle ---
{
  const pts = [[0, 0], [10, 0], [10, 10], [0, 10], [4, 6]]
  const tin = GeometryLib.generateTIN(pts)
  const tris = GeometryLib.trianglesInTIN(tin)
  tris.forEach((tri, i) => {
    const c = GeometryLib.triangleCentroid(tri.map(k => pts[k]))
    assert(`N2: centroid of triangle ${i} → ${i}`, GeometryLib.nearestTriangleInTIN(c, tin, Crs.Simple) === i)
  })
}

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: empty triangulations → NoTrianglesError (0.2.0 item 2)')
console.log('══════════════════════════════════════════════════')

const collinear1 = [[0, 0], [1, 1], [2, 2], [3, 3]]
const collinear2 = [[0, 0], [10, 10], [20, 20], [30, 30]]

// --- Test E1: collinear control points (0.1.7 threw TypeError everywhere) ---
{
  const g = new PointGeoreferencer(collinear1, collinear2, Crs.Simple, Crs.Simple)
  assert('E1: precompute() does not throw (the error is deferred to the transform call)', thrown(() => g.precompute()) === null)
  const isTIN = e => e.name === 'NoTrianglesError' && e.method === 'TIN' && e.actual === 4
  const isTC = e => e.method === 'TriangleContains' && e.actual === 4
  assertThrows('E1: georefAffineWithTIN', () => g.georefAffineWithTIN([1, 0]), NoTrianglesError, isTIN)
  assertThrows('E1: georefInverseAffineWithTIN', () => g.georefInverseAffineWithTIN([1, 0]), NoTrianglesError, isTIN)
  assertThrows('E1: georefAffineWithTIN, handle_exception=false', () => g.georefAffineWithTIN([1, 0], null, false), NoTrianglesError, isTIN)
  assertThrows('E1: georefAffineWithTIN, batch', () => g.georefAffineWithTIN([[1, 0], [2, 1]], {}), NoTrianglesError, isTIN)
  assertThrows('E1: georefAffineWithTINFallbackTPS', () => g.georefAffineWithTINFallbackTPS([1, 0]), NoTrianglesError, isTIN)
  assertThrows('E1: georefInverseAffineWithTINFallbackTPS', () => g.georefInverseAffineWithTINFallbackTPS([1, 0]), NoTrianglesError, isTIN)
  assertThrows('E1: georefAffineWithTriangleContains', () => g.georefAffineWithTriangleContains([1, 0]), NoTrianglesError, isTC)
  assertThrows('E1: georefInverseAffineWithTriangleContains', () => g.georefInverseAffineWithTriangleContains([1, 0]), NoTrianglesError, isTC)
  assert('E1: null input still returns null', g.georefAffineWithTIN(null) === null)
}

// --- Test E2: fewer than three points, and coincident points ---
{
  for (const [label, a, b] of [
    ['two points', [[0, 0], [1, 0]], [[0, 0], [1, 0]]],
    ['three coincident points', [[5, 5], [5, 5], [5, 5]], [[1, 1], [1, 1], [1, 1]]]
  ]) {
    const g = new PointGeoreferencer(a, b, Crs.Simple, Crs.Simple)
    assertThrows(`E2: ${label} — TIN`, () => g.georefAffineWithTIN([0, 0]), NoTrianglesError, e => e.actual === a.length)
    assertThrows(`E2: ${label} — triangle-contains`, () => g.georefAffineWithTriangleContains([0, 0]), NoTrianglesError)
  }
}

// --- Test E3: duplicated control point — TIN works, forward triangle-contains has no triangle ---
const dupSrc = [[0, 0], [100, 0], [100, 100], [0, 100], [50, 50], [50, 50]]
const dupDst = [[10, 5], [110, 8], [105, 112], [3, 98], [55, 52], [56, 51]]
{
  const g = new PointGeoreferencer(dupSrc, dupDst, Crs.Simple, Crs.Simple)
  const r = g.georefAffineWithTIN([30, 20])
  assert('E3: TIN still works', Array.isArray(r) && r.every(Number.isFinite))
  assertThrows('E3: forward triangle-contains', () => g.georefAffineWithTriangleContains([30, 20]), NoTrianglesError,
    e => e.method === 'TriangleContains' && e.actual === 6)
  assert('E3: inverse triangle-contains (target points distinct) still works',
    g.georefInverseAffineWithTriangleContains([30, 20]).every(Number.isFinite))
}

// --- Test E4: handle_exception no longer has any effect ---
{
  const a = [[0, 0], [10, 0], [10, 10], [0, 10], [4, 6]]
  const b = [[0, 0], [20, 1], [21, 19], [1, 22], [9, 11]]
  const g = new PointGeoreferencer(a, b, Crs.Simple, Crs.Simple)
  for (const p of [[3, 3], [-5, 4], [30, 30]]) {
    const e1 = {}; const e2 = {}
    const r1 = g.georefAffineWithTIN(p, e1, true)
    const r2 = g.georefAffineWithTIN(p, e2, false)
    assert(`E4: [${p}] forward identical for handle_exception true/false`, JSON.stringify([r1, e1]) === JSON.stringify([r2, e2]))
    const i1 = g.georefInverseAffineWithTIN(p, null, true)
    const i2 = g.georefInverseAffineWithTIN(p, null, false)
    assert(`E4: [${p}] inverse identical for handle_exception true/false`, JSON.stringify(i1) === JSON.stringify(i2))
  }
}

// --- Test E5: GeometryLib helpers on an empty triangle list ---
{
  assertThrows('E5: georefTriangleForPoint([])', () => GeometryLib.georefTriangleForPoint([], [[0, 0]], [], [0, 0], Crs.Simple), NoTrianglesError)
  assertThrows('E5: nearestTriangleIndex([])', () => GeometryLib.nearestTriangleIndex([0, 0], [], [[0, 0], [1, 1]], Crs.Simple), NoTrianglesError)
  assertThrows('E5: nearestTriangleInTIN on a collinear TIN', () => GeometryLib.nearestTriangleInTIN([0, 0], GeometryLib.generateTIN(collinear1), Crs.Simple), NoTrianglesError)
}

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: singular systems → SingularMatrixError (0.2.0 item 3)')
console.log('══════════════════════════════════════════════════')

// --- Test S1: TPS on collinear points (0.1.7 silently returned (x, y) → (10x, 10x)) ---
{
  const g = new PointGeoreferencer(collinear1, collinear2, Crs.Simple, Crs.Simple)
  assertThrows('S1: forward TPS', () => g.georefTPS([5, 1]), SingularMatrixError, e => e.method === 'TPS')
  assertThrows('S1: inverse TPS', () => g.georefInverseTPS([5, 1]), SingularMatrixError, e => e.method === 'TPS')
  assertThrows('S1: polynomial order 1', () => g.georefPolynomial([5, 1], 1), SingularMatrixError, e => e.method === 'Polynomial(order=1)')
}

// --- Test S2: collinear at other scales and offsets ---
// Steps are powers of two so the points are exactly collinear after rounding: with, e.g., a 1e-3
// step at lon 140 the rounded inputs are off the line by ~1e-12 relative, which is genuine (if
// tiny) information above the n·ε tolerance, not a rank deficiency.
{
  const line = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
  for (const [s, ox, oy] of [[2 ** -10, 140, 35], [1, 0, 0], [1024, 0, 0], [2 ** 20, 5e5, 4e6]]) {
    const a = line.map(t => [ox + t * s, oy + 0.5 * t * s])
    const b = line.map(t => [t * 7, t * 3])
    const g = new PointGeoreferencer(a, b, Crs.Simple, Crs.Simple)
    assertThrows(`S2: scale ${s} — TPS`, () => g.georefTPS(a[0]), SingularMatrixError)
    for (const o of [1, 2, 3]) {
      assertThrows(`S2: scale ${s} — polynomial order ${o}`, () => g.georefPolynomial(a[0], o), SingularMatrixError)
    }
  }
}

// --- Test S3: a duplicated source point makes the order-2 design matrix rank 5 ---
{
  const g = new PointGeoreferencer(dupSrc, dupDst, Crs.Simple, Crs.Simple)
  assertThrows('S3: polynomial order 2', () => g.georefPolynomial([30, 20], 2), SingularMatrixError)
  assertThrows('S3: TPS (duplicate point)', () => g.georefTPS([30, 20]), SingularMatrixError)
  assert('S3: inverse order 2 (target points distinct) still fits', g.georefInversePolynomial([30, 20], 2).every(Number.isFinite))
}

// --- Test S4: well-posed configurations are accepted at every scale ---
{
  const base = [[0, 0], [1, 0.1], [0.2, 1], [1.1, 1.2], [0.5, 0.4], [0.8, 0.7], [0.3, 0.6], [0.9, 0.2], [0.1, 0.9], [0.6, 1.0]]
  for (const [s, ox, oy] of [[1e-4, 140, 35], [1e-2, 140, 35], [1, 0, 0], [1e3, 0, 0], [1e6, 5e5, 4e6], [1e9, 0, 0]]) {
    const a = base.map(([x, y]) => [ox + x * s, oy + y * s])
    const b = base.map(([x, y]) => [500 * x + 3 * y, 480 * y - x])
    const g = new PointGeoreferencer(a, b, Crs.Simple, Crs.Simple)
    const e = thrown(() => {
      for (let i = 0; i < a.length; i++) {
        const r = g.georefTPS(a[i])
        if (Math.abs(r[0] - b[i][0]) > 1e-3 || Math.abs(r[1] - b[i][1]) > 1e-3) throw new Error(`TPS misses control point ${i}: ${r}`)
      }
      for (const o of [1, 2, 3]) g.georefPolynomial(a[0], o)
    })
    assert(`S4: scale ${s} — TPS interpolates, polynomials 1–3 fit${e ? ` (threw ${e.name}: ${e.message})` : ''}`, e === null)
  }
}

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: polynomial conditioning (0.2.0 item 4)')
console.log('══════════════════════════════════════════════════')

// --- Test P1: targets generated by a known polynomial of lon/lat are reproduced ---
// 0.1.7 solved uncentred normal equations and missed orders 2–3 by up to ~100%.
{
  const src = []
  for (let i = 0; i < 6; i++) for (let j = 0; j < 5; j++) src.push([139.5 + 0.11 * i + 0.013 * j * j, 35.4 + 0.09 * j + 0.007 * i * i])
  const f = {
    1: ([x, y]) => [3000 * (x - 139.8) - 50 * (y - 35.6) + 1000, -40 * (x - 139.8) - 3500 * (y - 35.6) + 800],
    2: ([x, y]) => { const u = x - 139.8, v = y - 35.6; return [3000 * u + 1200 * u * v + 900 * u * u + 1000, -3500 * v - 700 * v * v + 300 * u * u + 800] },
    3: ([x, y]) => { const u = x - 139.8, v = y - 35.6; return [3000 * u + 1200 * u * v + 900 * u * u + 400 * u * u * u - 250 * u * v * v + 1000, -3500 * v - 700 * v * v + 300 * u * u * v + 150 * v * v * v + 800] }
  }
  const queries = [[139.55, 35.45], [139.9, 35.7], [140.0, 35.75], [139.7, 35.5]]
  for (const o of [1, 2, 3]) {
    const g = new PointGeoreferencer(src, src.map(f[o]), Crs.Geographic, Crs.Simple)
    let worst = 0
    for (const q of queries) {
      const r = g.georefPolynomial(q, o); const e = f[o](q)
      worst = Math.max(worst, Math.abs(r[0] - e[0]), Math.abs(r[1] - e[1]))
    }
    assert(`P1: order ${o} recovers an exact lon/lat polynomial (worst error ${worst.toExponential(2)} px)`, worst < 1e-8)
  }
}

// --- Test P2: results are invariant (to rounding) under a translation of the source CRS ---
{
  const src = [[0, 0], [1, 0.2], [0.1, 1], [1, 1], [0.5, 0.5], [0.3, 0.8], [0.8, 0.3], [0.2, 0.4], [0.7, 0.9], [0.4, 0.1], [0.9, 0.6], [0.6, 0.7]]
  const dst = src.map(([x, y]) => [100 * x + 7 * Math.sin(3 * y), 90 * y + 5 * Math.cos(2 * x)])
  for (const o of [1, 2, 3]) {
    const g0 = new PointGeoreferencer(src, dst, Crs.Simple, Crs.Simple)
    const g1 = new PointGeoreferencer(src.map(([x, y]) => [x + 1e5, y - 3e4]), dst, Crs.Simple, Crs.Simple)
    const r0 = g0.georefPolynomial([0.45, 0.55], o)
    const r1 = g1.georefPolynomial([0.45 + 1e5, 0.55 - 3e4], o)
    const d = Math.max(Math.abs(r0[0] - r1[0]), Math.abs(r0[1] - r1[1]))
    assert(`P2: order ${o} translation-invariant (Δ = ${d.toExponential(2)})`, d < 1e-6)
  }
}

// --- Test P3: coefficients carry their normalisation; legacy (raw) coefficients still apply ---
{
  const src = [[0, 0], [10, 0], [0, 10], [10, 10]]
  const dst = src.map(([x, y]) => [2 * x + 3, 4 * y - 1])
  const g = new PointGeoreferencer(src, dst, Crs.Simple, Crs.Simple)
  g.georefPolynomial([1, 1], 1)
  const c = g.params.forward.poly[1]
  assert('P3: fitted coefficients store center and scale', Array.isArray(c.center) && Array.isArray(c.scale))
  assertPointClose('P3: center = mean, scale = max |deviation|', [c.center[0], c.scale[0]], [5, 5], 0)
  const legacy = new PointGeoreferencer(src, dst, Crs.Simple, Crs.Simple,
    { forward: { poly: { 1: { x: [3, 2, 0], y: [-1, 0, 4] } } } })
  assertPointClose('P3: legacy raw coefficients from params still apply to raw coordinates',
    legacy.georefPolynomial([7, 2], 1), [17, 7], 0)
}

// --- Test P4: householderLeastSquares on a hand-solved system ---
{
  // Fit y = a + b·t to (0,1), (1,3), (2,5), (3,7.5): least squares gives a = 0.9, b = 2.15
  const A = [[1, 0], [1, 1], [1, 2], [1, 3]]
  const b = [1, 3, 5, 7.5]
  const { solutions, diagR } = householderLeastSquares(A, [b])
  assertPointClose('P4: QR least squares a, b', solutions[0], [0.9, 2.15], 1e-13)
  assert('P4: A and rhs untouched', A[1][1] === 1 && A[3][1] === 3 && b[3] === 7.5)
  assert('P4: |diag(R)| = [2, √5]', Math.abs(Math.abs(diagR[0]) - 2) < 1e-15 && Math.abs(Math.abs(diagR[1]) - Math.sqrt(5)) < 1e-14)
}

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: near-degenerate input within rounding (0.2.1)')
console.log('══════════════════════════════════════════════════')

// The `near-collinear-lonlat` dataset of the Swift port: collinear in decimal, but off the line
// by ~1e-14° once parsed. 0.2.0 built sliver triangles from it (TIN returned [-880, -248] for a
// control point that maps to [100, 500]), let the inverse TIN throw a raw mathjs Error, and let
// polynomial order 1 through its rank check.
const nearLine1 = [[140, 35], [140.001, 35.001], [140.002, 35.002], [140.003, 35.003], [140.004, 35.004], [140.005, 35.005], [140.006, 35.006], [140.007, 35.007]]
const nearLine2 = [[100, 500], [110, 491], [120, 480], [130, 471], [140, 460], [150, 451], [160, 440], [170, 431]]

// --- Test G1: GeometryLib.isTriangleDegenerate ---
{
  const off = 1e-9 // ≈ 3e4 ulps of 140: thin, but real geometry
  for (const [label, tri, expected] of [
    ['exactly collinear', [[0, 0], [1, 1], [2, 2]], true],
    ['collinear only up to rounding (lon/lat)', [nearLine1[0], nearLine1[3], nearLine1[7]], true],
    ['two coincident vertices', [[140.1, 35.2], [140.1, 35.2], [140.3, 35.1]], true],
    ['all vertices coincident', [[5, 5], [5, 5], [5, 5]], true],
    ['NaN coordinate', [[0, 0], [1, 0], [NaN, 1]], true],
    ['thin but genuine (apex 1e-9° off the base)', [[140, 35], [140.002, 35], [140.001, 35 + off]], false],
    ['ordinary triangle', [[140, 35], [140.01, 35], [140, 35.01]], false],
    ['ordinary pixel triangle', [[0, 0], [4000, 0], [0, 3000]], false]
  ]) {
    assert(`G1: ${label} → ${expected}`, GeometryLib.isTriangleDegenerate(...tri) === expected)
  }
}

// --- Test T1: the near-collinear dataset fails with typed errors everywhere ---
{
  const g = new PointGeoreferencer(nearLine1, nearLine2, Crs.Geographic, Crs.Simple)
  assert('T1: precompute() does not throw', thrown(() => g.precompute()) === null)
  assert('T1: every Delaunay triangle is dropped as degenerate',
    g.georefTIN1Triangles.length === 0 && g.georefTIN1DegenerateTriangles.length > 0)
  const isTIN = e => e.method === 'TIN' && e.actual === 8
  assertThrows('T1: forward TIN', () => g.georefAffineWithTIN([140, 35]), NoTrianglesError, isTIN)
  assertThrows('T1: inverse TIN (was a raw mathjs Error)', () => g.georefInverseAffineWithTIN([100, 500]), NoTrianglesError, isTIN)
  assertThrows('T1: forward TIN + TPS fallback', () => g.georefAffineWithTINFallbackTPS([140, 35]), NoTrianglesError)
  assertThrows('T1: inverse TIN + TPS fallback', () => g.georefInverseAffineWithTINFallbackTPS([100, 500]), NoTrianglesError)
  assertThrows('T1: polynomial order 1 (slipped through in 0.2.0)', () => g.georefPolynomial([140, 35], 1), SingularMatrixError)
  assertThrows('T1: polynomial order 2', () => g.georefPolynomial([140, 35], 2), SingularMatrixError)
  assertThrows('T1: TPS', () => g.georefTPS([140, 35]), SingularMatrixError, e => /collinear/.test(e.message))
  // the target points are not collinear, so the inverse fits are fine
  assert('T1: inverse polynomial order 1 still fits', g.georefInversePolynomial([130, 471], 1).every(Number.isFinite))
  assert('T1: inverse TPS still fits', g.georefInverseTPS([130, 471]).every(Number.isFinite))
}

// --- Test T2: slivers next to sound triangles are dropped, the rest of the TIN works ---
{
  const src = [...nearLine1, [140.002, 35.006]]
  const f = ([x, y]) => [100 + 9000 * (x - 140) + 500 * (y - 35), 500 - 300 * (x - 140) - 8000 * (y - 35)]
  const g = new PointGeoreferencer(src, src.map(f), Crs.Geographic, Crs.Simple)
  g.precompute()
  assert(`T2: some triangles dropped (${g.georefTIN1DegenerateTriangles.length}), some kept (${g.georefTIN1Triangles.length})`,
    g.georefTIN1DegenerateTriangles.length > 0 && g.georefTIN1Triangles.length > 0)
  assert('T2: no kept triangle is degenerate in either CRS', g.georefTIN1Triangles.every(t =>
    !GeometryLib.isTriangleDegenerate(...t.map(i => src[i])) && !GeometryLib.isTriangleDegenerate(...t.map(i => f(src[i])))))
  let fwd = 0; let inv = 0
  for (const p of src) {
    const r = g.georefAffineWithTIN(p); fwd = Math.max(fwd, Math.abs(r[0] - f(p)[0]), Math.abs(r[1] - f(p)[1]))
    const q = g.georefInverseAffineWithTIN(f(p)); inv = Math.max(inv, Math.abs(q[0] - p[0]), Math.abs(q[1] - p[1]))
  }
  // an affine map is reproduced by any sound triangle; 0.2.0 missed control points by ~730 px here
  assert(`T2: control points map forward exactly (worst ${fwd.toExponential(1)} px)`, fwd < 1e-6)
  assert(`T2: and back (worst ${inv.toExponential(1)}°)`, inv < 1e-10)
}

// --- Test T3: thin but genuine configurations are still accepted ---
{
  const off = 1e-9 // ≈ 3e4 ulps at longitude 140
  const src = nearLine1.map(([x, y], i) => i === 4 ? [x - off, y + off] : [x, y])
  const g = new PointGeoreferencer(src, nearLine2, Crs.Geographic, Crs.Simple)
  const e = thrown(() => { g.georefPolynomial([140.0035, 35.0035], 1); g.georefTPS([140.0035, 35.0035]) })
  assert(`T3: polynomial order 1 and TPS fit a line with one point 1e-9° off${e ? ` (threw ${e.name}: ${e.message})` : ''}`, e === null)
  const r = thrown(() => g.georefAffineWithTIN(src[4]))
  assert('T3: TIN works', r === null)
}

// --- Test T4: TPS rejects points that coincide up to rounding ---
{
  const a = [[140.1, 35.2], [140.3, 35.1], [140.2, 35.4], [140.15, 35.25]]
  const b = [[0, 0], [100, 10], [50, 120], [30, 40]]
  const src = [...a, [140.1 + 2.842170943040401e-14, 35.2]] // one ulp of 140 away from point 0
  const g = new PointGeoreferencer(src, [...b, [1, 1]], Crs.Simple, Crs.Simple)
  assertThrows('T4: TPS with a point one ulp from another', () => g.georefTPS([140.2, 35.2]), SingularMatrixError,
    e => /coincide/.test(e.message))
  const ok = new PointGeoreferencer([...a, [140.1 + 1e-9, 35.2]], [...b, [1, 1]], Crs.Simple, Crs.Simple)
  assert('T4: a point 1e-9 away is a genuine (if extreme) point', thrown(() => ok.georefTPS([140.2, 35.2])) === null)
}

console.log('\n══════════════════════════════════════════════════')
console.log(' Tests: exact dependency versions (0.2.0 item 5)')
console.log('══════════════════════════════════════════════════')

{
  const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url)))
  for (const name of ['delaunator', 'mathjs', 'geographiclib-geodesic', 'robust-predicates']) {
    const v = pkg.dependencies[name]
    assert(`D1: ${name} pinned to an exact version (${v})`, typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v))
  }
  const lock = JSON.parse(fs.readFileSync(new URL('./package-lock.json', import.meta.url)))
  for (const [name, v] of Object.entries(pkg.dependencies)) {
    if (!/^\d+\.\d+\.\d+$/.test(v)) continue
    const installed = lock.packages[`node_modules/${name}`]?.version
    assert(`D1: lockfile ${name} = package.json (${installed})`, installed === v)
  }
}

console.log('\n══════════════════════════════════════════════════')
console.log(` Results: ${passed} passed, ${failed} failed`)
console.log('══════════════════════════════════════════════════\n')

if (failed > 0) {
  process.exit(1)
}


