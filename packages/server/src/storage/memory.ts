import { StorageError } from "./errors.ts";
import type {
  PutOptions,
  StorageBody,
  StorageProvider,
  StoredFile,
} from "./provider.ts";

/** ファイルをメモリに保持する実装。テスト専用で、設定からは選べない。 */
export class MemoryStorageProvider implements StorageProvider {
  readonly files = new Map<
    string,
    { bytes: Uint8Array; contentType: string }
  >();
  readonly #baseUrl: string;

  constructor(baseUrl = "https://files.example.com") {
    this.#baseUrl = baseUrl;
  }

  async put(
    key: string,
    body: StorageBody,
    { contentType, size }: PutOptions,
  ): Promise<StoredFile> {
    // Response を介して、どの形式の本文も複製したバイト列にそろえる
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    if (bytes.length !== size) throw new StorageError("size_mismatch");
    this.files.set(key, { bytes, contentType });
    return { url: this.publicUrl(key) };
  }

  delete(key: string): Promise<void> {
    this.files.delete(key);
    return Promise.resolve();
  }

  publicUrl(key: string): string {
    return `${this.#baseUrl}/${key}`;
  }
}
