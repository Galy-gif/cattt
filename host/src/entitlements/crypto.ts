import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ALGORITHM = "aes-256-gcm";
const HKDF_INFO = "cattt-byok-envelope-v1";

export interface EncryptedSecret {
  ivHex: string;
  authTagHex: string;
  ciphertextHex: string;
  maskedHint: string;
}

export function maskApiKey(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (trimmed.length <= 8) {
    return "***";
  }
  const prefix = trimmed.slice(0, 3);
  const suffix = trimmed.slice(-4);
  return `${prefix}***${suffix}`;
}

export function deriveHouseholdKey(masterKey: string, householdId: string): Buffer {
  const derived = hkdfSync("sha256", Buffer.from(masterKey, "utf8"), Buffer.from(householdId, "utf8"), Buffer.from(HKDF_INFO, "utf8"), 32);
  return Buffer.from(derived);
}

/** AES-256-GCM 信封加密：按 householdId 派生独立密钥，明文密钥绝不落盘。 */
export function encryptByokSecret(masterKey: string, householdId: string, plaintext: string): EncryptedSecret {
  const key = deriveHouseholdKey(masterKey, householdId);
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(householdId, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ivHex: iv.toString("hex"),
    authTagHex: authTag.toString("hex"),
    ciphertextHex: encrypted.toString("hex"),
    maskedHint: maskApiKey(plaintext),
  };
}

/** 仅在内存中按需解密给 llm/ 调用，严禁写入日志或返回客户端。 */
export function decryptByokSecret(
  masterKey: string,
  householdId: string,
  encrypted: { ivHex: string; authTagHex: string; ciphertextHex: string },
): string {
  const key = deriveHouseholdKey(masterKey, householdId);
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(encrypted.ivHex, "hex"));
  decipher.setAAD(Buffer.from(householdId, "utf8"));
  decipher.setAuthTag(Buffer.from(encrypted.authTagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertextHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

/** 优先使用云端 KMS 注入的 masterKey，本机模式自动生成 0600 权限密钥文件。 */
export function resolveByokMasterKey(dataDir: string, configuredKey?: string): string {
  if (configuredKey && configuredKey.trim().length >= 16) {
    return configuredKey.trim();
  }
  const envKey = process.env.CATTT_BYOK_MASTER_KEY?.trim();
  if (envKey && envKey.length >= 16) {
    return envKey;
  }
  const filePath = join(dataDir, "byok.master.key");
  if (existsSync(filePath)) {
    return readFileSync(filePath, "utf8").trim();
  }
  const generated = randomBytes(32).toString("hex");
  writeFileSync(filePath, `${generated}\n`, { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return generated;
}
