import { crc32, deflateRawSync } from 'node:zlib';

/** A minimal ZIP writer, for building test documents. */
export function writeZip(files: Record<string, string>, store = false): Buffer {
  const local: Buffer[] = [], central: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text), body = store ? data : deflateRawSync(data), n = Buffer.from(name);
    const h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0); h.writeUInt16LE(store ? 0 : 8, 4); h.writeUInt32LE(crc32(data), 10);
    h.writeUInt32LE(body.length, 14); h.writeUInt32LE(data.length, 18); h.writeUInt16LE(n.length, 22);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); h.copy(c, 6, 0, 26); c.writeUInt32LE(at, 42);
    const l = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), h, n, body]);
    local.push(l); central.push(c, n); at += l.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...local, dir, end]);
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
export function writeXlsx(tabs: { name: string; rows: string[][] }[]): Buffer {
  const files: Record<string, string> = {
    'xl/workbook.xml': `<workbook xmlns:r="r"><sheets>${tabs.map((t, i) => `<sheet name="${esc(t.name)}" r:id="r${i}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>${tabs.map((_, i) => `<Relationship Id="r${i}" Target="worksheets/s${i}.xml"/>`).join('')}</Relationships>`,
  };
  tabs.forEach((t, i) => {
    files[`xl/worksheets/s${i}.xml`] = `<worksheet><sheetData>${t.rows.map((r, y) => `<row r="${y + 1}">${r.map((c, x) => (c ? `<c r="${String.fromCharCode(65 + x)}${y + 1}" t="inlineStr"><is><t>${esc(c)}</t></is></c>` : '')).join('')}</row>`).join('')}</sheetData></worksheet>`;
  });
  return writeZip(files);
}
