/** シート名・カラム名がシステム予約（`_` 始まり）かどうかを返す。 */
export function isReservedName(name: string): boolean {
  return name.startsWith("_");
}
