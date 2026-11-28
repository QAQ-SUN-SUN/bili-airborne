/*!
 * 空降助手 · Bili Airborne for Loon
 * 在哔哩哔哩 iOS 客户端中接入 BilibiliSponsorBlock（bsbsb.top）社区片段数据：
 *   - 请求阶段：拦截 ViewProgress，按 BV 号 SHA-256 前缀查询片段（不发送明文 BV 号），带本地缓存，可推送通知
 *   - 响应阶段：把片段写入进度条看点（VideoPoint），可点击跳转
 *   - 实验：拦截 PlayViewUnite，借用番剧「跳过片头片尾」能力让播放器自动跳过片段
 * License: GPL-3.0（数据处理思路参考 kokoryh/Sparkle，GPL-3.0）
 */
'use strict';

const VERSION = '1.1.1';
const TAG = '[空降助手]';
const STORE_CACHE = 'bili_airborne_cache_v1';
const STORE_PENDING = 'bili_airborne_pending_v1';
const STORE_NOTIFIED = 'bili_airborne_notified_v1';
const STORE_PENDING_PLAY = 'bili_airborne_pending_play_v1';
const CACHE_MAX_ENTRIES = 120;
const PENDING_MAX_AGE_MS = 20 * 1000;
const NOTIFY_COOLDOWN_MS = 10 * 60 * 1000;
const HASH_PREFIX_LENGTH = 4;
const HTTP_TIMEOUT_MS = 3000;

const CATEGORY_NAMES = {
    sponsor: '恰饭',
    selfpromo: '自我推广',
    exclusive_access: '品牌合作',
    interaction: '三连提示',
    intro: '片头',
    outro: '片尾',
    preview: '回顾/预告',
    filler: '离题闲聊',
    music_offtopic: '非音乐部分',
    padding: '空白填充',
};

const DEFAULTS = {
    categories: ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro'],
    minDuration: 3,
    notify: true,
    marker: true,
    server: 'https://www.bsbsb.top',
    cacheTTL: 60,
    debug: false,
    autoSkip: false,
};
const ARG_KEYS = ['categories', 'minDuration', 'notify', 'marker', 'server', 'cacheTTL', 'debug', 'autoSkip'];

/* ------------------------------------------------------------------ */
/* 运行环境                                                             */
/* ------------------------------------------------------------------ */

let doneCalled = false;
function done(value) {
    if (doneCalled) return;
    doneCalled = true;
    $done(value || {});
}

