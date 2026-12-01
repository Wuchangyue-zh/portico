/**
 * 企业微信回调 XML 的严格解析器。
 *
 * 企业微信的回调体是扁平的 `<xml><Field>值</Field>…</xml>`，值要么是 CDATA，要么是不含
 * `<` 的纯文本。这里只支持这个子集，其余一律拒绝，而不是"尽量解析"：
 *   - 不支持 DOCTYPE、处理指令、注释、属性、自闭合标签（根本不会出现，出现就是异常）；
 *   - CDATA 之外出现 `&` 直接拒绝（不做实体展开，也就不存在实体膨胀与 XXE）；
 *   - 顶层字段重复直接拒绝：同一个字段出现两次时，"取第一个"和"取最后一个"的实现
 *     会得出不同的结论，这正是解析差异攻击的入口；
 *   - 嵌套元素（例如模板卡片的 SelectedItems）只校验结构，不取值；
 *   - 有长度、字段数、嵌套深度上限。
 *
 * 不引入通用 XML 库：通用库为了兼容会做很多宽松处理，而这里需要的恰恰是不宽松。
 */

export const MAX_XML_LENGTH = 64 * 1024;
export const MAX_XML_FIELDS = 64;
export const MAX_XML_DEPTH = 4;

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";

export class WecomXmlError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = "WecomXmlError";
    this.reason = reason;
  }
}

interface Cursor {
  readonly text: string;
  pos: number;
}

function fail(reason: string, message: string): never {
  throw new WecomXmlError(reason, message);
}

function skipWhitespace(cursor: Cursor): void {
  while (cursor.pos < cursor.text.length && /\s/.test(cursor.text.charAt(cursor.pos))) {
    cursor.pos += 1;
  }
}

function readOpenTag(cursor: Cursor): string {
  const { text } = cursor;
  if (text.charAt(cursor.pos) !== "<") {
    fail("bad_xml", "这里应当是一个开始标签");
  }
  if (text.startsWith("</", cursor.pos)) {
    fail("bad_xml", "多余的结束标签");
  }
  if (text.startsWith("<!", cursor.pos) || text.startsWith("<?", cursor.pos)) {
    fail("bad_xml", "不支持 DOCTYPE、注释与处理指令");
  }
  const end = text.indexOf(">", cursor.pos);
  if (end < 0) {
    fail("bad_xml", "标签未闭合");
  }
  const name = text.slice(cursor.pos + 1, end);
  if (!NAME.test(name)) {
    // 带属性、自闭合、非法字符都落在这里
    fail("bad_xml", "标签名不合法");
  }
  cursor.pos = end + 1;
  return name;
}

/**
 * 读取 `<name>` 之后直到 `</name>` 的内容。叶子元素返回文本；含子元素时返回 null。
 */
function readContent(cursor: Cursor, name: string, depth: number): string | null {
  if (depth > MAX_XML_DEPTH) {
    fail("bad_xml", "嵌套过深");
  }
  const { text } = cursor;
  const close = `</${name}>`;
  let value = "";
  let nested = false;

  for (;;) {
    if (cursor.pos >= text.length) {
      fail("bad_xml", "元素未闭合");
    }
    if (text.startsWith(close, cursor.pos)) {
      cursor.pos += close.length;
      return nested ? null : value;
    }
    if (text.startsWith(CDATA_OPEN, cursor.pos)) {
      if (nested) {
        fail("bad_xml", "不支持混合内容");
      }
      const end = text.indexOf(CDATA_CLOSE, cursor.pos + CDATA_OPEN.length);
      if (end < 0) {
        fail("bad_xml", "CDATA 未闭合");
      }
      value += text.slice(cursor.pos + CDATA_OPEN.length, end);
      cursor.pos = end + CDATA_CLOSE.length;
      continue;
    }
    if (text.startsWith("</", cursor.pos)) {
      fail("bad_xml", "结束标签与开始标签不匹配");
    }
    if (text.charAt(cursor.pos) === "<") {
      if (value.trim() !== "") {
        fail("bad_xml", "不支持混合内容");
      }
      const child = readOpenTag(cursor);
      readContent(cursor, child, depth + 1);
      nested = true;
      value = "";
      continue;
    }

    const next = text.indexOf("<", cursor.pos);
    const end = next < 0 ? text.length : next;
    const chunk = text.slice(cursor.pos, end);
    if (chunk.includes("&")) {
      fail("bad_xml", "CDATA 之外不允许出现 &");
    }
    if (nested && chunk.trim() !== "") {
      fail("bad_xml", "不支持混合内容");
    }
    value += chunk;
    cursor.pos = end;
  }
}

/** 解析 `<xml>…</xml>`，返回顶层叶子字段。 */
export function parseFlatXml(input: string): ReadonlyMap<string, string> {
  if (input.length > MAX_XML_LENGTH) {
    fail("too_large", "XML 超过长度上限");
  }
  const cursor: Cursor = { text: input.trim(), pos: 0 };
  if (readOpenTag(cursor) !== "xml") {
    fail("bad_xml", "根元素必须是 <xml>");
  }

  const fields = new Map<string, string>();
  const seen = new Set<string>();
  for (;;) {
    skipWhitespace(cursor);
    if (cursor.text.startsWith("</xml>", cursor.pos)) {
      cursor.pos += "</xml>".length;
      break;
    }
    if (cursor.pos >= cursor.text.length) {
      fail("bad_xml", "<xml> 未闭合");
    }
    const name = readOpenTag(cursor);
    const value = readContent(cursor, name, 2);
    if (seen.has(name)) {
      fail("duplicate_field", `字段重复：${name}`);
    }
    seen.add(name);
    if (seen.size > MAX_XML_FIELDS) {
      fail("too_large", "字段过多");
    }
    if (value !== null) {
      fields.set(name, value);
    }
  }

  if (cursor.pos !== cursor.text.length) {
    fail("bad_xml", "</xml> 之后还有内容");
  }
  return fields;
}
