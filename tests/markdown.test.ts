/**
 * The shared markdown reader (src/core/markdown.ts): every construct agents
 * write, the XSS cases it must never let through, the one-line preview, the
 * DOM drawing matching the HTML drawing, and the Side Panel's file chips
 * living inside drawn markdown.
 */
import { describe, expect, test } from "bun:test";
import { renderThreadMarkdown, type FileTarget } from "../extension/src/file-drawer";
import { parseMarkdownBlocks, renderMarkdownDom, renderMarkdownHtml as md, stripMarkdownInline } from "../src/core/markdown";
import { FakeDocument, FakeElement, FakeText } from "./fake-dom";

const A = (href: string, text = href) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;

describe("blocks", () => {
  test("paragraphs split on blank lines; a single new line is a line break", () => {
    expect(md("one\ntwo\n\nthree")).toBe("<p>one<br>two</p><p>three</p>");
    expect(md("  padded  \n\n\n")).toBe("<p>padded</p>");
    expect(md("")).toBe("");
  });

  test("headings # to ###### are styled paragraphs, never page headings", () => {
    expect(md("# Big\n## Mid\n#### Small\n###### Tiny")).toBe(
      '<p class="md-h md-h1">Big</p><p class="md-h md-h2">Mid</p><p class="md-h md-h4">Small</p><p class="md-h md-h6">Tiny</p>',
    );
    expect(md("# Closed #")).toBe('<p class="md-h md-h1">Closed</p>');
    expect(md("# C#")).toBe('<p class="md-h md-h1">C#</p>');
    expect(md("#hashtag")).toBe("<p>#hashtag</p>");
    expect(md("####### seven")).toBe("<p>####### seven</p>");
  });

  test("fenced code keeps its text verbatim, escaped, with tildes or backticks", () => {
    expect(md("```ts\nconst a = '<b>' && **x**;\n  indented\n```")).toBe(
      '<pre class="md-code"><code>const a = &#39;&lt;b&gt;&#39; &amp;&amp; **x**;\n  indented</code></pre>',
    );
    expect(md("~~~\n```\nstill code\n~~~")).toBe('<pre class="md-code"><code>```\nstill code</code></pre>');
    expect(md("```\nnever closed\n# not a heading")).toBe('<pre class="md-code"><code>never closed\n# not a heading</code></pre>');
    expect(md("```inline```")).toBe("<p><code>inline</code></p>");
  });

  test("bullet and numbered lists, nested two or more spaces deep", () => {
    expect(md("- a\n- b\n  - b1\n  - b2\n- c")).toBe(
      "<ul><li><p>a</p></li><li><p>b</p><ul><li><p>b1</p></li><li><p>b2</p></li></ul></li><li><p>c</p></li></ul>",
    );
    expect(md("1. one\n2. two\n   * sub\n3. three")).toBe(
      "<ol><li><p>one</p></li><li><p>two</p><ul><li><p>sub</p></li></ul></li><li><p>three</p></li></ol>",
    );
    expect(md("3. three\n4. four")).toBe('<ol start="3"><li><p>three</p></li><li><p>four</p></li></ol>');
    expect(md("+ plus\n\n+ loose")).toBe("<ul><li><p>plus</p></li><li><p>loose</p></li></ul>");
    expect(md("- item\n  continued\nlazy")).toBe("<ul><li><p>item<br>continued<br>lazy</p></li></ul>");
  });

  test("a list may follow a paragraph line directly; a year starting a line is not a list", () => {
    expect(md("Steps:\n1. build\n2. ship")).toBe("<p>Steps:</p><ol><li><p>build</p></li><li><p>ship</p></li></ol>");
    expect(md("It shipped in\n2024. A good year")).toBe("<p>It shipped in<br>2024. A good year</p>");
  });

  test("a list item's fenced code block", () => {
    expect(md("- run:\n  ```sh\n  bun test\n  ```")).toBe('<ul><li><p>run:</p><pre class="md-code"><code>bun test</code></pre></li></ul>');
  });

  test("blockquotes, nested, with markdown inside", () => {
    expect(md("> quoted **bold**\n> more\n>> deeper")).toBe(
      "<blockquote><p>quoted <strong>bold</strong><br>more</p><blockquote><p>deeper</p></blockquote></blockquote>",
    );
  });

  test("horizontal rules from ---, *** and ___; - - - is a rule, not a list", () => {
    expect(md("a\n\n---\n\nb\n***\n- - -\n___")).toBe("<p>a</p><hr><p>b</p><hr><hr><hr>");
  });

  test("GFM pipe tables with alignment, escaped pipes and code with pipes", () => {
    expect(md("| Name | Count | Note |\n|:-----|------:|:----:|\n| a | 1 | `x|y` |\n| b \\| c | 2 |")).toBe(
      '<div class="md-table"><table><thead><tr><th class="md-al">Name</th><th class="md-ar">Count</th><th class="md-ac">Note</th></tr></thead>' +
        '<tbody><tr><td class="md-al">a</td><td class="md-ar">1</td><td class="md-ac"><code>x|y</code></td></tr>' +
        '<tr><td class="md-al">b | c</td><td class="md-ar">2</td><td class="md-ac"></td></tr></tbody></table></div>',
    );
    expect(md("Results:\na | b\n--|--")).toBe('<p>Results:</p><div class="md-table"><table><thead><tr><th>a</th><th>b</th></tr></thead></table></div>');
    // A header whose cells don't match the delimiter row is not a table.
    expect(md("a | b | c\n--|--")).toBe("<p>a | b | c<br>--|--</p>");
  });
});

