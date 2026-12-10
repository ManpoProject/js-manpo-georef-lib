import GeographicLib from 'geographiclib-geodesic'
import Delaunator from 'delaunator'
import lodashsum from 'lodash/sum.js'
import * as mathjs from 'mathjs'
import { lusolve, lup, multiply, transpose } from 'mathjs'
import { Enumify } from 'enumify'

const geodesic = GeographicLib.Geodesic.WGS84

/**
 * @summary convert degrees to radians
 * @param {number} deg degrees
 * @returns {number} radians
 */
export const degsToRads = deg => (deg * Math.PI) / 180.0

/**
 * @summary convert radians to degrees
 * @param {number} rad radians
 * @returns {number} degrees
 */
export const radsToDegs = rad => rad * 180 / Math.PI

export class Crs extends Enumify {
  static Geographic = new Crs()
  static Simple = new Crs()
  static _ = this.closeEnum()
}

/**
 * Thrown when there are not enough control points for the requested transform.
 * @property {number} required  minimum number of points needed
 * @property {number} actual    number of points supplied
 */
export class InsufficientControlPointsError extends Error {
  constructor (required, actual, method) {
    super(`${method}: need at least ${required} control points, got ${actual}`)
    this.name = 'InsufficientControlPointsError'
    this.required = required
    this.actual = actual
  }
}

/**
 * Thrown when the control-point matrix is singular or near-singular, usually
 * because too many points are collinear or coincident.
 * @property {string} method  name of the transform method that failed
 * @property {string} cause   original error message from the linear solver
 */
export class SingularMatrixError extends Error {
  constructor (method, cause) {
    super(`${method}: control-point matrix is singular or near-singular (${cause})`)
    this.name = 'SingularMatrixError'
    this.method = method
    this.cause = cause
  }
}

/**
 * Thrown when a triangle-based transform (TIN or triangle-contains) has no
 * triangles to work with: fewer than three control points, all of them
 * collinear or coincident, or — for triangle-contains — every candidate
 * triangle rejected (a duplicated control point is enough).
 * @property {string} method  'TIN', 'TriangleContains' or the GeometryLib function name
 * @property {number} actual  number of control points supplied
 */
export class NoTrianglesError extends Error {
  constructor (method, actual) {
    super(`${method}: no usable triangles could be built from ${actual} control points ` +
      `(need at least 3 points that are not all collinear or coincident)`)
    this.name = 'NoTrianglesError'
    this.method = method
    this.actual = actual
  }
}

/**
 * How many units of input rounding a deviation must exceed to count as information (since 0.2.1).
 *
 * A coordinate x is stored with an error of up to EPSILON·|x| / 2, so control points that are
 * collinear, coincident or on one conic "in decimal" come out of parsing off by about EPSILON·M,
 * where M is the largest |coordinate|. A deviation of that size is rounding, not geometry. Every
 * degeneracy test (TIN triangles, polynomial and TPS rank checks) therefore treats deviations up to
 * ROUNDING_NOISE_FACTOR·EPSILON·M as zero. Measured over thousands of rounded collinear sets, the
 * rounding alone never exceeded 0.85·EPSILON·M in any test, so 4 leaves a margin of about 5 while
 * still accepting any configuration whose deviation is a few ulps of its coordinates or more.
 */
const ROUNDING_NOISE_FACTOR = 4

/**
 * Relative tolerance used to declare a factorised system rank-deficient: a pivot
 * (R diagonal for the polynomial QR, LU diagonal for the TPS guard) is treated as zero when
 * |pivot| <= max(dim·EPSILON, ROUNDING_NOISE_FACTOR·noise) · max|pivot|.
 * The first term is the numpy/LAPACK `matrix_rank` default (rounding in the factorisation);
 * the second covers rounding of the inputs: `noise` is the size of one input ulp in the
 * normalised coordinates the system was built from (see `PointGeoreferencer#_normalisation`).
 * @param {number[]} pivots diagonal of the triangular factor
 * @param {number} dim max(rows, cols) of the system
 * @param {number} [noise=0] relative input rounding, EPSILON·M/scale
 * @returns {string|null} a description of the failing pivot, or null if the system is full rank
 */
function rankDeficiency (pivots, dim, noise = 0) {
  let maxAbs = 0
  for (let i = 0; i < pivots.length; i++) {
    const a = Math.abs(pivots[i])
    if (a > maxAbs) maxAbs = a
  }
  const tol = Math.max(dim * Number.EPSILON, ROUNDING_NOISE_FACTOR * noise) * maxAbs
  for (let i = 0; i < pivots.length; i++) {
    // `!(a > tol)` also catches NaN
    if (!(Math.abs(pivots[i]) > tol)) {
      return `pivot ${i} is ${pivots[i]}, at or below tolerance ${tol}`
    }
  }
  return null
}

/**
 * @summary Lightweight Map Projection Utilities
 * Allows converting geographic coordinates to a local flat metric Cartesian plane (UTM)
 * to avoid affine transformation distortions at high latitudes or over large areas.
 */
export class ProjectionLib {
  // WGS84 Ellipsoid constants
  static a = 6378137.0;
  static f = 1 / 298.257223563;
  static b = this.a * (1 - this.f);
  static e = Math.sqrt(1 - (this.b * this.b) / (this.a * this.a));
  static e0 = this.e / Math.sqrt(1 - this.e * this.e);

  static k0 = 0.9996; // UTM scale factor

  /**
   * @summary Determine the standard UTM zone for a given longitude
   * @param {number} lon longitude in degrees
   * @returns {number} UTM zone (1-60)
   */
  static getUTMZone (lon) {
    return Math.floor((lon + 180) / 6) + 1;
  }

  /**
   * @summary Converts WGS84 Longitude/Latitude to UTM Easting/Northing meters
   * @param {number} lon longitude in degrees
   * @param {number} lat latitude in degrees
   * @param {number|null} [zone=null] optional forced UTM zone (calculated if null)
   * @returns {object} { x: easting, y: northing, zone: number, isNorthernHemisphere: boolean }
   */
  static wgs84ToUTM (lon, lat, zone = null) {
    zone = zone || this.getUTMZone(lon);
    const lonOrigin = (zone - 1) * 6 - 180 + 3; // central meridian
    const lonOriginRad = degsToRads(lonOrigin);
    const latRad = degsToRads(lat);
    const lonRad = degsToRads(lon);

    const N = this.a / Math.sqrt(1 - this.e * this.e * Math.sin(latRad) * Math.sin(latRad));
    const T = Math.tan(latRad) * Math.tan(latRad);
    const C = this.e0 * this.e0 * Math.cos(latRad) * Math.cos(latRad);
    const A = (lonRad - lonOriginRad) * Math.cos(latRad);

    const M = this.a * (
      (1 - this.e * this.e / 4 - 3 * this.e ** 4 / 64 - 5 * this.e ** 6 / 256) * latRad -
      (3 * this.e * this.e / 8 + 3 * this.e ** 4 / 32 + 45 * this.e ** 6 / 1024) * Math.sin(2 * latRad) +
      (15 * this.e ** 4 / 256 + 45 * this.e ** 6 / 1024) * Math.sin(4 * latRad) -
      (35 * this.e ** 6 / 3072) * Math.sin(6 * latRad)
    );

    const easting = this.k0 * N * (A + (1 - T + C) * A * A * A / 6 + (5 - 18 * T + T * T + 72 * C - 58 * this.e0 * this.e0) * A ** 5 / 120) + 500000.0;

    let northing = this.k0 * (M + N * Math.tan(latRad) * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * A ** 4 / 24 + (61 - 58 * T + T * T + 600 * C - 330 * this.e0 * this.e0) * A ** 6 / 720));
    if (lat < 0) {
      northing += 10000000.0; // 10 million meter offset for southern hemisphere
    }

    return { x: easting, y: northing, zone, isNorthernHemisphere: lat >= 0 };
  }

  /**
   * @summary Converts UTM Easting/Northing meters back to WGS84 Longitude/Latitude
   * @param {number} x UTM easting in meters
   * @param {number} y UTM northing in meters
   * @param {number} zone UTM zone (1-60)
   * @param {boolean} isNorthernHemisphere true if northern, false if southern
   * @returns {number[]} [lon, lat] in standard WGS84 degrees
   */
  static utmToWGS84 (x, y, zone, isNorthernHemisphere) {
    x -= 500000.0;
    if (!isNorthernHemisphere) {
      y -= 10000000.0;
    }

    const lonOrigin = (zone - 1) * 6 - 180 + 3;
    const e1 = (1 - Math.sqrt(1 - this.e * this.e)) / (1 + Math.sqrt(1 - this.e * this.e));

    const M = y / this.k0;
    const mu = M / (this.a * (1 - this.e * this.e / 4 - 3 * this.e ** 4 / 64 - 5 * this.e ** 6 / 256));

    const phi1Rad = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) + (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu) + (151 * e1 ** 3 / 96) * Math.sin(6 * mu) + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);

    const N1 = this.a / Math.sqrt(1 - this.e * this.e * Math.sin(phi1Rad) * Math.sin(phi1Rad));
    const T1 = Math.tan(phi1Rad) * Math.tan(phi1Rad);
    const C1 = this.e0 * this.e0 * Math.cos(phi1Rad) * Math.cos(phi1Rad);
    const R1 = this.a * (1 - this.e * this.e) / Math.pow(1 - this.e * this.e * Math.sin(phi1Rad) * Math.sin(phi1Rad), 1.5);
    const D = x / (N1 * this.k0);

    let lat = phi1Rad - (N1 * Math.tan(phi1Rad) / R1) * (D * D / 2 - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * this.e0 * this.e0) * D ** 4 / 24 + (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * this.e0 * this.e0 - 3 * C1 * C1) * D ** 6 / 720);
    lat = radsToDegs(lat);

    let lon = (D - (1 + 2 * T1 + C1) * D ** 3 / 6 + (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * this.e0 * this.e0 + 24 * T1 * T1) * D ** 5 / 120) / Math.cos(phi1Rad);
    lon = lonOrigin + radsToDegs(lon);

    return [lon, lat];
  }
}

export class GeometryLib {

  static R = 6371000 // radius of the earth

  /**
   * @summary Calculate the distance of two geographic points
   * @param {number[]} p1 1st point, [lon1, lat1]
   * @param {number[]} p2 2nd point, [lon2, lat2]
   * @returns {number} distance in meters
   */
  static geoDistance (p1, p2) {
    const r = geodesic.Inverse(p1[1], p1[0], p2[1], p2[0])
    return r.s12
  }

  /**
   * @summary Calculate the distance of two 2D points
   * @param {number[]} p1 1st point, [x1, y1]
   * @param {number[]} p2 2nd point, [x2, y2]
   * @returns {number} distance
   */
  static simpleDistance (p1, p2) {
    return Math.hypot(p1[0] - p2[0], p1[1] - p2[1])
  }

  /**
   * @summary Calculate the distance of two 2D points
   * @param {number[]} p1 1st point, [x1, y1]
   * @param {number[]} p2 2nd point, [x2, y2]
   * @param {Crs} crs the coordinate system of the points
   * @returns {number} distance
   */
  static distance (p1, p2, crs) {
    if (crs === Crs.Geographic) {
      return this.geoDistance(p1, p2)
    } else {
      return this.simpleDistance(p1, p2)
    }
  }

