/**
 * @portico/im-bot —— IM 机器人服务（认证设计 §10）。
 *
 * 已完成：企业微信回调的验签、解密、严格 XML、防重放；调用人断言签发；
 * 身份目录（平台账号 → 工号）；OpenAI 兼容的大模型客户端；Portico 的 MCP 客户端；
 * 一轮对话的工具调用循环（写操作先确认）；企业微信主动发消息与确认卡片；
 * 待确认操作（只认发起人、10 分钟、一次性）；HTTP 回调入口；配置与密钥生成。
 */
export * from "./wecom/crypto.ts";
export * from "./wecom/xml.ts";
export * from "./wecom/callback.ts";
export * from "./assertion-signer.ts";
export * from "./directory.ts";
export * from "./llm.ts";
export * from "./portico-client.ts";
export * from "./agent.ts";
export * from "./wecom/api.ts";
export * from "./confirmations.ts";
export * from "./bot.ts";
export * from "./http.ts";
export * from "./config.ts";
export * from "./terminal.ts";