let DEBUG = false;
function log(...args) {
    console.log(TAG + ' ' + args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
}
function debug(...args) {
    if (DEBUG) log(...args);
}

function readJSON(key, fallback) {
    try {
        const raw = $persistentStore.read(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
        return fallback;
    }
}
function writeJSON(key, value) {
    try {
        $persistentStore.write(JSON.stringify(value), key);
    } catch (e) {
        log('写入存储失败', String(e));
    }
}

function notify(title, subtitle, body) {
    try {
        $notification.post(title, subtitle, body);
    } catch (e) {
        log('通知失败', String(e));
    }
}

function httpGet(url, headers, timeoutMs) {
    return new Promise((resolve, reject) => {
        let finished = false;
        let timer = null;
        if (typeof setTimeout === 'function') {
            timer = setTimeout(() => {
                if (finished) return;
                finished = true;
                reject(new Error('请求超时'));
            }, timeoutMs + 500);
        }
        $httpClient.get({ url, headers, timeout: timeoutMs }, (err, resp, data) => {
            if (finished) return;
            finished = true;
            if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
            if (err) return reject(new Error(String(err)));
            resolve({ status: Number((resp && (resp.status || resp.statusCode)) || 0), body: data });
        });
    });
}

function toBytes(body) {
    if (!body) return null;
    if (body instanceof Uint8Array) return body;
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return null;
}

/* ------------------------------------------------------------------ */
/* 参数解析                                                             */
/* ------------------------------------------------------------------ */

function isPlaceholder(v) {
    return v === undefined || v === null || (typeof v === 'string' && /^\s*(\{.*\}|)\s*$/.test(v));
}
function stripQuotes(v) {
    return typeof v === 'string' ? v.trim().replace(/^["']|["']$/g, '').trim() : v;
}
function toBool(v, def) {
    if (isPlaceholder(v)) return def;
    if (typeof v === 'boolean') return v;
    const s = String(stripQuotes(v)).toLowerCase();
    if (['true', '1', 'on', 'yes', '开', '开启'].includes(s)) return true;
    if (['false', '0', 'off', 'no', '#', '关', '关闭'].includes(s)) return false;
    return def;
}
function toNumber(v, def, min, max) {
    if (isPlaceholder(v)) return def;
    const n = Number(stripQuotes(v));
    if (!isFinite(n)) return def;
    return Math.min(max, Math.max(min, n));
}

function parseArgs(raw) {
    let vals = {};
    if (raw && typeof raw === 'object') {
        if (Array.isArray(raw)) ARG_KEYS.forEach((k, i) => (vals[k] = raw[i]));
        else vals = raw;
    } else if (typeof raw === 'string' && raw.trim()) {
        const s = raw.trim();
        try {
            return parseArgs(JSON.parse(s));
        } catch (e) {
            /* 不是合法 JSON，按位置拆分 */
        }
        const inner = s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
        inner.split(',').forEach((v, i) => {
            if (i < ARG_KEYS.length) vals[ARG_KEYS[i]] = v;
        });
    }

    let categories = DEFAULTS.categories;
    if (!isPlaceholder(vals.categories)) {
        const list = (Array.isArray(vals.categories) ? vals.categories.join('|') : String(stripQuotes(vals.categories)))
            .split(/[|,，、+\s]+/)
            .map(s => s.trim())
            .filter(Boolean);
        if (list.length) categories = Array.from(new Set(list));
    }

    let server = isPlaceholder(vals.server) ? DEFAULTS.server : String(stripQuotes(vals.server));
    if (!/^https?:\/\//i.test(server)) server = DEFAULTS.server;
    server = server.replace(/\/+$/, '').replace(/\/api$/, '');

    return {
        categories,
        minDuration: toNumber(vals.minDuration, DEFAULTS.minDuration, 0, 3600),
        notify: toBool(vals.notify, DEFAULTS.notify),
        marker: toBool(vals.marker, DEFAULTS.marker),
        server,
        cacheTTL: toNumber(vals.cacheTTL, DEFAULTS.cacheTTL, 0, 7 * 24 * 60),
        debug: toBool(vals.debug, DEFAULTS.debug),
        autoSkip: toBool(vals.autoSkip, DEFAULTS.autoSkip),
    };
}

/* ------------------------------------------------------------------ */
/* 工具：UTF-8、SHA-256、AV→BV                                          */
/* ------------------------------------------------------------------ */

function utf8Encode(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
        let c = str.charCodeAt(i);
        if (c >= 0xd800 && c < 0xdc00 && i + 1 < str.length) {
            const c2 = str.charCodeAt(i + 1);
            if (c2 >= 0xdc00 && c2 < 0xe000) {
                c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
                i++;
            }
        }
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
}

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
    0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
    0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
    0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
    0xc67178f2,
]);

function sha256Hex(str) {
    const msg = utf8Encode(str);
    const bitLen = msg.length * 8;
    const total = (((msg.length + 9 + 63) >> 6) << 6);
    const buf = new Uint8Array(total);
    buf.set(msg);
    buf[msg.length] = 0x80;
    const hi = Math.floor(bitLen / 0x100000000);
    const lo = bitLen >>> 0;
    buf[total - 8] = (hi >>> 24) & 255;
    buf[total - 7] = (hi >>> 16) & 255;
    buf[total - 6] = (hi >>> 8) & 255;
    buf[total - 5] = hi & 255;
    buf[total - 4] = (lo >>> 24) & 255;
    buf[total - 3] = (lo >>> 16) & 255;
    buf[total - 2] = (lo >>> 8) & 255;
    buf[total - 1] = lo & 255;

    const H = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const W = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let off = 0; off < total; off += 64) {
        for (let i = 0; i < 16; i++) {
            const j = off + i * 4;
            W[i] = (buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3];
        }
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
            const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
            W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
        }
        let [a, b, c, d, e, f, g, h] = H;
        for (let i = 0; i < 64; i++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const t1 = (h + S1 + ch + SHA256_K[i] + W[i]) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            h = g;
            g = f;
            f = e;
            e = (d + t1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (t1 + t2) >>> 0;
        }
        H[0] += a;
        H[1] += b;
        H[2] += c;
        H[3] += d;
        H[4] += e;
        H[5] += f;
        H[6] += g;
        H[7] += h;
    }
    let hex = '';
    for (let i = 0; i < 8; i++) hex += ('00000000' + H[i].toString(16)).slice(-8);
    return hex;
}

const BV_TABLE = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';
function av2bv(aid) {
    const XOR_CODE = BigInt('23442827791579');
    const MAX_AID = BigInt(1) << BigInt(51);
    const BASE = BigInt(58);
    const bytes = ['B', 'V', '1', '0', '0', '0', '0', '0', '0', '0', '0', '0'];
    let idx = bytes.length - 1;
    let tmp = (MAX_AID | BigInt(aid)) ^ XOR_CODE;
    while (tmp > BigInt(0)) {
        bytes[idx] = BV_TABLE[Number(tmp % BASE)];
        tmp = tmp / BASE;
        idx -= 1;
    }
    [bytes[3], bytes[9]] = [bytes[9], bytes[3]];
    [bytes[4], bytes[7]] = [bytes[7], bytes[4]];
    return bytes.join('');
}

/* ------------------------------------------------------------------ */
/* 解压：gzip / zlib / raw deflate（puff 算法）                          */
/* ------------------------------------------------------------------ */

const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function buildHuffman(lengths, n) {
    const count = new Uint16Array(16);
    const symbol = new Uint16Array(n);
    for (let i = 0; i < n; i++) count[lengths[i]]++;
    count[0] = 0;
    const offs = new Uint16Array(16);
    for (let i = 1; i < 16; i++) offs[i] = offs[i - 1] + count[i - 1];
    for (let i = 0; i < n; i++) if (lengths[i]) symbol[offs[lengths[i]]++] = i;
    return { count, symbol };
}

function inflateRaw(src, start) {
    let pos = start || 0;
    let bitbuf = 0;
    let bitcnt = 0;
    let out = new Uint8Array(Math.max(1024, src.length * 4));
    let outLen = 0;
    const ensure = n => {
        if (outLen + n <= out.length) return;
        let size = out.length * 2;
        while (size < outLen + n) size *= 2;
        const next = new Uint8Array(size);
        next.set(out.subarray(0, outLen));
        out = next;
    };
    const bits = n => {
        while (bitcnt < n) {
            if (pos >= src.length) throw new Error('inflate: 数据意外结束');
            bitbuf |= src[pos++] << bitcnt;
            bitcnt += 8;
        }
        const v = bitbuf & ((1 << n) - 1);
        bitbuf >>>= n;
        bitcnt -= n;
        return v;
    };
    const decode = h => {
        let code = 0;
        let first = 0;
        let index = 0;
        for (let len = 1; len < 16; len++) {
            code |= bits(1);
            const c = h.count[len];
            if (code - c < first) return h.symbol[index + (code - first)];
            index += c;
            first += c;
            first <<= 1;
            code <<= 1;
        }
        throw new Error('inflate: 无效编码');
    };
    const codes = (lencode, distcode) => {
        for (;;) {
            const sym = decode(lencode);
            if (sym < 256) {
                ensure(1);
                out[outLen++] = sym;
            } else if (sym === 256) {
                return;
            } else {
                const li = sym - 257;
                if (li >= 29) throw new Error('inflate: 无效长度');
                const len = LBASE[li] + bits(LEXT[li]);
                const di = decode(distcode);
                if (di >= 30) throw new Error('inflate: 无效距离');
                const dist = DBASE[di] + bits(DEXT[di]);
                if (dist > outLen) throw new Error('inflate: 距离越界');
                ensure(len);
                for (let i = 0; i < len; i++) {
                    out[outLen] = out[outLen - dist];
                    outLen++;
                }
            }
        }
    };

    let fixedLen = null;
    let fixedDist = null;
    let last;
    do {
        last = bits(1);
        const type = bits(2);
        if (type === 0) {
            bitbuf = 0;
            bitcnt = 0;
            if (pos + 4 > src.length) throw new Error('inflate: stored 块头不完整');
            const len = src[pos] | (src[pos + 1] << 8);
            const nlen = src[pos + 2] | (src[pos + 3] << 8);
            if (len !== (~nlen & 0xffff)) throw new Error('inflate: stored 长度校验失败');
            pos += 4;
            if (pos + len > src.length) throw new Error('inflate: stored 数据不完整');
            ensure(len);
            out.set(src.subarray(pos, pos + len), outLen);
            outLen += len;
            pos += len;
        } else if (type === 1) {
            if (!fixedLen) {
                const l = new Uint8Array(288);
                for (let i = 0; i < 144; i++) l[i] = 8;
                for (let i = 144; i < 256; i++) l[i] = 9;
                for (let i = 256; i < 280; i++) l[i] = 7;
                for (let i = 280; i < 288; i++) l[i] = 8;
                fixedLen = buildHuffman(l, 288);
                fixedDist = buildHuffman(new Uint8Array(30).fill(5), 30);
            }
            codes(fixedLen, fixedDist);
        } else if (type === 2) {
            const nlen = bits(5) + 257;
            const ndist = bits(5) + 1;
            const ncode = bits(4) + 4;
            const lengths = new Uint8Array(320);
            for (let i = 0; i < ncode; i++) lengths[CL_ORDER[i]] = bits(3);
            const lencodeCL = buildHuffman(lengths.subarray(0, 19), 19);
            lengths.fill(0);
            let index = 0;
            while (index < nlen + ndist) {
                let sym = decode(lencodeCL);
                if (sym < 16) {
                    lengths[index++] = sym;
                } else {
                    let len = 0;
                    let rep;
                    if (sym === 16) {
                        if (index === 0) throw new Error('inflate: 重复码无前值');
                        len = lengths[index - 1];
                        rep = 3 + bits(2);
                    } else if (sym === 17) rep = 3 + bits(3);
                    else rep = 11 + bits(7);
                    if (index + rep > nlen + ndist) throw new Error('inflate: 码长越界');
                    while (rep--) lengths[index++] = len;
                }
            }
            const lencode = buildHuffman(lengths.subarray(0, nlen), nlen);
            const distcode = buildHuffman(lengths.subarray(nlen, nlen + ndist), ndist);
            codes(lencode, distcode);
        } else {
            throw new Error('inflate: 无效块类型');
        }
    } while (!last);
    return out.slice(0, outLen);
}

function decompress(data) {
    if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) {
        const flg = data[3];
        let p = 10;
        if (flg & 4) p += 2 + (data[p] | (data[p + 1] << 8));
        if (flg & 8) while (data[p++] !== 0);
        if (flg & 16) while (data[p++] !== 0);
        if (flg & 2) p += 2;
        return inflateRaw(data, p);
    }
    if (data.length >= 2 && (data[0] & 0x0f) === 8 && ((data[0] << 8) | data[1]) % 31 === 0) {
        return inflateRaw(data, 2);
    }
    return inflateRaw(data, 0);
}

/* ------------------------------------------------------------------ */
/* gRPC 帧 + 极简 Protobuf（未改动的字段按原始字节回写）                     */
/* ------------------------------------------------------------------ */

function grpcUnframe(body) {
    if (!body || body.length < 5) throw new Error('gRPC 帧过短');
    const flag = body[0];
    const len = body[1] * 16777216 + (body[2] << 16) + (body[3] << 8) + body[4];
    if (5 + len > body.length) throw new Error('gRPC 帧长度不符');
    const payload = body.subarray(5, 5 + len);
    return flag ? decompress(payload) : payload;
}

function grpcFrame(msg) {
    const out = new Uint8Array(5 + msg.length);
    const l = msg.length;
    out[0] = 0;
    out[1] = (l >>> 24) & 255;
    out[2] = (l >>> 16) & 255;
    out[3] = (l >>> 8) & 255;
    out[4] = l & 255;
    out.set(msg, 5);
    return out;
}

function readVarint(buf, pos) {
    let result = 0;
    let mul = 1;
    let b;
    let n = 0;
    do {
        if (pos >= buf.length || n++ > 9) throw new Error('varint 越界');
        b = buf[pos++];
        result += (b & 0x7f) * mul;
        mul *= 128;
    } while (b & 0x80);
    return [result, pos];
}

function varintBytes(n) {
    const out = [];
    n = Math.max(0, Math.floor(n));
    while (n >= 128) {
        out.push((n % 128) | 128);
        n = Math.floor(n / 128);
    }
    out.push(n);
    return out;
}

function concatBytes(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
        out.set(p, off);
        off += p.length;
    }
    return out;
}

