// Pure-JS valid H.264 Baseline (I_PCM) MP4 generator for self-contained demo & test videos.

class BitWriter {
  constructor() {
    this.bytes = [];
    this.cur = 0;
    this.bits = 0;
  }
  writeBit(b) {
    this.cur = (this.cur << 1) | (b & 1);
    this.bits++;
    if (this.bits === 8) {
      this.bytes.push(this.cur);
      this.cur = 0;
      this.bits = 0;
    }
  }
  writeBits(val, count) {
    for (let i = count - 1; i >= 0; i--) {
      this.writeBit((val >>> i) & 1);
    }
  }
  writeUE(val) {
    const code = val + 1;
    const len = Math.floor(Math.log2(code)) + 1;
    for (let i = 0; i < len - 1; i++) this.writeBit(0);
    this.writeBits(code, len);
  }
  writeSE(val) {
    const mapped = val <= 0 ? -2 * val : 2 * val - 1;
    this.writeUE(mapped);
  }
  alignToByte() {
    while (this.bits !== 0) this.writeBit(0);
  }
  writeTrailingBits() {
    this.writeBit(1);
    this.alignToByte();
  }
  toBuffer() {
    const out = [...this.bytes];
    if (this.bits > 0) {
      out.push(this.cur << (8 - this.bits));
    }
    return Buffer.from(out);
  }
}

function addEmulationPrevention(rbsp) {
  const out = [];
  let zeros = 0;
  for (const byte of rbsp) {
    if (zeros === 2 && byte <= 3) {
      out.push(3);
      zeros = 0;
    }
    out.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}

function buildSps(mbWidth, mbHeight) {
  const w = new BitWriter();
  w.writeBits(0x67, 8); // NAL header: forbidden_zero_bit=0, nal_ref_idc=3, nal_unit_type=7 (SPS)
  w.writeBits(66, 8); // profile_idc: Baseline (66)
  w.writeBits(0xc0, 8); // constraint_set0_flag=1, constraint_set1_flag=1
  w.writeBits(30, 8); // level_idc: 3.0
  w.writeUE(0); // seq_parameter_set_id
  w.writeUE(0); // log2_max_frame_num_minus4 (max_frame_num = 16)
  w.writeUE(2); // pic_order_cnt_type = 2
  w.writeUE(1); // max_num_ref_frames = 1
  w.writeBit(0); // gaps_in_frame_num_value_allowed_flag
  w.writeUE(mbWidth - 1); // pic_width_in_mbs_minus1
  w.writeUE(mbHeight - 1); // pic_height_in_map_units_minus1
  w.writeBit(1); // frame_mbs_only_flag = 1
  w.writeBit(0); // direct_8x8_inference_flag = 0
  w.writeBit(0); // frame_cropping_flag = 0
  w.writeBit(0); // vui_parameters_present_flag = 0
  w.writeTrailingBits();
  return addEmulationPrevention(w.toBuffer());
}

function buildPps() {
  const w = new BitWriter();
  w.writeBits(0x68, 8); // NAL header: nal_ref_idc=3, nal_unit_type=8 (PPS)
  w.writeUE(0); // pic_parameter_set_id
  w.writeUE(0); // seq_parameter_set_id
  w.writeBit(0); // entropy_coding_mode_flag = 0 (CAVLC)
  w.writeBit(0); // bottom_field_pic_order_in_frame_present_flag
  w.writeUE(0); // num_slice_groups_minus1 = 0
  w.writeUE(0); // num_ref_idx_l0_default_active_minus1 = 0
  w.writeUE(0); // num_ref_idx_l1_default_active_minus1 = 0
  w.writeBit(0); // weighted_pred_flag = 0
  w.writeBits(0, 2); // weighted_bipred_idc = 0
  w.writeSE(0); // pic_init_qp_minus26
  w.writeSE(0); // pic_init_qs_minus26
  w.writeSE(0); // chroma_qp_index_offset
  w.writeBit(0); // deblocking_filter_control_present_flag = 0
  w.writeBit(0); // constrained_intra_pred_flag = 0
  w.writeBit(0); // redundant_pic_cnt_present_flag = 0
  w.writeTrailingBits();
  return addEmulationPrevention(w.toBuffer());
}

function buildIdrFrameNal(mbWidth, mbHeight, yVal, uVal, vVal, idrPicId) {
  const w = new BitWriter();
  w.writeBits(0x65, 8); // NAL header: nal_ref_idc=3, nal_unit_type=5 (IDR)
  w.writeUE(0); // first_mb_in_slice = 0
  w.writeUE(7); // slice_type = 7 (all I-slices)
  w.writeUE(0); // pic_parameter_set_id = 0
  w.writeBits(0, 4); // frame_num = 0 (log2_max_frame_num_minus4 + 4 = 4 bits)
  w.writeUE(idrPicId & 1); // idr_pic_id
  w.writeBit(0); // no_output_of_prior_pics_flag
  w.writeBit(0); // long_term_reference_flag
  w.writeSE(0); // slice_qp_delta

  const totalMbs = mbWidth * mbHeight;
  for (let mb = 0; mb < totalMbs; mb++) {
    w.writeUE(25); // mb_type = 25 (I_PCM)
    w.alignToByte(); // pcm_alignment_zero_bit
    const row = Math.floor(mb / mbWidth);
    const col = mb % mbWidth;
    // Slight checkerboard/gradient variation so frames look visibly distinct
    const yByte = Math.min(235, Math.max(16, yVal + ((row + col) % 2 === 0 ? 12 : -12)));
    for (let i = 0; i < 256; i++) w.writeBits(yByte, 8);
    for (let i = 0; i < 64; i++) w.writeBits(uVal, 8);
    for (let i = 0; i < 64; i++) w.writeBits(vVal, 8);
  }
  w.writeTrailingBits();
  return addEmulationPrevention(w.toBuffer());
}

function mp4Box(type, ...payloads) {
  const body = Buffer.concat(payloads);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, 4, 'ascii');
  return Buffer.concat([header, body]);
}