  /**
   * @summary Calculate the centroid of a triangle
   * @param {number[][]} points three points of the triangle, in the form [[x1, y1], [x2, y2], [x3, y3]]
   * @returns {number[]} the centroid point [x, y]
   */
  static triangleCentroid (points) {
    const x = (points[0][0] + points[1][0] + points[2][0]) / 3
    const y = (points[0][1] + points[1][1] + points[2][1]) / 3
    return [x, y]
  }

  static centroidsOfTriangles (triangles, pts) {
    return triangles.map(tri => this.triangleCentroid(this.trianglePoints(tri, pts)))
  }

  /**
   * @summary Calculate the distances from the point (p) to each of the points in (pts), then sort them in ascending order
   * @param {number[]} p the point [x, y]
   * @param {number[][]} pts the points [[x1, y1], [x2, y2], ...]
   * @param {Crs} crs the coordinate system of the points
   * @returns {number[][]} array of the sorted distances with the index of the corresponded point, [[idx1, dist1], [idx2, dist2], ...]
   */
  static sortDistance (p, pts, crs) {
    const distFn = crs === Crs.Geographic
      ? pt => this.geoDistance(p, pt)
      : pt => this.simpleDistance(p, pt)
    return pts.map((pt, idx) => [idx, distFn(pt)]).sort((a, b) => a[1] - b[1])
  }

  /**
   * @summary Find the nearest point in (pts) to the point (p)
   * @param {number[]} p the point like [lon, lat] or [x, y]
   * @param {number[][]} pts the points like [[lon1, lat1], [lon2, lat2], ...] or [[x1, y1], [x2, y2], ...]
   * @param {Crs} crs the coordinate system of the points
   * @returns {Array} the nearest point [nearestPointIndex, [nearest_lon, nearest_lat]]
   */
  static nearestPoint (p, pts, crs) {
    if (pts === undefined || pts === null) {
      return [-1, null]
    }
    if (pts.length === 1) {
      return [0, pts[0]]
    }
    const distFn = crs === Crs.Geographic
      ? (a, b) => this.geoDistance(a, b)
      : (a, b) => this.simpleDistance(a, b)
    let bestIdx = 0
    let bestDist = distFn(p, pts[0])
    for (let i = 1; i < pts.length; i++) {
      const d = distFn(p, pts[i])
      if (d < bestDist) { bestDist = d; bestIdx = i }
    }
    return [bestIdx, pts[bestIdx]]
  }

  /**
   * @summary Find the nearest two points in (pts) to the point (p)
   * @param {number[]} p the point like [lon, lat] or [x, y]
   * @param {number[][]} pts the points like [[lon1, lat1], [lon2, lat2], ...] or [[x1, y1], [x2, y2], ...]
   * @param {Crs} crs the coordinate system of the points
   * @returns {Array} the nearest two point [nearestIndex, 2nd_nearestIndex, [nearest_lon, nearest_lat], [2nd_nearest_lon, 2nd_nearest_lat]]
   */
  static nearestTwoPoints (p, pts, crs) {
    if (pts === undefined || pts === null) {
      return [-1, -1, null, null]
    }
    if (pts.length === 1) {
      return [0, -1, pts[0], null]
    }
    const distArr = this.sortDistance(p, pts, crs)
    return [
      distArr[0][0],
      distArr[1][0],
      pts[distArr[0][0]],
      pts[distArr[1][0]]
    ]
  }

  /**
   * @summary Find the nearest three points in (pts) to the point (p)
   * @param {number[]} p the point [lon, lat] or [x, y]
   * @param {number[][]} pts the points [[lon1, lat1], [lon2, lat2], ...] or [[x1, y1], [x2, y2], ...]
   * @param {Crs} crs the coordinate system of the points
   * @returns {Array} the nearest three points
   * [nearestIndex, 
   * 2nd_nearestIndex, 
   * 3rd_nearestIndex, 
   * [nearest_lon, nearest_lat], 
   * [2nd_nearest_lon, 2nd_nearest_lat],
   * [3rd_nearest_lon, 3rd_nearest_lat]]
   */
  static nearestThreePoints (p, pts, crs) {
    if (pts === undefined || pts === null) {
      return [-1, -1, -1, null, null, null]
    }
    if (pts.length === 1) {
      return [0, -1, -1, pts[0], null, null]
    }
    const distArr = this.sortDistance(p, pts, crs)
    if (pts.length === 2) {
      return [
        distArr[0][0],
        distArr[1][0],
        -1,
        pts[distArr[0][0]],
        pts[distArr[1][0]],
        null
      ]
    }
    return [
      distArr[0][0],
      distArr[1][0],
      distArr[2][0],
      pts[distArr[0][0]],
      pts[distArr[1][0]],
      pts[distArr[2][0]]
    ]
  }

  /**
   * @summary The fastest two points among an array of points
   * @param {number[][]} pts points like [[lon1, lat1], [lon2, lat2], ...] or [[x1, y1], [x2, y2], ...]
   * @param {Crs} crs the coordinate system of the points
   * @returns {number[]} [idx1, idx2] the indices of the two points in the original array
   */
  static farthestTwoPoints (pts, crs) {
    const count = pts.length
    let maxVal = -1, idx1 = -1, idx2 = -1
    if (crs === Crs.Geographic) {
      // Geographic: must use real distances (geodesic.Inverse is the bottleneck, not the loop)
      for (let i = 0; i < count - 1; i++) {
        for (let j = i + 1; j < count; j++) {
          const dist = this.geoDistance(pts[i], pts[j])
          if (dist > maxVal) { maxVal = dist; idx1 = i; idx2 = j }
        }
      }
    } else {
      // Simple: compare squared distances — monotonic, avoids N(N-1)/2 sqrt calls
      for (let i = 0; i < count - 1; i++) {
        for (let j = i + 1; j < count; j++) {
          const dx = pts[i][0] - pts[j][0], dy = pts[i][1] - pts[j][1]
          const distSq = dx * dx + dy * dy
          if (distSq > maxVal) { maxVal = distSq; idx1 = i; idx2 = j }
        }
      }
    }
    return [idx1, idx2]
  }

  /**
   * @summary generate a TIN with Delaunator from points
   * @param {number[][]} pts points to generate the TIN
   * @returns {Delaunator} a Delaunator object of the TIN
   */
  static generateTIN (pts) {
    return new Delaunator(this.pointsToCoords(pts))
  }

  /**
   * @summary get the vertices of a triangle in the TIN
   * @param {number[]} tri the triangle, defined as point indices of the vertices [pt_idx0, pt_idx1, pt_idx2]
   * @param {Delaunator} tin the TIN, which is a Delaunator instance
   * @returns {number[][]} points of the triangle [[x0, y0], [x1, y1], [x2, y2]]
   */
  static trianglePointsInTIN (tri, tin) {
    return tri.map(p => this.pointInCoordsByIndex(p, tin.coords))
  }

  /**
   * @summary convert the array of coordinates [x1, y1, x2, y2, ...] to array of points [[x1, y1], [x2, y2], ...]
   * @param {number[]} coords [x1, y1, x2, y2, ...]
   * @returns {number[][]} [[x1, y1], [x2, y2], ...]
   */
  static coordsToPoints (coords) {
    if (coords === undefined || coords === null) {
      return []
    }
    let pts = []
    for (let i = 0; i < coords.length - 1; i += 2) {
      pts.push([coords[i], coords[i + 1]])
    }
    return pts
  }

  /**
   * @summary get the points [x, y] in the TIN
   * @param {Delaunator} tin the TIN, which is a Delaunator instance
   * @returns {number[][]} [[x1, y1], [x2, y2], ...]
   */
  static pointsInTIN (tin) {
    return this.coordsToPoints(tin.coords)
  }

  /**
   * @summary get the triangles in a TIN which have certain vertex defined by point index
   * @param {number} idx point index of the vertex
   * @param {Delaunator} tin the TIN, which is a Delaunator instance
   * @returns {number[][]} triangles that contain the vertex, in the form of [[pt_idx0, pt_idx1, pt_idx2], ...]
   */
  static trianglesIncludeVertexIndexInTIN (idx, tin) {
    const tri = this.trianglesInTIN(tin)
    return this.trianglesIncludeVertexIndex(idx, tri)
  }

  /**
   * @summary get the triangles which have certain vertex defined by point index
   * @param {number} idx point index of the vertex
   * @param {number[][]} triangles point indices of the vertices of the triangles [[pt_idx0, pt_idx1, pt_idx2], ...]
   * @returns {number[][]} triangles that contain the vertex, in the form of [[pt_idx0, pt_idx1, pt_idx2], ...]
   */
  static trianglesIncludeVertexIndex (idx, triangles) {
    let res = []
    for (let i = 0; i < triangles.length; i++) {
      if (triangles[i].includes(idx)) {
        res.push([i, triangles[i]])
      }
    }
    return res
  }

  /**
   * @summary find the nearest triangle (whose centroid is the nearest) in the TIN to a point
   * @param {number[]} p [x, y] or [lon, lat]
   * @param {Delaunator} tin a Delaunator object of the TIN
   * @param {Crs} crs the coordinate system of the points
   * @returns {number} the index of the triangle in the triangles' list of the TIN
   */
  static nearestTriangleInTIN (p, tin, crs) {
    return this.nearestTriangleIndex(p, this.trianglesInTIN(tin), this.pointsInTIN(tin), crs)
  }

  /**
   * @summary find the nearest triangle (whose centroid is the nearest) in the triangles to a point
   * @param {number[]} p the point [x, y] or [lon, lat]
   * @param {number[][]} triangles indices of vertices of each triangle
   * @param {number[][]} vertices coordinates of vertices
   * @param {Crs} crs the coordinate system of the points
   * @returns {number} the index of the triangle in the triangles' list
   */
  static nearestTriangleIndex (p, triangles, vertices, crs) {
    if (triangles.length === 0) throw new NoTrianglesError('nearestTriangleIndex', vertices.length)
    // 1. find the nearest point in TIN
    const [nearest_index, nearest_point] = this.nearestPoint(p, vertices, crs)
    // 2. get the triangles related to the point
    let tri = this.trianglesIncludeVertexIndex(nearest_index, triangles)
    // 3. calculate the center of the triangles
    let dists = []
    if (crs === Crs.Geographic) {
      tri.forEach((t) => {
        const triVertices = [vertices[t[1][0]], vertices[t[1][1]], vertices[t[1][2]]]
        dists.push([t[0], this.geoDistance(p, this.triangleCentroid(triVertices))])
      })
    } else {
      tri.forEach((t) => {
        const triVertices = [vertices[t[1][0]], vertices[t[1][1]], vertices[t[1][2]]]
        dists.push([t[0], this.simpleDistance(p, this.triangleCentroid(triVertices))])
      })
    }
    // 4. find the nearest centroid
    dists.sort((a, b) => {
      return a[1] - b[1]
    })
    return dists[0][0]
  }

