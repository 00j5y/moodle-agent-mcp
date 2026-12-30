import { DomUtils, parseDocument } from "htmlparser2";
import { PlainText } from "./plain-text.ts";

type Document = ReturnType<typeof parseDocument>;
export type HtmlNode = Document["children"][number];
export type HtmlElement = Extract<HtmlNode, { attribs: object }>;
type Test = (element: HtmlElement) => boolean;

export function parseHtml(html: string): HtmlNode[] {
  return parseDocument(html).children;
}

/** In the order of the page, whatever the depth. */
export function findAll(nodes: HtmlNode[], test: Test): HtmlElement[] {
  return DomUtils.findAll(test, nodes);
}

export function find(nodes: HtmlNode[], test: Test): HtmlElement | null {
  return DomUtils.findOne(test, nodes);
}

export function hasClass(element: HtmlElement, name: string): boolean {
  return (element.attribs.class ?? "").split(/\s+/).includes(name);
}

/** The nearest element around this one that passes the test. */
export function closest(element: HtmlElement, test: Test): HtmlElement | null {
  let { parent } = element;
  while (parent && !("attribs" in parent && test(parent))) {
    parent = parent.parent;
  }
  return parent as HtmlElement | null;
}

/** What readers do not see, or that is not text. */
const LEFT_OUT = new Set(
  "head title script style noscript template svg iframe object select textarea".split(
    " ",
  ),
);
const LEFT_OUT_CLASSES = ["accesshide", "sr-only", "visually-hidden"];
const HIDING_STYLE =
  /display\s*:\s*none|visibility\s*:\s*hidden|(opacity|font-size)\s*:\s*0(?![.\d])/i;
const PARAGRAPHS = /^(p|h[1-6]|table|ul|ol|dl|pre|blockquote|hr|figure)$/;
const LINES =
  /^(div|li|tr|dt|dd|section|article|header|footer|main|nav|aside|address|caption|figcaption|form|fieldset|details|summary|legend)$/;

function isLeftOut(element: HtmlElement): boolean {
  const { hidden, style = "" } = element.attribs;
  return (
    LEFT_OUT.has(element.name) ||
    hidden !== undefined ||
    HIDING_STYLE.test(style) ||
    LEFT_OUT_CLASSES.some((name) => hasClass(element, name))
  );
}

/** The text a reader sees, with its paragraphs, lists and tables. */
export function htmlToText(nodes: HtmlNode[]): string {
  const text = new PlainText();
  let preformatted = 0;
  // Not recursive: a page can be nested deep enough to exhaust the stack.
  const next: (HtmlNode | (() => void))[] = [...nodes].reverse();
  for (let node = next.pop(); node; node = next.pop()) {
    if (typeof node === "function") {
      node();
    } else if (node.type === "text") {
      if (preformatted > 0) addLines(text, node.data);
      else text.addWords(node.data);
    } else if ("attribs" in node && !isLeftOut(node)) {
      const { name, attribs, children } = node;
      const end = PARAGRAPHS.test(name)
        ? () => text.endParagraph()
        : LINES.test(name)
          ? () => text.endLine()
          : null;
      end?.();
      if (end) next.push(end);
      if (name === "br") text.endLine();
      if (name === "td" || name === "th") text.startCell();
      if (name === "li") text.add("- ");
      if (/^h[1-6]$/.test(name)) text.add(`${"#".repeat(Number(name[1]))} `);
      if (name === "img" && attribs.alt?.trim()) {
        text.addWords(` [image: ${attribs.alt.trim()}] `);
      }
      if (name === "pre") {
        preformatted += 1;
        next.push(() => {
          preformatted -= 1;
        });
      }
      for (const child of children.toReversed()) next.push(child);
    }
  }
  return `${text}`;
}

function addLines(text: PlainText, content: string): void {
  const [first = "", ...others] = content.split("\n");
  text.add(first);
  for (const line of others) {
    text.endLine();
    text.add(line);
  }
}

/** For a name: one line, and nothing meant for screen readers only. */
export function htmlToLine(nodes: HtmlNode[]): string {
  return htmlToText(nodes).replace(/\s+/g, " ").trim();
}