function fullBox(type, version, flags, ...payloads) {
  const vf = Buffer.alloc(4);
  vf.writeUInt8(version, 0);
  vf.writeUIntBE(flags, 1, 3);
  return mp4Box(type, vf, ...payloads);
}

export function generateDemoMp4({
  mbWidth = 4, // 64px
  mbHeight = 3, // 48px
  frameCount = 4,
  fps = 2,
  y = 110,
  u = 160,
  v = 90,
} = {}) {
  const width = mbWidth * 16;
  const height = mbHeight * 16;
  const timescale = 1000;
  const sampleDuration = Math.round(timescale / fps);
  const totalDuration = sampleDuration * frameCount;

  const sps = buildSps(mbWidth, mbHeight);
  const pps = buildPps();

  const sampleBuffers = [];
  const sampleSizes = [];
  for (let i = 0; i < frameCount; i++) {
    const yShift = Math.min(220, Math.max(24, y + i * 16));
    const nal = buildIdrFrameNal(mbWidth, mbHeight, yShift, u, v, i);
    const lenPrefix = Buffer.alloc(4);
    lenPrefix.writeUInt32BE(nal.length, 0);
    const sample = Buffer.concat([lenPrefix, nal]);
    sampleBuffers.push(sample);
    sampleSizes.push(sample.length);
  }

  const mdatPayload = Buffer.concat(sampleBuffers);
  const mdat = mp4Box('mdat', mdatPayload);

  const ftyp = mp4Box(
    'ftyp',
    Buffer.from('isom', 'ascii'),
    Buffer.from([0, 0, 2, 0]),
    Buffer.from('isomiso2avc1mp41', 'ascii'),
  );

  // avcC box
  const avcC = mp4Box(
    'avcC',
    Buffer.from([
      1, // configurationVersion
      sps[1], // AVCProfileIndication
      sps[2], // profile_compatibility
      sps[3], // AVCLevelIndication
      0xff, // lengthSizeMinusOne = 3 (4-byte NAL length)
      0xe1, // numOfSequenceParameterSets = 1
      (sps.length >> 8) & 0xff,
      sps.length & 0xff,
    ]),
    sps,
    Buffer.from([
      1, // numOfPictureParameterSets = 1
      (pps.length >> 8) & 0xff,
      pps.length & 0xff,
    ]),
    pps,
  );

  // avc1 visual sample entry
  const avc1Pre = Buffer.alloc(78);
  avc1Pre.writeUInt16BE(1, 24 - 8); // data_reference_index = 1 (offset 16 in avc1 payload after 8 header)
  avc1Pre.writeUInt16BE(width, 24);
  avc1Pre.writeUInt16BE(height, 26);
  avc1Pre.writeUInt32BE(0x00480000, 28); // 72 dpi horiz
  avc1Pre.writeUInt32BE(0x00480000, 32); // 72 dpi vert
  avc1Pre.writeUInt16BE(1, 40); // frame_count = 1
  avc1Pre.writeUInt16BE(0x0018, 74); // depth = 24
  avc1Pre.writeInt16BE(-1, 76); // pre_defined = -1
  // Fix data_reference_index at byte offset 14 in avc1 payload (6 reserved + 2 data_ref_index)
  avc1Pre.writeUInt16BE(0, 16);
  avc1Pre.writeUInt16BE(1, 6);
  const avc1 = mp4Box('avc1', avc1Pre, avcC);

  const stsdCount = Buffer.alloc(4);
  stsdCount.writeUInt32BE(1, 0);
  const stsd = fullBox('stsd', 0, 0, stsdCount, avc1);

  const sttsBody = Buffer.alloc(12);
  sttsBody.writeUInt32BE(1, 0); // entry_count
  sttsBody.writeUInt32BE(frameCount, 4);
  sttsBody.writeUInt32BE(sampleDuration, 8);
  const stts = fullBox('stts', 0, 0, sttsBody);

  const stssBody = Buffer.alloc(4 + frameCount * 4);
  stssBody.writeUInt32BE(frameCount, 0);
  for (let i = 0; i < frameCount; i++) stssBody.writeUInt32BE(i + 1, 4 + i * 4);
  const stss = fullBox('stss', 0, 0, stssBody);

  const stscBody = Buffer.alloc(16);
  stscBody.writeUInt32BE(1, 0); // entry_count
  stscBody.writeUInt32BE(1, 4); // first_chunk
  stscBody.writeUInt32BE(frameCount, 8); // samples_per_chunk
  stscBody.writeUInt32BE(1, 12); // sample_description_index
  const stsc = fullBox('stsc', 0, 0, stscBody);

  const stszBody = Buffer.alloc(8 + frameCount * 4);
  stszBody.writeUInt32BE(0, 0); // sample_size = 0 (variable)
  stszBody.writeUInt32BE(frameCount, 4);
  for (let i = 0; i < frameCount; i++) stszBody.writeUInt32BE(sampleSizes[i], 8 + i * 4);
  const stsz = fullBox('stsz', 0, 0, stszBody);

  const buildMoovWithOffset = (chunkOffset) => {
    const stcoBody = Buffer.alloc(8);
    stcoBody.writeUInt32BE(1, 0);
    stcoBody.writeUInt32BE(chunkOffset, 4);
    const stco = fullBox('stco', 0, 0, stcoBody);

    const stbl = mp4Box('stbl', stsd, stts, stss, stsc, stsz, stco);
    const vmhd = fullBox('vmhd', 0, 1, Buffer.alloc(8));
    const urlBox = fullBox('url ', 0, 1);
    const drefCount = Buffer.alloc(4);
    drefCount.writeUInt32BE(1, 0);
    const dref = fullBox('dref', 0, 0, drefCount, urlBox);
    const dinf = mp4Box('dinf', dref);
    const minf = mp4Box('minf', vmhd, dinf, stbl);

    const mdhdBody = Buffer.alloc(20);
    mdhdBody.writeUInt32BE(timescale, 8);
    mdhdBody.writeUInt32BE(totalDuration, 12);
    mdhdBody.writeUInt16BE(0x55c4, 16); // 'und'
    const mdhd = fullBox('mdhd', 0, 0, mdhdBody);

    const hdlrBody = Buffer.alloc(24);
    hdlrBody.write('vide', 4, 4, 'ascii');
    const hdlr = fullBox('hdlr', 0, 0, hdlrBody, Buffer.from('VideoHandler\0', 'ascii'));
    const mdia = mp4Box('mdia', mdhd, hdlr, minf);

    const tkhdBody = Buffer.alloc(80);
    tkhdBody.writeUInt32BE(1, 8); // track_ID = 1
    tkhdBody.writeUInt32BE(totalDuration, 16);
    tkhdBody.writeUInt32BE(0x00010000, 36); // identity matrix
    tkhdBody.writeUInt32BE(0x00010000, 52);
    tkhdBody.writeUInt32BE(0x40000000, 68);
    tkhdBody.writeUInt32BE(width << 16, 72);
    tkhdBody.writeUInt32BE(height << 16, 76);
    const tkhd = fullBox('tkhd', 0, 3, tkhdBody);

    const trak = mp4Box('trak', tkhd, mdia);

    const mvhdBody = Buffer.alloc(96);
    mvhdBody.writeUInt32BE(timescale, 8);
    mvhdBody.writeUInt32BE(totalDuration, 12);
    mvhdBody.writeUInt32BE(0x00010000, 16); // rate = 1.0
    mvhdBody.writeUInt16BE(0x0100, 20); // volume = 1.0
    mvhdBody.writeUInt32BE(0x00010000, 32); // matrix
    mvhdBody.writeUInt32BE(0x00010000, 48);
    mvhdBody.writeUInt32BE(0x40000000, 64);
    mvhdBody.writeUInt32BE(2, 92); // next_track_ID = 2
    const mvhd = fullBox('mvhd', 0, 0, mvhdBody);

    return mp4Box('moov', mvhd, trak);
  };

  const dummyMoov = buildMoovWithOffset(0);
  const mdatDataOffset = ftyp.length + dummyMoov.length + 8;
  const realMoov = buildMoovWithOffset(mdatDataOffset);

  return Buffer.concat([ftyp, realMoov, mdat]);
}