  /**
   * @summary Calculate the distance from a point to a line segment in geographic coordinates
   * @param {number[]} p the point [lon, lat]
   * @param {number[]} p1 1st point of the segment [lon1, lat1]
   * @param {number[]} p2 2nd point of the segment [lon2, lat2]
   * @returns {number[]} the distance and the nearest point on the segment [dist, pm]
   */
  static geoDistancePointToSegmentArc (p, p1, p2) {
    const inv12 = geodesic.Inverse(p1[1], p1[0], p2[1], p2[0])
    const bear12 = inv12.azi1
    const inv13 = geodesic.Inverse(p1[1], p1[0], p[1], p[0])
    const bear13 = inv13.azi1
    const dis13 = inv13.s12
    let diff = Math.abs(bear13 - bear12)
    if (diff > 180) {
      diff = 360 - diff
    }
    if (diff > 90) {
      return [dis13, p1]
    } else {
      const dxt = Math.asin(Math.sin(dis13 / GeometryLib.R) * Math.sin(degsToRads(bear13 - bear12))) * GeometryLib.R
      const dis12 = inv12.s12
      const dis14 = Math.acos(Math.cos(dis13 / GeometryLib.R) / Math.cos(dxt / GeometryLib.R)) * GeometryLib.R
      if (dis14 > dis12) {
        const dis23 = geodesic.Inverse(p2[1], p2[0], p[1], p[0]).s12
        return [dis23, p2]
      } else {
        const direct12 = geodesic.Direct(p1[1], p1[0], bear12, dis14)
        const pm = [direct12.lon2, direct12.lat2]
        return [Math.abs(dxt), pm]
      }
    }
  }

  /**
   * @summary Calculate the distance from a point to a line segment in 2D coordinates
   * @param {number[]} p the point [x, y]
   * @param {number[]} p1 1st point of the segment [x1, y1]
   * @param {number[]} p2 2nd point of the segment [x2, y2]
   * @returns {number[]} the distance and the nearest point on the segment [dist, pm]
   */
  static simpleDistancePointToSegment (p, p1, p2) {
    const nearest = this.nearestPointOnSegment(p, p1, p2)
    return [this.simpleDistance(p, nearest), nearest]
  }

  /**
   * @summary Find the nearest point on a line segment from a point in 2D coordinates
   * @param {number[]} p the point [x, y]
   * @param {number[]} p1 1st point of the segment [x1, y1]
   * @param {number[]} p2 2nd point of the segment [x2, y2]
   * @returns {number[]} the nearest point on the segment [nearest_x, nearest_y]
   */
  static nearestPointOnSegment (p, p1, p2) {
    const px = p2[0] - p1[0]
    const py = p2[1] - p1[1]
    const som = px * px + py * py
    if (som === 0) return p1  // degenerate segment: p1 and p2 are the same point
    const u = ((p[0] - p1[0]) * px + (p[1] - p1[1]) * py) / som
    if (u >= 1) {
      return p2
    }
    if (u <= 0) {
      return p1
    }
    return [p1[0] + px * u, p1[1] + py * u]
  }

  /**
   * @summary Calculate the distance from a point to a polyline
   * @param {number[]} p the point [lon, lat] or [x, y]
   * @param {number[][]} l the polyline [[lon1, lat1], [lon2, lat2], ...] or [[x1, y1], [x2, y2], ...]
   * @param {Crs} crs the coordinate system of the points
   * @returns {Array} the distance, the nearest point and the segment index 
   * [dist, [nearest_x, nearest_y], segment_index]
   * @throws an error if the parameters are illegal
   */
  static distancePointToLinestring (p, l, crs) {
    if (p === undefined || p === null || p.length < 2) {
      throw new Error("Not a legal point")
    }
    if (l === undefined || l === null || l.length < 2) {
      throw new Error("Not a legal line")
    }
    let distArr = []
    if (crs === Crs.Geographic) {
      for (let i = 0; i < l.length - 1; i++) {
        distArr.push([i, this.geoDistancePointToSegmentArc(p, l[i], l[i + 1])])
      }
    } else {
      for (let i = 0; i < l.length - 1; i++) {
        distArr.push([i, this.simpleDistancePointToSegment(p, l[i], l[i + 1])])
      }
    }
    distArr.sort((a, b) => {
      return a[1][0] - b[1][0]
    })
    return [distArr[0][1][0], distArr[0][1][1], distArr[0][0]]
  }

  /**
   * @summary Calculate lengths of all the segments in a polyline in geographic coordinates
   * @param {number[][]} l [[lon1, lat1], [lon2, lat2], ...]
   * @returns {number[]} array of the distances [dist1, dist2, ...]
   */
  static segmentLengthsOfGeoLinestring (l) {
    let distArr = []
    for (let i = 0; i < l.length - 1; i++) {
      distArr.push(this.geoDistance(l[i], l[i + 1]))
    }
    return distArr
  }

  /**
   * @summary Calculate lengths of all the segments in a polyline in 2D coordinates
   * @param {number[][]} l [[x1, y1], [x2, y2], ...]
   * @returns {number[]} array of the distances [dist1, dist2, ...]
   */
  static segmentLengthsOfSimpleLinestring (l) {
    let distArr = []
    for (let i = 0; i < l.length - 1; i++) {
      distArr.push(this.simpleDistance(l[i], l[i + 1]))
    }
    return distArr
  }

  /**
   * @summary Find the linear referenced point on a 2D polyline corresponded to a geo point against a geo polyline within a given buffer range
   * @param {number[]} p geo point [lon, lat]
   * @param {number[][]} polyline1 1st polyline, such as [[lon1, lat1], [lon2, lat2], ...]
   * @param {number[][]} polyline2 2nd polyline, such as [[x1, y1], [x2, y2], ...]
   * @param {Crs} crs1 the coordinate system of polyline1
   * @param {Crs} crs2 the coordinate system of polyline2
   * @param {number} bf buffer range (in meters)
   * @returns {Array} the referenced point and the geo distance from the point to the polyline, [[x, y], dist]
   */
  static linearRefPointOnLinestring (p, polyline1, polyline2, crs1, crs2, bf) {
    const [dist, pm, segIdx] = this.distancePointToLinestring(p, polyline1, crs1)
    if (dist > bf) {
      return [null, Infinity]
    }
    const prop = this.propOfPointOnLinestring(pm, polyline1, segIdx, crs1)
    return [this.pointOfPropOnLinestring(prop, polyline2, crs2), dist]
  }

  /**
   * @summary Calculate the length proportion of the point on the polyline in geographic coordinates
   * @param {number[]} p the point [lon, lat]
   * @param {number[][]} l the polyline [[lon1, lat1], [lon2, lat2], ...]
   * @param {number} segIdx the index of the segment that the point is on
   * @param {Crs} crs the coordinate system of the points
   * @returns {number} the proportion in the range [0, 1]
   */
  static propOfPointOnLinestring (p, l, segIdx, crs) {
    const segLens = (crs === Crs.Geographic) ? this.segmentLengthsOfGeoLinestring(l) : this.segmentLengthsOfSimpleLinestring(l)
    const totalLen = lodashsum(segLens)
    const refLen = lodashsum(segLens.slice(0, segIdx)) + this.distance(l[segIdx], p, crs)
    return refLen / totalLen
  }

  /**
   * @summary Find the point on the polyline of a certain length proportion in 2D coordinates
   * @param {number} prop the proportion in the range [0, 1]
   * @param {number[][]} l the polyline [[x1, y1], [x2, y2], ...]
   * @returns {number[]} the point [x, y]
   */
  static pointOfPropOnSimpleLinestring (prop, l) {
    if (prop <= 0) {
      return l[0]
    }
    if (prop >= 1) {
      return l[l.length - 1]
    }
    const segLens = this.segmentLengthsOfSimpleLinestring(l)
    const sumLen = lodashsum(segLens)
    const refLen = sumLen * prop
    let currentLen = 0
    for (let i = 0; i < segLens.length; i++) {
      currentLen += segLens[i]
      if (currentLen > refLen) {
        const d = currentLen - refLen
        const r = d / segLens[i]
        const dx = l[i + 1][0] - l[i][0]
        const dy = l[i + 1][1] - l[i][1]
        return [l[i + 1][0] - dx * r, l[i + 1][1] - dy * r]
      }
    }
    return l[l.length - 1]
  }

  /**
   * @summary Find the point on the polyline of a certain length proportion in geographic coordinates
   * @param {number} prop the proportion in the range [0, 1]
   * @param {number[][]} l the polyline [[lon1, lat1], [lon2, lat2], ...]
   * @returns {number[]} the point [lon, lat]
   */
  static pointOfPropOnGeoLinestring (prop, l) {
    if (prop <= 0) {
      return l[0]
    }
    if (prop >= 1) {
      return l[l.length - 1]
    }
    const segLens = this.segmentLengthsOfGeoLinestring(l)
    const sumLen = lodashsum(segLens)
    const refLen = sumLen * prop
    let currentLen = 0
    for (let i = 0; i < segLens.length; i++) {
      currentLen += segLens[i]
      if (currentLen > refLen) {
        const d = currentLen - refLen
        const r = d / segLens[i]
        const inv = geodesic.Inverse(l[i][1], l[i][0], l[i + 1][1], l[i + 1][0])
        const direct = geodesic.Direct(l[i][1], l[i][0], inv.azi1, inv.s12 * r)
        return [direct.lon2, direct.lat2]
      }
    }
    return l[l.length - 1]
  }

  /**
   * @summary Find the point on the polyline of a certain length proportion in geographic coordinates
   * @param {number} prop the proportion in the range [0, 1]
   * @param {number[][]} l the polyline [[lon1, lat1], [lon2, lat2], ...] or [[x1, y1], [x2, y2], ...]
   * @param {Crs} crs the coordinate system of the points
   * @returns {number[]} the point [lon, lat] or [x, y]
   */
  static pointOfPropOnLinestring (prop, l, crs) {
    if (crs === Crs.Geographic) {
      return this.pointOfPropOnGeoLinestring(prop, l)
    } else {
      return this.pointOfPropOnSimpleLinestring(prop, l)
    }
  }

  /**
   * @summary Calculate parameters for affine transform of triangles in TIN in different coordinates
   * @param {Delaunator} tin TIN object
   * @param {number[][]} pts the points in the other coordinates
   * @returns {mathjs.Matrix[]} array of parameters for all the triangles
   */
  static affineParamsOfTIN (tin, pts) {
    return this.trianglesInTIN(tin).map(tri =>
      this.affineParamsOfTriangle(this.trianglePointsInTIN(tri, tin), this.trianglePoints(tri, pts)))
  }

  /**
   * @summary convert the array of points [[x1, y1], [x2, y2], ...] to array of coordinates [x1, y1, x2, y2, ...]
   * @param {number[][]} pts [[x1, y1], [x2, y2], ...]
   * @returns {number[]} [x1, y1, x2, y2, ...]
   */
  static pointsToCoords (pts) {
    if (pts === undefined || pts === null) {
      return []
    }
    let coords = []
    for (const p of pts) {
      coords.push(...p)
    }
    return coords
  }

  /**
   * @summary get the all the triangles in the TIN by as point indices of the vertices
   * @param {Delaunator} tin the TIN, which is a Delaunator instance
   * @returns {number[][]} point indices of the vertices of the triangles [[pt_idx0, pt_idx1, pt_idx2], ...]
   */
  static trianglesInTIN (tin) {
    const t = tin.triangles
    const len = tin.trianglesLen
    return Array.from({ length: len / 3 }, (_, i) => [t[i * 3], t[i * 3 + 1], t[i * 3 + 2]])
  }

