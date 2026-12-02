import { verify as verifySignature } from "node:crypto";

export type AdMobSsvCallback = {
  signedData: string;
  signature: string;
  keyId: string;
  customData?: string;
  userId?: string;
  adUnit?: string;
  rewardItem?: string;
  rewardAmount?: number;
  transactionId?: string;
};

/** Parses the raw query without re-encoding it; AdMob signs the original parameter order. */
export function parseAdMobSsvQuery(query: string): AdMobSsvCallback {
  const segments = query.split("&");
  if (segments.length < 2 || segments.some((segment) => segment.length === 0 || !segment.includes("="))) {
    throw new Error("Malformed AdMob SSV query.");
  }
  const signatureSegment = segments.at(-2)!;
  const keySegment = segments.at(-1)!;
  if (!signatureSegment.startsWith("signature=") || !keySegment.startsWith("key_id=")) {
    throw new Error("AdMob SSV signature and key ID must be the final query parameters.");
  }

  const params = new URLSearchParams(query);
  for (const name of new Set(segments.map((segment) => segment.slice(0, segment.indexOf("="))))) {
    if (params.getAll(name).length !== 1) throw new Error(`Duplicate AdMob SSV parameter: ${name}`);
  }
  const required = (name: string): string => {
    const value = params.get(name);
    if (!value) throw new Error(`Missing AdMob SSV parameter: ${name}`);
    return value;
  };
  const optional = (name: string): string | undefined => {
    const value = params.get(name);
    return value === null || value.length === 0 ? undefined : value;
  };
  const keyId = required("key_id");
  if (!/^\d+$/.test(keyId)) throw new Error("Invalid AdMob key ID.");
  const rewardAmountText = optional("reward_amount");
  const rewardAmount = rewardAmountText && /^\d+$/.test(rewardAmountText)
    ? Number(rewardAmountText)
    : undefined;

  return {
    signedData: segments.slice(0, -2).join("&"),
    signature: required("signature"),
    keyId,
    customData: optional("custom_data"),
    userId: optional("user_id"),
    adUnit: optional("ad_unit"),
    rewardItem: optional("reward_item"),
    rewardAmount: rewardAmount !== undefined && Number.isSafeInteger(rewardAmount) && rewardAmount > 0
      ? rewardAmount
      : undefined,
    transactionId: optional("transaction_id"),
  };
}

export function verifyAdMobSsvSignature(callback: AdMobSsvCallback, publicKeyPem: string): boolean {
  try {
    return verifySignature(
      "sha256",
      Buffer.from(callback.signedData, "utf8"),
      { key: publicKeyPem, dsaEncoding: "der" },
      Buffer.from(callback.signature, "base64url"),
    );
  } catch {
    return false;
  }
}
