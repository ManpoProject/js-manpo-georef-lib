# manpo-georef-lib Internal Architecture (JavaScript)

This document describes the internal structure, geometric paradigms, and logic implemented natively in the JavaScript `manpo-georeflib` repository. It provides insight into the mathematical approach the library uses to align geographic spaces.

## Core Concepts

The `PointGeoreferencer` class (located in `index.js`) is the primary interface. It binds an array of source Geographic/Map control points into mathematical projections targeting a second set of Plan/Pixel points (or vice-versa). 

There are three primary georeferencing algorithms evaluated by this library:
1. **Affine Triangulated Irregular Network (TIN)**
2. **Thin Plate Spline (TPS)**
3. **Polynomial (1st, 2nd, and 3rd order)**

---

## 1. Affine TIN 

Using the `delaunator` library, the framework evaluates the user-supplied control points and generates a non-overlapping mosaic of triangular meshes (Delaunay triangulation). To transform a coordinate dynamically across a grid, the logic follows this workflow:

### Triangle Extent Evaluation
When a coordinate is supplied to `georefAffineWithTIN`:
1. The script first filters for the bounding boxes (`[minX, minY, maxX, maxY]`) of each triangle.
2. If the point falls inside a bounding box, it executes a rigorous Barycentric Point-in-Triangle coordinate test (`isPointInTriangle`).
3. Once the matching triangle is confirmed, the system calculates the geometric inverse affine transformation matrix using elements `{a, b, c, d, e, f}`. These constants dictate exactly how the localized geometry shears and translates from `CRS_1` (e.g. Map) onto `CRS_2` (e.g. Pixel).

Because JavaScript utilizes powerful JIT (Just-In-Time) compilation execution, iterating rigorously through simple arrays and bounds-checks runs extremely efficiently without requiring specialized spatial boundary trees for localized scales.

### Degenerate triangles

Delaunator triangulates the control points exactly as stored. Points that are collinear in decimal — a straight road digitised at even steps, say — are off the line by a few ulps once parsed, and Delaunator then builds sliver triangles out of that rounding noise. An affine transform fitted to a sliver is meaningless: in 0.2.0 such a TIN mapped its own control points hundreds of pixels wrong.

Since 0.2.1 every Delaunay triangle whose height is within input rounding in **either** CRS is dropped (`GeometryLib.isTriangleDegenerate`: |(b − a) × (c − a)| / longest edge ≤ 4·ε·max|coordinate|). The test uses both CRS because the forward and inverse directions share one triangle list, and the inverse needs a sound triangle in CRS 2. If no triangle survives, the TIN methods throw `NoTrianglesError`. The dropped triangles are kept in `georefTIN1DegenerateTriangles` for diagnostics.

### Out-of-bounds Extrapolation
If a point evaluates to be completely outside the Delaunay triangular mesh structure (extrapolation):
- The library enters fallback tracking by calculating the geometric distance between the point and the centroids of all available triangles.
- The geometrically nearest triangle boundary acts as the local affine frame to drag the extrapolated coordinate outward relative to the map scale.

