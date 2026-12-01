/**
 * 企业微信回调：加解密、签名、严格 XML、回调入口。
 *
 * 加解密没有可用的官方测试向量（需在联调时用真实回调核对，见认证设计 §11.3），所以这里：
 *   - 用往返加解密验证格式；
 *   - 用"手工构造明文 → 只用 Node 原生 AES 加密"的方式，独立于被测的 encryptMessage
 *     验证 decryptMessage 对 32 字节块填充、长度字段、receiveid 的处理；
 *   - 逐条覆盖篡改与越界。
 */
import { createCipheriv, createHash, randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  ReplayCache,
  WecomCallbackError,
  WecomCryptoError,
  WecomXmlError,
  computeSignature,
  decodeAesKey,
  decryptMessage,
  encryptMessage,
  handleMessage,
  handleUrlVerification,
  parseFlatXml,
  signatureMatches,
  type WecomCallbackConfig,
} from "../src/index.ts";

/** 43 位 EncodingAESKey（测试专用）。 */
const AES_KEY_TEXT = "jWmYm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C";
const CORP_ID = "wwcorp0000000001";
const AGENT_ID = "1000002";
/** 回调签名用的 Token（测试专用，不是访问令牌）。 */
const CB = "QDG6eK";

const KEY = decodeAesKey(AES_KEY_TEXT);

const CONFIG: WecomCallbackConfig = {
  corpId: CORP_ID,
  agentId: AGENT_ID,
  callbackToken: CB,
  aesKey: KEY,
};

function reasonOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (
      error instanceof WecomCryptoError ||
      error instanceof WecomXmlError ||
      error instanceof WecomCallbackError
    ) {
      return error.reason;
    }
    throw error;
  }
  throw new Error("本应抛错");
}

