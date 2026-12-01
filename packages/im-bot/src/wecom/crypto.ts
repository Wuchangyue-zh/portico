/**
 * 企业微信回调的签名与加解密（企业微信"加解密方案"，即官方 WXBizMsgCrypt 的同一算法）。
 *
 *   签名：msg_signature = sha1( 字典序排序后拼接(Token, timestamp, nonce, Encrypt) )，十六进制小写
 *   密钥：AESKey = base64decode(EncodingAESKey + "=")，32 字节；IV 取 AESKey 前 16 字节
 *   加密：AES-256-CBC，PKCS#7 填充，**块大小 32**（不是 AES 的 16）
 *   明文：random(16 字节) + msg_len(4 字节，大端) + msg + receiveid（企业内部应用是 CorpID）
 *
 * 约束：
 *   - 调用方必须**先验签、后解密**。解密的各种失败（填充、长度、receiveid）在这里有不同的
 *     原因码，只用于日志；对外一律是同一个拒绝，避免形成填充预言机。
 *   - 签名比较用常数时间；receiveid 比较也用常数时间。
 *   - 不做任何"宽松处理"：大写十六进制签名、带填充错误的密文、非 UTF-8 的明文一律拒绝。
 *
 * 加密函数只用于测试与将来的被动回复；当前回复走主动发消息接口，不需要它。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** 企业微信的 PKCS#7 块大小。 */
export const WECOM_PAD_BLOCK = 32;

/** 密文上限：回调消息都很小，超过就是异常。 */
export const MAX_ENCRYPTED_LENGTH = 64 * 1024;

const AES_KEY_TEXT = /^[A-Za-z0-9+/]{43}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const SIGNATURE = /^[0-9a-f]{40}$/;

export class WecomCryptoError extends Error {
  /** 只用于日志的原因类别。 */
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = "WecomCryptoError";
    this.reason = reason;
  }
}

/** EncodingAESKey（43 位）→ 32 字节 AES 密钥。 */
export function decodeAesKey(encodingAesKey: string): Buffer {
  if (!AES_KEY_TEXT.test(encodingAesKey)) {
    throw new WecomCryptoError("bad_aes_key", "EncodingAESKey 必须是 43 位 base64 字符");
  }
  const key = Buffer.from(`${encodingAesKey}=`, "base64");
  if (key.length !== 32) {
    throw new WecomCryptoError("bad_aes_key", "EncodingAESKey 解码后不是 32 字节");
  }
  return key;
}

/** 计算 msg_signature。四个参数按字典序排序后拼接，再做 sha1。 */
export function computeSignature(
  callbackToken: string,
  timestamp: string,
  nonce: string,
  payload: string,
): string {
  const parts = [callbackToken, timestamp, nonce, payload].sort();
  return createHash("sha1").update(parts.join(""), "utf8").digest("hex");
}

/** 常数时间比较签名。签名格式不对（大写、长度不对）直接判失败。 */
export function signatureMatches(presented: string, expected: string): boolean {
  if (!SIGNATURE.test(presented) || !SIGNATURE.test(expected)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(presented, "ascii"), Buffer.from(expected, "ascii"));
}

/** 解密回调里的 Encrypt 字段，并校验 receiveid。 */
export function decryptMessage(aesKey: Buffer, encrypted: string, expectedReceiveId: string): string {
  if (aesKey.length !== 32) {
    throw new WecomCryptoError("bad_aes_key", "AES 密钥必须是 32 字节");
  }
  if (encrypted === "" || encrypted.length > MAX_ENCRYPTED_LENGTH || !BASE64.test(encrypted)) {
    throw new WecomCryptoError("bad_ciphertext", "密文格式不合法");
  }
  const data = Buffer.from(encrypted, "base64");
  if (data.length === 0 || data.length % 16 !== 0) {
    throw new WecomCryptoError("bad_ciphertext", "密文长度不是 AES 块的整数倍");
  }

  const decipher = createDecipheriv("aes-256-cbc", aesKey, aesKey.subarray(0, 16));
  decipher.setAutoPadding(false);
  let plain: Buffer;
  try {
    plain = Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new WecomCryptoError("bad_ciphertext", "解密失败");
  }

  // PKCS#7，块大小 32：最后一个字节是填充长度，填充区每个字节都等于它
  const pad = plain.at(-1) ?? 0;
  if (pad < 1 || pad > WECOM_PAD_BLOCK || pad > plain.length) {
    throw new WecomCryptoError("bad_padding", "填充不合法");
  }
  for (let index = plain.length - pad; index < plain.length; index += 1) {
    if (plain[index] !== pad) {
      throw new WecomCryptoError("bad_padding", "填充不合法");
    }
  }
  const content = plain.subarray(0, plain.length - pad);

  if (content.length < 20) {
    throw new WecomCryptoError("bad_format", "明文太短");
  }
  const messageLength = content.readUInt32BE(16);
  if (messageLength > content.length - 20) {
    throw new WecomCryptoError("bad_format", "消息长度字段越界");
  }
  const message = content.subarray(20, 20 + messageLength);
  const receiveId = content.subarray(20 + messageLength);

  const expected = Buffer.from(expectedReceiveId, "utf8");
  if (receiveId.length !== expected.length || !timingSafeEqual(receiveId, expected)) {
    throw new WecomCryptoError("bad_receive_id", "receiveid 不匹配");
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(message);
  } catch {
    throw new WecomCryptoError("bad_format", "明文不是合法的 UTF-8");
  }
}

/** 按同一方案加密。random 只在测试里显式传入，生产路径用随机数。 */
export function encryptMessage(
  aesKey: Buffer,
  message: string,
  receiveId: string,
  random: Buffer = randomBytes(16),
): string {
  if (aesKey.length !== 32) {
    throw new WecomCryptoError("bad_aes_key", "AES 密钥必须是 32 字节");
  }
  if (random.length !== 16) {
    throw new WecomCryptoError("bad_random", "随机前缀必须是 16 字节");
  }
  const body = Buffer.from(message, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const plain = Buffer.concat([random, length, body, Buffer.from(receiveId, "utf8")]);
  const pad = WECOM_PAD_BLOCK - (plain.length % WECOM_PAD_BLOCK);
  const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);

  const cipher = createCipheriv("aes-256-cbc", aesKey, aesKey.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}
