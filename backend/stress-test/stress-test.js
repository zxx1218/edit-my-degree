#!/usr/bin/env node
/**
 * 后端综合压力测试工具（零外部依赖，仅使用 Node 内置模块）
 *
 * 覆盖内容：
 *   smoke   接口正确性冒烟（签名校验、JWT、各接口期望状态码）
 *   load    恒定并发混合读流量（吞吐 / 延迟分位数 / 错误分布）
 *   stress  并发阶梯加压，寻找饱和点
 *   spike   瞬时爆发，测试限流与突发承受能力
 *   soak    低强度长时间运行，观察长稳表现
 *   auth    登录接口专项（登录路径含黑名单检查、频率记录、日志落盘）
 *   pdf     PDF 生成的 CPU 密集型专项（会写入报表文件，需谨慎）
 *
 * 用法（建议直连 Node 端口；nginx 会追加覆盖 X-Forwarded-For，伪造 IP 会失效）：
 *   node stress-test.js                                  # smoke + load + stress + spike + auth
 *   node stress-test.js --mode smoke                     # 只做冒烟校验
 *   node stress-test.js --mode load --concurrency 50 --duration 60
 *   node stress-test.js --mode stress --ramp-max 300 --step-duration 15
 *   node stress-test.js --mode spike --spike-count 1000 --spike-concurrency 200
 *   node stress-test.js --mode soak --soak-concurrency 5 --soak-duration 600
 *   node stress-test.js --mode auth --duration 30        # 全部为失败登录（不消耗账号次数）
 *   node stress-test.js --mode pdf --pdf-count 20 --pdf-concurrency 2
 *   node stress-test.js --mode all --write               # 附带心跳写接口
 *
 * 说明：
 * - 默认会从 ../../env 读取 API_SECRET_KEY / VALID_APP_KEYS 生成合法请求签名；
 *   若未提供管理员账号，会使用 JWT_SECRET 在本地签发测试令牌（仅用于压测）。
 * - 默认伪造 X-Forwarded-For（由 IP 池随机选取）以绕开每 IP 100 次/5 分钟的
 *   全局限流；--no-spoof 时用于专门验证限流行为。
 * - 默认不启用任何写接口；--write 启用心跳，--mode pdf 会触发服务端生成 PDF。
 * - 真实登录（--user/--pass）会扣减 remaining_logins，请使用专用测试账号。
 *
 * 常用参数见 --help。
 */

const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

// ─────────────────────────── .env 加载（零依赖） ───────────────────────────

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else {
      const hashIdx = val.search(/\s#/);
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trimEnd();
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadEnvFile(path.join(__dirname, '../../.env'));

// ─────────────────────────────── 命令行参数 ───────────────────────────────

const HELP = `
后端综合压力测试工具

用法: node stress-test.js [--mode <all|smoke|load|stress|spike|soak|auth|pdf>] [选项]

核心选项:
  --mode <m>              运行模式，默认 all（smoke+load+stress+spike+auth）
  --base-url <url>        目标地址，默认 http://127.0.0.1:$PORT（.env 中的 PORT）

流量控制:
  --concurrency <n>       load/auth 并发数（默认 load=20, auth=10）
  --duration <s>          load/auth 持续秒数（默认 load=30, auth=15）
  --rate <n>              全局 RPS 上限（默认不限速）
  --timeout <ms>          单请求超时毫秒（默认 10000）

stress 模式:
  --ramp-start <n>        起始并发（默认 10）
  --ramp-max <n>          最大并发（默认 100）
  --ramp-step <n>         每档递增（默认 20）
  --step-duration <s>     每档持续秒数（默认 10）

spike 模式:
  --spike-count <n>       爆发请求总数（默认 500）
  --spike-concurrency <n> 爆发并发（默认 100）

soak 模式:
  --soak-concurrency <n>  并发（默认 5）
  --soak-duration <s>     持续秒数（默认 300）

auth 模式:
  --auth-concurrency <n>  并发（默认 10）
  --auth-duration <s>     持续秒数（默认 15）

身份认证:
  --user <name>           真实用户登录（会消耗登录次数）
  --pass <pwd>
  --admin-user <name>     真实管理员登录（get-all-users 需要）
  --admin-pass <pwd>
  --token <jwt>           直接指定用户 JWT
  --admin-token <jwt>     直接指定管理员 JWT
  --no-mint               禁止用 JWT_SECRET 本地签发测试令牌

写接口（默认全部关闭）:
  --write                 启用心跳写入（/api/heartbeat）
  --heartbeat-users <n>   心跳用户名池大小（默认 100）
  --pdf-count <n>         pdf 模式请求总数（默认 10）
  --pdf-concurrency <n>   pdf 模式并发（默认 2）

请求伪造与签名:
  --no-spoof              不伪造 X-Forwarded-For（会触发全局限流，用于验证限流）
  --ip-pool <n>           伪造 IP 池大小（默认 2000，上限 60000）
  --ip-prefix <a.b>       伪造 IP 前缀（默认 198.18）
  --secret <key>          覆盖 API_SECRET_KEY（默认取 .env）

输出:
  --out <dir>             JSON 报告输出目录（默认 ./reports）
  --help                  显示本帮助
`;

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    let key = a.slice(2);
    let val = true;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      val = key.slice(eq + 1);
      key = key.slice(0, eq);
    } else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
      val = argv[++i];
    }
    opts[key] = val;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(HELP);
  process.exit(0);
}

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