function pbDecode(buf) {
    const fields = [];
    let pos = 0;
    while (pos < buf.length) {
        const start = pos;
        let tag;
        [tag, pos] = readVarint(buf, pos);
        const no = Math.floor(tag / 8);
        const wt = tag % 8;
        let value;
        if (wt === 0) [value, pos] = readVarint(buf, pos);
        else if (wt === 1) {
            value = buf.subarray(pos, pos + 8);
            pos += 8;
        } else if (wt === 2) {
            let len;
            [len, pos] = readVarint(buf, pos);
            value = buf.subarray(pos, pos + len);
            pos += len;
        } else if (wt === 5) {
            value = buf.subarray(pos, pos + 4);
            pos += 4;
        } else throw new Error('不支持的 wire type ' + wt);
        if (pos > buf.length || no < 1) throw new Error('protobuf 数据截断');
        fields.push({ no, wt, value, raw: buf.subarray(start, pos) });
    }
    return fields;
}

function pbEncode(fields) {
    return concatBytes(fields.map(f => f.raw));
}

function pbVarintField(no, n) {
    return { no, wt: 0, value: n, raw: new Uint8Array(varintBytes(no * 8).concat(varintBytes(n))) };
}

function pbBytesField(no, bytes) {
    return {
        no,
        wt: 2,
        value: bytes,
        raw: concatBytes([new Uint8Array(varintBytes(no * 8 + 2).concat(varintBytes(bytes.length))), bytes]),
    };
}

