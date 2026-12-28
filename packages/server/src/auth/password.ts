import { z } from "zod";
import { base64BytesOf, toBase64 } from "../encoding/base64.ts";
import { passwordMissing } from "../errors/index.ts";
import type { RandomBytes } from "../parse/index.ts";
import { PasswordHashError } from "./errors.ts";

// 保存形式は設計 §6.1 を参照: pbkdf2-sha256$<反復回数>$<ソルト>$<導出値>
const SCHEME = "pbkdf2-sha256";
const SALT_BYTES = 16;
const HASH_BYTES = 32;

/** 生成時に指定できる反復回数の下限。 */
export const MIN_PASSWORD_ITERATIONS = 100_000;

/**
 * 生成時に指定できる反復回数の上限。Cloudflare Workers の PBKDF2 の上限に合わせる。
 *
 * ローカルの workerd は上限を強制しないため、これより上げてもテストは通るが本番で失敗する。
 */
export const MAX_PASSWORD_ITERATIONS = 100_000;

/** 生成時の既定の反復回数。 */
export const DEFAULT_PASSWORD_ITERATIONS = 100_000;

/** 照合で受け付ける反復回数の範囲。上限は、壊れた保存値による過大な計算を防ぐ。 */
const MIN_STORED_ITERATIONS = 1_000;
const MAX_STORED_ITERATIONS = 1_000_000;

// 末尾の余りビットだけが異なる Base64 は同じバイト列になるため、正規の表現に限る
const canonicalBytes = (length: number) =>
  z
    .string()
    .refine((value) => {
      const bytes = base64BytesOf(length).safeParse(value);
      return bytes.success && toBase64(bytes.data) === value;
    })
    .pipe(base64BytesOf(length));

const passwordHashSchema = z
  .string()
  .transform((value) => value.split("$"))
  .pipe(
    z.tuple([
      z.literal(SCHEME),
      z
        .string()
        .regex(/^[1-9]\d*$/)
        .transform(Number)
        .pipe(z.int().min(MIN_STORED_ITERATIONS).max(MAX_STORED_ITERATIONS)),
      canonicalBytes(SALT_BYTES),
      canonicalBytes(HASH_BYTES),
    ]),
  )
  .transform(([, iterations, salt, hash]) => ({ iterations, salt, hash }));

export type ParsedPasswordHash = z.output<typeof passwordHashSchema>;

export interface HashPasswordOptions {
  /** 反復回数。`MIN_PASSWORD_ITERATIONS`〜`MAX_PASSWORD_ITERATIONS` の範囲外は RangeError。 */
  iterations?: number;
  /** ソルトの乱数源。テスト用。 */
  random?: RandomBytes;
}

export interface VerifyPasswordResult {
  ok: boolean;
  /** 照合に成功し、反復回数が既定値より少ないとき true。 */
  needsRehash: boolean;
}

async function derive(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      "PBKDF2",
      false,
      ["deriveBits"],
    );
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      key,
      HASH_BYTES * 8,
    );
    return new Uint8Array(bits);
  } catch {
    throw new PasswordHashError();
  }
}

/** 保存されたハッシュを解析する。形式が不正なら、値を含む例外を出さずに undefined を返す。 */
export function parsePasswordHash(
  stored: string,
): ParsedPasswordHash | undefined {
  return passwordHashSchema.safeParse(stored).data;
}

/**
 * パスワードを `pbkdf2-sha256$<反復回数>$<ソルト>$<導出値>` 形式にする（設計 §6.1）。
 *
 * ソルトは 16 バイト、導出値は 32 バイトで、どちらもパディングありの標準 Base64。
 * 空のパスワードは `ParseError`（201）。
 */
export async function hashPassword(
  password: string,
  options: HashPasswordOptions = {},
): Promise<string> {
  const {
    iterations = DEFAULT_PASSWORD_ITERATIONS,
    random = (length) => crypto.getRandomValues(new Uint8Array(length)),
  } = options;
  if (password === "") {
    throw passwordMissing();
  }
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_PASSWORD_ITERATIONS ||
    iterations > MAX_PASSWORD_ITERATIONS
  ) {
    throw new RangeError("反復回数が許容範囲外です");
  }
  const salt = random(SALT_BYTES);
  if (salt.length !== SALT_BYTES) {
    throw new RangeError("乱数源が要求した長さのバイト列を返しませんでした");
  }
  const hash = await derive(password, salt, iterations);
  return [SCHEME, iterations, toBase64(salt), toBase64(hash)].join("$");
}

/**
 * パスワードを保存されたハッシュと照合する。
 *
 * 保存値の形式が不正なら照合失敗とする。導出値は全長を一定時間で比較する。
 * 反復回数がランタイムの上限を超えるなど導出できない場合は、不一致と区別するため
 * `PasswordHashError` を投げる。
 */
export async function verifyPassword(
  password: string,
  stored: string,
): Promise<VerifyPasswordResult> {
  const parsed = parsePasswordHash(stored);
  if (!parsed) {
    return { ok: false, needsRehash: false };
  }
  const actual = await derive(password, parsed.salt, parsed.iterations);
  const ok = crypto.subtle.timingSafeEqual(actual, parsed.hash);
  return {
    ok,
    needsRehash: ok && parsed.iterations < DEFAULT_PASSWORD_ITERATIONS,
  };
}
