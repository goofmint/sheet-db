/** サーバーだけが値を決めるフィールド（設計 §4.2）。 */
type ServerManagedField = "objectId" | "createdAt" | "updatedAt";

/** 現在時刻を返す関数。 */
export type Clock = () => Date;

const systemClock: Clock = () => new Date();

/** 現在時刻をミリ秒付きの ISO 8601 文字列（UTC）で返す。 */
export function nowIso(now: Clock = systemClock): string {
  return now().toISOString();
}

/**
 * 作成時の `createdAt` と `updatedAt` に同じ時刻を付与する。
 *
 * クライアントが送った `objectId` / `createdAt` / `updatedAt` は取り除く。
 * サーバーが生成した `objectId` は、この関数を呼んだ後に設定する。
 */
export function withCreateTimestamps<T extends Record<string, unknown>>(
  values: T,
  now: Clock = systemClock,
): Omit<T, ServerManagedField> & { createdAt: string; updatedAt: string } {
  const timestamp = nowIso(now);
  return {
    ...omitServerManagedFields(values),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

/**
 * 更新時の `updatedAt` を付与する。
 *
 * クライアントが送った `objectId` / `createdAt` / `updatedAt` は取り除く。
 * 戻り値に `objectId` と `createdAt` は含まれないため、既存の値を維持できる。
 */
export function withUpdateTimestamp<T extends Record<string, unknown>>(
  values: T,
  now: Clock = systemClock,
): Omit<T, ServerManagedField> & { updatedAt: string } {
  return { ...omitServerManagedFields(values), updatedAt: nowIso(now) };
}

function omitServerManagedFields<T extends Record<string, unknown>>(
  values: T,
): Omit<T, ServerManagedField> {
  const rest: Partial<T> = { ...values };
  delete rest.objectId;
  delete rest.createdAt;
  delete rest.updatedAt;
  return rest as Omit<T, ServerManagedField>;
}
