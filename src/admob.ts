import { verify as verifySignature } from "node:crypto";

export type AdMobSsvCallback = {
  signedData: string;
  signature: string;
  keyId: string;
  customData: string;
  userId: string;
  adUnit: string;
  rewardItem: string;
  rewardAmount: number;
  transactionId: string;
};

/** Parses the raw query without re-encoding it; AdMob signs the original parameter order. */
export function parseAdMobSsvQuery(query: string): AdMobSsvCallback {
  const segments = query.split("&");
  if (segments.length < 8 || segments.some((segment) => segment.length === 0)) {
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
  const rewardAmount = Number(required("reward_amount"));
  if (!Number.isSafeInteger(rewardAmount) || rewardAmount <= 0) throw new Error("Invalid AdMob reward amount.");
  if (!/^\d+$/.test(required("key_id"))) throw new Error("Invalid AdMob key ID.");
  if (!/^[A-Fa-f0-9]{16,128}$/.test(required("transaction_id"))) throw new Error("Invalid AdMob transaction ID.");
  const userId = required("user_id");
  if (userId.length > 128 || /[\\/\u0000-\u001f]/.test(userId)) throw new Error("Invalid AdMob user ID.");

  return {
    signedData: segments.slice(0, -2).join("&"),
    signature: required("signature"),
    keyId: required("key_id"),
    customData: required("custom_data"),
    userId: required("user_id"),
    adUnit: required("ad_unit"),
    rewardItem: required("reward_item"),
    rewardAmount,
    transactionId: required("transaction_id"),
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