function pbGetVarint(fields, no) {
    for (let i = fields.length - 1; i >= 0; i--) if (fields[i].no === no && fields[i].wt === 0) return fields[i].value;
    return 0;
}

function pbGetBytes(fields, no) {
    for (let i = fields.length - 1; i >= 0; i--) if (fields[i].no === no && fields[i].wt === 2) return fields[i].value;
    return null;
}

/** 用新的字段替换某个编号的全部字段，保持其在消息中的首次出现位置 */
function pbReplace(fields, no, newFields) {
    const idx = fields.findIndex(f => f.no === no);
    const rest = fields.filter(f => f.no !== no);
    if (idx < 0) return rest.concat(newFields);
    const before = fields.slice(0, idx).filter(f => f.no !== no);
    return before.concat(newFields, rest.slice(before.length));
}

/* ------------------------------------------------------------------ */
/* 片段获取、过滤与缓存                                                   */
/* ------------------------------------------------------------------ */

function pruneMap(map, max) {
    const keys = Object.keys(map);
    if (keys.length <= max) return map;
    keys.sort((a, b) => (map[b].t || 0) - (map[a].t || 0));
    const out = {};
    for (const k of keys.slice(0, max)) out[k] = map[k];
    return out;
}

async function fetchRemoteSegments(cfg, bvid) {
    const prefix = sha256Hex(bvid).slice(0, HASH_PREFIX_LENGTH);
    const url =
        cfg.server +
        '/api/skipSegments/' +
        prefix +
        '?categories=' +
        encodeURIComponent(JSON.stringify(cfg.categories));
    debug('查询', url);
    const resp = await httpGet(
        url,
        { origin: 'loon-plugin://bili-airborne', 'x-ext-version': VERSION, accept: 'application/json' },
        HTTP_TIMEOUT_MS
    );
    if (resp.status === 404) return [];
    if (resp.status !== 200) throw new Error('服务器返回 HTTP ' + resp.status);
    const list = JSON.parse(typeof resp.body === 'string' ? resp.body : String(resp.body));
    if (!Array.isArray(list)) return [];
    const video = list.find(v => v && v.videoID === bvid);
    if (!video || !Array.isArray(video.segments)) return [];
    return video.segments
        .filter(s => s && Array.isArray(s.segment))
        .map(s => ({
            segment: [Number(s.segment[0]), Number(s.segment[1])],
            cid: s.cid ? String(s.cid) : '',
            category: String(s.category || ''),
            actionType: String(s.actionType || 'skip'),
            videoDuration: Number(s.videoDuration) || 0,
        }));
}