const cfg = {
  baseUrl: String(opts['base-url'] || `http://127.0.0.1:${process.env.PORT || 3001}`),
  mode: String(opts.mode || 'all'),
  concurrency: num(opts.concurrency, 20),
  duration: num(opts.duration, 30),
  rate: num(opts.rate, 0),
  timeoutMs: num(opts.timeout, 10000),
  rampStart: num(opts['ramp-start'], 10),
  rampMax: num(opts['ramp-max'], 100),
  rampStep: num(opts['ramp-step'], 20),
  stepDuration: num(opts['step-duration'], 10),
  spikeCount: num(opts['spike-count'], 500),
  spikeConcurrency: num(opts['spike-concurrency'], 100),
  soakConcurrency: num(opts['soak-concurrency'], 5),
  soakDuration: num(opts['soak-duration'], 300),
  authConcurrency: num(opts['auth-concurrency'], 10),
  authDuration: num(opts['auth-duration'], 15),
  user: opts.user || '',
  pass: opts.pass || '',
  adminUser: opts['admin-user'] || '',
  adminPass: opts['admin-pass'] || '',
  token: opts.token || '',
  adminToken: opts['admin-token'] || '',
  noMint: !!opts['no-mint'],
  enableWrite: !!opts.write,
  heartbeatUsers: Math.max(1, num(opts['heartbeat-users'], 100)),
  pdfCount: Math.max(1, num(opts['pdf-count'], 10)),
  pdfConcurrency: Math.max(1, num(opts['pdf-concurrency'], 2)),
  spoofIp: !opts['no-spoof'],
  ipPoolSize: Math.min(60000, Math.max(1, num(opts['ip-pool'], 2000))),
  ipPrefix: String(opts['ip-prefix'] || '198.18'),
  outDir: String(opts.out || path.join(__dirname, 'reports')),
  apiSecret: String(opts.secret || process.env.API_SECRET_KEY || 'default_secret_key'),
  appKey: String((process.env.VALID_APP_KEYS || 'default_app_key').split(',')[0].trim()),
  jwtSecret: process.env.JWT_SECRET || '',
};

const VALID_MODES = ['all', 'smoke', 'load', 'stress', 'spike', 'soak', 'auth', 'pdf'];
if (!VALID_MODES.includes(cfg.mode)) {
  console.error(`未知模式: ${cfg.mode}\n${HELP}`);
  process.exit(2);
}

// ───────────────────────────────── 工具函数 ─────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function displayWidth(str) {
  let w = 0;
  for (const ch of str) {
    const c = ch.codePointAt(0);
    const wide =
      (c >= 0x1100 && c <= 0x115f) ||
      (c >= 0x2e80 && c <= 0xa4cf) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe4f) ||
      (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6);
    w += wide ? 2 : 1;
  }
  return w;
}

function pad(str, width, align = 'left') {
  const s = String(str);
  const fill = Math.max(0, width - displayWidth(s));
  return align === 'right' ? ' '.repeat(fill) + s : s + ' '.repeat(fill);
}

function sparkline(values) {
  const chars = '▁▂▃▄▅▆▇█';
  if (!values.length) return '';
  const max = Math.max(...values, 1);
  return values
    .map((v) => chars[Math.min(chars.length - 1, Math.floor((v / max) * (chars.length - 1)))])
    .join('');
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeJwtPayload(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function mintJwt(payload, secret) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + 86400 }));
  const data = `${header}.${body}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

// 与 backend/src/routes/index.js 完全一致的 32 位滚动哈希
function rollingHash(str, secretKey) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash = hash & hash;
  }
  for (let i = 0; i < secretKey.length; i++) {
    hash = (hash << 5) - hash + secretKey.charCodeAt(i);
    hash = hash & hash;
  }
  return Math.abs(hash).toString(16);
}

function signRequest(method, urlPath, body, timestamp, secret) {
  const params = {};
  if (body && typeof body === 'object') {
    for (const key in body) {
      if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) {
        params[key] = body[key];
      }
    }
  }
  const sortedParams = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return rollingHash(`${method.toUpperCase()}${urlPath}${sortedParams}${timestamp}`, secret);
}

function computeBlockchainNode(timestamp, secret) {
  return rollingHash(`blockchain_verify_${timestamp}`, secret);
}

// ─────────────────────────────── 伪造 IP 管理 ───────────────────────────────

function buildIpPool(size, prefix) {
  const parts = prefix.split('.').map((p) => parseInt(p, 10));
  if (parts.length !== 2 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    throw new Error(`--ip-prefix 需形如 198.18，收到: ${prefix}`);
  }
  const pool = new Set();
  let guard = 0;
  while (pool.size < size && guard < size * 20) {
    guard++;
    pool.add(`${parts[0]}.${parts[1]}.${crypto.randomInt(0, 256)}.${crypto.randomInt(1, 255)}`);
  }
  return [...pool];
}

const ipPool = cfg.spoofIp && cfg.mode !== 'auth' ? buildIpPool(cfg.ipPoolSize, cfg.ipPrefix) : [];

function pickPoolIp() {
  return ipPool[crypto.randomInt(0, ipPool.length)];
}

function genUniqueIp() {
  return `10.${crypto.randomInt(0, 256)}.${crypto.randomInt(0, 256)}.${crypto.randomInt(1, 255)}`;
}

// ─────────────────────────────── HTTP 发送器 ───────────────────────────────

const agents = new Map();
function getAgent(protocol) {
  if (!agents.has(protocol)) {
    const AgentCtor = protocol === 'https:' ? https.Agent : http.Agent;
    agents.set(protocol, new AgentCtor({ keepAlive: true, maxSockets: 2048, scheduling: 'lifo' }));
  }
  return agents.get(protocol);
}

function sendRequest({ method, path: urlPath, headers = {}, body, timeoutMs }) {
  return new Promise((resolve) => {
    let payload = null;
    const h = Object.assign({ 'User-Agent': 'backend-stress-test/1.1' }, headers);
    if (body !== undefined && body !== null) {
      payload = Buffer.from(JSON.stringify(body));
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = payload.length;
    }
    let url;
    try {
      url = new URL(urlPath, cfg.baseUrl);
    } catch (e) {
      resolve({ status: 0, error: 'BAD_URL', snippet: String(e.message), bodySize: 0 });
      return;
    }
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = transport.request(
      url,
      { method, headers: h, agent: getAgent(url.protocol) },
      (res) => {
        let size = 0;
        let snippet = '';
        res.on('data', (chunk) => {
          size += chunk.length;
          if (snippet.length < 8192) {
            snippet += chunk.toString('utf8', 0, Math.min(chunk.length, 8192 - snippet.length));
          }
        });
        res.on('end', () => finish({ status: res.statusCode, bodySize: size, snippet, error: null }));
        res.on('aborted', () => finish({ status: 0, bodySize: size, snippet, error: 'EABORTED' }));
        res.on('error', (err) => finish({ status: 0, bodySize: size, snippet, error: err.code || err.message }));
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error(`timeout ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (err) => finish({ status: 0, bodySize: 0, snippet: '', error: err.code || err.message }));
    if (payload) req.write(payload);
    req.end();
  });
}

