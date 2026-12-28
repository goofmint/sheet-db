import { z } from "zod";
import { geoPointSchema, type ParseGeoPoint } from "../sheets/values.ts";

/** 位置情報の条件（設計 §4.3）の検証と計算。SQL の組み立ては `where.ts` が行う。 */

/** 地球の半径。Parse の SDK と同じ値を使う。 */
export const EARTH_RADIUS_KM = 6371;
export const EARTH_RADIUS_MILES = 3958.8;

/** 緯度・経度の範囲（度）。境界を含む。 */
export interface GeoBounds {
  south: number;
  north: number;
  /** `[西, 東]` の一覧。どれかに入ればよい。日付変更線をまたぐ範囲は 2 つに分かれる。 */
  longitudes: [west: number, east: number][];
}

/** 位置情報の条件が表す範囲。境界を含む。`bounds` は範囲全体を囲む。 */
export type GeoArea =
  | { kind: "box"; bounds: GeoBounds }
  | { kind: "polygon"; bounds: GeoBounds; vertices: ParseGeoPoint[] }
  | {
      kind: "circle";
      bounds: GeoBounds;
      center: ParseGeoPoint;
      /** 中心角（ラジアン）。上限が無ければ Infinity。 */
      radius: number;
    };

/** GeoPoint か、SDK が送る `[経度, 緯度]`。 */
const coordinateSchema = z.union([
  geoPointSchema,
  z
    .tuple([z.number(), z.number()])
    .transform(([longitude, latitude]) => ({
      __type: "GeoPoint" as const,
      latitude,
      longitude,
    }))
    .pipe(geoPointSchema),
]);

/** 距離。単位は使う側が決める。 */
export const distanceSchema = z.number().min(0);
export const boxSchema = z
  .tuple([geoPointSchema, geoPointSchema])
  .transform(([southwest, northeast]) => boxArea(southwest, northeast));
export const polygonSchema = z
  .array(coordinateSchema)
  .min(3)
  .transform(polygonArea);
export const centerSphereSchema = z
  .tuple([coordinateSchema, distanceSchema])
  .transform(([center, radius]) => circleArea(center, radius));

const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
const toDegrees = (radians: number) => (radians * 180) / Math.PI;

/** 2 点の中心角（ラジアン）をハバーサイン公式で求める。 */
export function angularDistance(a: ParseGeoPoint, b: ParseGeoPoint): number {
  // 日付変更線の両側でも丸め誤差に差が出ないよう、経度の差は 180 度以下に直す
  const difference = Math.abs(b.longitude - a.longitude);
  // 極では経度が違っても同じ地点になる
  const longitude =
    Math.abs(a.latitude) === 90 || Math.abs(b.latitude) === 90
      ? 0
      : Math.min(difference, 360 - difference);
  const h =
    Math.sin(toRadians(b.latitude - a.latitude) / 2) ** 2 +
    Math.cos(toRadians(a.latitude)) *
      Math.cos(toRadians(b.latitude)) *
      Math.sin(toRadians(longitude) / 2) ** 2;
  // 対蹠点の近くでは、丸め誤差で 1 をわずかに超えることがある
  return 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function boxArea(southwest: ParseGeoPoint, northeast: ParseGeoPoint): GeoArea {
  return {
    kind: "box",
    bounds: {
      south: southwest.latitude,
      north: northeast.latitude,
      longitudes: [[southwest.longitude, northeast.longitude]],
    },
  };
}

function polygonArea(vertices: ParseGeoPoint[]): GeoArea {
  const range = (values: number[]): [number, number] => [
    values.reduce((a, b) => Math.min(a, b)),
    values.reduce((a, b) => Math.max(a, b)),
  ];
  const [south, north] = range(vertices.map(({ latitude }) => latitude));
  return {
    kind: "polygon",
    vertices,
    bounds: {
      south,
      north,
      longitudes: [range(vertices.map(({ longitude }) => longitude))],
    },
  };
}

/**
 * `bounds` を広げる幅（ラジアン）。約 1 m。
 * ハバーサイン公式の誤差は最大で 1e-8 ほどあり、円の縁の点を取りこぼさないようにする。
 */
const BOUNDS_MARGIN = 2e-7;

export function circleArea(center: ParseGeoPoint, radius: number): GeoArea {
  const { latitude, longitude } = center;
  const reach = radius + BOUNDS_MARGIN;
  const south = latitude - toDegrees(reach);
  const north = latitude + toDegrees(reach);
  return {
    kind: "circle",
    center,
    radius,
    bounds: {
      south: Math.max(south, -90),
      north: Math.min(north, 90),
      longitudes:
        // 極を含む円は、すべての経度にかかる
        south <= -90 || north >= 90
          ? [[-180, 180]]
          : longitudesAround(
              longitude,
              toDegrees(
                Math.asin(
                  Math.min(1, Math.sin(reach) / Math.cos(toRadians(latitude))),
                ),
              ),
            ),
    },
  };
}

/** `center` から東西に `delta`（90 度以下）の範囲を、-180〜180 度に収まるように分ける。 */
function longitudesAround(
  center: number,
  delta: number,
): GeoBounds["longitudes"] {
  const west = center - delta;
  const east = center + delta;
  if (west < -180) {
    return [
      [west + 360, 180],
      [-180, east],
    ];
  }
  if (east > 180) {
    return [
      [west, 180],
      [-180, east - 360],
    ];
  }
  return [[west, east]];
}

export function isInside(point: ParseGeoPoint, area: GeoArea): boolean {
  switch (area.kind) {
    case "box":
      return isWithinBounds(point, area.bounds);
    case "polygon":
      return (
        isWithinBounds(point, area.bounds) &&
        isInsidePolygon(point, area.vertices)
      );
    case "circle":
      return angularDistance(point, area.center) <= area.radius;
  }
}

export const isWithinBounds = (
  { latitude, longitude }: ParseGeoPoint,
  { south, north, longitudes }: GeoBounds,
) =>
  latitude >= south &&
  latitude <= north &&
  longitudes.some(([west, east]) => longitude >= west && longitude <= east);

/** 辺の上とみなす、辺からの距離（度）。約 0.1 mm。小数の座標の丸め誤差を吸収する。 */
const EDGE_TOLERANCE = 1e-9;

/** 経度を x、緯度を y とする平面上で、交差数により内外を判定する。辺と頂点は内側とする。 */
function isInsidePolygon(
  { latitude: y, longitude: x }: ParseGeoPoint,
  vertices: readonly ParseGeoPoint[],
): boolean {
  let inside = false;
  let previous = vertices.at(-1);
  for (const current of vertices) {
    if (previous === undefined) break;
    const { latitude: y1, longitude: x1 } = previous;
    const { latitude: y2, longitude: x2 } = current;
    previous = current;
    const cross = (x2 - x1) * (y - y1) - (y2 - y1) * (x - x1);
    if (
      Math.abs(cross) <= EDGE_TOLERANCE * Math.hypot(x2 - x1, y2 - y1) &&
      x >= Math.min(x1, x2) &&
      x <= Math.max(x1, x2) &&
      y >= Math.min(y1, y2) &&
      y <= Math.max(y1, y2)
    ) {
      return true;
    }
    // 頂点を 2 回数えないよう、辺の片方の端だけを含める。cross の符号で点の左右が分かる
    if (y1 > y !== y2 > y && cross > 0 === y2 > y1) inside = !inside;
  }
  return inside;
}
