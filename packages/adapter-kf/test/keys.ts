import { exportJWK, generateKeyPair } from "jose";
import type { JWK } from "jose";

export interface TestKeyPair {
  readonly privateJwk: JWK;
  readonly publicJwk: JWK;
}

export async function es256Pair(kid = "portico-2026-12-24"): Promise<TestKeyPair> {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  return {
    privateJwk: { ...(await exportJWK(privateKey)), kid },
    publicJwk: { ...(await exportJWK(publicKey)), kid },
  };
}
