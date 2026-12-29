import { crc32, deflateRawSync, deflateSync } from "node:zlib";

// Documents made here, byte by byte: none comes from a real course.

const XML = '<?xml version="1.0" encoding="UTF-8"?>';
const OFFICE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006/relationships";

export function zip(
  files: Record<string, string | Buffer>,
  { locked = false } = {},
): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const packed = deflateRawSync(data);
    const label = Buffer.from(name);
    // Flags, method, time, date, checksum, sizes, length of the name.
    const common = Buffer.alloc(24);
    common.writeUInt16LE(locked ? 1 : 0, 0);
    common.writeUInt16LE(8, 2);
    common.writeUInt32LE(crc32(data), 8);
    common.writeUInt32LE(packed.length, 12);
    common.writeUInt32LE(data.length, 16);
    common.writeUInt16LE(label.length, 20);
    const local = [Buffer.from("504b03041400", "hex"), common, label, packed];
    const end = Buffer.alloc(14);
    end.writeUInt32LE(offset, 10);
    directory.push(Buffer.from("504b010214001400", "hex"), common, end, label);
    parts.push(...local);
    offset += Buffer.concat(local).length;
  }
  const entries = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("504b0506", "hex");
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(entries.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, entries, end]);
}

function relations(targets: Record<string, [type: string, target: string]>) {
  const list = Object.entries(targets).map(
    ([id, [type, target]]) =>
      `<Relationship Id="${id}" Type="${OFFICE}/${type}" Target="${target}"/>`,
  );
  return `${XML}<Relationships xmlns="${PACKAGE}">${list.join("")}</Relationships>`;
}

/** `body` is what goes in the document: see `paragraph`. */
export function word(
  body: string,
  others: Record<string, string> = {},
): Record<string, string> {
  return {
    "_rels/.rels": relations({ r1: ["officeDocument", "word/document.xml"] }),
    "word/document.xml": `${XML}<w:document xmlns:w="w"><w:body>${body}</w:body></w:document>`,
    ...others,
  };
}

export function paragraph(text: string): string {
  return `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
}

/** Slides are named in reverse, to tell their order from their names. */
export function powerPoint(slides: string[][]): Record<string, string> {
  const name = (index: number) => `slides/slide${slides.length - index}.xml`;
  const ids = slides.map(
    (_, index) => `<p:sldId id="${index}" r:id="s${index}"/>`,
  );
  return {
    "_rels/.rels": relations({
      r1: ["officeDocument", "ppt/presentation.xml"],
    }),
    "ppt/presentation.xml": `${XML}<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>${ids.join("")}</p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": relations(
      Object.fromEntries(
        slides.map((_, index) => [`s${index}`, ["slide", name(index)]]),
      ),
    ),
    ...Object.fromEntries(
      slides.map((lines, index) => [
        `ppt/${name(index)}`,
        `${XML}<p:sld xmlns:p="p" xmlns:a="a">${lines
          .map((line) => `<a:p><a:r><a:t>${line}</a:t></a:r></a:p>`)
          .join("")}</p:sld>`,
      ]),
    ),
  };
}

export function openDocument(
  body: string,
  others: Record<string, string> = {},
): Record<string, string> {
  return {
    "content.xml": `${XML}<office:document-content xmlns:office="o" xmlns:text="t" xmlns:table="ta" xmlns:draw="d"><office:body>${body}</office:body></office:document-content>`,
    ...others,
  };
}

/** One text for each page. Lines are drawn one under the other. */
export function pdf(
  pages: string[],
  { trailer = "", objects = [] as string[] } = {},
): Buffer {
  const streams = pages.map((page) => {
    const lines = page
      .split("\n")
      .map((line) => `(${line.replace(/[()\\]/g, "\\$&")}) Tj T*`);
    return Buffer.from(
      page && `BT /F1 12 Tf 14 TL 50 780 Td ${lines.join("\n")} ET`,
      "latin1",
    );
  });
  return pdfOf(streams, { trailer, objects });
}

/** The same, from what draws each page. */
export function pdfOf(
  streams: Buffer[],
  { trailer = "", objects = [] as string[] } = {},
): Buffer {
  const FIRST = 4;
  const kids = streams.map((_, index) => `${FIRST + index * 2} 0 R`);
  const bodies: (string | Buffer)[] = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Count ${streams.length}/Kids[${kids.join(" ")}]>>`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>",
    ...streams.flatMap((stream, index) => {
      const packed = deflateSync(stream);
      return [
        `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F1 3 0 R>>>>/Contents ${FIRST + index * 2 + 1} 0 R>>`,
        Buffer.concat([
          Buffer.from(
            `<</Length ${packed.length}/Filter/FlateDecode>>stream\n`,
          ),
          packed,
          Buffer.from("\nendstream"),
        ]),
      ];
    }),
    ...objects,
  ];
  const parts = [Buffer.from("%PDF-1.7\n")];
  const offsets: number[] = [];
  let size = 9;
  for (const [index, body] of bodies.entries()) {
    offsets.push(size);
    const part = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`),
      Buffer.from(body as string, "latin1"),
      Buffer.from("\nendobj\n"),
    ]);
    parts.push(part);
    size += part.length;
  }
  const table = offsets.map((at) => `${`${at}`.padStart(10, "0")} 00000 n \n`);
  parts.push(
    Buffer.from(
      `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n${table.join("")}trailer\n<</Size ${bodies.length + 1}/Root 1 0 R${trailer}>>\nstartxref\n${size}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(parts);
}

/** Asks for a password: the marks that check it match none. */
export function lockedPdf(): Buffer {
  const mark = "ab".repeat(32);
  return pdf(["Secret"], {
    trailer: `/Encrypt 6 0 R/ID[<${"cd".repeat(16)}><${"cd".repeat(16)}>]`,
    objects: [`<</Filter/Standard/V 1/R 2/P -4/O<${mark}>/U<${mark}>>>`],
  });
}
