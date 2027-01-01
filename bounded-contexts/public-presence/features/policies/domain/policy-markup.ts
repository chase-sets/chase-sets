/**
 * The small markup a numbered policy is written in, so that one text serves the page, counsel's packet and the
 * fingerprint. Blocks are separated by a blank line:
 *
 * - a paragraph, which may open with a bold run-in heading: `**Age and authority.** You must ...`;
 * - a list, one `- ` item on each line;
 * - a table, one `| cell | cell |` row on each line: the header, Markdown's `| --- | --- |`, then the rows.
 *
 * Inside a block, `**bold**` and `[label](https://...)` are the only marks.
 */
export type PolicyInline = Readonly<{ text: string; strong?: true; href?: string }>;

export type PolicyBlock =
  | Readonly<{ type: "paragraph"; content: readonly PolicyInline[] }>
  | Readonly<{ type: "list"; items: readonly (readonly PolicyInline[])[] }>
  | Readonly<{
      type: "table";
      head: readonly (readonly PolicyInline[])[];
      rows: readonly (readonly (readonly PolicyInline[])[])[];
    }>;

const publicOrigin = "https://chasesets.com";
const inlinePattern = /\*\*(.+?)\*\*|\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g;

/** A link to one of our own pages is a path, so it stays on the site the reader is on. */
function policyHref(href: string): string {
  return href.startsWith(`${publicOrigin}/`) ? href.slice(publicOrigin.length) : href;
}

function parseInline(source: string): readonly PolicyInline[] {
  const content: PolicyInline[] = [];
  let offset = 0;
  for (const match of source.matchAll(inlinePattern)) {
    if (match.index > offset) content.push({ text: source.slice(offset, match.index) });
    const [whole, strong, label, href] = match;
    if (strong !== undefined) content.push({ text: strong, strong: true });
    else content.push({ text: label!, href: policyHref(href!) });
    offset = match.index + whole.length;
  }
  if (offset < source.length) content.push({ text: source.slice(offset) });
  return content;
}

function tableCells(line: string): readonly (readonly PolicyInline[])[] {
  return line
    .slice(1, -1)
    .split("|")
    .map((cell) => parseInline(cell.trim()));
}

export function parsePolicyMarkup(source: string): readonly PolicyBlock[] {
  return source
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .map((block): PolicyBlock => {
      const lines = block.split("\n");
      if (lines.every((line) => line.startsWith("- "))) {
        return { type: "list", items: lines.map((line) => parseInline(line.slice(2))) };
      }
      if (lines.every((line) => line.startsWith("|") && line.endsWith("|"))) {
        const rows = lines.filter((line, index) => index !== 1 || !/^[|\s-]+$/.test(line)).map(tableCells);
        return { type: "table", head: rows[0]!, rows: rows.slice(1) };
      }
      return { type: "paragraph", content: parseInline(block) };
    });
}

function inlineRuns(block: PolicyBlock): readonly (readonly PolicyInline[])[] {
  switch (block.type) {
    case "paragraph":
      return [block.content];
    case "list":
      return block.items;
    case "table":
      return [...block.head, ...block.rows.flat()];
  }
}

/** The words a reader sees, without the marks: one line for each paragraph, list item and table cell. */
export function policyPlainText(source: string): string {
  return parsePolicyMarkup(source)
    .flatMap(inlineRuns)
    .map((content) => content.map(({ text }) => text).join(""))
    .join("\n");
}

/** What would be drawn wrongly: a mark that did not pair up, a line break inside a paragraph, or an uneven table. */
export function policyMarkupErrors(source: string): readonly string[] {
  const errors: string[] = [];
  for (const block of parsePolicyMarkup(source)) {
    for (const content of inlineRuns(block)) {
      const text = content.map((part) => part.text).join("");
      if (/\*\*|\]\(|^[-|#@] ?/.test(text)) errors.push(`has unfinished markup in '${text.slice(0, 60)}'`);
      if (text.includes("\n")) errors.push(`breaks a line inside '${text.slice(0, 60)}'`);
    }
    if (block.type === "table" && block.rows.some((row) => row.length !== block.head.length)) {
      errors.push("has a table row that does not match its header");
    }
  }
  return errors;
}

export type NumberedPolicyBlock = PolicyBlock & Readonly<{ number?: string }>;

/**
 * The blocks of the document's section at `index`, its paragraphs numbered as clauses (2.1, 2.2 and so on). The texts
 * refer to each other's sections by these numbers, so a section's number is its place in the document.
 */
export function numberedPolicyBlocks(source: string, index: number): readonly NumberedPolicyBlock[] {
  let clause = 0;
  return parsePolicyMarkup(source).map((block) =>
    block.type === "paragraph" ? { ...block, number: `${index + 1}.${(clause += 1)}` } : block,
  );
}
