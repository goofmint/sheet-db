import { fileTooLarge } from "../errors/index.ts";
import type { StorageBody } from "../storage/index.ts";

/** ストレージへ渡す本文と、その正確なバイト数。 */
export interface FileBody {
  body: StorageBody;
  size: number;
}

/** 読み込み済みのチャンクを、連結による複製を避けて順に流す。 */
function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
}

/**
 * リクエストの本文を、長さの分かるファイルの本文にする。`limit` バイトを超えれば 129。
 *
 * `Content-Length` があれば、本文を読まずに流す。申告と実際の長さの一致は、
 * `size` を受け取るストレージが確かめる。無ければ、上限までメモリに読み込んで数える。
 */
export async function readFileBody(
  body: ReadableStream<Uint8Array> | null,
  contentLength: string | undefined,
  limit: number,
): Promise<FileBody> {
  if (!body) return { body: new Uint8Array(), size: 0 };
  if (contentLength !== undefined && /^\d+$/.test(contentLength)) {
    const size = Number(contentLength);
    if (size > limit) throw fileTooLarge();
    return { body, size };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { body: streamOf(chunks), size };
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw fileTooLarge();
    }
    chunks.push(value);
  }
}