// ─────────────────────────────── 统计与汇总 ───────────────────────────────

class PhaseStats {
  constructor(name) {
    this.name = name;
    this.startTime = Date.now();
    this.endTime = null;
    this.total = 0;
    this.okCount = 0;
    this.failCount = 0;
    this.timeoutCount = 0;
    this.sumLatency = 0;
    this.totalBytes = 0;
    this.latencies = [];
    this.byEp = new Map();
    this.statuses = new Map();
    this.errorKinds = new Map();
    this.buckets = [];
  }

  epState(name) {
    if (!this.byEp.has(name)) {
      this.byEp.set(name, {
        count: 0,
        ok: 0,
        fail: 0,
        sumLatency: 0,
        latencies: [],
        statuses: new Map(),
        samples: [],
      });
    }
    return this.byEp.get(name);
  }

  record(ep, res, latencyMs) {
    const st = this.epState(ep.name);
    const ok = res.status > 0 && ep.okStatuses.includes(res.status);
    this.total++;
    st.count++;
    this.sumLatency += latencyMs;
    st.sumLatency += latencyMs;
    this.totalBytes += res.bodySize || 0;
    if (this.latencies.length < 500000) this.latencies.push(latencyMs);
    if (st.latencies.length < 100000) st.latencies.push(latencyMs);

    if (ok) {
      this.okCount++;
      st.ok++;
    } else {
      this.failCount++;
      st.fail++;
      if (res.error === 'ETIMEDOUT') this.timeoutCount++;
      if (st.samples.length < 2) {
        st.samples.push({
          status: res.status || res.error || 'UNKNOWN',
          snippet: String(res.snippet || '').replace(/\s+/g, ' ').slice(0, 180),
        });
      }
    }

    if (res.status > 0) {
      const k = String(res.status);
      this.statuses.set(k, (this.statuses.get(k) || 0) + 1);
      st.statuses.set(k, (st.statuses.get(k) || 0) + 1);
    } else if (res.error) {
      this.errorKinds.set(res.error, (this.errorKinds.get(res.error) || 0) + 1);
    }

    const idx = Math.floor((Date.now() - this.startTime) / 1000);
    while (this.buckets.length <= idx) this.buckets.push(0);
    this.buckets[idx]++;
  }

  summary() {
    const durationSec = Math.max(((this.endTime || Date.now()) - this.startTime) / 1000, 0.001);
    const sorted = this.latencies.slice().sort((a, b) => a - b);
    const pct = (p) => {
      if (!sorted.length) return 0;
      const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
      return round1(sorted[i]);
    };
    const countObj = (map) => {
      const o = {};
      for (const [k, v] of map.entries()) o[k] = v;
      return o;
    };
    const endpoints = [...this.byEp.entries()]
      .map(([name, s]) => {
        const arr = s.latencies.slice().sort((a, b) => a - b);
        const epct = (p) => {
          if (!arr.length) return 0;
          const i = Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1));
          return round1(arr[i]);
        };
        return {
          name,
          count: s.count,
          ok: s.ok,
          fail: s.fail,
          rps: round1(s.count / durationSec),
          successRate: round1((s.ok / Math.max(s.count, 1)) * 100),
          avgMs: round1(s.sumLatency / Math.max(s.count, 1)),
          p50: epct(50),
          p95: epct(95),
          p99: epct(99),
          statuses: countObj(s.statuses),
          samples: s.samples,
        };
      })
      .sort((a, b) => b.count - a.count);
    return {
      name: this.name,
      durationSec: round1(durationSec),
      total: this.total,
      ok: this.okCount,
      fail: this.failCount,
      timeouts: this.timeoutCount,
      successRate: round1((this.okCount / Math.max(this.total, 1)) * 100),
      rps: round1(this.total / durationSec),
      avgMs: round1(this.sumLatency / Math.max(this.total, 1)),
      p50: pct(50),
      p90: pct(90),
      p95: pct(95),
      p99: pct(99),
      max: sorted.length ? round1(sorted[sorted.length - 1]) : 0,
      totalMB: Number((this.totalBytes / 1048576).toFixed(2)),
      statuses: countObj(this.statuses),
      errorKinds: countObj(this.errorKinds),
      endpoints,
      timeline: this.buckets.slice(),
    };
  }
}