  /**
   * @summary get the vertices of a triangle
   * @param {number[]} tri the triangle, defined as point indices of the vertices [pt_idx0, pt_idx1, pt_idx2]
   * @param {number[][]} pts the points [[x, y], ...]
   * @returns {number[][]} points of the triangle [[x0, y0], [x1, y1], [x2, y2]]
   */
  static trianglePoints (tri, pts) {
    return [pts[tri[0]], pts[tri[1]], pts[tri[2]]]
  }

  /**
   * @summary get a point [x, y] by index in the array of coordinates [x0, y0, x1, y1, ...]
   * @param {number} idx start from 0
   * @param {number[]} coords coordinates [x0, y0, x1, y1, ...]
   * @returns {number[]} idx = i => [xi, yi]
   */
  static pointInCoordsByIndex (idx, coords) {
    return [coords[idx * 2], coords[idx * 2 + 1]]
  }

  /**
   * @summary Calculate the affine transformed coordinates of the point with the params
   * @param {number[]} p the point to transform [lon, lat], or [x, y]
   * @param {mathjs.Matrix} t the matrix of params for affine transform
   * @returns {number[]} transformed point [u, v]
   */
  static affineTransformPoint (p, t) {
    const p_homogeneous = mathjs.matrix([p[0], p[1], 1]);
    const p_transformed = mathjs.multiply(t, p_homogeneous);
    return [p_transformed.get([0]), p_transformed.get([1])];
  }

  /**
   * @summary Calculate the inverse affine transformed coordinates of the point with the params
   * @param {number[]} p the point to transform [lon, lat], or [x, y]
   * @param {mathjs.Matrix} t the matrix of params for inverse affine transform
   * @returns {number[]} inversed point [u, v]
   */
  static affineTransformInversePoint (p, t) {
    // Cache the inverted matrix keyed by the matrix object to avoid
    // recomputing mathjs.inv() on every call when transforming batches of points.
    if (!GeometryLib._invCache) GeometryLib._invCache = new WeakMap()
    let t_inv = GeometryLib._invCache.get(t)
    if (!t_inv) {
      t_inv = mathjs.inv(t)
      GeometryLib._invCache.set(t, t_inv)
    }
    return this.affineTransformPoint(p, t_inv)
  }

  /**
   * @summary Calculate the corresponded point to a segment with similarity transform from a point and a segment in another coordinate system
   * @param {number[]} p the point, like [lon, lat]
   * @param {number[][]} seg1 the segment, like [[lon1, lat1], [lon2, lat2]]
   * @param {number[][]} seg2 the segment, like [[x1, y1], [x2, y2]]
   * @returns {number[]} transformed point [x, y]
   */
  static getSimilarPoint (p, seg1, seg2) {
    const v1 = mathjs.subtract(seg1[1], seg1[0])
    const v2 = mathjs.subtract(p, seg1[0])
    const norm1 = mathjs.norm(v1), norm2 = mathjs.norm(v2)
    if (mathjs.abs(norm1) < 1e-10) {
      throw new Error('The two geo-ref points are the same')
    }
    if (mathjs.abs(norm2) < 1e-10) {
      return seg2[0]
    }
    const dot = mathjs.dot(v1, v2)
    // 2D cross product: z-component of v1 × v2 (mathjs.cross requires 3D vectors)
    const cross = v1[0] * v2[1] - v1[1] * v2[0]
    // Scale factor = norm2 / norm1; combined cos/sin already divided by norm1*norm2,
    // so multiply by norm2² to get the scaled rotation applied to seg2's vector.
    const norm1sq = norm1 * norm1
    const sCos = dot / norm1sq   // (norm2/norm1) * cos(angle)
    const sSin = cross / norm1sq // (norm2/norm1) * sin(angle)
    const w = mathjs.subtract(seg2[1], seg2[0])
    // Apply rotated+scaled offset to seg2[0]
    return [
      seg2[0][0] + w[0] * sCos - w[1] * sSin,
      seg2[0][1] + w[0] * sSin + w[1] * sCos
    ]
  }


  /**
 * @summary Generate triangles for affine transform from corresponded geo points and 2D points
 * @param {number[][]} ctrlPts1 [[lon1, lat1], [lon2, lat2], ...]
 * @param {number[][]} ctrlPts2 [[x1, y1], [x2, y2], ...]
 * @returns {number[][]} point indices of each triangle [[triIdx1-1, triIdx1-2, triIdx1-3], [...], ...]
 */
  static generateTrianglesFromGeorefPoints (ctrlPts1, ctrlPts2) {
    let res = [];
    const count = ctrlPts1.length;
    const epsilon = 1e-10;

    for (let a = 0; a < count - 2; a++) {
      for (let b = a + 1; b < count - 1; b++) {
        for (let c = b + 1; c < count; c++) {
          // Using destructuring to improve readability
          const [x0, y0] = ctrlPts1[a];
          const [x1, y1] = ctrlPts1[b];
          const [x2, y2] = ctrlPts1[c];
          const [u0, v0] = ctrlPts2[a];
          const [u1, v1] = ctrlPts2[b];
          const [u2, v2] = ctrlPts2[c];

          // Collinearity check for geo points
          if (Math.abs((y1 - y0) * (x2 - x0) - (y2 - y0) * (x1 - x0)) < epsilon) continue;
          // Collinearity check for 2D points
          if (Math.abs((v1 - v0) * (u2 - u0) - (v2 - v0) * (u1 - u0)) < epsilon) continue;

          // Check if any other point is inside the triangle
          let inside = false;
          for (let i = 0; i < count; i++) {
            if (i === a || i === b || i === c) continue;
            if (this.isPointInTriangle([x0, y0], [x1, y1], [x2, y2], ctrlPts1[i])) {
              inside = true;
              break;
            }
          }
          if (inside) continue;

          res.push([a, b, c]);
        }
      }
    }
    return res;
  }

  /**
   * Efficient point-in-triangle test using barycentric coordinates
   */
  static isPointInTriangle ([x0, y0], [x1, y1], [x2, y2], [px, py]) {
    const dX = px - x2;
    const dY = py - y2;
    const dX21 = x2 - x1;
    const dY12 = y1 - y2;
    const D = dY12 * (x0 - x2) + dX21 * (y0 - y2);
    const s = dY12 * dX + dX21 * dY;
    const t = (y2 - y0) * dX + (x0 - x2) * dY;

    if (D < 0) return s <= 0 && t <= 0 && s + t >= D;
    return s >= 0 && t >= 0 && s + t <= D;
  }



  /**
   * @summary Get the proper triangle (indices of the three vertices) for affine transform the point p
   * @param {number[][]} triangles indices of vertices of each triangle
   * @param {number[][]} points coordinates of control points
   * @param {number[][]} centroids centroids of triangles
   * @param {number[]} p the point to be transformed
   * @param {Crs} crs the coordinate system of the points
   * @param {Set<number>|null} [flippedIndices=null] indices of triangles whose orientation is flipped.
   *   When several triangles contain `p` — possible when searching the folded image of a TIN, i.e. the
   *   inverse direction — an unflipped one is preferred over a flipped one. Omit it (the default) to
   *   accept whichever containing triangle is found first by centroid distance.
   * @returns {[number, boolean]} the index of the triangle to be used for transformation and the point is inside the triangle or not
   * @throws {NoTrianglesError} if `triangles` is empty
   */
  static georefTriangleForPoint (triangles, points, centroids, p, crs, flippedIndices = null) {
    if (triangles.length === 0) throw new NoTrianglesError('georefTriangleForPoint', points.length)
    // Compute distances to all centroids once (O(N), unavoidable)
    const geo = crs === Crs.Geographic
    const distArr = centroids.map((c, i) => [i, geo ? this.geoDistance(p, c) : this.simpleDistance(p, c)])

    const contains = i => {
      const tri = triangles[i]
      return this.isTriangleContainsPoint(points[tri[0]], points[tri[1]], points[tri[2]], p)
    }
    // With no flipped set supplied, nothing is ever "flipped" and the search
    // below reduces exactly to nearest-centroid-first, first-match-wins.
    const isFlipped = i => flippedIndices !== null && flippedIndices.has(i)

    // Fast path: find the nearest centroid with a linear scan (no sort)
    // then check only that triangle. For points inside the TIN this almost
    // always succeeds, skipping the O(N log N) sort entirely.
    let nearestEntry = distArr[0]
    for (let i = 1; i < distArr.length; i++) {
      if (distArr[i][1] < nearestEntry[1]) nearestEntry = distArr[i]
    }

    // A containing triangle whose orientation is flipped is only accepted once
    // the search has established that no unflipped one contains the point too.
    // Triangles cannot overlap in the space they were triangulated in, but the
    // *image* of a TIN can fold over itself, and the inverse direction searches
    // that image: there a point may sit in several triangles at once. Picking
    // the first one by centroid distance would take a folded-over cell about
    // half the time, so an orientation-preserving cell is preferred instead.
    let flippedFallback = null
    if (contains(nearestEntry[0])) {
      if (!isFlipped(nearestEntry[0])) return [nearestEntry[0], true]
      flippedFallback = nearestEntry[0]
    }

    // Fallback: sort and check remaining triangles in order of distance.
    // Reached for points near triangle boundaries, outside the hull, or when
    // the nearest containing triangle was flipped and a better one may exist.
    distArr.sort((a, b) => a[1] - b[1])
    for (let i = 0; i < distArr.length; i++) {
      const idx = distArr[i][0]
      if (idx === nearestEntry[0]) continue  // already checked above
      if (!contains(idx)) continue
      if (!isFlipped(idx)) return [idx, true]
      if (flippedFallback === null) flippedFallback = idx
    }

    if (flippedFallback !== null) return [flippedFallback, true]
    // console.log('No triangle includes the point')
    return [distArr[0][0], false]
  }


  /**
   * @summary Find a triangle that contains the point in a list of triangles
   * @param {number[][]} triangles indices of vertices of each triangle
   * @param {number[][]} vertices coordinates of vertices
   * @param {number[]} p the point
   * @returns {number|null} the index of the triangle, or null if no such triangle
   */
  static triangleIndexContainsPoint (triangles, vertices, p) {
    let i = 0
    for (i = 0; i < triangles.length; i++) {
      const tri = triangles[i]
      if (this.isTriangleContainsPoint(vertices[tri[0]], vertices[tri[1]], vertices[tri[2]], p)) return i
    }
    return null
  }

  /**
   * @summary Calculate parameters for affine transform from tri1 to tri2
   * @param {number[][]} tri1 the triangle [[x0, y0], [x1, y1], [x2, y2]]
   * @param {number[][]} tri2 the triangle [[u0, v0], [u1, v1], [u2, v2]]
   * @returns {mathjs.Matrix} matrix of the parameters for affine transform [m1, m2, m3, m4, tx, ty]
   */
  static affineParamsOfTriangle (tri1, tri2) {
    const aug1 = mathjs.matrix([
      [tri1[0][0], tri1[1][0], tri1[2][0]],
      [tri1[0][1], tri1[1][1], tri1[2][1]],
      [1, 1, 1]
    ])
    const aug2 = mathjs.matrix([
      [tri2[0][0], tri2[1][0], tri2[2][0]],
      [tri2[0][1], tri2[1][1], tri2[2][1]],
      [1, 1, 1]
    ])
    const inv1 = mathjs.inv(aug1)
    const t = mathjs.multiply(aug2, inv1)
    return t
  }

