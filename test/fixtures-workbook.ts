import { crc32, deflateRawSync } from "node:zlib";

// Build a ZIP in memory so tests need neither Office nor filesystem unpacking.
export function zip(parts: Record<string, string>) {
  const local: Buffer[] = [],
    directory: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(parts)) {
    const key = Buffer.from(path),
      data = Buffer.from(text),
      compressed = deflateRawSync(data);
    const header = Buffer.alloc(30),
      central = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(key.length, 26);
    central.writeUInt32LE(0x02014b50);
    header.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    local.push(header, key, compressed);
    directory.push(central, key);
    offset += header.length + key.length + compressed.length;
  }
  const end = Buffer.alloc(22),
    entries = Buffer.concat(directory);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(local.length / 3, 8);
  end.writeUInt16LE(local.length / 3, 10);
  end.writeUInt32LE(entries.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, entries, end]);
}

export function sampleBook(
  url: string,
  other: string,
  target = "/xl/worksheets/report.xml",
) {
  const type =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  return zip({
    "xl/workbook.xml":
      '<workbook xmlns:r="' +
      type +
      '"><sheets><sheet name="Other" sheetId="2" r:id="rId3"/><sheet name="Sales &amp; tax" sheetId="1" r:id="rId7"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels":
      '<Relationships><Relationship Id="rId7" Target="' +
      target +
      '" Type="' +
      type +
      '/worksheet"/><Relationship Id="rId3" Type="' +
      type +
      '/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId8" Type="' +
      type +
      '/externalLink" TargetMode="External" Target="' +
      url +
      '"/></Relationships>',
    "xl/worksheets/sheet1.xml":
      '<worksheet><sheetData><row><c r="B2" t="inlineStr"><is><t>' +
      other +
      "</t></is></c></row></sheetData></worksheet>",
    "xl/sharedStrings.xml":
      "<sst><si><r><t>Q2</t></r><r><t> revenue</t></r><rPh><t>IGNORE</t></rPh></si></sst>",
    "xl/worksheets/report.xml":
      '<worksheet><sheetData><row><c r="E1" t="inlineStr"><is><t>Phone</t></is></c></row><row>' +
      '<c r="A2" t="inlineStr"><is><t>' +
      other +
      '</t></is></c><c r="B2" t="s"><v>0</v></c>' +
      '<c r="C2"><f>SUM(20,22)</f><v>40</v></c><c r="D2"><f>WEBSERVICE("' +
      url +
      '")</f><v/></c>' +
      '<c r="E2"><f>' +
      other +
      "</f><v>" +
      other +
      '</v></c></row><row><c r="B3" t="inlineStr"><is><t>' +
      other +
      "</t></is></c></row></sheetData></worksheet>",
  });
}