export const DEMO_VIDEOS = {
  'ocean-aerial.mp4': {
    title: 'Ocean Aerial Study',
    mbWidth: 8, // 128px
    mbHeight: 5, // 80px
    frameCount: 6,
    fps: 2,
    y: 115,
    u: 175,
    v: 85,
  },
  'studio-reel.mp4': {
    title: 'Studio Lighting Reel',
    mbWidth: 10, // 160px
    mbHeight: 6, // 96px
    frameCount: 8,
    fps: 2,
    y: 135,
    u: 95,
    v: 165,
  },
  'time-lapse-grid.mp4': {
    title: 'City Grid Timelapse (JS Injected)',
    mbWidth: 8, // 128px
    mbHeight: 5, // 80px
    frameCount: 5,
    fps: 2,
    y: 95,
    u: 120,
    v: 155,
  },
};

const cache = new Map();

export function getDemoVideoBuffer(name) {
  if (!DEMO_VIDEOS[name]) return null;
  if (!cache.has(name)) {
    cache.set(name, generateDemoMp4(DEMO_VIDEOS[name]));
  }
  return cache.get(name);
}

export const DEMO_POSTERS = {
  'ocean.svg': { label: 'Ocean Aerial Study', bg1: '#0f3047', bg2: '#1f6f8b' },
  'studio.svg': { label: 'Studio Lighting Reel', bg1: '#3b1d2a', bg2: '#8c3b2b' },
  'timelapse.svg': { label: 'City Grid Timelapse', bg1: '#1e293b', bg2: '#475569' },
};