function statusText(obj) {
  const entries = Object.entries(obj || {});
  if (!entries.length) return '-';
  return entries.map(([k, v]) => `${k}:${v}`).join(' ');
}

function formatPhaseSummary(sm) {
  const lines = [];
  lines.push('');
  lines.push(`━━━━━━━━━━ ${sm.name} 结果 ━━━━━━━━━━`);
  lines.push(
    `时长 ${sm.durationSec}s | 总请求 ${sm.total} | 吞吐 ${sm.rps} req/s | 成功 ${sm.ok} (${sm.successRate}%) | 失败 ${sm.fail}` +
      (sm.timeouts ? `（其中超时 ${sm.timeouts}）` : '') +
      (sm.totalMB ? ` | 下行流量 ${sm.totalMB} MB` : '')
  );
  lines.push(
    `延迟(ms): 平均 ${sm.avgMs} | p50 ${sm.p50} | p90 ${sm.p90} | p95 ${sm.p95} | p99 ${sm.p99} | max ${sm.max}`
  );
  lines.push(`HTTP 状态码: ${statusText(sm.statuses)}`);
  if (Object.keys(sm.errorKinds).length) lines.push(`网络/超时错误: ${statusText(sm.errorKinds)}`);
  if (sm.timeline && sm.timeline.length > 1) {
    const tl = sm.timeline.slice(0, 80).map((v) => Math.round(v));
    lines.push(`每秒请求量: ${tl.join(',')}`);
    lines.push(`趋势图: ${sparkline(sm.timeline.slice(0, 80))}`);
  }
  lines.push('');
  lines.push(
    pad('接口', 26) +
      pad('请求', 8, 'right') +
      pad('RPS', 8, 'right') +
      pad('成功率', 8, 'right') +
      pad('平均', 8, 'right') +
      pad('p95', 8, 'right') +
      pad('p99', 8, 'right') +
      '  状态码'
  );
  for (const e of sm.endpoints) {
    lines.push(
      pad(e.name, 26) +
        pad(e.count, 8, 'right') +
        pad(e.rps, 8, 'right') +
        pad(`${e.successRate}%`, 8, 'right') +
        pad(e.avgMs, 8, 'right') +
        pad(e.p95, 8, 'right') +
        pad(e.p99, 8, 'right') +
        '  ' +
        statusText(e.statuses)
    );
  }
  const sampleEndpoints = sm.endpoints.filter((e) => e.samples && e.samples.length);
  if (sampleEndpoints.length) {
    lines.push('');
    lines.push('失败样例:');
    for (const e of sampleEndpoints) {
      for (const s of e.samples) {
        lines.push(`  [${e.name}] ${s.status} ${s.snippet ? '=> ' + s.snippet : ''}`);
      }
    }
  }
  return lines.join('\n');
}

// ─────────────────────────────── 接口定义 ───────────────────────────────

const ctx = {
  userToken: '',
  userId: '',
  username: '',
  adminToken: '',
  adminId: '',
  adminUsername: '',
  realAdminToken: false,
  queryUsername: 'stress_nonexistent_user',
};

function buildReadEndpoints() {
  const eps = [];

  eps.push({
    name: 'online-count',
    method: 'POST',
    path: '/api/online-count',
    signed: true,
    weight: 24,
    body: () => ({}),
    okStatuses: [200],
  });

  eps.push({
    name: 'get-messages',
    method: 'POST',
    path: '/api/get-messages',
    signed: false,
    weight: 24,
    body: () => ({ page: crypto.randomInt(1, 8), pageSize: 10 }),
    okStatuses: [200],
  });

  eps.push({
    name: 'get-user-data',
    method: 'POST',
    path: '/api/get-user-data',
    signed: true,
    weight: 14,
    body: () => ({ userId: ctx.userId || '00000000-0000-4000-8000-000000000000' }),
    okStatuses: [200],
  });

  if (cfg.enableWrite) {
    eps.push({
      name: 'heartbeat',
      method: 'POST',
      path: '/api/heartbeat',
      signed: true,
      weight: 12,
      body: () => ({ username: `stress_hb_${crypto.randomInt(0, cfg.heartbeatUsers)}` }),
      okStatuses: [200],
    });
  }

  if (ctx.adminToken) {
    eps.push({
      name: 'get-today-login-count',
      method: 'POST',
      path: '/api/get-today-login-count',
      signed: true,
      auth: 'admin',
      weight: 10,
      body: () => ({}),
      okStatuses: [200],
    });

    eps.push({
      name: 'get-top-active-users',
      method: 'POST',
      path: '/api/get-top-active-users',
      signed: true,
      auth: 'admin',
      weight: 6,
      body: () => ({ limit: 20, days: 30 }),
      okStatuses: [200],
    });

    eps.push({
      name: 'query-user',
      method: 'POST',
      path: '/api/query-user',
      signed: true,
      auth: 'admin',
      weight: 5,
      body: () => ({ username: ctx.queryUsername }),
      okStatuses: [200, 404],
    });

    if (ctx.realAdminToken) {
      eps.push({
        name: 'get-all-users',
        method: 'POST',
        path: '/api/get-all-users',
        signed: true,
        auth: 'admin',
        weight: 5,
        body: () => ({}),
        okStatuses: [200],
      });
    }
  }

  return eps;
}