  /**
   * @summary Calculate parameters for affine transform of triangles different coordinates
   * @param {number[][]} triangles indices of vertices of each triangle
   * @param {number[][]} ctrlPts1 georef points in the 1st CRS, like [[lon1, lat1], [lon2, lat2], ...]
   * @param {number[][]} ctrlPts2 georef points in the 2nd CRS, like, [[x1, y1], [x2, y2], ...]
   * @returns {mathjs.Matrix[]} array of parameter matrices for all the triangles
   */
  static affineParamsOfTriangles (triangles, ctrlPts1, ctrlPts2) {
    return triangles.map(tri => this.affineParamsOfTriangle(
      [ctrlPts1[tri[0]], ctrlPts1[tri[1]], ctrlPts1[tri[2]]],
      [ctrlPts2[tri[0]], ctrlPts2[tri[1]], ctrlPts2[tri[2]]]
    ))
  }

  /**
   * @summary Return the set of triangle indices where the affine mapping flips orientation.
   * A triangle is considered "flipped" when its signed area in `vertices1` (the TIN source space)
   * has the opposite sign to its signed area in `vertices2` (the target control points).
   * This indicates the local affine transform is a reflection (determinant < 0).
   * @param {number[][]} triangles  index triples, e.g. [[i,j,k], ...]
   * @param {number[][]} vertices1  source coordinates (same indexing as triangles)
   * @param {number[][]} vertices2  target control points (same indexing as triangles)
   * @returns {Set<number>} set of triangle indices that are flipped
   */
  static flippedTriangleIndices (triangles, vertices1, vertices2) {
    const flipped = new Set()
    for (let i = 0; i < triangles.length; i++) {
      const tri = triangles[i]
      const [ax1, ay1] = vertices1[tri[0]], [bx1, by1] = vertices1[tri[1]], [cx1, cy1] = vertices1[tri[2]]
      const [ax2, ay2] = vertices2[tri[0]], [bx2, by2] = vertices2[tri[1]], [cx2, cy2] = vertices2[tri[2]]
      const sign1 = (bx1 - ax1) * (cy1 - ay1) - (cx1 - ax1) * (by1 - ay1)
      const sign2 = (bx2 - ax2) * (cy2 - ay2) - (cx2 - ax2) * (by2 - ay2)
      if ((sign1 > 0) !== (sign2 > 0)) flipped.add(i)
    }
    return flipped
  }

  /**
   * @summary Indices of triangles whose orientation disagrees with the majority.
   *
   * A *global* handedness difference between the two coordinate systems — the
   * normal case when CRS 2 is image/pixel space, whose y axis points down —
   * flips the signed area of EVERY triangle. That is not distortion, and the
   * whole TIN must not be treated as suspect because of it. What actually
   * signals a degenerate or self-overlapping cell is a triangle that disagrees
   * with the majority of its neighbours, so only that minority is returned.
   *
   * @param {Set<number>} flippedIndices output of {@link GeometryLib.flippedTriangleIndices}
   * @param {number} triangleCount total number of triangles in the TIN
   * @returns {Set<number>} indices of the minority-orientation triangles
   */
  static orientationOutlierIndices (flippedIndices, triangleCount) {
    const outliers = new Set()
    if (!flippedIndices || triangleCount <= 0) return outliers
    // A tie counts as "majority not flipped", which is the conservative choice:
    // more points are routed to the smooth fallback rather than fewer.
    const majorityIsFlipped = flippedIndices.size * 2 > triangleCount
    for (let i = 0; i < triangleCount; i++) {
      if (flippedIndices.has(i) !== majorityIsFlipped) outliers.add(i)
    }
    return outliers
  }

  /**
   * @summary Check if the point p is inside the triangle abc
   * @param {number[]} a vertex of the triangle [x1, y1]
   * @param {number[]} b vertex of the triangle [x2, y2]
   * @param {number[]} c vertex of the triangle [x3, y3]
   * @param {number[]} p the point p [x, y]
   * @returns {boolean} true if p is inside abc, false if not
   */
  /**
   * @summary Whether a triangle is too thin to define an affine transform (since 0.2.1).
   *
   * A triangle is degenerate when its height is within input rounding of zero:
   * |(b − a) × (c − a)| / L ≤ ROUNDING_NOISE_FACTOR · EPSILON · M, where L is its longest edge and
   * M the largest |coordinate| of its vertices. Delaunator triangulates the points exactly as stored,
   * so control points that are collinear in decimal produce slivers whose shape is pure rounding
   * noise; an affine transform fitted to one maps even its own vertices wildly wrong.
   *
   * Exact procedure (for ports): cross = (b0 − a0)·(c1 − a1) − (b1 − a1)·(c0 − a0);
   * each edge length is Math.sqrt(dx·dx + dy·dy) for ab, bc, ca; L is their maximum;
   * M = max of the six |coordinates|; degenerate iff !(|cross| > 4·EPSILON·M·L).
   * @param {number[]} a first vertex [x, y]
   * @param {number[]} b second vertex
   * @param {number[]} c third vertex
   * @returns {boolean}
   */
  static isTriangleDegenerate (a, b, c) {
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    const edge = (u, v) => { const dx = u[0] - v[0], dy = u[1] - v[1]; return Math.sqrt(dx * dx + dy * dy) }
    const L = Math.max(edge(a, b), edge(b, c), edge(c, a))
    const M = Math.max(Math.abs(a[0]), Math.abs(a[1]), Math.abs(b[0]), Math.abs(b[1]), Math.abs(c[0]), Math.abs(c[1]))
    // `!(x > tol)` also catches NaN and L = 0
    return !(Math.abs(cross) > ROUNDING_NOISE_FACTOR * Number.EPSILON * M * L)
  }

  static isTriangleContainsPoint (a, b, c, p) {
    return this.isPointInTriangle(a, b, c, p)
  }
}

/**
 * Solve the least-squares problems min ‖A·c − b‖ for several right-hand sides by Householder QR,
 * without column pivoting. Exported for the ports' cross-checks; not part of the stable API.
 *
 * The operation order is fixed (ports reproduce it bit for bit). For k = 0 … N−1:
 *   - norm = √(Σ_{i=k}^{m−1} A[i][k]², summed in increasing i);
 *   - if norm is 0, R_kk = 0 and the column is skipped (the caller's rank check rejects it);
 *   - alpha = A[k][k] > 0 ? −norm : norm;  v = A[k…m−1][k] with v[0] −= alpha;
 *     vtv = Σ v_i² (increasing i);
 *   - for each column j = k+1 … N−1, then each right-hand side b:
 *     f = 2·(Σ_i v_i·col_i) / vtv, then col_i −= f·v_i for i = k … m−1 (increasing i);
 *   - R_kk = alpha.
 * Back-substitution for i = N−1 … 0: s = q_i; s −= R_ij·c_j for j = i+1 … N−1 (one subtraction at a
 * time, increasing j); c_i = s / R_ii.
 * No fused multiply-add anywhere: every product is rounded before it is added.
 * If some R_ii is 0 the solution is not meaningful; the caller must check `diagR` first.
 *
 * @param {number[][]} A m×N design matrix with m ≥ N (not modified)
 * @param {number[][]} rhs right-hand sides, each of length m (not modified)
 * @returns {{solutions: number[][], diagR: number[]}} one solution per right-hand side, and diag(R)
 */
export function householderLeastSquares (A, rhs) {
  const m = A.length
  const N = A[0].length
  const R = A.map(row => row.slice())
  const B = rhs.map(b => b.slice())
  const diagR = new Array(N).fill(0)
  for (let k = 0; k < N; k++) {
    let sq = 0
    for (let i = k; i < m; i++) sq += R[i][k] * R[i][k]
    const norm = Math.sqrt(sq)
    if (norm === 0) { diagR[k] = 0; continue }
    const alpha = R[k][k] > 0 ? -norm : norm
    const v = new Array(m - k)
    for (let i = k; i < m; i++) v[i - k] = R[i][k]
    v[0] -= alpha
    let vtv = 0
    for (let i = 0; i < v.length; i++) vtv += v[i] * v[i]
    for (let j = k + 1; j < N; j++) {
      let dot = 0
      for (let i = k; i < m; i++) dot += v[i - k] * R[i][j]
      const f = 2 * dot / vtv
      for (let i = k; i < m; i++) R[i][j] -= f * v[i - k]
    }
    for (const b of B) {
      let dot = 0
      for (let i = k; i < m; i++) dot += v[i - k] * b[i]
      const f = 2 * dot / vtv
      for (let i = k; i < m; i++) b[i] -= f * v[i - k]
    }
    R[k][k] = alpha
    for (let i = k + 1; i < m; i++) R[i][k] = 0
    diagR[k] = alpha
  }
  const solutions = B.map(b => {
    const c = new Array(N).fill(0)
    for (let i = N - 1; i >= 0; i--) {
      let s = b[i]
      for (let j = i + 1; j < N; j++) s -= R[i][j] * c[j]
      c[i] = s / R[i][i]
    }
    return c
  })
  return { solutions, diagR }
}

export class PointGeoreferencer {
  /**
   * @param {number[][]} ctrlPts1 coordinates of control points in CRS1
   * @param {number[][]} ctrlPts2 coordinates of control points in CRS2
   * @param {Crs} crs1 coordinate reference system of ctrlPts1 (default: Crs.Geographic)
   * @param {Crs} crs2 coordinate reference system of ctrlPts2 (default: Crs.Simple)
   * @returns {PointGeoreferencer}
   */
  constructor (ctrlPts1 = [], ctrlPts2 = [], crs1 = Crs.Geographic, crs2 = Crs.Simple, params = null) {
    this.ctrlPts1 = (ctrlPts1) ? ctrlPts1 : []
    this.ctrlPts2 = (ctrlPts2) ? ctrlPts2 : []
    this.crs1 = (crs1) ? crs1 : Crs.Geographic
    this.crs2 = crs2 ? crs2 : Crs.Simple

    if (this.ctrlPts1.length !== this.ctrlPts2.length) {
      throw new Error(
        `PointGeoreferencer: ctrlPts1 and ctrlPts2 must have the same length ` +
        `(got ${this.ctrlPts1.length} vs ${this.ctrlPts2.length})`
      )
    }

    const p = params || {};
    // Ensure the 'forward' and 'inverse' keys exist.
    if (!p.forward) p.forward = {};
    if (!p.inverse) p.inverse = {};

    // Ensure the 'poly' object exists within both.
    if (!p.forward.poly) p.forward.poly = {};
    if (!p.inverse.poly) p.inverse.poly = {};

    // **THE MISSING PIECE:** Ensure 'tps' is initialized to null if not present.
    if (p.forward.tps === undefined) p.forward.tps = null;
    if (p.inverse.tps === undefined) p.inverse.tps = null;

    // Lazy-init flags — TIN data is computed on first use (see _computeForwardTIN etc.)
    p.forward.tin = false;
    p.inverse.tin = false;
    p.forward.triangles = false;
    p.inverse.triangles = false;

    // Set the now-guaranteed-to-be-safe params object.
    this.params = p;

    // TIN data fields (populated lazily by _computeForwardTIN / _computeInverseTIN)
    this.georefTIN1 = null;
    this.georefTIN1Vertices = null;
    this.georefTIN1Triangles = null;
    this.georefTIN1DegenerateTriangles = null;
    this.georefTIN1Centroids = null;
    this.tin1AffineParams = null;
    /** @type {Set<number>} indices of forward TIN triangles whose affine transform flips orientation */
    this.georefTIN1FlippedIndices = null;

    this.georefTIN2 = null;
    this.georefTIN2Vertices = null;
    this.georefTIN2Triangles = null;
    this.georefTIN2Centroids = null;
    this.tin2AffineParams = null;
    /** @type {Set<number>} indices of inverse TIN triangles whose affine transform flips orientation */
    this.georefTIN2FlippedIndices = null;

    // Triangle-contains data fields (populated lazily, only when tinOnly !== true)
    this.georefTriangles1 = null;
    this.georefTriangles1Centroids = null;
    this.triangles1AffineParams = null;

    this.georefTriangles2 = null;
    this.georefTriangles2Centroids = null;
    this.triangles2AffineParams = null;
  }

