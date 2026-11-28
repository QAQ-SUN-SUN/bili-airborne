// 在 node 中模拟 Loon 环境测试 bili-airborne.js
const fs = require('fs');
const vm = require('vm');
const zlib = require('zlib');
const crypto = require('crypto');
const assert = require('assert');

const SCRIPT = fs.readFileSync(process.argv[2], 'utf8');

function varint(n) { const o = []; while (n >= 128) { o.push((n % 128) | 128); n = Math.floor(n / 128); } o.push(n); return o; }
function fV(no, n) { return Buffer.from(varint(no * 8).concat(varint(n))); }
function fB(no, b) { b = Buffer.from(b); return Buffer.concat([Buffer.from(varint(no * 8 + 2).concat(varint(b.length))), b]); }
function frame(msg, gzip) {
  const p = gzip ? zlib.gzipSync(msg) : msg;
  const h = Buffer.alloc(5); h[0] = gzip ? 1 : 0; h.writeUInt32BE(p.length, 1);
  return new Uint8Array(Buffer.concat([h, p]));
}
function unframe(b) { b = Buffer.from(b); assert.strictEqual(b[0], 0); return b.subarray(5, 5 + b.readUInt32BE(1)); }
function decode(buf) {
  const out = []; let p = 0;
  const rv = () => { let r = 0, m = 1, b; do { b = buf[p++]; r += (b & 127) * m; m *= 128; } while (b & 128); return r; };
  while (p < buf.length) { const t = rv(), no = Math.floor(t / 8), wt = t % 8; let v;
    if (wt === 0) v = rv(); else if (wt === 2) { const l = rv(); v = buf.subarray(p, p + l); p += l; } else throw new Error('wt' + wt);
    out.push({ no, wt, v }); }
  return out;
}

function makeEnv({ phase, url, reqBody, respBody, argument, store, httpHandler }) {
  const notes = [], logs = [];
  let doneVal; let resolveDone; const donePromise = new Promise(r => (resolveDone = r));
  const ctx = {
    console: { log: (...a) => logs.push(a.join(' ')) },
    setTimeout, clearTimeout, Promise, BigInt, Uint8Array, Uint16Array, Uint32Array, ArrayBuffer, JSON, Date, Math, Set, Array, Object, String, Number, encodeURIComponent, isFinite, Error,
    $argument: argument,
    $request: { url, headers: {}, body: reqBody },
    $persistentStore: { read: k => store[k] ?? null, write: (v, k) => { store[k] = v; return true; } },
    $notification: { post: (t, s, b) => notes.push({ t, s, b }) },
    $httpClient: { get: (opts, cb) => httpHandler(opts, cb) },
    $done: v => { doneVal = v; resolveDone(v); },
  };
  if (phase === 'response') ctx.$response = { status: 200, headers: {}, body: respBody };
  vm.createContext(ctx);
  vm.runInContext(SCRIPT, ctx);
  return donePromise.then(() => ({ doneVal, notes, logs }));
}

