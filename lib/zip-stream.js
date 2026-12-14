import zlib from 'node:zlib';

/**
 * Streams a valid uncompressed (STORE) ZIP archive directly to an HTTP ServerResponse.
 * Each entry is { filename: string, stream: ReadableStream | AsyncIterable<Uint8Array> | Buffer }.
 */
export async function streamZipArchive(res, entries) {
  const centralDirectory = [];
  let offset = 0;

  const writeChunk = (buf) =>
    new Promise((resolve, reject) => {
      if (!res.write(buf)) {
        res.once('drain', resolve);
        res.once('error', reject);
      } else {
        resolve();
      }
    });

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(now.getFullYear(), 1980) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  const usedNames = new Set();
  const dedupeName = (rawName) => {
    let candidate = rawName || 'video.mp4';
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
    const dot = candidate.lastIndexOf('.');
    const base = dot > 0 ? candidate.slice(0, dot) : candidate;
    const ext = dot > 0 ? candidate.slice(dot) : '';
    let idx = 2;
    while (usedNames.has(`${base}-${idx}${ext}`)) idx++;
    const unique = `${base}-${idx}${ext}`;
    usedNames.add(unique);
    return unique;
  };

  for (const entry of entries) {
    const nameStr = dedupeName(entry.filename);
    const nameBuf = Buffer.from(nameStr, 'utf8');
    const localHeaderOffset = offset;

    // Local file header with data descriptor flag (bit 3 = 0x0008, UTF-8 bit 11 = 0x0800)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0808, 6); // general purpose bit flag (data descriptor + UTF-8)
    localHeader.writeUInt16LE(0, 8); // compression method: 0 (STORE)
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(0, 14); // crc-32 (in data descriptor)
    localHeader.writeUInt32LE(0, 18); // compressed size (in data descriptor)
    localHeader.writeUInt32LE(0, 22); // uncompressed size (in data descriptor)
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    await writeChunk(localHeader);
    await writeChunk(nameBuf);
    offset += localHeader.length + nameBuf.length;

    let crc = 0;
    let size = 0;
    for await (const rawChunk of entry.stream) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (buf.length === 0) continue;
      crc = zlib.crc32(buf, crc);
      size += buf.length;
      await writeChunk(buf);
      offset += buf.length;
    }

    // Data descriptor (16 bytes)
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0); // optional data descriptor signature
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(size >>> 0, 8);
    descriptor.writeUInt32LE(size >>> 0, 12);
    await writeChunk(descriptor);
    offset += descriptor.length;

    centralDirectory.push({
      nameBuf,
      crc: crc >>> 0,
      size: size >>> 0,
      localHeaderOffset,
    });
  }

  const cdStartOffset = offset;
  let cdSize = 0;
  for (const item of centralDirectory) {
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); // central file header signature
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0x0808, 8); // flags
    cd.writeUInt16LE(0, 10); // method: STORE
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(item.crc, 16);
    cd.writeUInt32LE(item.size, 20);
    cd.writeUInt32LE(item.size, 24);
    cd.writeUInt16LE(item.nameBuf.length, 28);
    cd.writeUInt16LE(0, 30); // extra length
    cd.writeUInt16LE(0, 32); // comment length
    cd.writeUInt16LE(0, 34); // disk number start
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE(0, 38); // external attrs
    cd.writeUInt32LE(item.localHeaderOffset >>> 0, 42);

    await writeChunk(cd);
    await writeChunk(item.nameBuf);
    cdSize += cd.length + item.nameBuf.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centralDirectory.length, 8);
  eocd.writeUInt16LE(centralDirectory.length, 10);
  eocd.writeUInt32LE(cdSize >>> 0, 12);
  eocd.writeUInt32LE(cdStartOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);
  await writeChunk(eocd);
  res.end();
}