  /**
   * Force computation of all TIN and triangle data that would otherwise be
   * computed lazily on the first call to each transform method.
   *
   * Calling this right after construction restores the original eager behaviour
   * and is recommended for realtime usage where the very first transform call
   * must be fast.
   *
   * @returns {PointGeoreferencer} this (for chaining)
   */
  precompute () {
    this._computeForwardTIN();
    this._computeInverseTIN();
    if (this.params.tinOnly === false) {
      this._computeForwardTriangles();
      this._computeInverseTriangles();
    }
    return this;
  }

  /**
   * @private
   * Handles the single-point / batch-point dispatch that every affine transform
   * method needs. For a single point, calls fn(pt, extra) directly. For a batch
   * (when pt[0] is itself an array), maps over each point and collects
   * extra.inside values into an array on the caller's extra object.
   *
   * @param {number[]|number[][]} pt   single point or array of points
   * @param {object|null}         extra  caller-supplied extra context object
   * @param {Function}            fn   (singlePt, extraOrNull) => result
   * @returns {number[]|number[][]}
   */
  _batchOrSingle (pt, extra, fn) {
    if (!Array.isArray(pt[0])) return fn(pt, extra)
    if (extra === null) return pt.map(p => fn(p, null))

    // Batch mode: collect each point's metadata, then expose one parallel
    // array per key. `inside` is always present, even if a code path in `fn`
    // left it unset, so all arrays stay aligned with the input points.
    const perPoint = []
    const results = pt.map(p => {
      const e = {}
      const r = fn(p, e)
      perPoint.push(e)
      return r
    })
    const keys = new Set(['inside'])
    for (const e of perPoint) for (const k of Object.keys(e)) keys.add(k)
    for (const k of keys) extra[k] = perPoint.map(e => e[k])
    return results
  }

  /** @private — compute and cache forward TIN (CRS1 → CRS2) data */
  _computeForwardTIN () {
    if (this.params.forward.tin) return;
    this.georefTIN1 = GeometryLib.generateTIN(this.ctrlPts1);
    this.georefTIN1Vertices = GeometryLib.pointsInTIN(this.georefTIN1);
    // Triangles too thin to carry an affine transform in either CRS are left out of the TIN
    // (both directions share one triangle list, so round trips use the same triangles).
    // See GeometryLib.isTriangleDegenerate.
    const usable = []
    const degenerate = []
    for (const tri of GeometryLib.trianglesInTIN(this.georefTIN1)) {
      const bad = GeometryLib.isTriangleDegenerate(this.ctrlPts1[tri[0]], this.ctrlPts1[tri[1]], this.ctrlPts1[tri[2]]) ||
        GeometryLib.isTriangleDegenerate(this.ctrlPts2[tri[0]], this.ctrlPts2[tri[1]], this.ctrlPts2[tri[2]])
      ;(bad ? degenerate : usable).push(tri)
    }
    this.georefTIN1Triangles = usable;
    /** @type {number[][]} Delaunay triangles dropped as degenerate (diagnostic) */
    this.georefTIN1DegenerateTriangles = degenerate;
    this.georefTIN1Centroids = GeometryLib.centroidsOfTriangles(this.georefTIN1Triangles, this.georefTIN1Vertices);
    try {
      this.tin1AffineParams = GeometryLib.affineParamsOfTriangles(this.georefTIN1Triangles, this.ctrlPts1, this.ctrlPts2);
    } catch (e) {
      // Not expected once degenerate triangles are dropped; report it typed rather than as a mathjs Error.
      throw new SingularMatrixError('TIN', e.message)
    }
    // Detect triangles where the affine mapping flips orientation (signed area changes sign)
    this.georefTIN1FlippedIndices = GeometryLib.flippedTriangleIndices(
      this.georefTIN1Triangles, this.georefTIN1Vertices, this.ctrlPts2
    );
    // Triangles that disagree with the majority orientation — see
    // GeometryLib.orientationOutlierIndices for why this is not the same as
    // the flipped set whenever the two CRS differ in handedness.
    this.georefTIN1OrientationOutliers = GeometryLib.orientationOutlierIndices(
      this.georefTIN1FlippedIndices, this.georefTIN1Triangles.length
    );
    this.params.forward.tin = true;
  }

  /**
   * @private — compute and cache inverse TIN (CRS2 → CRS1) data.
   *
   * IMPORTANT: The inverse TIN reuses the SAME triangle connectivity
   * as the forward TIN (built from ctrlPts1). This ensures that a point
   * mapped forward via triangle A is always mapped back via the SAME
   * triangle A, guaranteeing consistent round-trips.
   *
   * Only the centroids (recomputed in ctrlPts2 space for nearest-centroid
   * lookup) and affine params (ctrlPts2 → ctrlPts1 direction) differ.
   */
  _computeInverseTIN () {
    if (this.params.inverse.tin) return;
    // Ensure the forward TIN is available so we can reuse its triangles.
    this._computeForwardTIN();
    // Reuse the forward TIN's triangle topology — do NOT run a new Delaunay on ctrlPts2.
    this.georefTIN2 = this.georefTIN1;
    this.georefTIN2Triangles = this.georefTIN1Triangles;
    // Centroids must be computed in ctrlPts2 space (for nearest-centroid search).
    this.georefTIN2Vertices = this.ctrlPts2;
    this.georefTIN2Centroids = GeometryLib.centroidsOfTriangles(this.georefTIN2Triangles, this.ctrlPts2);
    // Affine params go from ctrlPts2 → ctrlPts1 (inverse direction).
    try {
      this.tin2AffineParams = GeometryLib.affineParamsOfTriangles(
        this.georefTIN2Triangles, this.ctrlPts2, this.ctrlPts1
      );
    } catch (e) {
      throw new SingularMatrixError('TIN', e.message)
    }
    // Flipped indices are the same as forward (same triangles, same vertex pairs).
    this.georefTIN2FlippedIndices = this.georefTIN1FlippedIndices;
    this.georefTIN2OrientationOutliers = this.georefTIN1OrientationOutliers;
    this.params.inverse.tin = true;
  }

  /** @private — compute and cache forward triangle-contains (CRS1 → CRS2) data */
  _computeForwardTriangles () {
    if (this.params.forward.triangles) return;
    this.georefTriangles1 = GeometryLib.generateTrianglesFromGeorefPoints(this.ctrlPts1, this.ctrlPts2);
    this.georefTriangles1Centroids = GeometryLib.centroidsOfTriangles(this.georefTriangles1, this.ctrlPts1);
    this.triangles1AffineParams = GeometryLib.affineParamsOfTriangles(this.georefTriangles1, this.ctrlPts1, this.ctrlPts2);
    this.params.forward.triangles = true;
  }

  /** @private — compute and cache inverse triangle-contains (CRS2 → CRS1) data */
  _computeInverseTriangles () {
    if (this.params.inverse.triangles) return;
    this.georefTriangles2 = GeometryLib.generateTrianglesFromGeorefPoints(this.ctrlPts2, this.ctrlPts1);
    this.georefTriangles2Centroids = GeometryLib.centroidsOfTriangles(this.georefTriangles2, this.ctrlPts2);
    this.triangles2AffineParams = GeometryLib.affineParamsOfTriangles(this.georefTriangles2, this.ctrlPts2, this.ctrlPts1);
    this.params.inverse.triangles = true;
  }


  // --- FORWARD TRANSFORMATION METHODS ---

  georefPolynomial (coords, order) {
    // Calculate coefficients on-demand if they don't exist
    if (this.params.forward.poly[order] === undefined) {
      this.params.forward.poly[order] = this._calculatePolynomialCoefficients(this.ctrlPts1, this.ctrlPts2, order);
    }
    return this._applyPolynomial(coords, order, this.params.forward.poly[order]);
  }

  georefTPS (coords) {
    // Calculate coefficients on-demand if they don't exist
    if (this.params.forward.tps === null) {
      this.params.forward.tps = this._calculateTPSCoefficients(this.ctrlPts1, this.ctrlPts2);
    }
    return this._applyTPS(coords, this.params.forward.tps, this.ctrlPts1);
  }

  // --- INVERSE TRANSFORMATION METHODS ---

  georefInversePolynomial (coords, order) {
    // Calculate coefficients on-demand if they don't exist
    if (this.params.inverse.poly[order] === undefined) {
      this.params.inverse.poly[order] = this._calculatePolynomialCoefficients(this.ctrlPts2, this.ctrlPts1, order);
    }
    return this._applyPolynomial(coords, order, this.params.inverse.poly[order]);
  }

  georefInverseTPS (coords) {
    // Calculate coefficients on-demand if they don't exist
    if (this.params.inverse.tps === null) {
      this.params.inverse.tps = this._calculateTPSCoefficients(this.ctrlPts2, this.ctrlPts1);
    }
    return this._applyTPS(coords, this.params.inverse.tps, this.ctrlPts2);
  }

  // --- PRIVATE CALCULATION & APPLY METHODS (No changes here) ---

