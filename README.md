# js-manpo-georef-lib

JavaScript library for **georeferencing** — transforming coordinates between two arbitrary coordinate systems (e.g. geographic lat/lng ↔ pixel/plan coordinates) using a set of user-supplied control points.

[![license](https://img.shields.io/badge/license-ISC-blue.svg)](LICENSE)

---

## Table of Contents

- [Overview](#overview)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Coordinate System Conventions](#coordinate-system-conventions)
- [API Reference](#api-reference)
  - [`Crs`](#crs)
  - [`PointGeoreferencer`](#pointgeoreferencer)
  - [`GeometryLib`](#geometrylib)
- [Transform Methods Comparison](#transform-methods-comparison)
- [Building](#building)
- [Testing](#testing)

---

## Overview

The library implements three families of point-to-point transforms:

| Method | Description |
|--------|-------------|
| **Affine with TIN** | Triangulates the control points (Delaunay TIN), then applies a local affine transform inside the triangle that contains each query point. Best accuracy for localised maps. |
| **Thin Plate Spline (TPS)** | Globally smooth interpolant. Exact at control points, smooth everywhere else. |
| **Polynomial** | Polynomial regression of order 1, 2, or 3. Fast, but less accurate at the edges. |

All three also have **inverse** variants that transform in the opposite direction.

---

## Installation

### Via npm (recommended for bundlers)

```bash
npm install manpo-georeflib
```

### Via CDN (for simple `<script>` usage)

You can include the pre-bundled UMD build directly in your HTML page via jsDelivr:

```html
<script src="https://cdn.jsdelivr.net/npm/manpo-georeflib@0.1.2/dist/bundle.js"></script>
```

The library will be available globally as `ManpoGeorefLib` (e.g. `new ManpoGeorefLib.PointGeoreferencer(...)`).

---

## Quick Start

```js
import { PointGeoreferencer, Crs } from 'manpo-georeflib'

// Control points: known pairs of (geographic, pixel) coordinates
const geoPoints = [
  [140.11, 39.70],   // [longitude, latitude]
  [140.15, 39.70],
  [140.15, 39.73],
  [140.11, 39.73],
]
const pixelPoints = [
  [100, 800],        // [x, y] in image pixels
  [900, 800],
  [900, 100],
  [100, 100],
]

// Construct the georeferencer
const georef = new PointGeoreferencer(
  geoPoints,   // source CRS (CRS 1)
  pixelPoints, // target CRS (CRS 2)
  Crs.Geographic,
  Crs.Simple
)

// Transform a single point (geographic → pixel)
const px = georef.georefAffineWithTIN([140.13, 39.71])
console.log(px) // [x, y]

// Transform a batch of points
const geoBatch = [[140.12, 39.71], [140.14, 39.72]]
const pxBatch  = georef.georefAffineWithTIN(geoBatch)

// Transform using TPS for higher accuracy
const pxTPS = georef.georefTPS([140.13, 39.71])

// Inverse: pixel → geographic
const geo = georef.georefInverseAffineWithTIN([500, 450])
```

---

## Coordinate System Conventions

- **Geographic points** are expressed as `[longitude, latitude]` (x-first).
- **Simple / pixel points** are expressed as `[x, y]`.
- Both arrays must be in the **same order** and have the **same length**; a mismatch throws immediately.

---

## API Reference

### `Crs`

An `Enumify` enum representing the two supported coordinate systems.

| Value | Description |
|-------|-------------|
| `Crs.Geographic` | Geographic coordinates: `[longitude, latitude]` in decimal degrees. Distances are computed using the WGS-84 geodesic model. |
| `Crs.Simple` | 2D Cartesian coordinates: `[x, y]`. Distances are Euclidean. |

```js
import { Crs } from 'manpo-georeflib'
console.log(Crs.Geographic) // Crs { }
```

---

### `PointGeoreferencer`

The main class. Constructs a georeferencer from two parallel arrays of control points.

#### Constructor

```js
new PointGeoreferencer(ctrlPts1, ctrlPts2, crs1, crs2, params)
```

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `ctrlPts1` | `number[][]` | `[]` | Control points in CRS 1, e.g. `[[lng1,lat1], ...]` |
| `ctrlPts2` | `number[][]` | `[]` | Corresponding control points in CRS 2, e.g. `[[x1,y1], ...]` |
| `crs1` | `Crs` | `Crs.Geographic` | Coordinate system of `ctrlPts1` |
| `crs2` | `Crs` | `Crs.Simple` | Coordinate system of `ctrlPts2` |
| `params` | `object\|null` | `null` | Advanced options (see below) |

**Throws** `Error` if `ctrlPts1.length !== ctrlPts2.length`.

##### `params` options

```js
{
  tinOnly: true,   // skip non-TIN triangle data to save memory (disables georefAffineWithTriangleContains)
  forward: {},     // reserved for future per-method options
  inverse: {}      // reserved for future per-method options
}
```

#### Forward transform methods (CRS 1 → CRS 2)

All methods accept either a **single point** `[x, y]` or a **batch** `[[x1,y1], [x2,y2], ...]`.

| Method | Signature | Description |
|--------|-----------|-------------|
| `georefAffineWithTINFallbackTPS` | `(pt, extra?, handle_exception?)` | **(Recommended)** Affine using the TIN inside the control point hull, falling back to TPS for points outside it. Best balance of local accuracy and safe extrapolation. |
| `georefAffineWithTIN` | `(pt, extra?, handle_exception?)` | Affine transform using the Delaunay TIN. Most accurate for interior points. |
| `georefAffineWithTriangleContains` | `(pt, extra?)` | Affine using the triangle that explicitly contains the point. |
| `georefTPS` | `(pt)` | Thin Plate Spline interpolation. Exact at control points. |
| `georefPolynomial` | `(pt, order?)` | Polynomial regression. `order` ∈ {1, 2, 3}, default 1. |

`extra` is an optional object. After the call:
- `extra.inside` — `true` if the point was inside the TIN, `false` if extrapolated.
- `extra.flippedTriangle` — `true` if the chosen triangle has an orientation flip between the two coordinate systems (i.e., the local affine mapping is a reflection). The result is still geometrically correct but the area may be geometrically distorted. **Note:** when CRS 2 is pixel space, whose y axis points down, *every* triangle is flipped — that is a property of the two coordinate systems, not a defect. Use `orientationOutlier` to find genuinely suspect triangles.
- `extra.orientationOutlier` — `true` if the chosen triangle's orientation disagrees with the *majority* of the TIN. Unlike `flippedTriangle`, this ignores a global handedness difference between the two coordinate systems, so it stays `false` for a normal geographic → pixel map. It is a **diagnostic only** and does not change the result: a handful of outliers almost always means a correspondence was entered the wrong way round, and this points you at where.
- `extra.usedFallbackTPS` — set by the `...FallbackTPS` methods only. `true` if the calculation was diverted to Thin Plate Spline because the point fell outside the TIN.

For a **batch** input, each of these is an **array parallel to `pt`** rather than a single value.

#### Inverse transform methods (CRS 2 → CRS 1)

| Method | Signature | Description |
|--------|-----------|-------------|
| `georefInverseAffineWithTINFallbackTPS` | `(pt, extra?, handle_exception?)` | **(Recommended)** Inverse affine using the TIN, with safe fallback to inverse TPS for points outside the hull. |
| `georefInverseAffineWithTIN` | `(pt, extra?, handle_exception?)` | Inverse affine using the TIN. |
| `georefInverseAffineWithTriangleContains` | `(pt, extra?)` | Inverse affine using containing triangle. |
| `georefInverseTPS` | `(pt)` | Inverse TPS. |
| `georefInversePolynomial` | `(pt, order?)` | Inverse polynomial regression. |

#### Errors

All error classes are exported from the package.

| Error | Thrown by | When |
|-------|-----------|------|
| `InsufficientControlPointsError` | TPS, polynomial | Too few control points: TPS needs 3, polynomial orders 1/2/3 need 3/6/10. Properties `required`, `actual`. |
| `SingularMatrixError` | TPS, polynomial | The control points are rank-deficient for the method, e.g. all collinear, or a duplicated point for TPS and higher polynomial orders. Deviations within the rounding of the coordinates (about 4·ε·max\|coordinate\|) count as degenerate. Property `method`. |
| `NoTrianglesError` | TIN, triangle-contains and their `...FallbackTPS` variants | No usable triangle could be built: fewer than 3 points, all collinear or coincident, or (triangle-contains only) every candidate triangle contains another control point, as with a duplicated point. TIN triangles that are degenerate up to the rounding of their coordinates are left out first. Properties `method` (`'TIN'` or `'TriangleContains'`), `actual`. Raised on the first transform call, not by the constructor or `precompute()`. |

The `handle_exception` argument of the TIN methods is deprecated and has no effect (since 0.2.0).

#### Example — checking if a point is inside the TIN

```js
const extra = {}
const result = georef.georefAffineWithTIN([140.13, 39.71], extra)
if (!extra.inside) {
  console.log('Extrapolated (outside TIN):', result)
} else if (extra.flippedTriangle) {
  // The point is inside the TIN but lies in a triangle whose local affine
  // mapping is a reflection (orientation flip between the two CRS).
  // The coordinates are still correct, but consider this a lower-confidence result.
  console.log('Inside TIN (flipped triangle):', result)
} else {
  console.log('Inside TIN:', result)
}
```

#### Example — automatic TPS fallback

```js
const extra = {}
// Safely transform a point, diverting to TPS for edge cases
const result = georef.georefAffineWithTINFallbackTPS([140.13, 39.71], extra)

if (extra.usedFallbackTPS) {
  console.log('Point evaluated via global TPS fallback:', result)
} else {
  console.log('Point evaluated via precise local TIN:', result)
}
```

When the control points describe a fold, the **inverse** direction faces an extra ambiguity: the TIN's image overlaps itself, so a target coordinate can lie in several triangles and have several pre-images. The inverse lookup prefers a triangle whose orientation is preserved. Round trips through a folded region are still not guaranteed to return to the starting point — returning the orientation-preserving pre-image and returning the one the forward pass used are conflicting goals. Outside folded regions round trips are exact.

Points inside the hull always keep the affine result, including inside a flipped triangle. An affine map preserves barycentric coordinates, so a point inside a source triangle always lands inside the corresponding target triangle — a flip changes the orientation, not that containment. A flip means the control points themselves describe a fold, and TPS interpolates those same control points, so it folds too; falling back there would give up the TIN's locality and exactness for nothing. Use `extra.orientationOutlier` to find and fix the offending correspondence instead.

It works on a batch too, deciding per point:

```js
const extra = {}
const results = georef.georefAffineWithTINFallbackTPS([[140.13, 39.71], [0, 0]], extra)
// extra.usedFallbackTPS -> e.g. [false, true], one flag per input point
```

---

### `GeometryLib`

A static utility class for geometric operations. All methods are `static`.

#### Distance

| Method | Description |
|--------|-------------|
| `geoDistance(p1, p2)` | Geodesic distance between two `[lng, lat]` points (metres). |
| `simpleDistance(p1, p2)` | Euclidean distance between two `[x, y]` points. |
| `distance(p1, p2, crs)` | Dispatches to `geoDistance` or `simpleDistance` based on `crs`. |

#### Nearest / Farthest

| Method | Description |
|--------|-------------|
| `nearestPoint(p, pts, crs)` | Returns `[index, point]` of the nearest point in `pts`. |
| `nearestTwoPoints(p, pts, crs)` | Returns the two nearest points. |
| `nearestThreePoints(p, pts, crs)` | Returns the three nearest points. |
| `farthestTwoPoints(pts, crs)` | Returns `[i, j]` indices of the most distant pair. |
| `sortDistance(p, pts, crs)` | Returns `[[idx, dist], ...]` sorted ascending by distance. |

#### Polyline

| Method | Description |
|--------|-------------|
| `distancePointToLinestring(p, l, crs)` | Distance from point to polyline; returns `[dist, nearestPt, segIdx]`. |
| `linearRefPointOnLinestring(p, l1, l2, crs1, crs2, bf)` | Projects `p` from polyline `l1` onto corresponding polyline `l2`. |
| `propOfPointOnLinestring(p, l, segIdx, crs)` | Length proportion `[0, 1]` of `p` along `l`. |
| `pointOfPropOnLinestring(prop, l, crs)` | Point at proportion `prop` along `l`. |

#### TIN / Triangulation

| Method | Description |
|--------|-------------|
| `generateTIN(pts)` | Builds a Delaunay TIN (returns a `Delaunator` instance). |
| `trianglesInTIN(tin)` | Returns all triangles as `[[i,j,k], ...]`. |
| `pointsInTIN(tin)` | Returns all vertices as `[[x,y], ...]`. |
| `triangleCentroid(points)` | Centroid of three points. |
| `centroidsOfTriangles(triangles, pts)` | Centroids of all triangles. |
| `isTriangleContainsPoint(a, b, c, p)` | Returns `true` if `p` is inside or on triangle `abc`. |

#### Affine

| Method | Description |
|--------|-------------|
| `affineParamsOfTriangle(tri1, tri2)` | Computes the 3×3 affine matrix mapping `tri1` → `tri2`. |
| `affineTransformPoint(p, params)` | Applies an affine transform to a point. |
| `affineTransformInversePoint(p, params)` | Applies the inverse affine transform. |

#### Utilities

```js
import { degsToRads, radsToDegs } from 'manpo-georeflib'

degsToRads(180)  // Math.PI
radsToDegs(Math.PI)  // 180
```

---

## 🌍 High-Precision Affine Projections (`ProjectionLib`)

**Warning on Geographic Affine Distortions:**
When you use `Crs.Geographic` with an affine-based method (`georefAffineWithTIN`, `georefPolynomial`, etc.), the library computes the affine matrix directly on the `[lon, lat]` degrees as if they were a flat Cartesian plane. Because 1° of longitude shrinks as you move away from the equator, this introduces affine shear and rotation distortion at high latitudes or across very large map areas.

To avoid this, you can use the built-in `ProjectionLib` to dynamically project your points to **UTM (Universal Transverse Mercator)** meters before applying an affine transform:

```javascript
import { PointGeoreferencer, Crs, ProjectionLib } from 'manpo-georeflib';

// 1. Project your geographic control points to flat UTM meters
const ctrlPtsGeo = [[139.7, 35.6], [139.8, 35.6], [139.7, 35.7]];
const zone = ProjectionLib.getUTMZone(ctrlPtsGeo[0][0]); // Get the zone (e.g., 54)
const ctrlPtsUTM = ctrlPtsGeo.map(p => {
  const metric = ProjectionLib.wgs84ToUTM(p[0], p[1], zone);
  return [metric.x, metric.y];
});

// 2. Setup the Georeferencer using the projected (metric) control points
const ctrlPtsPixel = [[0, 0], [100, 0], [0, 100]];
// Notice we use Crs.Simple for both, since they are both now on flat Cartesian planes!
const georef = new PointGeoreferencer(ctrlPtsUTM, ctrlPtsPixel, Crs.Simple, Crs.Simple);

// 3. To transform a new geographic point, project it first:
const queryLonLat = [139.75, 35.65];
const metricQuery = ProjectionLib.wgs84ToUTM(queryLonLat[0], queryLonLat[1], zone);
const pixelResult = georef.georefAffineWithTIN([metricQuery.x, metricQuery.y]);
```

### `ProjectionLib` API

- **`ProjectionLib.getUTMZone(lon)`**: Returns the standard UTM zone (1-60).
- **`ProjectionLib.wgs84ToUTM(lon, lat, [zone])`**: Converts WGS84 degrees to UTM meters. Returns `{ x, y, zone, isNorthernHemisphere }`.
- **`ProjectionLib.utmToWGS84(x, y, zone, isNorthernHemisphere)`**: Converts UTM meters back to `[lon, lat]` degrees.

---

## Transform Methods Comparison

Benchmarked on 980 points with 20 control points (Geographic → Simple CRS):

| Method | Notes |
|--------|-------|
| `georefAffineWithTINFallbackTPS` | Recommended default. TIN speed and accuracy inside the control point hull, TPS smoothness outside it. |
| `georefAffineWithTIN` | Fastest execution for localised, well-sampled maps. Linear extrapolation outside the hull can be extreme. |
| `georefTPS` | Highest accuracy. Heavily optimized with shared LU matrix decomposition for fast batch processing. |
| `georefPolynomial` | Fastest to construct upfront. Accuracy degrades with order ≥ 2 outside the control point hull. |

---

## Building for Browsers

If you're using this library via an npm bundler (Webpack, Vite, Rollup, etc), you don't need to do anything — importing from `manpo-georeflib` automatically resolves the ES module `index.js` and lets your bundler tree-shake and optimize it.

If you need a standalone `<script>` tag version for the browser:

```bash
npm run build   # produces dist/bundle.js (UMD format, ~300KB)
```

---

## Testing

```bash
npm test
```

This runs the three self-contained suites:

| File | Covers |
|------|--------|
| `test-fixes.js` | `GeometryLib` regression tests (segment distance, similar points, triangle lookup, …) |
| `test-tin-fallback-tps.js` | `georefAffineWithTINFallbackTPS` / `georefInverseAffineWithTINFallbackTPS` — routing, batch semantics, the `extra` metadata contract, and global-handedness handling |
| `test-georeflib.js` | End-to-end across every transform family, driven by `test-data-sample.json` |
| `test-projection.js` | `ProjectionLib` UTM round-trips (`node:test`) |

To run the end-to-end suite against your own control points, pass a data file in the same map/correspondence JSON format:

```bash
node test-georeflib.js ./my_control_points.json
```