(async () => {
  // ---- 1. 单元：SHA-256 / AV→BV / inflate（借助脚本内部函数）
  const unitCtx = { console, BigInt, Uint8Array, Uint16Array, Uint32Array, ArrayBuffer, Math, JSON, Set, Array, Object, String, Number, Error, isFinite, Date,
    $done: () => {}, $persistentStore: { read: () => null, write: () => true }, $request: { body: null }, $notification: { post() {} }, $httpClient: { get() {} } };
  vm.createContext(unitCtx);
  vm.runInContext(SCRIPT.replace(/\(async \(\) => \{[\s\S]*\}\)\(\);\s*$/, ''), unitCtx);
  const run = code => vm.runInContext(code, unitCtx);
  for (const s of ['BV17x411w7KC', '', 'abc', '中文测试🙂', 'x'.repeat(1000)]) {
    assert.strictEqual(run(`sha256Hex(${JSON.stringify(s)})`), crypto.createHash('sha256').update(s).digest('hex'));
  }
  assert.strictEqual(run('av2bv(170001)'), 'BV17x411w7KC');
  assert.strictEqual(run('av2bv(1054803170)'), 'BV1mH4y1u7UA');
  // inflate：随机/重复/大数据，覆盖 stored / fixed / dynamic 块
  const samples = [Buffer.alloc(0), Buffer.from('hello hello hello hello'), crypto.randomBytes(70000),
    Buffer.from('abcdefghij'.repeat(20000)), Buffer.concat([crypto.randomBytes(3000), Buffer.alloc(5000, 7), Buffer.from('protobuf'.repeat(999))])];
  for (const s of samples) {
    for (const level of [0, 1, 9]) {
      for (const [name, fn] of [['gzip', zlib.gzipSync], ['zlib', zlib.deflateSync], ['raw', zlib.deflateRawSync]]) {
        const c = fn(s, { level, strategy: level === 1 ? zlib.constants.Z_FIXED : zlib.constants.Z_DEFAULT_STRATEGY });
        unitCtx.__in = new Uint8Array(c);
        const outArr = run('decompress(__in)');
        assert.ok(Buffer.from(outArr).equals(s), `inflate ${name} level ${level} len ${s.length}`);
      }
    }
  }
  console.log('✓ SHA-256 / AV→BV / inflate');

  // 参数解析
  const p1 = run(`parseArgs("[sponsor|intro, 5, false, true, https://example.com/api/, 0, true]")`);
  assert.deepStrictEqual(JSON.parse(JSON.stringify([p1.categories, p1.minDuration, p1.notify, p1.marker, p1.server, p1.cacheTTL, p1.debug])),
    [['sponsor', 'intro'], 5, false, true, 'https://example.com', 0, true]);
  const p2 = run(`parseArgs(["sponsor,outro", "{sbMinDuration}", "true", "#", "", "30", "false"])`);
  assert.deepStrictEqual(JSON.parse(JSON.stringify([p2.categories, p2.minDuration, p2.marker, p2.server])), [['sponsor', 'outro'], 3, false, 'https://www.bsbsb.top']);
  const p3 = run('parseArgs(undefined)');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(p3.categories)), ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro']);
  console.log('✓ 参数解析');

  // ---- 2. 集成：请求阶段
  const aid = 170001, cid = 279786; const bvid = 'BV17x411w7KC';
  const prefix = crypto.createHash('sha256').update(bvid).digest('hex').slice(0, 4);
  let httpCalls = 0; let lastUrl = '';
  const apiResp = JSON.stringify([
    { videoID: 'BV1other', segments: [{ segment: [1, 50], cid: '1', category: 'sponsor', actionType: 'skip' }] },
    { videoID: bvid, segments: [
      { segment: [80.2, 125.7], cid: String(cid), category: 'sponsor', actionType: 'skip', videoDuration: 600.4 },
      { segment: [120, 140], cid: String(cid), category: 'selfpromo', actionType: 'skip', videoDuration: 600.4 },
      { segment: [300, 301], cid: String(cid), category: 'sponsor', actionType: 'skip' },               // 太短
      { segment: [400, 450], cid: '999', category: 'sponsor', actionType: 'skip' },                    // 别的分P
      { segment: [500, 520], cid: String(cid), category: 'sponsor', actionType: 'mute' },              // 非 skip
      { segment: [0, 12], cid: String(cid), category: 'intro', actionType: 'skip' },
      { segment: [580, 600.4], cid: String(cid), category: 'outro', actionType: 'skip' },
    ] },
  ]);
  const http = (opts, cb) => { httpCalls++; lastUrl = opts.url;
    assert.ok(!opts.url.includes(bvid), '不应发送明文 BV 号');
    assert.strictEqual(opts.headers['x-ext-version'], '1.0.0');
    setTimeout(() => cb(null, { status: 200 }, apiResp), 5); };
  const store = {};
  const reqMsg = Buffer.concat([fV(1, aid), fV(2, cid)]);
  const argument = '[sponsor|selfpromo|intro|outro, 3, true, true, https://www.bsbsb.top, 60, false]';
  const viewUniteUrl = 'https://grpc.biliapi.net/bilibili.app.viewunite.v1.View/ViewProgress';

  const r1 = await makeEnv({ phase: 'request', url: viewUniteUrl, reqBody: frame(reqMsg, true), argument, store, httpHandler: http });
  assert.strictEqual(JSON.stringify(r1.doneVal), "{}");
  assert.ok(lastUrl.startsWith(`https://www.bsbsb.top/api/skipSegments/${prefix}?categories=`), lastUrl);
  assert.strictEqual(r1.notes.length, 1);
  console.log('  通知：', r1.notes[0].s, '\n   ', r1.notes[0].b.replace(/\n/g, '\n    '));
  const pending = JSON.parse(store.bili_airborne_pending_v1);
  assert.deepStrictEqual(pending.segments.map(s => [s.start, s.end, s.categories.join('+')]),
    [[0, 12, 'intro'], [80.2, 140, 'sponsor+selfpromo'], [580, 600.4, 'outro']]);
  assert.strictEqual(pending.duration, 600);

  // 第二次：命中缓存，不发请求，不重复通知
  const r1b = await makeEnv({ phase: 'request', url: viewUniteUrl, reqBody: frame(reqMsg, false), argument, store, httpHandler: http });
  assert.strictEqual(httpCalls, 1); assert.strictEqual(r1b.notes.length, 0);
  console.log('✓ 请求阶段（哈希前缀、过滤、合并、缓存、通知去重）');

  // ---- 3. 集成：响应阶段（viewunite，无原有看点，保留其它字段）
  const chronos = fB(2, Buffer.concat([fB(1, 'md5md5'), fB(2, 'https://x/y.zip')]));
  const otherGuide = fB(1, 'attention-bytes');
  const reply = Buffer.concat([fB(1, otherGuide), chronos, fB(4, 'dm-bytes')]);
  const r2 = await makeEnv({ phase: 'response', url: viewUniteUrl, reqBody: frame(reqMsg, false), respBody: frame(reply, true), argument, store, httpHandler: http });
  const out = decode(unframe(r2.doneVal.body));
  assert.deepStrictEqual(out.map(f => f.no), [1, 2, 4]);
  assert.ok(Buffer.from(out[1].v).equals(chronos.subarray(2)), 'chronos 原样保留');
  const guide = decode(out[0].v);
  assert.deepStrictEqual(guide.map(f => f.no), [1, 2]);
  assert.strictEqual(Buffer.from(guide[0].v).toString(), 'attention-bytes');
  const vp = decode(guide[1].v);
  const pts = vp.filter(f => f.no === 1).map(f => { const d = decode(f.v); const g = n => d.find(x => x.no === n); return [g(2) ? g(2).v : 0, g(3).v, Buffer.from(g(4).v).toString()]; });
  console.log('  进度条：', JSON.stringify(pts));
  assert.deepStrictEqual(pts, [[0, 12, '片头'], [12, 80, '正片'], [80, 140, '恰饭/自我推广'], [140, 580, '正片'], [580, 601, '片尾']]);
  assert.strictEqual(vp.find(f => f.no === 3).v, 1);
  console.log('✓ 响应阶段 viewunite（无原有看点）');

  // ---- 4. 响应阶段：已有连续看点 → 被广告切分，保留 cover 等字段
  const pt = (t, f, to, c, cover) => fB(1, Buffer.concat([fV(1, t), ...(f ? [fV(2, f)] : []), fV(3, to), fB(4, c), fB(5, cover)]));
  const vpOld = Buffer.concat([pt(1, 0, 100, '开场', 'c1'), pt(1, 100, 601, '正文', 'c2'), fV(3, 0)]);
  const reply2 = Buffer.concat([fB(1, fB(2, vpOld))]);
  const r3 = await makeEnv({ phase: 'response', url: viewUniteUrl, reqBody: frame(reqMsg, false), respBody: frame(reply2, false), argument, store, httpHandler: http });
  const vp3 = decode(decode(decode(unframe(r3.doneVal.body))[0].v)[0].v);
  const pts3 = vp3.filter(f => f.no === 1).map(f => { const d = decode(f.v); const g = n => d.find(x => x.no === n); return [g(2) ? g(2).v : 0, g(3).v, Buffer.from(g(4).v).toString(), g(5) ? Buffer.from(g(5).v).toString() : '']; });
  console.log('  切分后：', JSON.stringify(pts3));
  assert.deepStrictEqual(pts3, [[0, 12, '片头', ''], [12, 80, '开场', 'c1'], [80, 140, '恰饭/自我推广', ''], [140, 580, '正文', 'c2'], [580, 601, '片尾', '']]);
  assert.strictEqual(vp3.filter(f => f.no === 3).length, 1);
  console.log('✓ 响应阶段 viewunite（切分已有看点）');

  // ---- 5. 旧版 view（iPad）
  const legacyUrl = 'https://grpc.biliapi.net/bilibili.app.view.v1.View/ViewProgress';
  const r4 = await makeEnv({ phase: 'response', url: legacyUrl, reqBody: frame(reqMsg, false), respBody: frame(Buffer.concat([fB(1, 'guide'), fB(2, 'chronos')]), false), argument, store, httpHandler: http });
  const out4 = decode(unframe(r4.doneVal.body));
  assert.deepStrictEqual(out4.map(f => f.no), [1, 2, 4, 4, 4, 4, 4, 6]);
  console.log('✓ 响应阶段 legacy view');

  // ---- 6. 视频不匹配 / 标记关闭 / 服务器错误 / 无片段时 debug 通知
  const r5 = await makeEnv({ phase: 'response', url: viewUniteUrl, reqBody: frame(Buffer.concat([fV(1, 123), fV(2, 4)]), false), respBody: frame(reply, false), argument, store, httpHandler: http });
  assert.strictEqual(JSON.stringify(r5.doneVal), "{}");
  const r6 = await makeEnv({ phase: 'response', url: viewUniteUrl, reqBody: frame(reqMsg, false), respBody: frame(reply, false), argument: argument.replace(', true, true,', ', true, false,'), store, httpHandler: http });
  assert.strictEqual(JSON.stringify(r6.doneVal), "{}");
  const store2 = {};
  const r7 = await makeEnv({ phase: 'request', url: viewUniteUrl, reqBody: frame(reqMsg, false), argument: '[sponsor, 3, true, true, https://www.bsbsb.top, 60, true]', store: store2,
    httpHandler: (o, cb) => cb(null, { status: 502 }, 'bad gateway') });
  assert.strictEqual(JSON.stringify(r7.doneVal), "{}"); assert.ok(r7.notes[0].s.includes('查询失败'));
  const r8 = await makeEnv({ phase: 'request', url: viewUniteUrl, reqBody: frame(reqMsg, false), argument: '[sponsor, 3, true, true, https://www.bsbsb.top, 60, true]', store: {},
    httpHandler: (o, cb) => cb(null, { status: 404 }, 'Not Found') });
  assert.ok(r8.notes[0].s.includes('没有可跳过的片段'));
  const r9 = await makeEnv({ phase: 'request', url: viewUniteUrl, reqBody: frame(reqMsg, false), argument: '[sponsor, 3, true, true, https://www.bsbsb.top, 60, true]', store: {},
    httpHandler: (o, cb) => {} }); // 永不返回 → 超时
  assert.ok(r9.notes[0].b.includes('超时'));
  const r10 = await makeEnv({ phase: 'request', url: viewUniteUrl, reqBody: 'not-binary', argument: undefined, store: {}, httpHandler: http });
  assert.strictEqual(JSON.stringify(r10.doneVal), "{}");
  console.log('✓ 异常路径（不匹配、关闭标记、5xx、404、超时、非二进制体）');
  console.log('\n全部通过');
})().catch(e => { console.error('✗', e); process.exit(1); });