  /**
   * @private
   * Least-squares fit of a polynomial of the given order mapping `sourcePoints` to `targetPoints`.
   *
   * Since 0.2.0 the source coordinates are normalised before the design matrix is built, and the
   * system is solved by Householder QR on the design matrix itself rather than by LU on the normal
   * equations AᵀA (which squares the condition number). The exact sequence of operations is part of
   * the contract, so that the Python and Swift ports can reproduce it bit for bit:
   *
   * 1. Per axis k ∈ {x, y}: `center[k]` = (left-to-right sum of the source values) / n;
   *    `scale[k]` = max |value − center[k]|, replaced by 1 when it is 0 (the rank check in step 4
   *    then reports the degenerate axis).
   * 2. Each source point becomes u = (sx − center[0]) / scale[0], v = (sy − center[1]) / scale[1],
   *    and its design row is the usual monomial vector of (u, v) (see {@link PointGeoreferencer#_polynomialTerms}).
   * 3. {@link householderLeastSquares} solves A·c ≈ bx and A·c ≈ by together.
   * 4. If any |R_kk| ≤ max(max(m, N)·ε, 4·noise)·max|R_jj| the fit throws `SingularMatrixError`, where
   *    noise = max over k of ε·max_i|source_i[k]| / scale[k] is one input ulp in normalised units
   *    (see `ROUNDING_NOISE_FACTOR`; the noise term is new in 0.2.1).
   *
   * @returns {{x: number[], y: number[], center: number[], scale: number[]}} coefficients in the
   *   normalised coordinates, plus the normalisation that {@link PointGeoreferencer#_applyPolynomial} must apply
   * @throws {InsufficientControlPointsError} if there are too few points for the order
   * @throws {SingularMatrixError} if the design matrix is rank-deficient
   */
  _calculatePolynomialCoefficients (sourcePoints, targetPoints, order) {
    const n = sourcePoints.length;
    const requiredPoints = { 1: 3, 2: 6, 3: 10 };
    if (requiredPoints[order] === undefined) {
      throw new RangeError(`_calculatePolynomialCoefficients: unsupported polynomial order ${order} (must be 1, 2, or 3)`)
    }

    if (n < requiredPoints[order]) {
      throw new InsufficientControlPointsError(requiredPoints[order], n, `Polynomial(order=${order})`)
    }

    // 1. normalisation
    const { center, scale, noise } = this._normalisation(sourcePoints);

    // 2. design matrix in normalised coordinates
    const A = sourcePoints.map(([sx, sy]) =>
      this._polynomialTerms((sx - center[0]) / scale[0], (sy - center[1]) / scale[1], order));
    const bx = targetPoints.map(p => p[0]);
    const by = targetPoints.map(p => p[1]);

    // 3–4. QR solve with rank check
    const { solutions, diagR } = householderLeastSquares(A, [bx, by]);
    const deficiency = rankDeficiency(diagR, Math.max(n, A[0].length), noise);
    if (deficiency !== null) {
      throw new SingularMatrixError(`Polynomial(order=${order})`, deficiency)
    }
    return { x: solutions[0], y: solutions[1], center, scale };
  }

  /**
   * @private
   * Per-axis normalisation shared by the polynomial fit and the TPS collinearity check.
   * center[k] = (left-to-right sum of p[k]) / n; scale[k] = max |p[k] − center[k]| (1 if 0);
   * noise = max over k of EPSILON · max|p[k]| / scale[k], the size of one input ulp after normalising.
   * @param {number[][]} points
   * @returns {{center: number[], scale: number[], noise: number}}
   */
  _normalisation (points) {
    const n = points.length;
    const center = [0, 0];
    const scale = [0, 0];
    let noise = 0;
    for (let k = 0; k < 2; k++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += points[i][k];
      center[k] = sum / n;
      let maxDev = 0;
      let maxAbs = 0;
      for (let i = 0; i < n; i++) {
        const d = Math.abs(points[i][k] - center[k]);
        if (d > maxDev) maxDev = d;
        const a = Math.abs(points[i][k]);
        if (a > maxAbs) maxAbs = a;
      }
      scale[k] = maxDev > 0 ? maxDev : 1;
      const nk = Number.EPSILON * maxAbs / scale[k];
      if (nk > noise) noise = nk;
    }
    return { center, scale, noise };
  }

  /**
   * @private
   * Monomial vector of a polynomial transform, in the order used by the coefficients.
   */
  _polynomialTerms (x, y, order) {
    if (order === 1) return [1, x, y];
    if (order === 2) return [1, x, y, x * y, x * x, y * y];
    if (order === 3) return [1, x, y, x * y, x * x, y * y, x * x * y, x * y * y, x * x * x, y * y * y];
    throw new RangeError(`_applyPolynomial: unsupported polynomial order ${order} (must be 1, 2, or 3)`)
  }

  _calculateTPSCoefficients (sourcePoints, targetPoints) {
    const n = sourcePoints.length;
    if (n < 3) throw new InsufficientControlPointsError(3, n, 'TPS')

    const P = sourcePoints.map(([sx, sy]) => [1, sx, sy]);
    const K = this._makeTPSKernelMatrix(sourcePoints);

    const M_top = K.map((row, i) => [...row, ...P[i]]);
    const M_bottom = transpose(P).map(row => [...row, 0, 0, 0]);
    const M = [...M_top, ...M_bottom];

    const yx = [...targetPoints.map(p => p[0]), 0, 0, 0];
    const yy = [...targetPoints.map(p => p[1]), 0, 0, 0];

    // mathjs treats |x| <= 1e-15 as zero and, with a zero right-hand side, silently "chooses 0" for a
    // singular row instead of throwing, so rank deficiency is checked explicitly first.
    const deficiency = this._tpsRankDeficiency(sourcePoints)
    if (deficiency !== null) throw new SingularMatrixError('TPS', deficiency)

    try {
      const lupM = lup(M)
      return { x: lusolve(lupM, yx).toArray().flat(), y: lusolve(lupM, yy).toArray().flat() };
    } catch (e) {
      throw new SingularMatrixError('TPS', e.message)
    }
  }

