/**
 * @portico/im-bot —— IM 机器人服务（认证设计 §10）。
 *
 * 当前进度：企业微信回调的验签、解密、严格 XML 解析、防重放；调用人断言的签发。
 * 后续：身份目录（userid → 工号）、DeepSeek 工具调用循环、模板卡片确认、HTTP 入口。
 */
export * from "./wecom/crypto.ts";
export * from "./wecom/xml.ts";
export * from "./wecom/callback.ts";
export * from "./assertion-signer.ts";