*(Depending on the Map CRS flag, the distance computation natively selects Euclidean metrics or employs the `geographiclib-geodesic` implementation to accurately measure Earth's curvature when scanning distances).*

### TPS Fallback for Extrapolation

Reusing a single edge triangle's affine frame is only a reasonable approximation close to the hull. Far outside it — or when that edge triangle is a sliver, or its mapping flips orientation between the two CRS — the linear extrapolation compounds the triangle's local distortion and the result can diverge sharply.

`georefAffineWithTINFallbackTPS` (and its inverse) therefore delegate to Thin Plate Spline whenever the query point falls outside the TIN, and keep the affine result whenever it falls inside.

Orientation deliberately plays no part in that decision. An affine map preserves barycentric coordinates, so a point inside a source triangle always lands inside the corresponding target triangle; a flip changes the orientation of the cell, not the containment of the point. What a flip does mean is that the control points themselves describe a fold, and TPS is no cure for that — it interpolates the same control points and folds as well, merely smoothly. Falling back there would surrender the TIN's locality and its exactness at the control points in exchange for nothing.

Orientation is still measured, but only as a diagnostic, and the naive measurement is misleading. Comparing a triangle's signed area between the two CRS detects a reflection, but when CRS 2 is image space — whose y axis points down — the reflection is global: **every** triangle changes sign, which is ordinary. Reporting that would drown the signal in noise. The library therefore compares each triangle against the *majority* orientation of the TIN and reports only the dissenting minority through `extra.orientationOutlier`, which is almost always the fingerprint of a correspondence entered the wrong way round. TPS is fitted globally over all control points, so it degrades smoothly rather than inheriting one triangle's geometry. Inside a well-formed triangle the TIN path is kept unchanged, preserving its local accuracy. The decision is made per point, so a batch may mix both.

---

## 2. Assured Reciprocity in Inverse TIN

A substantial conceptual challenge with map warping lies in mapping mapping **Target CRS (plan/pixel) → Source CRS (geo)**. 
Because raster maps often contain inherent linear distortions and curves, re-calculating a brand new `delaunator` mesh purely on the output coordinates could create entirely overlapping or disconnected shapes compared to the Forward TIN.

To guarantee perfect mathematical round-trip consistency:
The library does **not** rely on `delaunator` for inverse coordinate arrays.
Instead, it constructs the Inverse TIN explicitly copying the vertex triangle index arrays of the Forward TIN mapping. Thus, if control point indices `[2, 7, 10]` formed the structural skeleton mapping coordinate X to Y, those exact same anchors seamlessly revert Y back to X.

### Overlap in the Inverse Direction

Shared topology makes the two directions agree on *which* triangles exist, but it cannot make the inverse lookup unambiguous. A Delaunay tessellation does not overlap in the space it was built from, so a forward query lands in exactly one triangle. The inverse query searches the TIN's *image*, and that image folds wherever the control points describe a fold — there a single target coordinate lies inside several triangles at once and has several pre-images.

Faced with that choice the library prefers a triangle whose orientation is preserved, accepting a flipped one only once the search has confirmed that no unflipped triangle contains the point. An orientation-preserving cell is the more defensible reading of an ambiguous inverse.

This does not rescue round-trip consistency inside a fold, and cannot: returning the orientation-preserving pre-image conflicts with returning the one the forward pass used, and a stateless inverse cannot honour both. A fold is a defect in the control points, and the only real repair is to fix the correspondence that caused it — which `extra.orientationOutlier` is there to locate. Outside folded regions round trips remain exact. 

---

## 3. Thin Plate Spline (TPS)

TPS constructs a matrix-driven algorithm to establish "bending energy." 
Imagine pegging down a flexible rubber sheet strictly at the control points—they match exactly. Between the points, the equation relaxes constraints smoothly, forming organic, globalized warping without sharp triangular boundaries.

The core math uses the separation difference `r` between coordinates to build an evaluated Kernel matrix:
$$K(r) = r^2 \ln(r^2)$$ 

The block system $\begin{bmatrix}K & P\\ P^T & 0\end{bmatrix}$ is solved with `mathjs`'s `lup`/`lusolve`.

#### Singularity check

Since 0.2.1 the check is geometric. The TPS system is nonsingular exactly when the control points are pairwise distinct and not all collinear, so these two conditions are tested directly, with the same input-rounding allowance as the TIN and polynomial checks (see *Errors for degenerate input*). Points closer than 4·ε·M coincide, and collinearity is the order-1 polynomial rank check. The pivot check described next was the 0.2.0 mechanism and remains as a guard. On its own it could not apply the allowance consistently, because the TPS pivots respond to a deviation roughly quadratically.

mathjs treats any |x| ≤ 1e-15 as zero, and with a zero right-hand side `lusolve` silently picks 0 for a singular row instead of throwing, so collinear control points used to produce a degenerate fit. Before solving, the library therefore checks the rank explicitly. The raw TPS matrix mixes blocks of very different magnitude: kernel entries grow like s²·log s² with the point spread s, while the affine block holds 1 and the raw coordinates. No pivot tolerance on it is scale-independent. The rank is unchanged by translating the points and scaling them uniformly, so the check factorises a copy built from the points centred on their mean and divided by their largest deviation over both axes. A pivot of that LU is treated as zero when |pivot| ≤ N·ε·max|pivot| (N = n + 3), the numpy/LAPACK `matrix_rank` default. On failure `SingularMatrixError` is thrown. The solve itself still uses the original system, so TPS results are those of earlier versions.

---

## 4. Polynomial Transform Integration

Under standard `georefPolynomial`, the system maps the $N$-th degree regression logic (Orders 1, 2, or 3).
Unlike TPS constraints which enforce 100% precision onto the control points, polynomials perform generalized surface regression.

- While polynomial logic struggles at localized fidelity on complex maps with heavily skewed edges, it is extremely resource-light to translate due to the simplicity of polynomial geometry scaling variables. 

### Conditioning (since 0.2.0)

Monomials of raw longitude/latitude (≈ 140, 35) are nearly linearly dependent: a third-order design matrix contains columns like x³ ≈ 2.7·10⁶ next to the constant 1. Up to 0.1.7 the library solved the normal equations AᵀA, which squares that condition number, and forward order 2 and 3 fits on geographic inputs were dominated by rounding error. JavaScript and Python disagreed by up to ~100%.

The fit now proceeds in two steps:

1. **Normalisation.** Each source axis is centred on its mean and divided by its largest absolute deviation, so the normalised coordinates lie in [−1, 1]. The centre and scale are stored with the coefficients (`{x, y, center, scale}`) and applied again in `_applyPolynomial`. Coefficients without them, from older versions, are applied to raw coordinates.
2. **Householder QR** (`householderLeastSquares`, plain JavaScript) on the design matrix itself, not on AᵀA. The diagonal of R doubles as the rank check: if any |R_kk| ≤ max(max(m, N)·ε, 4·noise)·max|R_jj|, `SingularMatrixError` is thrown. `noise` (since 0.2.1) is one input ulp in the normalised coordinates, ε·max|x_k| / scale_k, largest over the two axes.

The exact operation order of both steps is documented in `index.js`, because the Python and Swift ports reproduce it bit for bit.

---

## Errors for degenerate input

| Situation | Error |
|-----------|-------|
| Fewer points than TPS (3) or polynomial order 1/2/3 (3/6/10) needs | `InsufficientControlPointsError` |
| Rank-deficient TPS or polynomial system (collinear points, duplicates) | `SingularMatrixError` |
| No usable triangle for TIN or triangle-contains | `NoTrianglesError` |

**Rounding allowance (since 0.2.1).** A coordinate x is stored with an error of up to ε·|x|/2, so points that are collinear, coincident or on one conic in decimal are off by about ε·M after parsing (M the largest |coordinate|). All three methods treat deviations up to 4·ε·M as zero. Measured over thousands of rounded collinear point sets, rounding alone never exceeded 0.85·ε·M, so the factor 4 leaves a margin while accepting anything that deviates by more than a few ulps. The same rule makes the methods agree: before 0.2.1, eight points collinear in decimal at longitude 140 were rejected by TPS and polynomial order 2, yet slipped through polynomial order 1 and produced sliver triangles in the TIN.

Delaunator returns no triangles for fewer than 3 points or for collinear/coincident points, and the TIN drops triangles that are degenerate up to rounding. Triangle-contains additionally rejects every candidate triangle that contains another control point, so a duplicated control point empties it even when the TIN is fine. Both conditions are detected on the first transform call, never in the constructor or `precompute()`, so a georeferencer used only for TPS or polynomials still works. The `...FallbackTPS` methods do not fall back in this case, because TPS cannot be fitted to such points either.

---

## 5. Lazy Initialization 

Calculations like Delaunay triangle allocation and Math.js LU solving command specific CPU overhead.
The `PointGeoreferencer` object operates on a **Lazy Initialization Strategy**. 
Calling `new PointGeoreferencer()` computes practically nothing. This allows users to declare instances cleanly across large web applications. Internal computation matrices are exclusively constructed strictly when `georefAffineWithTIN()` or `georefTPS()` natively invoke logic requests. 
To bypass initial-computation lag in runtime benchmarks or UI loading states, the `precompute()` method manually preloads and solves all arrays before testing operations launch.