function buildSmokeOnlyEndpoints() {
  const eps = [];

  eps.push({
    name: 'qr-redirect',
    method: 'GET',
    path: `/qr/smoke_${crypto.randomInt(1e9)}`,
    signed: false,
    weight: 1,
    body: null,
    okStatuses: [200, 301, 302, 404],
  });

  eps.push({
    name: 'auth-invalid',
    method: 'POST',
    path: '/api/auth',
    signed: false,
    uniqueIp: true,
    weight: 1,
    body: () => ({
      username: `stress_probe_${crypto.randomInt(1e9)}`,
      password: `Wrong_${crypto.randomInt(1e9)}`,
    }),
    okStatuses: [401],
  });

  if (cfg.adminUser && cfg.adminPass) {
    eps.push({
      name: 'admin-auth',
      method: 'POST',
      path: '/api/admin-auth',
      signed: false,
      uniqueIp: true,
      weight: 1,
      body: () => ({ username: cfg.adminUser, password: cfg.adminPass }),
      okStatuses: [200],
    });
  }

  return eps;
}

function buildAuthEndpoints() {
  const eps = [];
  const hasRealUser = !!ctx.username;

  eps.push({
    name: 'auth-wrong-password',
    method: 'POST',
    path: '/api/auth',
    signed: false,
    uniqueIp: true,
    weight: hasRealUser ? 60 : 100,
    body: () => ({
      username: hasRealUser ? ctx.username : `stress_probe_${crypto.randomInt(1e9)}`,
      password: `Wrong_${crypto.randomInt(1e9)}`,
    }),
    okStatuses: [401, 403],
  });

  eps.push({
    name: 'auth-nonexistent-user',
    method: 'POST',
    path: '/api/auth',
    signed: false,
    uniqueIp: true,
    weight: hasRealUser ? 20 : 0,
    body: () => ({
      username: `stress_probe_${crypto.randomInt(1e9)}`,
      password: `Wrong_${crypto.randomInt(1e9)}`,
    }),
    okStatuses: [401],
  });

  if (cfg.adminUser && cfg.adminPass) {
    eps.push({
      name: 'admin-auth',
      method: 'POST',
      path: '/api/admin-auth',
      signed: false,
      uniqueIp: true,
      weight: hasRealUser ? 20 : 30,
      body: () => ({ username: cfg.adminUser, password: cfg.adminPass }),
      okStatuses: [200],
    });
  }

  return eps;
}

function buildPdfEndpoint() {
  return {
    name: 'generate-degree-pdf',
    method: 'POST',
    path: '/api/generate-degree-pdf',
    signed: true,
    auth: 'user',
    weight: 1,
    timeoutMs: Math.max(cfg.timeoutMs, 120000),
    body: (_ctx, ts) => ({
      name: 'Stress Tester',
      gender: 'Male',
      birthDate: '2000-01-01',
      degreeDate: '2024-06-30',
      university: 'Stress Test University',
      degreeType: 'Bachelor of Engineering',
      major: 'Software Engineering',
      certificateNumber: `ST${Date.now()}${crypto.randomInt(1000)}`,
      blockchain_node: computeBlockchainNode(ts, cfg.apiSecret),
    }),
    okStatuses: [200],
  };
}

function pickEndpoint(endpoints) {
  const total = endpoints.reduce((s, e) => s + (e.weight || 1), 0);
  let r = Math.random() * total;
  for (const ep of endpoints) {
    r -= ep.weight || 1;
    if (r <= 0) return ep;
  }
  return endpoints[endpoints.length - 1];
}

// ─────────────────────────────── 请求执行 ───────────────────────────────

const state = { stopping: false };

function buildAndSend(ep, tsOverride) {
  return (async () => {
    const ts = tsOverride || Date.now();
    const body = ep.body ? ep.body(ctx, ts) : undefined;
    const headers = {};
    if (ep.signed) {
      headers['X-Timestamp'] = String(ts);
      headers['X-App-Key'] = cfg.appKey;
      headers['X-Signature'] = signRequest(ep.method, ep.path, body || {}, ts, cfg.apiSecret);
    }
    if (ep.auth === 'admin' && ctx.adminToken) headers['Authorization'] = `Bearer ${ctx.adminToken}`;
    if (ep.auth === 'user' && ctx.userToken) headers['Authorization'] = `Bearer ${ctx.userToken}`;
    if (cfg.spoofIp) {
      headers['X-Forwarded-For'] = ep.uniqueIp ? genUniqueIp() : pickPoolIp();
    }
    const t0 = process.hrtime.bigint();
    const res = await sendRequest({
      method: ep.method,
      path: ep.path,
      headers,
      body,
      timeoutMs: ep.timeoutMs || cfg.timeoutMs,
    });
    const latencyMs = Number(process.hrtime.bigint() - t0) / 1e6;
    return { res, latencyMs };
  })();
}

async function fireEndpoint(ep, stats) {
  const { res, latencyMs } = await buildAndSend(ep);
  stats.record(ep, res, latencyMs);
  return res;
}

function createRateLimiter(ratePerSec) {
  let next = Date.now();
  const interval = 1000 / ratePerSec;
  return async () => {
    const now = Date.now();
    next = Math.max(next, now) + interval;
    const wait = next - now;
    if (wait > 0) await sleep(wait);
  };
}

function startProgress(stats) {
  if (!process.stdout.isTTY) return null;
  return setInterval(() => {
    const el = Math.max((Date.now() - stats.startTime) / 1000, 0.001);
    const avg = stats.total ? stats.sumLatency / stats.total : 0;
    process.stdout.write(
      `\r  进行中 [${el.toFixed(0)}s] 请求 ${stats.total} | RPS ${(stats.total / el).toFixed(1)} | 失败 ${stats.failCount} | 平均 ${avg.toFixed(1)}ms      `
    );
  }, 500);
}

function stopProgress(timer) {
  if (timer) {
    clearInterval(timer);
    process.stdout.write('\r' + ' '.repeat(90) + '\r');
  }
}

// ─────────────────────────────── 各阶段实现 ───────────────────────────────

