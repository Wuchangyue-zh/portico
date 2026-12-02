/**
 * HTML 生成：所有插值默认转义（设计 §7 XSS）。
 *
 * 规则只有一条：**页面只能用 {@link html} 拼**。插值是字符串、数字时一律转义；
 * 只有 {@link html} 自己产出的 {@link SafeHtml} 才原样拼进去。没有"信任这段字符串"的出口——
 * 需要原样输出的只有页面骨架，它本身也是用 html 写的。
 */

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"'`]/g, (char) => ESCAPES[char] ?? char);
}

export class SafeHtml {
  readonly #text: string;

  /** 只给本模块用：外部拿不到"把任意字符串标成安全"的入口。 */
  private constructor(text: string) {
    this.#text = text;
  }

  static fromTemplate(text: string): SafeHtml {
    return new SafeHtml(text);
  }

  toString(): string {
    return this.#text;
  }
}

export type HtmlValue = SafeHtml | string | number | null | undefined | false | readonly HtmlValue[];

function render(value: HtmlValue): string {
  if (value === null || value === undefined || value === false) {
    return "";
  }
  if (value instanceof SafeHtml) {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return (value as readonly HtmlValue[]).map(render).join("");
  }
  if (typeof value === "number") {
    return escapeHtml(String(value));
  }
  return escapeHtml(value as string);
}

/** 模板标签：`html\`<td>${value}</td>\``。 */
export function html(strings: TemplateStringsArray, ...values: HtmlValue[]): SafeHtml {
  let out = strings[0] ?? "";
  values.forEach((value, index) => {
    out += render(value) + (strings[index + 1] ?? "");
  });
  return SafeHtml.fromTemplate(out);
}
