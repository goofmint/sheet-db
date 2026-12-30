import { StorageError } from "./errors.ts";
import type { StorageBody } from "./provider.ts";

export interface SizedBody {
  readonly body: BodyInit;
  /** 送信中に長さの不一致で中断したかどうか。 */
  readonly mismatched: boolean;
}

/**
 * 長さが `size` と一致することを確かめながら送る本文を作る。
 * `Content-Length` を付けるため、ストリームは `FixedLengthStream` に通す。
 * 宣言した長さを送り終えると保存が確定するので、最後のチャンクは終端を確かめてから送る。
 */
export async function sizedBody(
  body: StorageBody,
  size: number,
): Promise<SizedBody> {
  if (size === 0 && body instanceof ReadableStream) {
    // 長さ 0 の要求は本文を待たずに確定するため、先に終端を確かめる
    await assertEmpty(body);
    return { body: new Uint8Array(), mismatched: false };
  }
  if (!(body instanceof ReadableStream)) {
    if (body.byteLength !== size) throw new StorageError("size_mismatch");
    return { body, mismatched: false };
  }
  let received = 0;
  let held: Uint8Array | undefined;
  let mismatched = false;
  const fail = () => {
    mismatched = true;
    throw new StorageError("size_mismatch");
  };
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (chunk.byteLength === 0) return;
      received += chunk.byteLength;
      if (received > size) fail();
      if (held) controller.enqueue(held);
      held = chunk;
    },
    flush(controller) {
      if (received !== size) fail();
      if (held) controller.enqueue(held);
    },
  });
  return {
    body: body.pipeThrough(counter).pipeThrough(new FixedLengthStream(size)),
    get mismatched() {
      return mismatched;
    },
  };
}

async function assertEmpty(body: ReadableStream<Uint8Array>): Promise<void> {
  try {
    // 途中で抜けると、残りのストリームは取り消される
    for await (const chunk of body) {
      if (chunk.byteLength > 0) throw new StorageError("size_mismatch");
    }
  } catch (error) {
    throw error instanceof StorageError
      ? error
      : new StorageError("network_error");
  }
}

/** 読まない本文を破棄する。結果はステータスで決まるため、破棄の失敗は無視する。 */
export async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}