  /**
   * @private
   * Rank check for the TPS system.
   *
   * The TPS system is nonsingular exactly when the control points are pairwise distinct and not all
   * collinear. Since 0.2.1 both conditions are tested geometrically, with the same input-rounding
   * allowance as every other degeneracy test (see `ROUNDING_NOISE_FACTOR`). A pivot test on the TPS
   * matrix cannot apply that allowance consistently, because its pivots respond to a deviation
   * roughly quadratically (through the r²·log r² kernel) rather than linearly. Exact procedure (for ports):
   *
   * 1. Coincidence: for i < j (row-major), points i and j coincide if
   *    !(Math.sqrt(dx·dx + dy·dy) > 4·EPSILON·M), M = max of the four |coordinates| of the pair.
   * 2. Collinearity: the order-1 polynomial rank check (`_normalisation`, design rows [1, u, v],
   *    `householderLeastSquares` with no right-hand side, `rankDeficiency(diagR, max(n, 3), noise)`).
   * 3. Guard, unchanged from 0.2.0: build the TPS matrix from the points centred on their mean and
   *    divided by their largest deviation over both axes (1 if 0), factorise it with mathjs `lup`,
   *    and pass diag(U) to `rankDeficiency` with dimension n + 3 and no noise term.
   *
   * The solve itself uses the original matrix, so TPS outputs are unchanged.
   *
   * @param {number[][]} sourcePoints
   * @returns {string|null} a description of the degeneracy, or null if the system is full rank
   */
  _tpsRankDeficiency (sourcePoints) {
    const n = sourcePoints.length

    // 1. coincident points
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = sourcePoints[i], b = sourcePoints[j]
        const dx = a[0] - b[0], dy = a[1] - b[1]
        const M = Math.max(Math.abs(a[0]), Math.abs(a[1]), Math.abs(b[0]), Math.abs(b[1]))
        if (!(Math.sqrt(dx * dx + dy * dy) > ROUNDING_NOISE_FACTOR * Number.EPSILON * M)) {
          return `control points ${i} and ${j} coincide`
        }
      }
    }

    // 2. all points collinear
    {
      const { center, scale, noise } = this._normalisation(sourcePoints)
      const A = sourcePoints.map(([x, y]) => this._polynomialTerms((x - center[0]) / scale[0], (y - center[1]) / scale[1], 1))
      const { diagR } = householderLeastSquares(A, [])
      const collinear = rankDeficiency(diagR, Math.max(n, 3), noise)
      if (collinear !== null) return `control points are collinear (${collinear})`
    }

    // 3. guard on the normalised TPS matrix
    const center = [0, 0]
    for (let k = 0; k < 2; k++) {
      let sum = 0
      for (let i = 0; i < n; i++) sum += sourcePoints[i][k]
      center[k] = sum / n
    }
    let scale = 0
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 2; k++) {
        const d = Math.abs(sourcePoints[i][k] - center[k])
        if (d > scale) scale = d
      }
    }
    if (!(scale > 0)) scale = 1
    const q = sourcePoints.map(([x, y]) => [(x - center[0]) / scale, (y - center[1]) / scale])

    const P = q.map(([x, y]) => [1, x, y])
    const K = this._makeTPSKernelMatrix(q)
    const M = [...K.map((row, i) => [...row, ...P[i]]), ...transpose(P).map(row => [...row, 0, 0, 0])]
    let U
    try {
      U = lup(M).U
    } catch (e) {
      return e.message
    }
    if (!Array.isArray(U)) U = U.toArray()
    return rankDeficiency(U.map((row, i) => row[i]), M.length)
  }

  _makeTPSKernelMatrix (points) {
    const n = points.length;
    const K = Array(n).fill(0).map(() => Array(n).fill(0));
    for (let i = 0; i < n; i++) {
      for (let j = i; j < n; j++) {
        if (i === j) continue;
        const dx = points[i][0] - points[j][0], dy = points[i][1] - points[j][1];
        const r_sq = dx * dx + dy * dy;
        const val = r_sq > 0 ? r_sq * Math.log(r_sq) : 0;
        K[i][j] = K[j][i] = val;
      }
    }
    return K;
  }

  _applyPolynomial (coords, order, coeffs) {
    let [x, y] = coords;
    // Coefficients from 0.2.0 on are fitted in normalised coordinates. Coefficients without a
    // normalisation (e.g. supplied through the constructor's `params` from an older version)
    // are applied to the raw coordinates as before.
    if (coeffs.center !== undefined && coeffs.scale !== undefined) {
      x = (x - coeffs.center[0]) / coeffs.scale[0];
      y = (y - coeffs.center[1]) / coeffs.scale[1];
    }
    const vec = this._polynomialTerms(x, y, order);

    return [multiply(transpose(coeffs.x), vec), multiply(transpose(coeffs.y), vec)];
  }

  _applyTPS (coords, coeffs, refPoints) {
    const [x, y] = coords;
    const n = refPoints.length;

    const weightsX = coeffs.x.slice(0, n), affineX = coeffs.x.slice(n);
    const weightsY = coeffs.y.slice(0, n), affineY = coeffs.y.slice(n);

    let sumX = affineX[0] + affineX[1] * x + affineX[2] * y;
    let sumY = affineY[0] + affineY[1] * x + affineY[2] * y;

    for (let i = 0; i < n; i++) {
      const dx = x - refPoints[i][0], dy = y - refPoints[i][1];
      const r_sq = dx * dx + dy * dy;
      if (r_sq > 0) {
        const kernelVal = r_sq * Math.log(r_sq);
        sumX += weightsX[i] * kernelVal;
        sumY += weightsY[i] * kernelVal;
      }
    }
    return [sumX, sumY];
  }

  /**
   * @summary geo-reference the point or points from coordinate sytem 1 to coordinate sytem 2 with affine transform based on nearest triangle that contains the point if possible
   * @param {number[][]|number[]} pt the coordinates to be transformed, e.g., [[lon, lat], ...] or [lon, lat]
   * @param {object|null} [extra=null] extra parameters
   * @returns {number[][]|number[]} the transformed coordinates, e.g., [[x, y], ...] or [x, y]
   * @throws {NoTrianglesError} if no triangle-contains triangle could be built from the control points
   */
  georefAffineWithTriangleContains (pt, extra = null) {
    if (this.params.tinOnly === true) {
      return null
    }
    this._computeForwardTriangles()
    if (pt === undefined || pt === null) {
      return null
    }
    if (this.georefTriangles1.length === 0) throw new NoTrianglesError('TriangleContains', this.ctrlPts1.length)
    return this._batchOrSingle(pt, extra, (p, e) => {
      const [triIdx, inside] = GeometryLib.georefTriangleForPoint(this.georefTriangles1, this.ctrlPts1, this.georefTriangles1Centroids, p, this.crs1)
      const params = this.triangles1AffineParams[triIdx]
      if (e !== null) e.inside = inside
      return GeometryLib.affineTransformPoint(p, params)
    })
  }

  /**
   * @summary geo-reference the point or points from coordinate sytem 2 to coordinate system 1 with affine transform based on nearest triangle that contains the point if possible
   * @param {number[][]|number[]} pt the coordinates to be transformed, e.g., [[lon, lat], ...] or [lon, lat]
   * @param {object|null} [extra=null] extra parameters
   * @returns {number[][]|number[]} the transformed coordinates, e.g., [[x, y], ...] or [x, y]
   * @throws {NoTrianglesError} if no triangle-contains triangle could be built from the control points
   */
  georefInverseAffineWithTriangleContains (pt, extra = null) {
    if (this.params.tinOnly === true) {
      return null
    }
    this._computeInverseTriangles()
    if (pt === undefined || pt === null) {
      return null
    }
    if (this.georefTriangles2.length === 0) throw new NoTrianglesError('TriangleContains', this.ctrlPts2.length)
    return this._batchOrSingle(pt, extra, (p, e) => {
      const [triIdx, inside] = GeometryLib.georefTriangleForPoint(this.georefTriangles2, this.ctrlPts2, this.georefTriangles2Centroids, p, this.crs2)
      const params = this.triangles2AffineParams[triIdx]
      if (e !== null) e.inside = inside
      return GeometryLib.affineTransformPoint(p, params)
    })
  }

  /**
   * @summary geo-reference the geographic point or points from coordinate system 1 to coordinate system 2 with affine transform based on TIN
   * @param {number[][]|number[]} pt the coordinates to be transformed, e.g., [[lon, lat], ...] or [lon, lat]
   * @param {object|null} [extra=null] extra output object.
   *   On return, `extra.inside` is `true` if the point is inside the TIN, `false` if extrapolated.
   *   `extra.flippedTriangle` is `true` if the chosen triangle has an orientation flip between the two CRS
   *   (i.e., the affine mapping is a reflection). The result is still geometrically correct.
   * @param {boolean} [handle_exception=true] **Deprecated, has no effect.** Accepted for backward
   *   compatibility only. It used to guard a branch for a triangle without affine parameters, which
   *   cannot occur: every TIN triangle has parameters, and an empty TIN throws `NoTrianglesError`.
   * @returns {number[][]|number[]} the transformed coordinates, e.g., [[x, y], ...] or [x, y]
   * @throws {NoTrianglesError} if the control points produce no TIN triangle
   *   (fewer than 3 points, or all collinear or coincident)
   */
  georefAffineWithTIN (pt, extra = null, handle_exception = true) {
    this._computeForwardTIN()
    if (pt === undefined || pt === null) {
      return null
    }
    if (this.georefTIN1Triangles.length === 0) throw new NoTrianglesError('TIN', this.ctrlPts1.length)
    return this._batchOrSingle(pt, extra, (p, e) => {
      const [triIdx, inside] = GeometryLib.georefTriangleForPoint(this.georefTIN1Triangles, this.georefTIN1Vertices, this.georefTIN1Centroids, p, this.crs1)
      const params = this.tin1AffineParams[triIdx]
      if (e !== null) {
        e.inside = inside
        e.flippedTriangle = inside && this.georefTIN1FlippedIndices !== null && this.georefTIN1FlippedIndices.has(triIdx)
        e.orientationOutlier = inside && this.georefTIN1OrientationOutliers !== null && this.georefTIN1OrientationOutliers !== undefined && this.georefTIN1OrientationOutliers.has(triIdx)
      }
      return GeometryLib.affineTransformPoint(p, params)
    })
  }


  /**
   * @summary geo-reference from coordinate system 1 to coordinate system 2 with affine transform based on TIN,
   *   automatically falling back to TPS where the TIN result is unreliable.
   *
   * Outside the convex hull the TIN has no containing triangle, so it borrows the affine frame of the
   * nearest one and extrapolates along it. That frame is fitted to a small local patch and says nothing
   * about the map beyond it, so the error grows quickly with distance. TPS extrapolates smoothly and
   * globally instead, and is used whenever the query point falls outside the TIN.
   *
   * Inside the TIN the affine result is always kept, including in triangles whose orientation is
   * flipped. An affine map preserves barycentric coordinates, so a point inside a source triangle
   * always lands inside the corresponding target triangle — a flip changes the orientation, not that
   * containment. A flip means the control points themselves describe a fold, which TPS cannot undo
   * either: it interpolates the same control points and folds too, just smoothly. Falling back there
   * would trade away the TIN's locality and exactness for no gain, so instead the condition is merely
   * reported through `extra.orientationOutlier` as a hint that a correspondence may be mismatched.
   *
   * @param {number[][]|number[]} pt the coordinates to be transformed, e.g., [[lon, lat], ...] or [lon, lat]
   * @param {object|null} [extra=null] extra output object.
   *   On return, `extra.inside` and `extra.flippedTriangle` are as in {@link PointGeoreferencer#georefAffineWithTIN},
   *   and `extra.usedFallbackTPS` is `true` if TPS produced the result. For a batch input each is an array
   *   parallel to `pt`.
   * @param {boolean} [handle_exception=false] **Deprecated, has no effect** (see {@link PointGeoreferencer#georefAffineWithTIN}).
   * @returns {number[][]|number[]} the transformed coordinates, e.g., [[x, y], ...] or [x, y]
   * @throws {NoTrianglesError} if the control points produce no TIN triangle (TPS is not tried: it
   *   cannot be fitted to such points either)
   * @throws {InsufficientControlPointsError|SingularMatrixError} if the fallback is needed but TPS cannot be fitted
   */
  georefAffineWithTINFallbackTPS (pt, extra = null, handle_exception = false) {
    this._computeForwardTIN()
    if (pt === undefined || pt === null) {
      return null
    }
    return this._batchOrSingle(pt, extra, (p, e) => {
      // A local object is needed even when the caller did not ask for `extra`,
      // since the fallback decision is driven by that metadata.
      const meta = e !== null ? e : {}
      const result = this.georefAffineWithTIN(p, meta, handle_exception)
      if (result === null || meta.inside !== true) {
        if (e !== null) e.usedFallbackTPS = true
        return this.georefTPS(p)
      }
      if (e !== null) e.usedFallbackTPS = false
      return result
    })
  }

  /**
   * @summary geo-reference the geographic point or points from coordinate system 2 to coordinate system 1 with affine transform based on TIN
   * @param {number[][]|number[]} pt the coordinates to be transformed, e.g., [[lon, lat], ...] or [lon, lat]
   * @param {object|null} [extra=null] extra output object.
   *   On return, `extra.inside` is `true` if the point is inside the TIN, `false` if extrapolated.
   *   `extra.flippedTriangle` is `true` if the chosen triangle has an orientation flip between the two CRS.
   * @param {boolean} [handle_exception=true] **Deprecated, has no effect.** Accepted for backward
   *   compatibility only. It used to guard a branch for a triangle without affine parameters, which
   *   cannot occur: every TIN triangle has parameters, and an empty TIN throws `NoTrianglesError`.
   * @returns {number[][]|number[]} the transformed coordinates, e.g., [[x, y], ...] or [x, y]
   * @throws {NoTrianglesError} if the control points produce no TIN triangle
   *   (fewer than 3 points, or all collinear or coincident)
   */
  georefInverseAffineWithTIN (pt, extra = null, handle_exception = true) {
    this._computeInverseTIN()
    if (pt === undefined || pt === null) {
      return null
    }
    if (this.georefTIN2Triangles.length === 0) throw new NoTrianglesError('TIN', this.ctrlPts2.length)
    return this._batchOrSingle(pt, extra, (p, e) => {
      // The flipped set is supplied here (and not in the forward direction)
      // because this search runs over the TIN's image, which can fold.
      const [triIdx, inside] = GeometryLib.georefTriangleForPoint(this.georefTIN2Triangles, this.georefTIN2Vertices, this.georefTIN2Centroids, p, this.crs2, this.georefTIN2FlippedIndices)
      const params = this.tin2AffineParams[triIdx]
      if (e !== null) {
        e.inside = inside
        e.flippedTriangle = inside && this.georefTIN2FlippedIndices !== null && this.georefTIN2FlippedIndices.has(triIdx)
        e.orientationOutlier = inside && this.georefTIN2OrientationOutliers !== null && this.georefTIN2OrientationOutliers !== undefined && this.georefTIN2OrientationOutliers.has(triIdx)
      }
      return GeometryLib.affineTransformPoint(p, params)
    })
  }


  /**
   * @summary geo-reference from coordinate system 2 to coordinate system 1 with affine transform based on TIN,
   *   automatically falling back to inverse TPS where the TIN result is unreliable.
   *
   * Inverse counterpart of {@link PointGeoreferencer#georefAffineWithTINFallbackTPS}.
   *
   * @param {number[][]|number[]} pt the coordinates to be transformed, e.g., [[lon, lat], ...] or [lon, lat]
   * @param {object|null} [extra=null] extra output object.
   *   On return, `extra.inside` and `extra.flippedTriangle` are as in {@link PointGeoreferencer#georefInverseAffineWithTIN},
   *   and `extra.usedFallbackTPS` is `true` if inverse TPS produced the result. For a batch input each is an array
   *   parallel to `pt`.
   * @param {boolean} [handle_exception=false] **Deprecated, has no effect** (see {@link PointGeoreferencer#georefInverseAffineWithTIN}).
   * @returns {number[][]|number[]} the transformed coordinates, e.g., [[x, y], ...] or [x, y]
   * @throws {NoTrianglesError} if the control points produce no TIN triangle (TPS is not tried: it
   *   cannot be fitted to such points either)
   * @throws {InsufficientControlPointsError|SingularMatrixError} if the fallback is needed but TPS cannot be fitted
   */
  georefInverseAffineWithTINFallbackTPS (pt, extra = null, handle_exception = false) {
    this._computeInverseTIN()
    if (pt === undefined || pt === null) {
      return null
    }
    return this._batchOrSingle(pt, extra, (p, e) => {
      const meta = e !== null ? e : {}
      const result = this.georefInverseAffineWithTIN(p, meta, handle_exception)
      if (result === null || meta.inside !== true) {
        if (e !== null) e.usedFallbackTPS = true
        return this.georefInverseTPS(p)
      }
      if (e !== null) e.usedFallbackTPS = false
      return result
    })
  }
}