async function getSegments(cfg, bvid, cid) {
    const cacheKey = bvid + '|' + cfg.categories.join(',');
    const now = Date.now();
    let cache = readJSON(STORE_CACHE, {});
    let items = null;
    let fromCache = false;
    const entry = cache[cacheKey];
    if (entry && cfg.cacheTTL > 0 && now - entry.t < cfg.cacheTTL * 60 * 1000) {
        items = entry.items;
        fromCache = true;
    } else {
        items = await fetchRemoteSegments(cfg, bvid);
        if (cfg.cacheTTL > 0) {
            cache[cacheKey] = { t: now, items };
            writeJSON(STORE_CACHE, pruneMap(cache, CACHE_MAX_ENTRIES));
        }
    }

    const cidStr = cid ? String(cid) : '';
    const wanted = new Set(cfg.categories);
    let duration = 0;
    const picked = [];
    for (const s of items) {
        if (s.actionType !== 'skip') continue;
        if (!wanted.has(s.category)) continue;
        if (cidStr && s.cid && s.cid !== cidStr) continue;
        const [a, b] = s.segment;
        if (!(isFinite(a) && isFinite(b)) || b <= a) continue;
        if (b - a < cfg.minDuration) continue;
        if (!duration && s.videoDuration) duration = Math.floor(s.videoDuration);
        picked.push({ start: a, end: b, categories: [s.category] });
    }
    picked.sort((x, y) => x.start - y.start);

    const merged = [];
    for (const s of picked) {
        const last = merged[merged.length - 1];
        if (last && s.start <= last.end) {
            last.end = Math.max(last.end, s.end);
            for (const c of s.categories) if (!last.categories.includes(c)) last.categories.push(c);
        } else merged.push({ start: s.start, end: s.end, categories: s.categories.slice() });
    }
    return { segments: merged, duration, fromCache };
}

function labelOf(seg) {
    return seg.categories.map(c => CATEGORY_NAMES[c] || c).join('/');
}

function fmtTime(sec) {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = (h ? String(m).padStart(2, '0') : String(m).padStart(2, '0'));
    return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
}

/* ------------------------------------------------------------------ */
/* 进度条看点（VideoPoint）                                              */
/*   VideoPoint { type=1, from=2, to=3, content=4, cover=5, ... }  单位：秒 */
/* ------------------------------------------------------------------ */

function decodePoint(bytes) {
    const fields = pbDecode(bytes);
    return {
        type: pbGetVarint(fields, 1),
        from: pbGetVarint(fields, 2),
        to: pbGetVarint(fields, 3),
        extra: fields.filter(f => f.no !== 2 && f.no !== 3),
    };
}

function encodePoint(p) {
    if (p.extra) {
        const others = p.extra;
        const fields = [];
        const typeIdx = others.findIndex(f => f.no === 1);
        if (typeIdx >= 0) fields.push(others[typeIdx]);
        fields.push(pbVarintField(2, p.from), pbVarintField(3, p.to));
        for (const f of others) if (f.no !== 1) fields.push(f);
        return pbEncode(fields);
    }
    const fields = [pbVarintField(1, p.type), pbVarintField(2, p.from), pbVarintField(3, p.to)];
    if (p.content) fields.push(pbBytesField(4, utf8Encode(p.content)));
    return pbEncode(fields);
}

function buildPoints(existingBytes, segments, duration) {
    const ads = segments.map(s => ({
        type: 2,
        from: Math.floor(s.start),
        to: Math.ceil(s.end),
        content: labelOf(s),
    }));

    let existing = existingBytes.map(decodePoint);
    const continuous =
        existing.length > 0 &&
        existing[0].from === 0 &&
        existing.every((p, i) => p.to > p.from && (i === 0 || existing[i - 1].to === p.from));
    if (!continuous) existing = [];

    const result = [];
    if (existing.length) {
        for (const p of existing) {
            let pieces = [[p.from, p.to]];
            for (const a of ads) {
                const next = [];
                for (const [x, y] of pieces) {
                    if (a.to <= x || a.from >= y) next.push([x, y]);
                    else {
                        if (a.from > x) next.push([x, a.from]);
                        if (a.to < y) next.push([a.to, y]);
                    }
                }
                pieces = next;
            }
            for (const [x, y] of pieces) if (y > x) result.push({ from: x, to: y, extra: p.extra });
        }
        for (const a of ads) result.push(a);
    } else {
        let cur = 0;
        for (const a of ads) {
            if (a.from > cur) result.push({ type: 2, from: cur, to: a.from, content: '正片' });
            result.push(a);
            cur = Math.max(cur, a.to);
        }
        if (duration > cur) result.push({ type: 2, from: cur, to: duration, content: '正片' });
    }
    result.sort((x, y) => x.from - y.from);
    return result.map(encodePoint);
}

