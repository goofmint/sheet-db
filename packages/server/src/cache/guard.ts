import { CacheStoreError } from "./errors.ts";

/** D1 の失敗を、シートの内容を含まない例外に置き換える。 */
export async function guard<T>(operation: PromiseLike<T>): Promise<T> {
  try {
    return await operation;
  } catch {
    throw new CacheStoreError();
  }
}