export function renderDemoPosterSvg(label, bg1, bg2) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${bg1}"/>
      <stop offset="100%" stop-color="${bg2}"/>
    </linearGradient>
  </defs>
  <rect width="640" height="360" fill="url(#g)"/>
  <circle cx="320" cy="180" r="44" fill="rgba(255,255,255,0.14)" stroke="rgba(255,255,255,0.45)" stroke-width="2"/>
  <polygon points="308,160 308,200 344,180" fill="#ffffff"/>
  <text x="320" y="264" font-family="system-ui, sans-serif" font-size="20" font-weight="600" fill="#ffffff" text-anchor="middle">${label}</text>
</svg>`;
}

export function renderDemoPageHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ReelGrab Demo Video Gallery</title>
  <style>
    body {
      margin: 0;
      padding: 40px 24px;
      font-family: system-ui, -apple-system, sans-serif;
      background: #101319;
      color: #f3f4f6;
    }
    main { max-width: 960px; margin: 0 auto; }
    h1 { margin: 0 0 8px; font-size: 28px; }
    p { margin: 0 0 28px; color: #9ca3af; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 20px; }
    .card {
      background: #181d26;
      border: 1px solid #283040;
      border-radius: 10px;
      padding: 14px;
    }
    .card h2 { margin: 10px 0 4px; font-size: 16px; }
    .card span { font-size: 12px; color: #9ca3af; }
    video { width: 100%; border-radius: 6px; background: #000; display: block; }
  </style>
</head>
<body>
  <main>
    <h1>Demo Video Showcase</h1>
    <p>Includes static HTML5 videos and a JavaScript-injected video for Chrome DevTools Protocol detection.</p>
    <div id="gallery" class="grid">
      <div class="card">
        <video controls preload="metadata" poster="./poster/ocean.svg" title="Ocean Aerial Study">
          <source src="./media/ocean-aerial.mp4" type="video/mp4" />
        </video>
        <h2>Ocean Aerial Study</h2>
        <span>Static &lt;video&gt; + &lt;source&gt; element</span>
      </div>
      <div class="card">
        <video controls preload="metadata" poster="./poster/studio.svg" src="./media/studio-reel.mp4" title="Studio Lighting Reel"></video>
        <h2>Studio Lighting Reel</h2>
        <span>Static &lt;video src="..."&gt; element</span>
      </div>
    </div>
  </main>
  <script>
    setTimeout(() => {
      const gallery = document.getElementById('gallery');
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = \`
        <video controls preload="auto" autoplay muted playsinline poster="./poster/timelapse.svg" title="City Grid Timelapse (JS Injected)">
          <source src="./media/time-lapse-grid.mp4" type="video/mp4" />
        </video>
        <h2>City Grid Timelapse</h2>
        <span>Injected dynamically via JavaScript</span>
      \`;
      gallery.appendChild(card);
    }, 250);
  </script>
</body>
</html>`;
}
