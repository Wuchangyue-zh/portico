/**
 * 共享密钥的最小校验（D-26）。
 *
 * 单独成文件、不依赖任何别的模块：obot.ts、server.ts、auth/factory.ts 都要用它，
 * 放在其中任何一个里都会形成循环导入。
 */
import { ValidationError } from "../errors.ts";

/** 密钥最短长度。太短的共享密钥等于没有。 */
export const MIN_SECRET_LENGTH = 16;

/**
 * 校验网关共享密钥。空、全空白、过短都在这里拒。
 *
 * 构造函数与 readConfigFromEnv 共用同一份判断：只在读环境变量时检查的话，
 * 直接 `new PorticoMcpApp({gatewaySecret: "x"})` 仍然能建起来（评审 §4 ②）。
 */
export function assertGatewaySecret(secret: string): void {
  if (secret === "") {
    throw new ValidationError("必须配置网关共享密钥，否则任何人都能伪造身份头");
  }
  if (secret.trim() === "") {
    throw new ValidationError("网关共享密钥不能全是空白字符");
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new ValidationError(
      `网关共享密钥太短（至少 ${String(MIN_SECRET_LENGTH)} 个字符）。` +
        "过短的共享密钥可被暴力猜测，等于没有这道防线。",
    );
  }
}
