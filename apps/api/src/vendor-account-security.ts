import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

function getEncryptionKey() {
  const encryptionKeyText = process.env.VENDOR_ACCOUNT_ENCRYPTION_KEY;
  if (!encryptionKeyText) {
    throw new Error("VENDOR_ACCOUNT_ENCRYPTION_KEY must be configured.");
  }
  const encryptionKey = Buffer.from(encryptionKeyText, "base64");
  if (encryptionKey.length !== 32) {
    throw new Error("VENDOR_ACCOUNT_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  }
  return encryptionKey;
}

function getHashSalt() {
  const hashSalt = process.env.VENDOR_ACCOUNT_HASH_SALT;
  if (!hashSalt || hashSalt.length < 16) {
    throw new Error("VENDOR_ACCOUNT_HASH_SALT must contain at least 16 characters.");
  }
  return hashSalt;
}

export function encryptVendorAccountNo(accountNo: string): string {
  const encryptionKey = getEncryptionKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
  const ciphertext = Buffer.concat([cipher.update(accountNo, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

export function decryptVendorAccountNo(encrypted: string): string {
  const encryptionKey = getEncryptionKey();
  const [prefix, version, ivText, tagText, ciphertextText] = encrypted.split(":");
  if (prefix !== "enc" || version !== "v1" || !ivText || !tagText || ciphertextText === undefined) {
    throw new Error("Stored vendor account encryption format is invalid.");
  }
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey, Buffer.from(ivText, "base64"));
  decipher.setAuthTag(Buffer.from(tagText, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextText, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

export function hashVendorAccountNo(accountNo: string): string {
  const hashSalt = getHashSalt();
  return createHmac("sha256", hashSalt).update(accountNo, "utf8").digest("hex");
}

export function isEncryptedVendorAccountNo(value: string): boolean {
  return value.startsWith("enc:v1:");
}
