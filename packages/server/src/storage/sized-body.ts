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
export function sizedBody(body: StorageBody, size: number): SizedBody {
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
