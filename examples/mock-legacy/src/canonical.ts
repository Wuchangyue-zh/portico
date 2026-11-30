/**
 * 规范化 JSON：递归排序键之后序列化。
 *
 * 实现已移到 `@portico/runtime`：网关要用它算幂等摘要（设计 §5 的
 * canonicalDigest(effective_params)），而 runtime 不能依赖本包。
 * 这里保留同名导出，避免调用方改导入路径。
 */
export { canonicalDigest, canonicalJson } from "@portico/runtime";