async function runConstantPhase(name, endpoints, { concurrency, durationSec, ratePerSec }) {
  const stats = new PhaseStats(name);
  const deadline = Date.now() + durationSec * 1000;
  const limiter = ratePerSec > 0 ? createRateLimiter(ratePerSec) : null;
  const progress = startProgress(stats);

  try {
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (Date.now() < deadline && !state.stopping) {
          if (limiter) await limiter();
          const ep = pickEndpoint(endpoints);
          await fireEndpoint(ep, stats);
        }
      })
    );
  } finally {
    stopProgress(progress);
    stats.endTime = Date.now();
  }
  return stats.summary();
}

async function runSmokePhase(endpoints) {
  const smokeEps = [...endpoints, ...buildSmokeOnlyEndpoints()];
  const rows = [];
  let failures = 0;

  console.log('\n━━━━━━━━━━ smoke 接口冒烟 ━━━━━━━━━━');
  console.log(
    pad('接口', 26) + pad('状态', 10, 'right') + pad('期望', 18, 'right') + pad('延迟(ms)', 10, 'right') + '  结果'
  );

  for (const ep of smokeEps) {
    for (let i = 0; i < 2; i++) {
      const { res, latencyMs } = await buildAndSend(ep);
      const statusShown = res.status > 0 ? res.status : res.error;
      const ok = res.status > 0 && ep.okStatuses.includes(res.status);
      if (!ok) failures++;
      rows.push({
        endpoint: ep.name,
        status: statusShown,
        expected: ep.okStatuses.join('/'),
        ok,
        latencyMs: round1(latencyMs),
        snippet: ok ? '' : String(res.snippet || '').replace(/\s+/g, ' ').slice(0, 120),
      });
      console.log(
        pad(ep.name, 26) +
          pad(statusShown, 10, 'right') +
          pad(ep.okStatuses.join('/'), 18, 'right') +
          pad(round1(latencyMs), 10, 'right') +
          '  ' +
          (ok ? '✓' : `✗ ${String(res.snippet || '').replace(/\s+/g, ' ').slice(0, 100)}`)
      );
      await sleep(40);
    }
  }

  console.log(failures === 0 ? '\n✅ smoke 全部通过' : `\n❌ smoke 存在 ${failures} 个失败断言`);
  if (failures > 0 && cfg.spoofIp === false) {
    console.log('提示: --no-spoof 模式下可能因全局限流返回 429，属预期限流行为');
  }
  return { rows, failures };
}

async function runStressPhase(endpoints) {
  const steps = [];
  console.log('\n━━━━━━━━━━ stress 并发阶梯 ━━━━━━━━━━');
  console.log(
    pad('并发', 8, 'right') + pad('请求', 9, 'right') + pad('RPS', 9, 'right') + pad('成功率', 9, 'right') +
      pad('平均', 9, 'right') + pad('p95', 9, 'right') + pad('p99', 9, 'right') + '  状态码'
  );

  let lastHealthy = null;
  for (let c = cfg.rampStart; c <= cfg.rampMax && !state.stopping; c += cfg.rampStep) {
    const sm = await runConstantPhase(`stress-c${c}`, endpoints, {
      concurrency: c,
      durationSec: cfg.stepDuration,
      ratePerSec: 0,
    });
    steps.push({ concurrency: c, ...sm });
    const healthy = sm.successRate >= 98 && sm.p95 < cfg.timeoutMs * 0.5;
    if (healthy) lastHealthy = { concurrency: c, rps: sm.rps, p95: sm.p95 };
    console.log(
      pad(c, 8, 'right') + pad(sm.total, 9, 'right') + pad(sm.rps, 9, 'right') +
        pad(`${sm.successRate}%`, 9, 'right') + pad(sm.avgMs, 9, 'right') +
        pad(sm.p95, 9, 'right') + pad(sm.p99, 9, 'right') + '  ' + statusText(sm.statuses) +
        (healthy ? '' : '  ⚠️')
    );
  }

  console.log('');
  if (lastHealthy) {
    console.log(
      `📌 结论: 并发 ${lastHealthy.concurrency} 时仍保持健康（吞吐约 ${lastHealthy.rps} req/s，p95 ${lastHealthy.p95}ms）`
    );
  } else {
    console.log('📌 结论: 起始档位即出现劣化，建议降低 --ramp-start 再测');
  }
  return { steps };
}

async function runSpikePhase(endpoints) {
  const stats = new PhaseStats('spike');
  const startedAt = Date.now();
  let issued = 0;
  const progress = startProgress(stats);

  try {
    await Promise.all(
      Array.from({ length: Math.min(cfg.spikeConcurrency, cfg.spikeCount) }, async () => {
        while (issued < cfg.spikeCount && !state.stopping) {
          issued++;
          const ep = pickEndpoint(endpoints);
          await fireEndpoint(ep, stats);
        }
      })
    );
  } finally {
    stopProgress(progress);
    stats.endTime = Date.now();
  }

  const sm = stats.summary();
  const elapsed = Math.max((stats.endTime - startedAt) / 1000, 0.001);
  sm.spikeElapsedSec = round1(elapsed);
  sm.spikeAchievedRps = round1(cfg.spikeCount / elapsed);
  console.log(`\n📌 结论: ${cfg.spikeCount} 个请求在 ${round1(elapsed)}s 内完成，瞬时吞吐约 ${sm.spikeAchievedRps} req/s`);
  if (!cfg.spoofIp) {
    console.log('提示: --no-spoof 模式下出现 429 说明全局限流（100 次/5 分钟/IP）正常工作');
  }
  return sm;
}

