import { toBase64Url } from "../src/encoding/base64.ts";

const ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

const encode = (value: string) => toBase64Url(new TextEncoder().encode(value));

/** テスト用の RSA 鍵を生成し、公開鍵の JWK と JWT の署名関数を返す。 */
export async function createAuth0Signer(kid: string) {
  const { publicKey, privateKey } = (await crypto.subtle.generateKey(
    {
      ...ALGORITHM,
      modulusLength: 2048,
      publicExponent: Uint8Array.of(1, 0, 1),
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const { kty, n, e } = (await crypto.subtle.exportKey(
    "jwk",
    publicKey,
  )) as JsonWebKey;

  return {
    jwk: { kty, n, e, kid, use: "sig", alg: "RS256" },
    async sign(claims: object, header: object = {}): Promise<string> {
      const signed = [{ alg: "RS256", typ: "JWT", kid, ...header }, claims]
        .map((part) => encode(JSON.stringify(part)))
        .join(".");
      const signature = await crypto.subtle.sign(
        ALGORITHM,
        privateKey,
        new TextEncoder().encode(signed),
      );
      return `${signed}.${toBase64Url(new Uint8Array(signature))}`;
    },
  };
}
