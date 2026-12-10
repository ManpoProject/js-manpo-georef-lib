# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

---

## [0.2.1] — 2026-12-10

Control points that are degenerate only up to the rounding of their coordinates were not
handled consistently in 0.2.0. Example: eight points collinear in decimal at 0.001° steps
near longitude 140, which are off the line by ~1e-14° once parsed (the Swift port's
`near-collinear-lonlat` fixture). TPS and polynomial order 2 rejected them, but:

- the TIN built sliver triangles from the rounding noise and returned wrong values without
  an error — control point [140, 35] mapped to [-880, -248] instead of [100, 500], and
  points off the line went to ~1e12;
- the inverse TIN threw mathjs's untyped `Error: Cannot calculate inverse, determinant is zero`;
- polynomial order 1 passed its rank check and sent y to ~1e10 away from the line.

0.1.7 behaved the same for the TIN and polynomial order 1; this was not introduced by 0.2.0.
For every other input the outputs of all methods are unchanged: all fixture datasets were
compared against 0.2.0 value by value.

### Fixed

- **One criterion for "degenerate up to rounding".** A coordinate x is stored with an error of
  up to ε·|x|/2, so a deviation of about ε·M (M the largest |coordinate|) is rounding, not
  geometry. All degeneracy tests now treat deviations up to **4·ε·M** as zero. Over thousands of
  rounded collinear point sets, rounding alone never exceeded 0.85·ε·M in any of the tests,
  while configurations that deviate by more than a few ulps of their coordinates are still
  accepted. For lon/lat at longitude 140 the boundary is about 1e-13°, roughly 10 nm.
  - **TIN:** Delaunay triangles whose height is within that allowance in either CRS are dropped
    (`GeometryLib.isTriangleDegenerate`, new). Both directions keep sharing one triangle list.
    If none is left, the TIN methods throw `NoTrianglesError`; otherwise the remaining
    triangles are used as usual. The dropped triangles are listed in the new diagnostic field
    `georefTIN1DegenerateTriangles`.
  - **Inverse TIN:** a zero determinant can no longer reach mathjs once degenerate triangles are
    dropped. Should mathjs still fail to invert a triangle, the error is rethrown as
    `SingularMatrixError` (method `'TIN'`) instead of the raw mathjs `Error`.
  - **Polynomial:** the rank check's tolerance is now max(N·ε, 4·noise) × max|R_jj|, where noise
    is one input ulp in the normalised coordinates (ε·max|x_k| / scale_k, largest over the two
    axes). Order 1 now rejects the example above.
  - **TPS:** the system is nonsingular exactly when the points are distinct and not all
    collinear, so these are now tested directly: two points closer than 4·ε·M coincide, and
    collinearity uses the order-1 polynomial check. The pivot check of 0.2.0 stays as a guard.
    Testing the TPS matrix's pivots against the allowance would be inconsistent, because they
    respond roughly quadratically to a deviation. TPS outputs are unchanged.

- **Correction to the 0.2.0 notes.** They said that points collinear in decimal but not after
  rounding "are a valid, if extremely ill-conditioned, configuration". That was only true of
  polynomial order 1; TPS and order 2 already rejected them. All methods now reject them.

### Added

- `GeometryLib.isTriangleDegenerate(a, b, c)`.
- `PointGeoreferencer#georefTIN1DegenerateTriangles` (diagnostic).

### Not changed

- Triangle-contains keeps its own absolute collinearity test (`< 1e-10` on the cross product).
  Changing it would change triangle-contains results on existing data.

---

## [0.2.0] — 2026-12-09

Issues found while porting the library to Swift. **Polynomial outputs change** (see *Changed*),
and several inputs that used to crash with a `TypeError`, or silently return a degenerate fit,
now throw a meaningful error. TPS, TIN and triangle-contains results are unchanged for every
input that worked before: they were verified byte-for-byte against 0.1.7 on all fixture datasets.

### Fixed