async function runPdfPhase() {
  if (!ctx.userToken) {
    console.log('\n⚠️ 未获取到用户 JWT（--token / --user 或 JWT_SECRET 伪造），跳过 pdf 模式');
    return null;
  }
  const ep = buildPdfEndpoint();
  const stats = new PhaseStats('pdf');
  let issued = 0;
  const progress = startProgress(stats);

  console.log('\n━━━━━━━━━━ pdf 生成专项（服务端会写入 report_records 目录） ━━━━━━━━━━');
  try {
    await Promise.all(
      Array.from({ length: Math.min(cfg.pdfConcurrency, cfg.pdfCount) }, async () => {
        while (issued < cfg.pdfCount && !state.stopping) {
          issued++;
          await fireEndpoint(ep, stats);
        }
      })
    );
  } finally {
    stopProgress(progress);
    stats.endTime = Date.now();
  }
  return stats.summary();
}

// ─────────────────────────────── 认证准备 ───────────────────────────────

async function prepareIdentity() {
  const notes = [];

  if (cfg.token) {
    ctx.userToken = cfg.token;
    const p = decodeJwtPayload(cfg.token) || {};
    ctx.userId = p.id || '';
    ctx.username = p.username || '';
    notes.push('用户 JWT: --token 指定');
  } else if (cfg.user && cfg.pass) {
    const res = await sendRequest({
      method: 'POST',
      path: '/api/auth',
      headers: cfg.spoofIp ? { 'X-Forwarded-For': genUniqueIp() } : {},
      body: { username: cfg.user, password: cfg.pass },
      timeoutMs: cfg.timeoutMs,
    });
    const data = safeJson(res.snippet);
    if (res.status === 200 && data && data.token) {
      ctx.userToken = data.token;
      ctx.userId = (data.user && data.user.id) || '';
      ctx.username = cfg.user;
      notes.push(`用户 JWT: 登录 ${cfg.user} 获取（已消耗 1 次登录次数）`);
    } else {
      notes.push(
        `⚠️ 用户登录失败（HTTP ${res.status}${data && data.error ? '，' + data.error : ''}），如需 JWT 请检查账号`
      );
    }
  }

  if (cfg.adminToken) {
    ctx.adminToken = cfg.adminToken;
    ctx.realAdminToken = true;
    const p = decodeJwtPayload(cfg.adminToken) || {};
    ctx.adminId = p.id || '';
    ctx.adminUsername = p.username || '';
    notes.push('管理员 JWT: --admin-token 指定');
  } else if (cfg.adminUser && cfg.adminPass) {
    const res = await sendRequest({
      method: 'POST',
      path: '/api/admin-auth',
      headers: cfg.spoofIp ? { 'X-Forwarded-For': genUniqueIp() } : {},
      body: { username: cfg.adminUser, password: cfg.adminPass },
      timeoutMs: cfg.timeoutMs,
    });
    const data = safeJson(res.snippet);
    if (res.status === 200 && data && data.token) {
      ctx.adminToken = data.token;
      ctx.realAdminToken = true;
      ctx.adminId = (data.admin && data.admin.id) || '';
      ctx.adminUsername = cfg.adminUser;
      notes.push(`管理员 JWT: 登录 ${cfg.adminUser} 获取`);
    } else {
      notes.push(`⚠️ 管理员登录失败（HTTP ${res.status}），管理员接口将从混合流量中剔除`);
    }
  }

  if (!ctx.userToken && !cfg.noMint && cfg.jwtSecret) {
    ctx.userToken = mintJwt({ id: `stress-user-${crypto.randomInt(1e6)}`, username: 'stress_user' }, cfg.jwtSecret);
    ctx.username = '';
    notes.push('用户 JWT: 使用本地 JWT_SECRET 伪造（仅压测用途）');
  }

  if (!ctx.adminToken && !cfg.noMint && cfg.jwtSecret) {
    ctx.adminToken = mintJwt(
      { id: `stress-admin-${crypto.randomInt(1e6)}`, username: 'stress_admin', isAdmin: true },
      cfg.jwtSecret
    );
    notes.push('管理员 JWT: 使用本地 JWT_SECRET 伪造（get-all-users 等校验数据库的接口不会纳入）');
  }

  ctx.queryUsername = ctx.username || cfg.user || (ctx.realAdminToken ? ctx.adminUsername : '') || 'stress_nonexistent_user';
  return notes;
}

// ─────────────────────────────── 报告与主流程 ───────────────────────────────

function redactedConfig() {
  return {
    baseUrl: cfg.baseUrl,
    mode: cfg.mode,
    concurrency: cfg.concurrency,
    duration: cfg.duration,
    rate: cfg.rate,
    timeoutMs: cfg.timeoutMs,
    rampStart: cfg.rampStart,
    rampMax: cfg.rampMax,
    rampStep: cfg.rampStep,
    stepDuration: cfg.stepDuration,
    spikeCount: cfg.spikeCount,
    spikeConcurrency: cfg.spikeConcurrency,
    soakConcurrency: cfg.soakConcurrency,
    soakDuration: cfg.soakDuration,
    enableWrite: cfg.enableWrite,
    spoofIp: cfg.spoofIp,
    ipPoolSize: ipPool.length,
    ipPrefix: cfg.ipPrefix,
    pdfCount: cfg.pdfCount,
    pdfConcurrency: cfg.pdfConcurrency,
  };
}