describe("inlines", () => {
  test("bold, italic, both, strikethrough", () => {
    expect(md("**b** __b__ *i* _i_ ***bi*** ~~gone~~")).toBe(
      "<p><strong>b</strong> <strong>b</strong> <em>i</em> <em>i</em> <strong><em>bi</em></strong> <del>gone</del></p>",
    );
    expect(md("**bold with `code` inside**")).toBe("<p><strong>bold with <code>code</code> inside</strong></p>");
  });

  test("snake_case, __dunder__ paths and arithmetic stay as written", () => {
    expect(md("snake_case_identifier and MAX_DEPTH_LIMIT")).toBe("<p>snake_case_identifier and MAX_DEPTH_LIMIT</p>");
    expect(md("see src/__tests__/x_y_z.ts")).toBe("<p>see src/__tests__/x_y_z.ts</p>");
    expect(md("2 * 3 * 4 and a*b")).toBe("<p>2 * 3 * 4 and a*b</p>");
    expect(md("**not closed and *not either")).toBe("<p>**not closed and *not either</p>");
    expect(md("~single~ tilde")).toBe("<p>~single~ tilde</p>");
  });

  test("inline code: any run length, padding trimmed, markdown and HTML inside left alone", () => {
    expect(md("`a` ``b ` c`` `` `x` `` `**no**` `<b>`")).toBe(
      "<p><code>a</code> <code>b ` c</code> <code>`x`</code> <code>**no**</code> <code>&lt;b&gt;</code></p>",
    );
    expect(md("`unclosed and *em*")).toBe("<p>`unclosed and <em>em</em></p>");
  });

  test("backslash escapes", () => {
    expect(md("\\*not em\\* and \\[not link\\](https://x.dev)")).toBe(`<p>*not em* and [not link](${A("https://x.dev/", "https://x.dev")})</p>`);
  });

  test("http(s) links, with parentheses in the URL and a title", () => {
    expect(md("[docs](https://example.com/a_(b)) [t](https://e.dev \"Title\") [**b**](http://e.dev/x?q=1&r=2)")).toBe(
      `<p>${A("https://example.com/a_(b)", "docs")} ${A("https://e.dev/", "t")} ${A("http://e.dev/x?q=1&amp;r=2", "<strong>b</strong>")}</p>`,
    );
  });

  test("bare http(s) URLs autolink, leaving trailing punctuation and unbalanced closers out", () => {
    expect(md("See https://x.dev/path. Or (https://x.dev/a) or https://x.dev/w_(x)!")).toBe(
      `<p>See ${A("https://x.dev/path")}. Or (${A("https://x.dev/a")}) or ${A("https://x.dev/w_(x)")}!</p>`,
    );
    expect(md("ftp://x.dev and xhttps://x.dev")).toBe("<p>ftp://x.dev and xhttps://x.dev</p>");
  });

  test("file links, by file:// URL or bare path, are code pills where nothing opens them", () => {
    expect(md("[x.ts:12](file:///home/me/x.ts#L12) [`readme`](README.md:3) [here](#anchor)")).toBe(
      '<p><code class="md-file">x.ts:12</code> <code class="md-file">readme</code> <code class="md-file">here</code></p>',
    );
  });
});