/** 新版 viewunite：ViewProgressReply.video_guide(1) → VideoGuide.video_point(2) → VideoViewPoint{points(1), point_permanent(3)} */
function injectViewUnite(replyFields, segments, duration) {
    const guide = pbDecode(pbGetBytes(replyFields, 1) || new Uint8Array(0));
    const vp = pbDecode(pbGetBytes(guide, 2) || new Uint8Array(0));
    const oldPoints = vp.filter(f => f.no === 1 && f.wt === 2).map(f => f.value);
    const points = buildPoints(oldPoints, segments, duration);
    let newVp = pbReplace(vp, 1, points.map(b => pbBytesField(1, b)));
    newVp = pbReplace(newVp, 3, [pbVarintField(3, 1)]);
    const newGuide = pbReplace(guide, 2, [pbBytesField(2, pbEncode(newVp))]);
    return pbReplace(replyFields, 1, [pbBytesField(1, pbEncode(newGuide))]);
}

/** 旧版 view（iPad 等）：ViewProgressReply{points(4), point_permanent(6)} */
function injectLegacy(replyFields, segments, duration) {
    const oldPoints = replyFields.filter(f => f.no === 4 && f.wt === 2).map(f => f.value);
    const points = buildPoints(oldPoints, segments, duration);
    let fields = pbReplace(replyFields, 4, points.map(b => pbBytesField(4, b)));
    fields = pbReplace(fields, 6, [pbVarintField(6, 1)]);
    return fields;
}

/* ------------------------------------------------------------------ */
/* 实验：自动跳过（PlayViewUnite）                                        */
/*   借用番剧的「跳过片头片尾」：把片段写成 PGCAnyModel.business.clip_info，   */
/*   并打开 SKIPOPED 能力，由播放器自己 seek。字段组合参考                    */
/*   qingmeng1/bilijump-ai 的 Surge 模块。                                  */
/*   PlayViewUniteReply{vod_info(1), play_arc_conf(2), supplement(5: Any),  */
/*                      play_arc(6)}                                       */
/* ------------------------------------------------------------------ */

const PGC_ANY_TYPE_URL = 'type.googleapis.com/bilibili.app.playerunite.pgcanymodel.PGCAnyModel';
const CONF_FREYA_ENTER = 31;
const CONF_FREYA_FULL_ENTER = 32;
const CONF_SKIP_OP_ED = 33;
const BIZ_TYPE_PGC = 2;
const CLIP_TYPE_OP = 1;
// 占位番剧信息：播放器在 PGC 模式下需要 episode_info，取值沿用 bilijump-ai
const PLACEHOLDER_EP = {
    epId: 1231523,
    cid: 27730904912,
    aid: 113740078909891,
    epStatus: 2,
    seasonId: 73081,
    seasonType: 1,
    seasonStatus: 13,
    mode: 2,
};
const EMPTY = new Uint8Array(0);

/** ClipInfo{start(2), end(3), clip_type(4), toast_text(5)}，单位：秒 */
function encodeClip(seg) {
    return pbEncode([
        pbVarintField(2, Math.floor(seg.start)),
        pbVarintField(3, Math.ceil(seg.end)),
        pbVarintField(4, CLIP_TYPE_OP),
        pbBytesField(5, utf8Encode('已跳过' + labelOf(seg))),
    ]);
}

/** PGCAnyModel{business(3), play_ext_conf(6)} */
function buildPgcAnyModel(segments) {
    const P = PLACEHOLDER_EP;
    const season = pbEncode([
        pbVarintField(1, P.seasonId),
        pbVarintField(2, P.seasonType),
        pbVarintField(3, P.seasonStatus),
        pbVarintField(7, P.mode),
    ]);
    const episode = pbEncode([
        pbVarintField(1, P.epId),
        pbVarintField(2, P.cid),
        pbVarintField(3, P.aid),
        pbVarintField(4, P.epStatus),
        pbBytesField(5, season),
    ]);
    const watchProgress = pbEncode([
        pbVarintField(1, P.epId),
        pbBytesField(2, utf8Encode('OP')),
        pbVarintField(3, 1),
        pbVarintField(4, P.cid),
        pbVarintField(7, P.aid),
    ]);
    // PlayViewBusinessInfo{clip_info(6), vip_status(16), episode_info(18), user_status(20)}
    const business = pbEncode(
        segments
            .map(s => pbBytesField(6, encodeClip(s)))
            .concat([
                pbVarintField(16, 1),
                pbBytesField(18, episode),
                pbBytesField(20, pbEncode([pbBytesField(3, watchProgress)])),
            ])
    );
    return pbEncode([pbBytesField(3, business), pbBytesField(6, pbEncode([pbVarintField(1, 1)]))]);
}

/** PlayArcConf{arc_confs(1): map<int32, ArcConf>}，替换指定 key 的条目 */
function setArcConfs(confBytes, overrides) {
    const fields = pbDecode(confBytes || EMPTY).filter(f => {
        if (f.no !== 1 || f.wt !== 2) return true;
        return !Object.prototype.hasOwnProperty.call(overrides, pbGetVarint(pbDecode(f.value), 1));
    });
    for (const k of Object.keys(overrides)) {
        fields.push(pbBytesField(1, pbEncode([pbVarintField(1, Number(k)), pbBytesField(2, overrides[k])])));
    }
    return pbEncode(fields);
}