function saveReport(report) {
  fs.mkdirSync(cfg.outDir, { recursive: true });
  const name = `stress-report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const file = path.join(cfg.outDir, name);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  return file;
}

async function main() {
  console.log('════════════════════════════════════════════════════════════');
  console.log(` 后端综合压力测试`);
  console.log(` 目标: ${cfg.baseUrl}`);
  console.log(
    ` 模式: ${cfg.mode} | 伪造IP: ${cfg.spoofIp ? `开启（池 ${cfg.ipPoolSize}）` : '关闭'} | 写接口: ${
      cfg.enableWrite ? '开启' : '关闭'
    } | 超时: ${cfg.timeoutMs}ms`
  );
  console.log('════════════════════════════════════════════════════════════');

  const notes = await prepareIdentity();
  notes.forEach((n) => console.log(' · ' + n));

  const endpoints = buildReadEndpoints();
  console.log(` · 混合读流量接口: ${endpoints.map((e) => e.name).join(', ')}`);
  if (!ctx.adminToken) console.log(' · 无管理员令牌：管理接口不纳入混合流量');

  const report = {
    generatedAt: new Date().toISOString(),
    target: cfg.baseUrl,
    host: os.hostname(),
    node: process.version,
    config: redactedConfig(),
    identity: {
      userTokenSource: cfg.token ? 'arg' : cfg.user ? 'login' : cfg.jwtSecret && !cfg.noMint ? 'minted' : 'none',
      adminTokenSource: cfg.adminToken ? 'arg' : cfg.adminUser ? 'login' : cfg.jwtSecret && !cfg.noMint ? 'minted' : 'none',
    },
    smoke: null,
    phases: [],
    stressSteps: [],
    pdf: null,
  };

  const want = (m) => cfg.mode === m || cfg.mode === 'all';

  let exitCode = 0;

  if (want('smoke') || cfg.mode === 'all') {
    const { rows, failures } = await runSmokePhase(endpoints);
    report.smoke = { failures, rows };
    if (failures > 0) {
      console.log('\n⚠️ 冒烟未通过，后续阶段结果参考价值有限');
      if (cfg.mode === 'smoke') exitCode = 1;
      if (cfg.mode === 'all') {
        const file = saveReport(report);
        console.log(`报告已保存: ${file}`);
        process.exit(1);
      }
    }
  }

  if (want('load') || cfg.mode === 'all') {
    console.log('\n━━━━━━━━━━ load 恒定并发混合负载 ━━━━━━━━━━');
    const sm = await runConstantPhase('load', endpoints, {
      concurrency: cfg.concurrency,
      durationSec: cfg.duration,
      ratePerSec: cfg.rate,
    });
    report.phases.push(sm);
    console.log(formatPhaseSummary(sm));
  }

  if (want('stress')) {
    const r = await runStressPhase(endpoints);
    report.stressSteps = r.steps;
  }

  if (want('spike')) {
    console.log('\n━━━━━━━━━━ spike 瞬时爆发 ━━━━━━━━━━');
    const sm = await runSpikePhase(endpoints);
    report.phases.push(sm);
    console.log(formatPhaseSummary(sm));
  }

  if (want('soak')) {
    console.log('\n━━━━━━━━━━ soak 长稳测试 ━━━━━━━━━━');
    const sm = await runConstantPhase('soak', endpoints, {
      concurrency: cfg.soakConcurrency,
      durationSec: cfg.soakDuration,
      ratePerSec: cfg.rate,
    });
    report.phases.push(sm);
    console.log(formatPhaseSummary(sm));
    console.log('提示: 长稳期间可同时观察服务端 PM2 内存（pm2 monit）与 MySQL 连接池日志');
  }

  if (want('auth')) {
    console.log('\n━━━━━━━━━━ auth 登录专项 ━━━━━━━━━━');
    const authEps = buildAuthEndpoints();
    const sm = await runConstantPhase('auth', authEps, {
      concurrency: cfg.authConcurrency,
      durationSec: cfg.authDuration,
      ratePerSec: cfg.rate,
    });
    report.phases.push(sm);
    console.log(formatPhaseSummary(sm));
    console.log('提示: 登录路径会写服务端日志（含失败原因），高频压测时注意磁盘与日志轮转');
  }

  if (want('pdf')) {
    const sm = await runPdfPhase();
    if (sm) {
      report.pdf = sm;
      console.log(formatPhaseSummary(sm));
    }
  }

  const phases = report.phases;
  if (phases.length) {
    console.log('\n════════════════════════ 总览 ════════════════════════');
    console.log(
      pad('阶段', 10) +
        pad('请求数', 10, 'right') +
        pad('RPS', 10, 'right') +
        pad('成功率', 10, 'right') +
        pad('平均ms', 10, 'right') +
        pad('p95ms', 10, 'right') +
        pad('p99ms', 10, 'right')
    );
    for (const p of phases) {
      console.log(
        pad(p.name, 10) +
          pad(p.total, 10, 'right') +
          pad(p.rps, 10, 'right') +
          pad(`${p.successRate}%`, 10, 'right') +
          pad(p.avgMs, 10, 'right') +
          pad(p.p95, 10, 'right') +
          pad(p.p99, 10, 'right')
      );
    }
  }

  const file = saveReport(report);
  console.log(`\n📄 完整 JSON 报告: ${file}`);
  process.exit(exitCode);
}

process.on('SIGINT', () => {
  if (state.stopping) process.exit(130);
  state.stopping = true;
  console.log('\n收到中断信号，等待进行中的请求结束后输出报告…（再次 Ctrl+C 强制退出）');
});

main().catch((err) => {
  if (err && (err.code === 'ECONNREFUSED' || String(err.message).includes('ECONNREFUSED'))) {
    console.error(`\n❌ 无法连接 ${cfg.baseUrl}，请确认后端已启动`);
  } else {
    console.error('\n❌ 压测异常:', err);
  }
  process.exit(1);
});