- **`GeometryLib.nearestTriangleInTIN` always threw a `TypeError`.** It passed the
  `[index, triangle]` pairs from `trianglesIncludeVertexIndexInTIN` straight to
  `trianglePointsInTIN`. It now delegates to `nearestTriangleIndex(p, trianglesInTIN(tin),
  pointsInTIN(tin), crs)` and returns the triangle index, as documented.

- **Empty triangulations no longer crash with a `TypeError`.** With fewer than 3 control points,
  all of them collinear or coincident, or a triangle-contains set that comes out empty (a
  duplicated control point is enough), `georefTriangleForPoint` read `distArr[0]` of an empty
  array. Every TIN, TIN-with-TPS-fallback and triangle-contains method now throws the new
  **`NoTrianglesError`** instead (`method` is `'TIN'` or `'TriangleContains'`, `actual` is the
  number of control points). The error is raised on the first transform call, not by the
  constructor or `precompute()`, so a georeferencer that only uses TPS or polynomials is
  unaffected. The `...FallbackTPS` methods do not try TPS in this case, because TPS cannot be
  fitted to such points either. `GeometryLib.georefTriangleForPoint`, `nearestTriangleIndex` and
  `nearestTriangleInTIN` throw `NoTrianglesError` for an empty triangle list.

- **Singular systems are now reported as `SingularMatrixError`.** mathjs treats |x| ≤ 1e-15 as
  zero, and with a zero right-hand side `lusolve` silently "chooses 0" for a singular row instead
  of throwing. For example, TPS on the collinear points (0,0), (1,1), (2,2), (3,3) returned the
  degenerate fit (x, y) → (10x, 10x). Both fits now check rank explicitly: a pivot is treated as
  zero when |pivot| ≤ N·ε·max|pivot|, with N = max(rows, cols) and ε = 2⁻⁵² (the numpy/LAPACK
  `matrix_rank` default).
  - *TPS:* the check runs on an LU of the TPS system built from the source points centred on
    their mean and divided by their largest deviation over both axes. The raw system mixes
    blocks whose magnitudes differ by s²·log s², so no tolerance on it is scale-independent:
    valid configurations spread over 10⁶ units would have been rejected. The solve itself still
    uses the original system, so TPS outputs are unchanged. The extra factorisation roughly
    doubles the one-off cost of fitting TPS.
  - *Polynomial:* the check runs on the diagonal of R from the QR factorisation (see below).
    This newly rejects rank-deficient inputs that used to "fit", e.g. a duplicated source point
    with exactly 6 points at order 2.
  - The check detects rank deficiency as it exists after the inputs are rounded to doubles.
    Points that are collinear in decimal but not after rounding (e.g. a 0.001° step at
    longitude 140) are a valid, if extremely ill-conditioned, configuration. *(Inaccurate:
    see the correction under 0.2.1.)*

### Changed

- **Polynomial fits are now well conditioned — results change.** 0.1.7 solved the normal
  equations AᵀA of monomials of the raw coordinates. On lon/lat (≈ 140, 35) order 2 and 3 were
  close to the limit of double precision: against an exact rational least-squares solution,
  forward results were off by up to 1.5e-3 (order 2) and 1.2 (order 3) times the target range on
  the sample data, and by up to 82× on the Swift port's fixtures. JavaScript and Python
  disagreed by up to ~100%. Now each source axis is centred on its mean and divided by its
  largest absolute deviation, and the least-squares problem is solved by Householder QR on the
  design matrix. All fixture datasets agree with the exact solution to ≤ 1e-9 relative.
  - Order 1 and the inverse direction (pixel inputs) move only at the 1e-7 to 1e-12 level; forward
    orders 2 and 3 on geographic inputs change substantially, towards the correct answer.
  - Fitted coefficients (`params.forward.poly[order]`, `params.inverse.poly[order]`) now also carry
    `center` and `scale`, and are expressed in the normalised coordinates. Coefficients without
    them, e.g. passed through the constructor's `params` from an older version, are still
    applied to the raw coordinates as before.
  - The exact operation order of the normalisation and of `householderLeastSquares` is documented
    in `index.js`, so the Python and Swift ports can reproduce it bit for bit.