/** VodInfo.stream_list(5) → Stream.stream_info(1) → 去掉 need_vip(6) */
function stripNeedVip(vodBytes) {
    const vod = pbDecode(vodBytes);
    return pbEncode(
        vod.map(f => {
            if (f.no !== 5 || f.wt !== 2) return f;
            const stream = pbDecode(f.value);
            const info = pbGetBytes(stream, 1);
            if (!info) return f;
            const newInfo = pbDecode(info).filter(x => x.no !== 6);
            return pbBytesField(5, pbEncode(pbReplace(stream, 1, [pbBytesField(1, pbEncode(newInfo))])));
        })
    );
}

function injectAutoSkip(replyFields, segments) {
    let out = replyFields;
    const vod = pbGetBytes(out, 1);
    if (vod) out = pbReplace(out, 1, [pbBytesField(1, stripNeedVip(vod))]);

    const support = pbEncode([pbVarintField(1, 1)]);
    const disabled = pbEncode([pbVarintField(2, 1)]);
    const conf = setArcConfs(pbGetBytes(out, 2), {
        [CONF_SKIP_OP_ED]: support,
        [CONF_FREYA_ENTER]: disabled,
        [CONF_FREYA_FULL_ENTER]: disabled,
    });
    out = pbReplace(out, 2, [pbBytesField(2, conf)]);

    const any = pbEncode([pbBytesField(1, utf8Encode(PGC_ANY_TYPE_URL)), pbBytesField(2, buildPgcAnyModel(segments))]);
    out = pbReplace(out, 5, [pbBytesField(5, any)]);

    const arc = pbGetBytes(out, 6);
    if (arc) out = pbReplace(out, 6, [pbBytesField(6, pbEncode(pbReplace(pbDecode(arc), 1, [pbVarintField(1, BIZ_TYPE_PGC)])))]);
    return out;
}

/* ------------------------------------------------------------------ */
/* 主流程                                                               */
/* ------------------------------------------------------------------ */

function parseReqIds(bytes) {
    const fields = pbDecode(grpcUnframe(bytes));
    return { aid: pbGetVarint(fields, 1), cid: pbGetVarint(fields, 2) };
}

/** PlayViewUniteReq{vod(1): VideoVod{aid(1), cid(2)}} */
function parsePlayReqIds(bytes) {
    const vod = pbDecode(pbGetBytes(pbDecode(grpcUnframe(bytes)), 1) || EMPTY);
    return { aid: pbGetVarint(vod, 1), cid: pbGetVarint(vod, 2) };
}

const PLAY_PENDING_MAX_AGE_MS = 60 * 1000;
const PLAY_PENDING_MAX_ENTRIES = 30;

function debugNotify(cfg, subtitle, body) {
    if (cfg.debug) notify('空降助手 · 自动跳过', subtitle, body || '');
}

/** 按 aid|cid 分别保存，避免预加载等其它视频的请求覆盖当前视频 */
function savePlayPending(entry) {
    const now = Date.now();
    const map = readJSON(STORE_PENDING_PLAY, {});
    const fresh = {};
    for (const k of Object.keys(map)) if (map[k] && now - map[k].t <= PLAY_PENDING_MAX_AGE_MS) fresh[k] = map[k];
    fresh[entry.aid + '|' + entry.cid] = entry;
    writeJSON(STORE_PENDING_PLAY, pruneMap(fresh, PLAY_PENDING_MAX_ENTRIES));
}

function loadPlayPending(ids) {
    const now = Date.now();
    const map = readJSON(STORE_PENDING_PLAY, {});
    let entry = null;
    if (ids && ids.aid) entry = map[ids.aid + '|' + ids.cid] || null;
    else {
        for (const k of Object.keys(map)) if (map[k] && (!entry || map[k].t > entry.t)) entry = map[k];
    }
    if (entry && now - entry.t > PLAY_PENDING_MAX_AGE_MS) return { entry: null, expired: true };
    return { entry, expired: false };
}

async function onPlayRequest(cfg) {
    if (!cfg.autoSkip) return done({});
    const body = toBytes($request.body);
    if (!body) {
        debugNotify(cfg, '拿不到播放请求体', '请检查 binary-body-mode 设置');
        return done({});
    }
    const { aid, cid } = parsePlayReqIds(body);
    if (!aid) {
        debugNotify(cfg, '播放请求里没有 aid');
        return done({});
    }
    const bvid = av2bv(aid);
    let result;
    try {
        result = await getSegments(cfg, bvid, cid);
    } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        log('自动跳过：查询失败', bvid, msg);
        debugNotify(cfg, bvid + ' 查询失败', msg);
        return done({});
    }
    savePlayPending({ aid, cid, bvid, t: Date.now(), segments: result.segments });
    debugNotify(cfg, '① 拦截到播放请求', `${bvid}（cid ${cid}）· ${result.segments.length} 段`);
    done({});
}

