/**
 * 策略使用方状态的提示（第 10 轮复核 R10-09）。
 *
 * Console 只负责写库；真正执行的是 Runtime 与 im-bot。它们在 code 模式、或者卡在旧版本时，
 * Console 上的改动不会生效，但页面原来照样显示"10 秒内生效"。这里把实际状态摆出来。
 */
import type { SafeHtml } from "./html.ts";
import { html } from "./html.ts";
import type { ConsumerStatus } from "./store.ts";

/** 多久没心跳就算离线。刷新周期是 10 秒，留足余量。 */
export const CONSUMER_STALE_SECONDS = 60;
/** 新版本写入后，使用方超过这么久还没跟上就算落后。 */
export const CONSUMER_LAG_SECONDS = 30;

export interface ConsumerAssessment {
  readonly level: "ok" | "warn";
  readonly lines: readonly string[];
}

export function assessConsumers(status: ConsumerStatus): ConsumerAssessment {
  const lines: string[] = [];
  let warn = false;
  const live = status.consumers.filter((consumer) => consumer.ageSeconds <= CONSUMER_STALE_SECONDS);

  if (!live.some((consumer) => consumer.consumer === "runtime")) {
    warn = true;
    lines.push(
      `没有检测到 db 模式的 Runtime（${String(CONSUMER_STALE_SECONDS)} 秒内无心跳）。这里的改动不会生效：Runtime 可能没启动，或者 PORTICO_POLICY_SOURCE 不是 db。`,
    );
  }
  if (!live.some((consumer) => consumer.consumer === "im-bot")) {
    lines.push("没有检测到 db 模式的机器人（im-bot）。如果机器人在运行，它没有读这里的员工表。");
  }

  const settled = status.revisionAgeSeconds === null || status.revisionAgeSeconds > CONSUMER_LAG_SECONDS;
  for (const consumer of live) {
    if (consumer.revision < status.revision && settled) {
      warn = true;
      lines.push(`${consumer.consumer}（${consumer.instance}）还停在版本 ${String(consumer.revision)}，当前是 ${String(status.revision)}。`);
    }
  }
  if (lines.length === 0) {
    lines.push(
      `Runtime 与机器人都已加载当前版本 ${String(status.revision)}（${live.map((consumer) => consumer.consumer).join("、")}）。`,
    );
  }
  return { level: warn ? "warn" : "ok", lines };
}

export function consumerBanner(status: ConsumerStatus): SafeHtml {
  const assessment = assessConsumers(status);
  return html`<div class="${assessment.level === "warn" ? "banner warn" : "banner"}">${assessment.lines.map(
    (line) => html`<div>${assessment.level === "warn" ? "⚠ " : ""}${line}</div>`,
  )}</div>`;
}
