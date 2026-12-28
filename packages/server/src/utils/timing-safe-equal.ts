const encoder = new TextEncoder();

const digest = (value: string) =>
  crypto.subtle.digest("SHA-256", encoder.encode(value));

/**
 * 秘匿値の比較に使うタイミング安全な文字列比較。
 * 長さの違いも処理時間に現れないよう、固定長のハッシュ同士を比べる。
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  return crypto.subtle.timingSafeEqual(left, right);
}