function onPlayResponse(cfg) {
    if (!cfg.autoSkip) return done({});
    let ids = null;
    const reqBody = typeof $request !== 'undefined' ? toBytes($request.body) : null;
    if (reqBody) {
        try {
            ids = parsePlayReqIds(reqBody);
        } catch (e) {
            ids = null;
        }
    }
    const { entry, expired } = loadPlayPending(ids);
    const who = ids && ids.aid ? av2bv(ids.aid) + '（cid ' + ids.cid + '）' : '（响应阶段读不到请求体）';
    if (!entry) {
        debugNotify(cfg, '② 收到播放响应，但没有对应片段', who + (expired ? ' · 记录已过期' : ' · 请求阶段没有记录'));
        return done({});
    }
    if (!entry.segments || !entry.segments.length) {
        debugNotify(cfg, '② 收到播放响应', entry.bvid + ' 没有片段，不注入');
        return done({});
    }
    const body = toBytes($response.body);
    if (!body) {
        debugNotify(cfg, '② 拿不到播放响应体', '请检查 binary-body-mode 设置');
        return done({});
    }
    const newFields = injectAutoSkip(pbDecode(grpcUnframe(body)), entry.segments);
    debugNotify(
        cfg,
        '② ' + entry.bvid + ' 已注入自动跳过',
        entry.segments.map(s => `${fmtTime(s.start)} → ${fmtTime(s.end)}`).join('\n')
    );
    done({ body: grpcFrame(pbEncode(newFields)) });
}

async function onRequest(cfg) {
    const body = toBytes($request.body);
    if (!body) {
        log('拿不到二进制请求体，请确认脚本配置了 binary-body-mode=true');
        if (cfg.debug) notify('空降助手 · 调试', '拿不到请求体', '请检查插件的 binary-body-mode 设置');
        return done({});
    }
    const { aid, cid } = parseReqIds(body);
    if (!aid) {
        debug('请求中没有 aid');
        return done({});
    }
    const bvid = av2bv(aid);
    debug('视频', { aid, cid, bvid });

    let result;
    try {
        result = await getSegments(cfg, bvid, cid);
    } catch (e) {
        log('查询失败', bvid, String(e && e.message ? e.message : e));
        if (cfg.debug) notify('空降助手 · 调试', bvid + ' 查询失败', String(e && e.message ? e.message : e));
        return done({});
    }

    writeJSON(STORE_PENDING, { aid, cid, bvid, t: Date.now(), segments: result.segments, duration: result.duration });
    debug('片段', result);

    if (!result.segments.length) {
        if (cfg.debug) notify('空降助手 · 调试', bvid + ' 没有可跳过的片段', '已触发，类别：' + cfg.categories.join(' / '));
        return done({});
    }

    if (cfg.notify) {
        const key = bvid + ':' + cid;
        const notified = readJSON(STORE_NOTIFIED, {});
        const now = Date.now();
        if (!notified[key] || now - notified[key].t > NOTIFY_COOLDOWN_MS) {
            const lines = result.segments.map(
                s => `${labelOf(s)}  ${fmtTime(s.start)} → ${fmtTime(s.end)}（${Math.round(s.end - s.start)} 秒）`
            );
            const total = result.segments.reduce((n, s) => n + (s.end - s.start), 0);
            notify('空降助手', `${bvid} · ${result.segments.length} 段 · 共 ${Math.round(total)} 秒`, lines.join('\n'));
            notified[key] = { t: now };
            writeJSON(STORE_NOTIFIED, pruneMap(notified, 100));
        }
    }
    done({});
}

function onResponse(cfg, url) {
    if (!cfg.marker) return done({});
    const pending = readJSON(STORE_PENDING, null);
    if (!pending || Date.now() - pending.t > PENDING_MAX_AGE_MS || !pending.segments || !pending.segments.length) {
        return done({});
    }
    const reqBody = typeof $request !== 'undefined' ? toBytes($request.body) : null;
    if (reqBody) {
        try {
            const ids = parseReqIds(reqBody);
            if (ids.aid && (ids.aid !== pending.aid || String(ids.cid) !== String(pending.cid))) {
                debug('响应与缓存的视频不一致，跳过标记');
                return done({});
            }
        } catch (e) {
            /* 响应阶段读不到请求体时按时间窗口匹配 */
        }
    }

    const body = toBytes($response.body);
    if (!body) {
        log('拿不到二进制响应体，请确认脚本配置了 binary-body-mode=true');
        return done({});
    }
    const fields = pbDecode(grpcUnframe(body));
    const legacy = /bilibili\.app\.view\.v1\./.test(url);
    const newFields = legacy
        ? injectLegacy(fields, pending.segments, pending.duration)
        : injectViewUnite(fields, pending.segments, pending.duration);
    debug('已写入进度条标记', pending.bvid, pending.segments.length + ' 段');
    done({ body: grpcFrame(pbEncode(newFields)) });
}

(async () => {
    let cfg = null;
    try {
        cfg = parseArgs(typeof $argument !== 'undefined' ? $argument : undefined);
        DEBUG = cfg.debug;
        const url = (typeof $request !== 'undefined' && $request.url) || '';
        const isPlay = /playerunite\.v1\.Player\/PlayViewUnite/.test(url);
        if (typeof $response !== 'undefined') isPlay ? onPlayResponse(cfg) : onResponse(cfg, url);
        else await (isPlay ? onPlayRequest(cfg) : onRequest(cfg));
    } catch (e) {
        log('脚本异常', String(e && e.stack ? e.stack : e));
        if (cfg && cfg.debug) {
            const url = (typeof $request !== 'undefined' && $request.url) || '';
            notify('空降助手 · 调试', '脚本异常：' + url.replace(/^.*\//, ''), String(e && e.message ? e.message : e));
        }
        done({});
    }
})();
