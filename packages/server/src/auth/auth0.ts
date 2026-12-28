import { z } from "zod";
import { ConfigError } from "../config/index.ts";
import { base64UrlBytes } from "../encoding/base64.ts";
import { objectNotFound } from "../errors/index.ts";
import { Auth0JwksError } from "./errors.ts";

/** 公開鍵を再利用する時間。 */
const JWKS_TTL_MS = 60 * 60 * 1000;
/** 未知の `kid` による再取得の最短間隔。でたらめな `kid` で Auth0 への通信を増やせないようにする。 */
const JWKS_REFETCH_INTERVAL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5000;
/** 時刻のクレームで許容する、Auth0 との時計のずれ（秒）。 */
const CLOCK_SKEW_SECONDS = 60;

const ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

/** スキームやパスを含まないホスト名。 */
const domainSchema = z.hostname();

/** 署名の検証に使える RSA の公開鍵。 */
const signingKeySchema = z.object({
  kty: z.literal("RSA"),
  kid: z.string(),
  n: z.string(),
  e: z.string(),
  use: z.literal("sig").optional(),
  alg: z.literal("RS256").optional(),
});
type SigningKey = z.output<typeof signingKeySchema>;
const jwksSchema = z.object({
  // 他の種類の鍵が混ざっていても、使える鍵だけを取り出す
  keys: z
    .array(z.unknown())
    .transform((keys) =>
      keys.flatMap((key) => signingKeySchema.safeParse(key).data ?? []),
    ),
});

const headerSchema = z.object({ alg: z.literal("RS256"), kid: z.string() });
const claimsSchema = z.object({
  iss: z.string(),
  sub: z.string().min(1),
  aud: z.union([z.string(), z.array(z.string())]),
  azp: z.string().optional(),
  exp: z.number(),
  iat: z.number(),
  nbf: z.number().optional(),
  // 使わない形の値が入っていても、ログインは妨げない
  email: z.string().optional().catch(undefined),
  email_verified: z.boolean().optional().catch(undefined),
  name: z.string().optional().catch(undefined),
});

/** 検証済みの ID トークンから取り出したユーザー情報。 */
export interface Auth0Identity {
  sub: string;
  email?: string | undefined;
  emailVerified?: boolean | undefined;
  name?: string | undefined;
}

/** 取得済みの公開鍵の置き場所。I/O や Promise は持たせない。 */
export interface JwksCache {
  entry?: {
    domain: string;
    keys: SigningKey[];
    fetchedAt: number;
    /** 失敗も含めて、最後に取得を試みた時刻。 */
    attemptedAt: number;
  };
}

export interface VerifyAuth0Options {
  /** Auth0 のドメイン（例 `tenant.us.auth0.com`）。 */
  domain: string;
  clientId: string;
  /** JWKS を取得して、JSON を解釈した値を返す。 */
  fetchJwks?: (url: string) => Promise<unknown>;
  /** 現在時刻（ミリ秒） */
  now?: () => number;
  /** 省略時は isolate 内で共有する。 */
  cache?: JwksCache;
}

/** 単一テナントなので、1 つのドメインの鍵だけを持つ。 */
const sharedCache: JwksCache = {};

/** 検証に失敗した理由は、クライアントに伝えない。 */
export const invalidAuth0Token = () =>
  objectNotFound("Auth0 auth is invalid for this user.");