- **Dependencies pinned to exact versions** for reproducible numbers: `delaunator` 5.0.1,
  `mathjs` 15.2.0, `geographiclib-geodesic` 2.1.1, and `robust-predicates` 3.0.2 (delaunator's
  predicate library, now a direct dependency so that npm resolves the pinned version for it).
  These are the versions the lockfile already used. With caret ranges a fresh install picked up
  mathjs 15.3.0 (`lup` switched from `equalScalar` to `isZero`) and geographiclib-geodesic 2.2.0
  (one branch of `Inverse` changed).

### Added

- `NoTrianglesError` (exported).
- `householderLeastSquares(A, rhs)` (exported for the ports' cross-checks; not part of the stable API).

### Deprecated

- The `handle_exception` argument of `georefAffineWithTIN`, `georefInverseAffineWithTIN` and their
  `...FallbackTPS` variants. Its only branch (a TIN triangle without affine parameters) could
  never run: every TIN triangle has parameters, and an empty TIN now throws `NoTrianglesError`.
  The argument is still accepted and ignored; the dead branch was removed.

---

## [0.1.7] — 2026-09-10

### Security

- **All 11 reported vulnerabilities resolved** (`npm audit`: 0 remaining). Of these, only
  `mathjs` was actually reachable by consumers — it is a runtime dependency and is bundled
  into `dist/bundle.js`. The rest were build-time only.

  | Package | Before | After | Reached consumers? |
  |---------|--------|-------|--------------------|
  | mathjs | 14.6.0 | 15.2.0 | yes — bundled |
  | lodash | 4.17.21 | 4.18.1 | yes, but unaffected: the advisories cover `_.template`, `_.unset` and `_.omit`, and only `lodash/sum.js` is imported |
  | browserslist | 4.25.2 | 4.28.9 | no — devDependency of webpack and babel |
  | webpack | 5.101.1 | 5.110.3 | no |
  | ajv | 8.17.1 | 8.20.0 | no |
  | fast-uri | 3.0.6 | 3.1.7 | no |

  `serialize-javascript` and `terser-webpack-plugin`, both flagged, left the dependency tree
  entirely with the webpack upgrade.

### Changed

- **mathjs upgraded across a major version (14 → 15).** Only `transpose`, `multiply`, `lup`
  and `lusolve` are used, and none changed. Verified before merging by capturing the output of
  every transform family — TPS, TIN, TIN-with-TPS-fallback, polynomial orders 1–3, and the two
  inverse directions — against the sample control points on both versions: the results are
  **byte-for-byte identical**, so no numerical drift was introduced.

- `dist/bundle.js` shrank from 303,281 to 292,381 bytes as a result of the upgrades.

### Removed

- **`uuid` dropped from dependencies.** It was never imported anywhere in the library. Removing
  it also cleared one of the reported advisories.

---

## [0.1.6] — 2026-08-21

### Fixed

- **The inverse TIN lookup no longer returns a folded-over triangle when a sound one
  contains the point.** Triangles cannot overlap in the space they were triangulated in, but
  the *image* of a TIN can fold over itself, and the inverse direction searches that image.
  Where control points describe a fold, a target coordinate can sit inside several triangles
  at once. `GeometryLib.georefTriangleForPoint` returned whichever it reached first by
  centroid distance, which on a folded fixture was an orientation-flipped cell 275 times out
  of 534 — in every one of those cases an unflipped triangle contained the point too.
  It now defers a flipped candidate until the search has established that no unflipped one
  contains the point, and `georefInverseAffineWithTIN` supplies the flipped set so the
  inverse direction benefits. The forward direction deliberately does not: its triangles are
  a Delaunay tessellation of CRS 1 and cannot overlap, so there is never a choice to make.

  **Trade-off.** Round-trip consistency inside a folded region gets *worse*, not better: on
  the same fixture, exact round trips fell from 249/400 to 210/400. This is unavoidable. In a
  folded region a target coordinate has several pre-images, and returning the
  orientation-preserving one conflicts with returning the one the forward pass happened to
  use. A stateless inverse cannot satisfy both. Regions without flipped triangles are wholly
  unaffected — with no flipped triangles the lookup is bit-for-bit what it was.

### Changed

- `GeometryLib.georefTriangleForPoint` takes an optional sixth argument, `flippedIndices`.
  Omitting it reproduces the previous behaviour exactly.

---

## [0.1.5] — 2026-08-21

### Added

- **`georefAffineWithTINFallbackTPS` and `georefInverseAffineWithTINFallbackTPS`.**
  Hybrid transforms that use the TIN affine inside the control point hull and fall back to
  Thin Plate Spline when the query point is outside the TIN or lands in a flipped triangle.
  TIN extrapolation inherits the affine parameters of a single edge triangle, which for sliver
  or orientation-flipped triangles can throw the result off by a large margin; TPS extrapolates
  smoothly and globally. Both accept single points and batches, and report the decision per
  point via `extra.usedFallbackTPS`.

  `handle_exception` defaults to `false` on these methods (rather than `true` as on
  `georefAffineWithTIN`), so a degenerate triangle also routes to TPS instead of to the
  nearest-containing-triangle affine.

- **Batch `extra` now reports every metadata key**, not just `inside`. `extra.flippedTriangle`
  and `extra.usedFallbackTPS` are returned as arrays parallel to the input points, matching the
  existing behaviour of `extra.inside`. Single-point behaviour is unchanged.

- **`extra.orientationOutlier`** on `georefAffineWithTIN` / `georefInverseAffineWithTIN` and the new
  fallback methods. `true` when a triangle's orientation disagrees with the majority of the TIN.

- **New test suites.** `test-tin-fallback-tps.js` (52 assertions) covers fallback routing, batch
  semantics, the `extra` metadata contract, global-handedness handling, and backward compatibility
  of the existing batch `extra.inside` array. `test-data-sample.json` was added as a committed
  fixture for the end-to-end suite.

### Fixed

- **The TPS fallback triggers on containment alone**, not on triangle orientation. Two earlier
  designs were wrong here. Keying it off `extra.flippedTriangle` diverted **100%** of interior
  points to TPS for any geographic → pixel map, because a downward pixel y axis flips every
  triangle (measured: 15/15 triangles flagged, 415/415 interior queries diverted) — the local TIN
  accuracy the method exists to provide was silently discarded. Keying it off orientation at all is
  also unnecessary: an affine map preserves barycentric coordinates, so a point inside a source
  triangle always lands inside the corresponding target triangle, flipped or not. A flip means the
  control points describe a fold, and TPS interpolates the same control points, so it folds too —
  falling back trades away the TIN's locality and exactness for no gain.

  The rule is now simply: inside the TIN → affine; outside → TPS; no usable affine params
  (degenerate triangle) → TPS.

  `extra.flippedTriangle` keeps its original v0.1.3 meaning and is unchanged.

- **`npm test` now runs.** It previously pointed only at `test-georeflib.js`, which imported
  `test_data.json` and `./models/*` — neither present in the repository — so the script always
  failed. That file is now self-contained (the `models/` classes only reshaped JSON into two
  coordinate arrays, now done inline), ships with a committed fixture, carries real assertions
  instead of `console.log` output, and accepts a data path argument for real datasets.

- **The published package no longer ships the test suite.** With no `files` field, every test
  file, the fixture, the benchmark and the build config were included — 16 files, 485 kB unpacked.
  The package now carries only `index.js`, `dist/`, and the docs: 8 files, 406 kB.

- **`dist/bundle.js.LICENSE.txt` is now tracked.** The committed bundle has referenced it via
  `/*! For license information please see bundle.js.LICENSE.txt */` since v0.1.1, but the file was
  never committed, so the reference 404'd on unpkg/jsDelivr and the bundled MIT attribution for
  decimal.js was missing from the distribution.

---

## [0.1.4] — 2026-03-06

### Fixed

- **`georefInverseAffineWithTIN` now uses the same triangle connectivity as the forward TIN.**
  Previously, the inverse TIN ran a separate Delaunay triangulation on `ctrlPts2`, producing
  different triangle connectivity. This caused points mapped forward via triangle A to be
  mapped back via a different triangle B, leading to visually incorrect results (the transformed
  point landing outside the expected triangle). The inverse TIN now reuses the forward TIN's
  triangle indices, with centroids recomputed in `ctrlPts2` space and affine parameters
  computed in the reverse direction.

---

## [0.1.3] — 2026-03-06

### ⚠️ Breaking Change

- **`georefAffineWithTIN` and `georefInverseAffineWithTIN` argument order changed.**
  The `extra` object is now the **second** argument (moved before `handle_exception`):
  ```js
  // Before (v0.1.2 and earlier)
  georef.georefAffineWithTIN(pt, handle_exception, extra)

  // After (v0.1.3+) — extra is now 2nd
  georef.georefAffineWithTIN(pt, extra, handle_exception)
  ```
  If you were passing only `pt` with no extra arguments, nothing changes.

### Added

- **`extra.flippedTriangle`** flag on `georefAffineWithTIN` and `georefInverseAffineWithTIN`.
  Set to `true` when the point falls inside a TIN triangle whose local affine mapping
  performs an orientation flip (reflection) between the two coordinate systems.
  The transformed coordinates are still geometrically correct; this flag is informational.
- **`GeometryLib.flippedTriangleIndices(triangles, vertices1, vertices2)`** — new static
  helper that returns a `Set<number>` of triangle indices whose signed areas differ in
  sign between the two coordinate spaces.
- **`PointGeoreferencer.georefTIN1FlippedIndices`** and **`georefTIN2FlippedIndices`** —
  public `Set<number>` fields populated by `_computeForwardTIN` / `_computeInverseTIN`
  respectively, listing the indices of flipped triangles.

---

## [0.1.2] — 2026-03-03

### Fixed
- Fixed an issue where `dist/bundle.js` was accidentally excluded from the NPM registry publication due to `.gitignore` rules.

---

## [0.1.1] — 2026-03-02

### Added
- **`ProjectionLib`**: Lightweight Map Projection Utilities.
  - Adds `wgs84ToUTM(lon, lat, zone)` and `utmToWGS84(x, y, zone, isNorthernHemisphere)` to allow users to pre-project geographic coordinates to a flat metric Cartesian plane.
  - This provides an explicit workflow to completely avoid affine transformation rotation/shear distortions when georeferencing over high latitudes or very large map areas.

---

## [0.1.0] — 2026-03-02

### Added

- `InsufficientControlPointsError` — exported typed error thrown when too few control points are supplied for the requested transform (TPS ≥ 3, Polynomial order 1/2/3 ≥ 3/6/10).
- `SingularMatrixError` — exported typed error thrown when the LU decomposition of the control-point matrix fails due to collinear or coincident points.
- `PointGeoreferencer.precompute()` — public method that forces all TIN and triangle data to be computed upfront. Returns `this` for chaining. Recommended for realtime usage where the very first transform call must be fast:
  ```js
  const georef = new PointGeoreferencer(...).precompute()
  ```
- `degsToRads` and `radsToDegs` are now **exported** and can be imported directly by consumers.
- Comprehensive `README.md` with installation, quick-start example, coordinate conventions, full API reference, and benchmark summary.

### Changed

- **`PointGeoreferencer` constructor is now O(1)** — TIN construction (Delaunay triangulation, centroid calculation, affine parameter matrices) is deferred until the first call to the corresponding transform method (`_computeForwardTIN`, `_computeInverseTIN`, `_computeForwardTriangles`, `_computeInverseTriangles`). Use `precompute()` to restore the original eager behaviour.
- **`nearestPoint`** now runs an O(N) linear scan to find the minimum instead of a full O(N log N) sort — no temp array allocated.
- **`georefTriangleForPoint`** uses a two-phase approach: O(N) fast-path checks only the nearest centroid's triangle first; falls back to a sorted scan only for boundary/exterior points.
- **`farthestTwoPoints` (Simple CRS)** compares squared distances instead of calling `Math.hypot`, avoiding N(N-1)/2 square-root computations.
- **`_calculateTPSCoefficients` and `_calculatePolynomialCoefficients`** now call `lup(M)` once and reuse the LU decomposition for both `lusolve` calls, halving the decomposition work.
- **`affineTransformInversePoint`** caches the matrix inverse in a `WeakMap` keyed on the params matrix — repeated calls on the same triangle are ~free.
- **`centroidsOfTriangles`, `sortDistance`, `trianglePointsInTIN`, `affineParamsOfTIN`, `trianglesInTIN`, `affineParamsOfTriangles`** rewritten from `let res=[]; forEach(push)` to idiomatic `.map()`.
- **`PointGeoreferencer` constructor JSDoc** for `crs1` / `crs2` corrected (previously copy-pasted "buffer range" description).
- **`tinOnly` null-checks** simplified: `!== null && === false` → `=== false` (4 occurrences).
- **Batch-dispatch boilerplate** extracted into a single private `_batchOrSingle(pt, extra, fn)` helper used by all four affine transform methods, removing ~80 lines of duplicated code.
- **TPS kernel** replaced `mathjs.pow(mathjs.norm([dx,dy]), 2)` with `dx*dx + dy*dy` and `Math.log(r_sq)` — removes the mathjs call overhead entirely.
- **`propOfPointOnLinestring`** caches the `lodash.sum` result for segment lengths (called once, not twice).

### Fixed

- **`geoDistancePointToSegmentArc`** — fixed undefined variable references and incorrect degrees/radians conversion.
- **`getSimilarPoint`** — fixed call to non-existent internal method and incorrect 2D cross-product computation.
- **`trianglesInTIN`** — loop condition was `i < len - 2` (off-by-one), now `i < len` — last triangle was silently dropped.
- **`nearestPointOnSegment`** — added degenerate-segment guard (`if (som === 0) return p1`) to prevent returning `[NaN, NaN]` when `p1 === p2`.
- **`isTriangleContainsPoint`** — removed redundant array rebuilding; passes original arrays directly to `isPointInTriangle`.
- **`georefTriangleForPoint`** — removed debug `console.log` calls from the hot path.
- **`package.json` test script** — removed erroneous `&& exit 1` that caused all test runs to report failure even on success.
- **`_applyPolynomial`** — unsupported `order` value now throws `RangeError` instead of silently returning `null`.
- All `console.error` / `console.warn` + `return false` patterns in the solver methods replaced with typed throws (`InsufficientControlPointsError`, `SingularMatrixError`).

### Removed

- Unused `mathjs` imports: `norm`, `pow`, `log` (eliminated by TPS kernel rewrite).
- Dead commented-out code blocks throughout `index.js`.
- `Vetices` typos (renamed to `Vertices` internally).

### Performance (20 control points, 980 test points, Geographic → Simple CRS)

| Method | Before | After | Improvement |
|--------|--------|-------|-------------|
| `new PointGeoreferencer()` | ~2.5 ms | ~0 ms (lazy) | instant |
| `new PointGeoreferencer().precompute()` | ~2.5 ms | ~1.8 ms | ~28% faster |
| `georefAffineWithTIN` | 75 ms | 43 ms | ~43% faster |
| `georefTPS` | 8 ms | 0.6 ms | ~92% faster |
| `georefPolynomial(order=1)` | 8.5 ms | 6.2 ms | ~27% faster |

---

## [0.0.13b] — prior baseline

See git tag `v0.0.13b` for the state of the library before this refactoring session.
