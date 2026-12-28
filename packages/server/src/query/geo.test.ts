import { describe, expect, it } from "vitest";
import {
  angularDistance,
  circleArea,
  EARTH_RADIUS_KM,
  isInside,
  isWithinBounds,
  polygonSchema,
} from "./geo.ts";

const geo = (latitude: number, longitude: number) => ({
  __type: "GeoPoint" as const,
  latitude,
  longitude,
});

describe("angularDistance", () => {
  it.each([
    ["同じ点", geo(35, 139), geo(35, 139), 0],
    ["赤道上の 90 度", geo(0, 0), geo(0, 90), Math.PI / 2],
    ["日付変更線をまたぐ 2 度", geo(0, 179), geo(0, -179), Math.PI / 90],
    ["経度 180 と -180 は同じ", geo(0, 180), geo(0, -180), 0],
    ["経度の違う同じ極", geo(90, 0), geo(90, 180), 0],
    ["極と極", geo(90, 0), geo(-90, 120), Math.PI],
    ["対蹠点", geo(35.3, 139.7), geo(-35.3, -40.3), Math.PI],
  ])("%s", (_, a, b, expected) => {
    expect(angularDistance(a, b)).toBeCloseTo(expected, 7);
    expect(angularDistance(b, a)).toBeCloseTo(expected, 7);
  });

  it("東京と大阪は約 403 km", () => {
    const radians = angularDistance(
      geo(35.6812, 139.7671),
      geo(34.7025, 135.4959),
    );
    expect(radians * EARTH_RADIUS_KM).toBeGreaterThan(400);
    expect(radians * EARTH_RADIUS_KM).toBeLessThan(406);
  });
});

describe("circleArea", () => {
  it("半径 0 の円は、経度の違う同じ極を含む", () => {
    expect(isInside(geo(90, 180), circleArea(geo(90, 0), 0))).toBe(true);
    expect(isInside(geo(-90, 180), circleArea(geo(-90, 0), 0))).toBe(true);
    expect(isInside(geo(89.999, 0), circleArea(geo(90, 0), 0))).toBe(false);
  });

  it("どの円でも、円の中の点は bounds に入る", () => {
    const points = [];
    for (let latitude = -90; latitude <= 90; latitude += 7.5) {
      for (let longitude = -180; longitude <= 180; longitude += 7.5) {
        points.push(geo(latitude, longitude));
      }
    }
    const missed = [];
    for (const center of points) {
      // 7.5 度の倍数の半径では、縁の上に点が乗る
      for (const degrees of [0, 7.5, 40, 82.5, 90, 135, 180, Infinity]) {
        const area = circleArea(center, (degrees * Math.PI) / 180);
        for (const point of points) {
          if (isInside(point, area) && !isWithinBounds(point, area.bounds)) {
            missed.push({ center, degrees, point });
          }
        }
      }
    }
    expect(missed).toEqual([]);
  });

  it("極を含む円は経度で絞らない", () => {
    expect(circleArea(geo(89, 10), 0.1).bounds).toMatchObject({
      north: 90,
      longitudes: [[-180, 180]],
    });
    expect(circleArea(geo(-89, 10), 0.1).bounds).toMatchObject({
      south: -90,
      longitudes: [[-180, 180]],
    });
  });

  it("日付変更線をまたがなければ範囲は 1 つ", () => {
    expect(circleArea(geo(0, 0), 0.1).bounds.longitudes).toHaveLength(1);
  });
});

describe("$polygon", () => {
  const inside = (vertices: number[][], latitude: number, longitude: number) =>
    isInside(geo(latitude, longitude), polygonSchema.parse(vertices));

  // [経度, 緯度]。上辺の中央が (5, 5) までくぼんだ凹形
  const concave = [
    [0, 0],
    [10, 0],
    [10, 10],
    [5, 5],
    [0, 10],
  ];

  it("小数の座標でも辺の上の点を含む", () => {
    const vertices = [
      [0.1, 0.1],
      [0.3, 0.2],
      [0.1, 0.3],
    ];
    expect(inside(vertices, 0.15, 0.2)).toBe(true);
    expect(inside(vertices, 0.149999, 0.2)).toBe(false);
  });

  it.each([
    ["内側", 3, 5, true],
    ["くぼみの外側", 8, 5, false],
    ["くぼみの左", 8, 1, true],
    ["くぼみの右", 8, 9, true],
    ["頂点", 5, 5, true],
    ["頂点と同じ緯度の内側", 5, 2, true],
    ["水平な辺の上", 0, 5, true],
    ["垂直な辺の上", 4, 0, true],
    ["斜めの辺の上", 7, 7, true],
    ["辺の延長上", 0, 11, false],
    ["外側", -1, 5, false],
  ])("%s", (_, latitude, longitude, expected) => {
    const closed = [...concave, [0, 0]];
    for (const vertices of [concave, closed, concave.toReversed()]) {
      expect(inside(vertices, latitude, longitude)).toBe(expected);
    }
  });
});