describe("XSS: nothing executable ever comes out", () => {
  const TORTURE = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "<svg onload=alert(1)>",
    "<iframe src=javascript:alert(1)></iframe>",
    '<a href="javascript:alert(1)" onclick="alert(1)">x</a>',
    "[x](javascript:alert(1))",
    "[x](JaVaScRiPt:alert(1))",
    "[x]( javascript:alert(1) )",
    "[x](<javascript:alert(1)>)",
    "[x](java\tscript:alert(1))",
    "[x](data:text/html,<script>alert(1)</script>)",
    "[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
    "[x](vbscript:msgbox(1))",
    '[x](https://e.com"onmouseover="alert(1))',
    "[x](https://e.com'onmouseover='alert(1))",
    "[x](https://e.com/\" onmouseover=\"alert(1))",
    "**<img src=x onerror=alert(1)>**",
    "`<script>alert(1)</script>`",
    "```html\n<script>alert(1)</script>\n```",
    "| <img src=x onerror=alert(1)> |\n|---|\n| <script>x</script> |",
    "[<img src=x onerror=alert(1)>](https://ok.dev)",
    "> <svg/onload=alert(1)>",
    "- [x](javascript:alert(1))\n- <b onmouseover=alert(1)>",
    "https://e.dev/<script>alert(1)</script>",
    'https://e.dev/"onmouseover="alert(1)',
    "[x](https://e.dev/\u0000javascript:alert(1))",
    "[x](//evil.dev/x)",
  ];

  test.each(TORTURE)("%p", (src) => {
    const out = md(src);
    // No tag but the fixed set, no attribute but the fixed set.
    for (const tag of out.matchAll(/<\/?([a-z0-9]+)/g)) {
      expect(["p", "br", "strong", "em", "del", "code", "pre", "ul", "ol", "li", "blockquote", "hr", "a", "div", "table", "thead", "tbody", "tr", "th", "td"]).toContain(tag[1]);
    }
    for (const attr of out.matchAll(/\s([a-z-]+)="/g)) expect(["href", "target", "rel", "class", "start"]).toContain(attr[1]);
    // Every href is a parsed http(s) URL, quoted, with no quote or angle bracket inside.
    for (const href of out.matchAll(/href="([^"]*)"/g)) expect(href[1]).toMatch(/^https?:\/\/[a-z0-9.-]+(?::\d+)?\/[^"<>'\s]*$/i);
    // Every `<` left in the output opens a real tag (text ones are escaped), and none carries a handler.
    expect(out).not.toMatch(/<(?:script|img|svg|iframe)/i);
    expect(out).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
  });

  test("a link to an unsafe scheme stays as its literal source", () => {
    expect(md("[x](javascript:alert(1))")).toBe("<p>[x](javascript:alert(1))</p>");
    expect(md("[x](data:text/html,<script>alert(1)</script>)")).toBe("<p>[x](data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;)</p>");
    expect(md("<img src=x onerror=alert(1)>")).toBe("<p>&lt;img src=x onerror=alert(1)&gt;</p>");
  });

  test("the DOM drawing never parses HTML: tags in the source are text nodes", () => {
    const doc = new FakeDocument("", {});
    const nodes = renderMarkdownDom(doc as unknown as Document, "<script>alert(1)</script> **<img src=x onerror=alert(1)>**") as unknown as FakeElement[];
    const tags = nodes.flatMap((n) => [n.tag, ...n.descendants().map((d) => d.tag)]);
    expect(tags).toEqual(["p", "strong"]);
    expect(nodes[0].textContent).toBe("<script>alert(1)</script> <img src=x onerror=alert(1)>");
  });

  test("pathological input stays fast", () => {
    const started = performance.now();
    for (const s of ["*a _b ".repeat(20000), "`".repeat(30000), "[".repeat(20000), "**x ".repeat(20000), "> ".repeat(5000), "- ".repeat(3000)]) md(s);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("stripMarkdownInline", () => {
  test("reads markdown into one plain line", () => {
    expect(stripMarkdownInline("**Done**: fixed `src/x.ts` — see [the PR](https://e.dev/1)")).toBe("Done: fixed src/x.ts — see the PR");
    expect(stripMarkdownInline("# Summary\n\n- one\n- two\n\n> quoted\n\n---\n\n```\ncode\n```")).toBe("Summary one two quoted code");
    expect(stripMarkdownInline("snake_case stays, ~~old~~ new, *em*")).toBe("snake_case stays, old new, em");
    expect(stripMarkdownInline("   \n  ")).toBe("");
    expect(stripMarkdownInline("[x](javascript:alert(1))")).toBe("[x](javascript:alert(1))");
  });
});

/** Serializes a fake DOM tree the way the HTML drawing escapes, to compare the two. */
function serialize(n: FakeElement | FakeText): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
  if (n instanceof FakeText) return esc(n.text);
  const attrs = [...n.attrs].map(([k, v]) => ` ${k}="${esc(v)}"`).join("");
  return ["br", "hr"].includes(n.tag) ? `<${n.tag}${attrs}>` : `<${n.tag}${attrs}>${n.children.map(serialize).join("")}</${n.tag}>`;
}

describe("the DOM drawing matches the HTML drawing", () => {
  const SAMPLES = [
    "# Heading\n\nPara with **bold**, *em*, ~~del~~, `code` and [a link](https://e.dev).\nNext line.",
    "- a\n- b\n  1. b1\n  2. b2\n\n> quote\n\n---\n\n```ts\nconst x = '<y>';\n```",
    "| a | b |\n|:-:|--:|\n| 1 | 2 |",
    "[f](file:///x.ts#L1) and <b>raw</b> & https://e.dev/x.",
  ];
  test.each(SAMPLES)("%p", (src) => {
    const doc = new FakeDocument("", {});
    const nodes = renderMarkdownDom(doc as unknown as Document, src) as unknown as (FakeElement | FakeText)[];
    expect(nodes.map(serialize).join("")).toBe(md(src));
    expect(parseMarkdownBlocks(src)).toEqual(parseMarkdownBlocks(src));
  });
});

describe("Side Panel thread bodies: markdown with clickable file chips", () => {
  const draw = (text: string) => {
    const doc = new FakeDocument("", {});
    const opened: FileTarget[] = [];
    const host = doc.createElement("div");
    host.append(...(renderThreadMarkdown(doc as unknown as Document, text, (t) => opened.push(t)) as unknown as FakeElement[]));
    return { host, opened };
  };
  const press = (chip: FakeElement, isTrusted = true) => chip.fire("click", { isTrusted, stopPropagation() {} });

  test("a path in prose, a path in a code span and a file:// link each become a chip; other code stays code", () => {
    const { host, opened } = draw(
      "## Fixed\n\nSee extension/src/content.ts:442-460 and `src/core/sessions.ts:151`, not `bun test`.\n\n- [the card](file:///home/me/repo/x.ts#L10-L20)\n- **bold** stays",
    );
    const chips = host.querySelectorAll(".file-ref-chip");
    expect(chips.map((c) => c.textContent)).toEqual(["extension/src/content.ts:442-460", "src/core/sessions.ts:151", "the card"]);
    expect(host.querySelectorAll("code").map((c) => c.textContent)).toEqual(["bun test"]);
    expect(host.querySelector(".md-h2")?.textContent).toBe("Fixed");
    expect(host.querySelector("strong")?.textContent).toBe("bold");

    for (const chip of chips) press(chip);
    expect(opened).toEqual([
      { path: "extension/src/content.ts", line: 442, endLine: 460 },
      { path: "src/core/sessions.ts", line: 151 },
      { path: "/home/me/repo/x.ts", line: 10, endLine: 20 },
    ]);
  });

  test("an untrusted (scripted) click opens nothing", () => {
    const { host, opened } = draw("open `src/a.ts:1`");
    press(host.querySelector(".file-ref-chip") as FakeElement, false);
    expect(opened).toEqual([]);
  });

  test("a label carries the line a file:// target lacks; a non-file target stays a code pill", () => {
    const { host, opened } = draw("[x.ts:151](file:///repo/x.ts) and [notes](#top)");
    press(host.querySelector(".file-ref-chip") as FakeElement);
    expect(opened).toEqual([{ path: "/repo/x.ts", line: 151 }]);
    expect(host.querySelector("code.md-file")?.textContent).toBe("notes");
  });

  test("web links stay links and never chips; their URLs are not scanned for paths", () => {
    const { host } = draw("[pr](https://github.com/o/r/blob/main/src/x.ts) and https://e.dev/a/b.ts");
    expect(host.querySelectorAll(".file-ref-chip")).toEqual([]);
    expect(host.querySelectorAll("a").map((a) => a.getAttribute("href"))).toEqual(["https://github.com/o/r/blob/main/src/x.ts", "https://e.dev/a/b.ts"]);
  });
});