/** 不经过被测代码，直接按方案拼明文并用原生 AES 加密。 */
function rawEncrypt(plain: Buffer): string {
  const cipher = createCipheriv("aes-256-cbc", KEY, KEY.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString("base64");
}

function framed(message: string, receiveId: string): Buffer {
  const body = Buffer.from(message, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([randomBytes(16), length, body, Buffer.from(receiveId, "utf8")]);
}

function pad32(plain: Buffer): Buffer {
  const pad = 32 - (plain.length % 32);
  return Buffer.concat([plain, Buffer.alloc(pad, pad)]);
}

// ---- 加解密 ----

describe("decodeAesKey", () => {
  it("43 位合法 → 32 字节", () => {
    expect(KEY.length).toBe(32);
  });

  it("长度或字符不对：bad_aes_key", () => {
    expect(reasonOf(() => decodeAesKey(AES_KEY_TEXT.slice(0, 42)))).toBe("bad_aes_key");
    expect(reasonOf(() => decodeAesKey(`${AES_KEY_TEXT.slice(0, 42)}-`))).toBe("bad_aes_key");
  });
});

describe("decryptMessage", () => {
  it("往返：中文、emoji、空消息都能还原", () => {
    for (const message of ["<xml><A>1</A></xml>", "你好，查一下华南的订单 😀", ""]) {
      expect(decryptMessage(KEY, encryptMessage(KEY, message, CORP_ID), CORP_ID)).toBe(message);
    }
  });

  it("独立构造的密文（原生 AES + 32 字节块填充）能被正确解密", () => {
    const encrypted = rawEncrypt(pad32(framed("hello", CORP_ID)));
    expect(decryptMessage(KEY, encrypted, CORP_ID)).toBe("hello");
  });

  it("正好填满一个块时补一整块 32 个 0x20", () => {
    // 16 + 4 + msg + corpId 正好是 32 的倍数
    const message = "x".repeat(64 - 20 - CORP_ID.length);
    const plain = framed(message, CORP_ID);
    expect(plain.length % 32).toBe(0);
    const encrypted = rawEncrypt(Buffer.concat([plain, Buffer.alloc(32, 32)]));
    expect(decryptMessage(KEY, encrypted, CORP_ID)).toBe(message);
  });

  it("receiveid 不是本企业：bad_receive_id", () => {
    const encrypted = encryptMessage(KEY, "hello", "wwother000000001");
    expect(reasonOf(() => decryptMessage(KEY, encrypted, CORP_ID))).toBe("bad_receive_id");
  });

  it("receiveid 是本企业 ID 的前缀或扩展：bad_receive_id", () => {
    expect(reasonOf(() => decryptMessage(KEY, encryptMessage(KEY, "a", `${CORP_ID}x`), CORP_ID))).toBe(
      "bad_receive_id",
    );
    expect(
      reasonOf(() => decryptMessage(KEY, encryptMessage(KEY, "a", CORP_ID.slice(0, -1)), CORP_ID)),
    ).toBe("bad_receive_id");
  });

  it("填充值为 0 或大于 32：bad_padding", () => {
    const plain = framed("hello", CORP_ID);
    const fill = 32 - (plain.length % 32);
    const zero = Buffer.concat([plain, Buffer.alloc(fill, 0)]);
    expect(reasonOf(() => decryptMessage(KEY, rawEncrypt(zero), CORP_ID))).toBe("bad_padding");
    const big = Buffer.concat([plain, Buffer.alloc(fill - 1, 0), Buffer.from([33])]);
    expect(reasonOf(() => decryptMessage(KEY, rawEncrypt(big), CORP_ID))).toBe("bad_padding");
  });

  it("填充字节不一致：bad_padding", () => {
    const plain = framed("hello", CORP_ID);
    const fill = 32 - (plain.length % 32);
    const padding = Buffer.alloc(fill, fill);
    padding[0] = (fill + 1) & 0xff;
    if (fill > 1) {
      expect(reasonOf(() => decryptMessage(KEY, rawEncrypt(Buffer.concat([plain, padding])), CORP_ID))).toBe(
        "bad_padding",
      );
    }
  });

  it("长度字段越界：bad_format", () => {
    const plain = framed("hello", CORP_ID);
    plain.writeUInt32BE(10_000, 16);
    expect(reasonOf(() => decryptMessage(KEY, rawEncrypt(pad32(plain)), CORP_ID))).toBe("bad_format");
  });

  it("明文不是 UTF-8：bad_format", () => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(2);
    const plain = Buffer.concat([randomBytes(16), length, Buffer.from([0xc3, 0x28]), Buffer.from(CORP_ID)]);
    expect(reasonOf(() => decryptMessage(KEY, rawEncrypt(pad32(plain)), CORP_ID))).toBe("bad_format");
  });

  it("密文不是 base64、长度不是 16 的倍数、为空：bad_ciphertext", () => {
    expect(reasonOf(() => decryptMessage(KEY, "not base64!", CORP_ID))).toBe("bad_ciphertext");
    expect(reasonOf(() => decryptMessage(KEY, Buffer.alloc(17).toString("base64"), CORP_ID))).toBe(
      "bad_ciphertext",
    );
    expect(reasonOf(() => decryptMessage(KEY, "", CORP_ID))).toBe("bad_ciphertext");
  });

  it("换了密钥：不会解出明文（填充、格式或 receiveid 之一失败）", () => {
    const other = decodeAesKey("abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG");
    const reason = reasonOf(() => decryptMessage(other, encryptMessage(KEY, "hello", CORP_ID), CORP_ID));
    expect(["bad_padding", "bad_format", "bad_receive_id"]).toContain(reason);
  });
});

describe("computeSignature / signatureMatches", () => {
  it("四个参数按字典序排序后拼接再 sha1（与参数传入顺序无关）", () => {
    const expected = createHash("sha1")
      .update(["1409659813", "1372623149", CB, "encrypted"].sort().join(""))
      .digest("hex");
    expect(computeSignature(CB, "1409659813", "1372623149", "encrypted")).toBe(expected);
    // 排序确实起了作用：直接按传入顺序拼接得到的是另一个值
    const unsorted = createHash("sha1").update(`${CB}14096598131372623149encrypted`).digest("hex");
    expect(expected).not.toBe(unsorted);
  });

  it("大写、长度不对、非十六进制：不匹配", () => {
    const signature = computeSignature(CB, "1", "2", "3");
    expect(signatureMatches(signature, signature)).toBe(true);
    expect(signatureMatches(signature.toUpperCase(), signature)).toBe(false);
    expect(signatureMatches(signature.slice(0, 39), signature)).toBe(false);
    expect(signatureMatches(`${signature.slice(0, 39)}g`, signature)).toBe(false);
  });
});

// ---- 严格 XML ----

describe("parseFlatXml", () => {
  it("CDATA 与纯文本都能取值", () => {
    const fields = parseFlatXml(
      "<xml><ToUserName><![CDATA[corp]]></ToUserName><CreateTime>1700000000</CreateTime></xml>",
    );
    expect(fields.get("ToUserName")).toBe("corp");
    expect(fields.get("CreateTime")).toBe("1700000000");
  });

  it("CDATA 里的 < 与 & 原样保留", () => {
    expect(parseFlatXml("<xml><Content><![CDATA[a<b&c]]></Content></xml>").get("Content")).toBe("a<b&c");
  });

  it("嵌套元素只校验结构，不取值", () => {
    const fields = parseFlatXml(
      "<xml><A>1</A><SelectedItems><SelectedItem><QuestionKey><![CDATA[q]]></QuestionKey></SelectedItem></SelectedItems></xml>",
    );
    expect(fields.get("A")).toBe("1");
    expect(fields.has("SelectedItems")).toBe(false);
  });

  it("字段重复：duplicate_field（不做取第一个或最后一个的猜测）", () => {
    expect(reasonOf(() => parseFlatXml("<xml><FromUserName>a</FromUserName><FromUserName>b</FromUserName></xml>"))).toBe(
      "duplicate_field",
    );
  });

  it("DOCTYPE、实体、注释、处理指令一律拒绝", () => {
    for (const text of [
      '<!DOCTYPE xml [<!ENTITY x "y">]><xml><A>&x;</A></xml>',
      "<xml><A>&amp;</A></xml>",
      "<xml><!-- c --><A>1</A></xml>",
      '<?xml version="1.0"?><xml><A>1</A></xml>',
    ]) {
      expect(reasonOf(() => parseFlatXml(text))).toBe("bad_xml");
    }
  });

  it("属性、自闭合、标签不匹配、未闭合、尾随内容：bad_xml", () => {
    for (const text of [
      '<xml><A b="1">1</A></xml>',
      "<xml><A/></xml>",
      "<xml><A>1</B></xml>",
      "<xml><A>1</A>",
      "<xml><A>1</A></xml><B>2</B>",
      "<root><A>1</A></root>",
      "<xml><A><![CDATA[1</A></xml>",
    ]) {
      expect(reasonOf(() => parseFlatXml(text))).toBe("bad_xml");
    }
  });

  it("混合内容：bad_xml", () => {
    expect(reasonOf(() => parseFlatXml("<xml><A>text<B>1</B></A></xml>"))).toBe("bad_xml");
  });

  it("嵌套过深：bad_xml", () => {
    expect(reasonOf(() => parseFlatXml("<xml><A><B><C><D>1</D></C></B></A></xml>"))).toBe("bad_xml");
  });

  it("超长：too_large", () => {
    expect(reasonOf(() => parseFlatXml(`<xml><A>${"x".repeat(70_000)}</A></xml>`))).toBe("too_large");
  });
});

// ---- 回调入口 ----

const NOW_MS = 1_800_000_000_000;
const NOW_S = String(Math.floor(NOW_MS / 1000));

function innerText(overrides: Record<string, string> = {}): string {
  const fields: Record<string, string> = {
    ToUserName: CORP_ID,
    FromUserName: "zhangsan",
    CreateTime: NOW_S,
    MsgType: "text",
    Content: "查一下我负责的客户",
    MsgId: "1234567890123456",
    AgentID: AGENT_ID,
    ...overrides,
  };
  const body = Object.entries(fields)
    .map(([name, value]) => `<${name}><![CDATA[${value}]]></${name}>`)
    .join("");
  return `<xml>${body}</xml>`;
}

let nonceCounter = 0;

function signedPost(inner: string, options: { timestamp?: string; receiveId?: string } = {}): {
  query: { msg_signature: string; timestamp: string; nonce: string };
  body: string;
} {
  nonceCounter += 1;
  const timestamp = options.timestamp ?? NOW_S;
  const nonce = `n${String(nonceCounter)}`;
  const encrypted = encryptMessage(KEY, inner, options.receiveId ?? CORP_ID);
  return {
    query: { msg_signature: computeSignature(CB, timestamp, nonce, encrypted), timestamp, nonce },
    body: `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><AgentID><![CDATA[${AGENT_ID}]]></AgentID><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`,
  };
}

function post(request: ReturnType<typeof signedPost>, replay = new ReplayCache()): ReturnType<typeof handleMessage> {
  return handleMessage(CONFIG, request.query, request.body, { nowMs: NOW_MS, replay });
}

describe("handleUrlVerification", () => {
  it("验签通过后返回解密的 echostr", () => {
    const echostr = encryptMessage(KEY, "1616140317555161061", CORP_ID);
    const query = {
      msg_signature: computeSignature(CB, NOW_S, "abc", echostr),
      timestamp: NOW_S,
      nonce: "abc",
      echostr,
    };
    expect(handleUrlVerification(CONFIG, query, NOW_MS)).toBe("1616140317555161061");
  });

  it("签名不对：bad_signature（不解密）", () => {
    const echostr = encryptMessage(KEY, "x", CORP_ID);
    const query = { msg_signature: "0".repeat(40), timestamp: NOW_S, nonce: "abc", echostr };
    expect(reasonOf(() => handleUrlVerification(CONFIG, query, NOW_MS))).toBe("bad_signature");
  });

  it("缺参数：missing_param", () => {
    expect(reasonOf(() => handleUrlVerification(CONFIG, { timestamp: NOW_S, nonce: "a" }, NOW_MS))).toBe(
      "missing_param",
    );
  });
});

describe("handleMessage", () => {
  it("文本消息：发送人、内容、MsgId 来自解密后的内层 XML", () => {
    expect(post(signedPost(innerText()))).toEqual({
      kind: "text",
      fromUser: "zhangsan",
      content: "查一下我负责的客户",
      msgId: "1234567890123456",
      createTime: Number(NOW_S),
    });
  });

  it("模板卡片按钮事件：card_click", () => {
    const inner = innerText({
      MsgType: "event",
      Event: "template_card_event",
      EventKey: "confirm",
      TaskId: "task-abc-001",
      Content: "",
      MsgId: "",
    });
    expect(post(signedPost(inner))).toEqual({
      kind: "card_click",
      fromUser: "zhangsan",
      eventKey: "confirm",
      taskId: "task-abc-001",
      createTime: Number(NOW_S),
    });
  });

  it("图片消息与其它事件：ignored（不报错，免得平台重试）", () => {
    expect(post(signedPost(innerText({ MsgType: "image" })))).toEqual({ kind: "ignored", reason: "image" });
    expect(post(signedPost(innerText({ MsgType: "event", Event: "enter_agent" })))).toEqual({
      kind: "ignored",
      reason: "event:enter_agent",
    });
  });

  it("签名不对：bad_signature，且不占用重放缓存", () => {
    const request = signedPost(innerText());
    const replay = new ReplayCache();
    const forged = { ...request, query: { ...request.query, msg_signature: "f".repeat(40) } };
    expect(reasonOf(() => post(forged, replay))).toBe("bad_signature");
    expect(replay.size).toBe(0);
  });

  it("篡改密文：bad_signature（签名覆盖了 Encrypt）", () => {
    const request = signedPost(innerText());
    const other = encryptMessage(KEY, innerText({ FromUserName: "lisi" }), CORP_ID);
    const body = request.body.replace(/<Encrypt><!\[CDATA\[[^\]]+\]\]><\/Encrypt>/, `<Encrypt><![CDATA[${other}]]></Encrypt>`);
    expect(reasonOf(() => post({ ...request, body }))).toBe("bad_signature");
  });

  it("同一请求再发一次：replayed", () => {
    const request = signedPost(innerText());
    const replay = new ReplayCache();
    post(request, replay);
    expect(reasonOf(() => post(request, replay))).toBe("replayed");
  });

  it("时间戳偏差超过 5 分钟：stale_timestamp", () => {
    const old = String(Number(NOW_S) - 301);
    expect(reasonOf(() => post(signedPost(innerText(), { timestamp: old })))).toBe("stale_timestamp");
  });

  it("别的企业的消息：bad_receive_id", () => {
    expect(reasonOf(() => post(signedPost(innerText(), { receiveId: "wwother000000001" })))).toBe(
      "bad_receive_id",
    );
  });

  it("内层 ToUserName 不是本企业：wrong_corp", () => {
    expect(reasonOf(() => post(signedPost(innerText({ ToUserName: "wwother000000001" }))))).toBe("wrong_corp");
  });

  it("发给别的应用：wrong_agent", () => {
    expect(reasonOf(() => post(signedPost(innerText({ AgentID: "1000099" }))))).toBe("wrong_agent");
  });

  it("发送人格式不对：bad_sender", () => {
    expect(reasonOf(() => post(signedPost(innerText({ FromUserName: "zhang san" }))))).toBe("bad_sender");
  });

  it("内层字段重复：duplicate_field（防止两个 FromUserName 的解析差异）", () => {
    const inner = innerText().replace("</xml>", "<FromUserName><![CDATA[lisi]]></FromUserName></xml>");
    expect(reasonOf(() => post(signedPost(inner)))).toBe("duplicate_field");
  });

  it("空文本、超长文本：bad_content", () => {
    expect(reasonOf(() => post(signedPost(innerText({ Content: "   " }))))).toBe("bad_content");
    expect(reasonOf(() => post(signedPost(innerText({ Content: "x".repeat(2049) }))))).toBe("bad_content");
  });

  it("外层没有 Encrypt：missing_encrypt", () => {
    const request = signedPost(innerText());
    expect(reasonOf(() => post({ ...request, body: "<xml><ToUserName>x</ToUserName></xml>" }))).toBe(
      "missing_encrypt",
    );
  });
});

describe("ReplayCache", () => {
  it("过期后同一个键可以再次出现", () => {
    const cache = new ReplayCache({ ttlMs: 1000 });
    expect(cache.seen("a", 0)).toBe(false);
    expect(cache.seen("a", 500)).toBe(true);
    expect(cache.seen("a", 1500)).toBe(false);
  });

  it("满了就拒绝，不淘汰未过期的条目", () => {
    const cache = new ReplayCache({ ttlMs: 10_000, maxEntries: 2 });
    cache.seen("a", 0);
    cache.seen("b", 0);
    expect(reasonOf(() => cache.seen("c", 1))).toBe("replay_cache_full");
    // a 仍然被记着
    expect(cache.seen("a", 2)).toBe(true);
  });
});