async function requestJwks(url: string): Promise<unknown> {
  const response = await fetch(url, {
    // 別のホストの鍵を信頼しないよう、リダイレクトには従わない
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Auth0JwksError();
  }
  return response.json();
}

/** `kid` の公開鍵を返す。最新の JWKS にも無ければ undefined。 */
async function findKey(
  kid: string,
  {
    domain,
    fetchJwks = requestJwks,
    now = Date.now,
    cache = sharedCache,
  }: VerifyAuth0Options,
): Promise<SigningKey | undefined> {
  const entry = cache.entry?.domain === domain ? cache.entry : undefined;
  if (entry && now() - entry.fetchedAt < JWKS_TTL_MS) {
    const key = entry.keys.find((candidate) => candidate.kid === kid);
    if (key || now() - entry.attemptedAt < JWKS_REFETCH_INTERVAL_MS) return key;
  }

  try {
    const { keys } = jwksSchema.parse(
      await fetchJwks(`https://${domain}/.well-known/jwks.json`),
    );
    const fetchedAt = now();
    cache.entry = { domain, keys, fetchedAt, attemptedAt: fetchedAt };
    return keys.find((candidate) => candidate.kid === kid);
  } catch {
    // 失敗が続く間も、未知の `kid` のたびに取得しない
    if (entry) entry.attemptedAt = now();
    throw new Auth0JwksError();
  }
}

async function verifySignature(
  { kty, n, e }: SigningKey,
  signature: Uint8Array<ArrayBuffer>,
  signed: string,
): Promise<boolean> {
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "jwk",
      { kty, n, e },
      ALGORITHM,
      false,
      ["verify"],
    );
  } catch {
    throw new Auth0JwksError();
  }
  return crypto.subtle.verify(
    ALGORITHM,
    key,
    signature,
    new TextEncoder().encode(signed),
  );
}

/** JWT のヘッダーかペイロードを復号して検証する。不正なら undefined。 */
function decodeSegment<T>(segment: string, schema: z.ZodType<T>) {
  const bytes = base64UrlBytes.safeParse(segment);
  if (!bytes.success) return undefined;
  try {
    return schema.safeParse(JSON.parse(new TextDecoder().decode(bytes.data)))
      .data;
  } catch {
    return undefined;
  }
}

/**
 * Auth0 の ID トークンを検証し、ユーザー情報を返す（設計 §6.2）。
 * トークンが不正なら、理由によらず同じ 101 の ParseError。
 * 公開鍵を取得できなければ Auth0JwksError、ドメインの設定が不正なら ConfigError。
 */
export async function verifyAuth0IdToken(
  idToken: string,
  options: VerifyAuth0Options,
): Promise<Auth0Identity> {
  const { domain, clientId, now = Date.now } = options;
  if (!domainSchema.safeParse(domain).success) {
    throw new ConfigError("設定 auth0_domain の値が不正です");
  }

  const [header = "", payload = "", signature = "", ...rest] =
    idToken.split(".");
  const signatureBytes = base64UrlBytes.safeParse(signature);
  const head = decodeSegment(header, headerSchema);
  const claims = decodeSegment(payload, claimsSchema);
  if (rest.length > 0 || !signatureBytes.success || !head || !claims) {
    throw invalidAuth0Token();
  }

  const nowSeconds = now() / 1000;
  const audiences = [claims.aud].flat();
  const acceptable =
    claims.iss === `https://${domain}/` &&
    audiences.includes(clientId) &&
    // 複数の宛先があるトークンは、このクライアントに発行されたものだけを認める
    (claims.azp === undefined
      ? audiences.length === 1
      : claims.azp === clientId) &&
    claims.exp > nowSeconds - CLOCK_SKEW_SECONDS &&
    claims.iat <= nowSeconds + CLOCK_SKEW_SECONDS &&
    (claims.nbf ?? 0) <= nowSeconds + CLOCK_SKEW_SECONDS;
  // 明らかに受け付けられないトークンでは、公開鍵を取得しない
  if (!acceptable) throw invalidAuth0Token();

  const key = await findKey(head.kid, options);
  if (
    !key ||
    !(await verifySignature(key, signatureBytes.data, `${header}.${payload}`))
  ) {
    throw invalidAuth0Token();
  }
  return {
    sub: claims.sub,
    email: claims.email,
    emailVerified: claims.email_verified,
    name: claims.name,
  };
}
