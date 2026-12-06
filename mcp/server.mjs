#!/usr/bin/env node
import { connect } from 'node:net';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const KINDS = ['profile', 'preference', 'event', 'promise', 'boundary', 'open_loop', 'voice'];
const OUTCOMES = ['spoken', 'considered', 'dismissed'];
const BUDGETS = ['chat', 'deep'];
const TIERS = ['core', 'archive'];
const SOCK_PATH = process.env.XIANGCHU_MEMD_SOCKET || '/var/lib/xiangchu-mem/memd.sock';
const TOKEN_FILE = process.env.XIANGCHU_MEMD_TOKEN_FILE || join(dirname(SOCK_PATH), 'memd.token');
const ALLOW_WRITE = process.env.XIANGCHU_MCP_ALLOW_WRITE === '1';
const CTX = {
  role: 'admin',
  allowedNamespaces: ['personal'],
  grantedFields: ['kind', 'tier', 'body', 'salience'],
  session_id: 'mcp',
};

const Q_SCHEMA = { type: 'string', minLength: 1, maxLength: 500 };
const LIMIT_SCHEMA = { type: 'integer', minimum: 1, maximum: 50 };
const ID_SCHEMA = { type: 'string', minLength: 1 };
const schema = (properties, required) => ({
  type: 'object',
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});

const TOOLS = [
  { name: 'memory_status', description: '查看记忆库状态（模式、策略、版本）', method: 'status', inputSchema: schema({}) },
  {
    name: 'memory_recall',
    description: '按关键词召回候选记忆（不记账）',
    method: 'recall',
    inputSchema: schema({ q: Q_SCHEMA, budget: { type: 'string', enum: BUDGETS } }, ['q']),
  },
  {
    name: 'memory_ack',
    description: '确认实际注入上下文的记忆条目并记账',
    method: 'ackContext',
    inputSchema: schema({
      exposure_id: ID_SCHEMA,
      includedIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
    }, ['exposure_id', 'includedIds']),
  },
  {
    name: 'memory_drawer',
    description: '翻抽屉随机抽取记忆，返回 exposure_id',
    method: 'tools.drawer_open',
    inputSchema: schema({ kind: { type: 'string', enum: KINDS }, limit: LIMIT_SCHEMA }),
  },
  {
    name: 'memory_flash',
    description: '提交抽屉记忆的三格回执',
    method: 'tools.drawer_flash',
    inputSchema: schema({ exposure_id: ID_SCHEMA, outcome: { type: 'string', enum: OUTCOMES } }, ['exposure_id', 'outcome']),
  },
  {
    name: 'memory_archive_search',
    description: '检索历史对话原文（已打码）',
    method: 'tools.archive_search',
    inputSchema: schema({ q: Q_SCHEMA, limit: LIMIT_SCHEMA }, ['q']),
  },
  {
    name: 'memory_diary_search',
    description: '只读检索本地日记',
    method: 'tools.diary_search',
    inputSchema: schema({ q: Q_SCHEMA }, ['q']),
  },
];

if (ALLOW_WRITE) {
  TOOLS.push({
    name: 'memory_save',
    description: '写入一条新记忆',
    method: 'tools.memory_save',
    inputSchema: schema({
      kind: { type: 'string', enum: KINDS },
      body: { type: 'string', minLength: 1 },
      salience: { type: 'number', minimum: 0, maximum: 1 },
      tier: { type: 'string', enum: TIERS },
    }, ['kind', 'body']),
  });
}

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));
let initialized = false;
let seq = 0;

const rpcError = (code, message) => Object.assign(new Error(message), { rpcCode: code });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

function validateArgs(tool, raw) {
  if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
    throw rpcError(-32602, '参数必须是对象');
  }
  const args = raw ?? {};
  const props = tool.inputSchema.properties;
  for (const k of Object.keys(args)) {
    if (!Object.hasOwn(props, k)) throw rpcError(-32602, `不支持的参数: ${k}`);
  }
  for (const req of tool.inputSchema.required ?? []) {
    if (!Object.hasOwn(args, req) || args[req] === undefined) {
      throw rpcError(-32602, `缺少必填参数: ${req}`);
    }
  }
  if (args.q !== undefined && (typeof args.q !== 'string' || !args.q.trim() || args.q.length > 500)) {
    throw rpcError(-32602, '参数 q 必须是非空字符串且长度不超过 500');
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)) {
    throw rpcError(-32602, '参数 limit 必须是 1 到 50 之间的整数');
  }
  if (args.outcome !== undefined && !OUTCOMES.includes(args.outcome)) {
    throw rpcError(-32602, `参数 outcome 只能是 ${OUTCOMES.join(' / ')}`);
  }
  if (args.kind !== undefined && !KINDS.includes(args.kind)) {
    throw rpcError(-32602, `参数 kind 不在允许列表中: ${args.kind}`);
  }
  if (args.budget !== undefined && !BUDGETS.includes(args.budget)) {
    throw rpcError(-32602, `参数 budget 只能是 ${BUDGETS.join(' / ')}`);
  }
  if (args.exposure_id !== undefined && (typeof args.exposure_id !== 'string' || !args.exposure_id.trim())) {
    throw rpcError(-32602, '参数 exposure_id 必须是非空字符串');
  }
  if (args.includedIds !== undefined && (!Array.isArray(args.includedIds) || !args.includedIds.length || !args.includedIds.every((x) => typeof x === 'string' && x.length > 0))) {
    throw rpcError(-32602, '参数 includedIds 必须是非空字符串数组');
  }
  if (args.body !== undefined && (typeof args.body !== 'string' || !args.body.trim())) {
    throw rpcError(-32602, '参数 body 必须是非空字符串');
  }
  if (args.salience !== undefined && (typeof args.salience !== 'number' || !Number.isFinite(args.salience) || args.salience < 0 || args.salience > 1)) {
    throw rpcError(-32602, '参数 salience 必须是 0 到 1 之间的数字');
  }
  if (args.tier !== undefined && !TIERS.includes(args.tier)) {
    throw rpcError(-32602, `参数 tier 只能是 ${TIERS.join(' / ')}`);
  }
  const out = { ...args };
  if (tool.name === 'memory_recall' && out.budget === 'deep') out.budget = 'serious';
  if (tool.name === 'memory_ack') out.includedIds = out.includedIds.map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  return out;
}

function callDaemon(method, params) {
  let auth = null;
  try { auth = readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => { if (!settled) { settled = true; sock.destroy(); fn(val); } };
    const sock = SOCK_PATH.startsWith('tcp://')
      ? (() => { const u = new URL(SOCK_PATH); return connect(Number(u.port), u.hostname); })()
      : connect(SOCK_PATH);
    let buf = '';
    sock.setEncoding('utf8');
    sock.setTimeout(10000, () => done(reject, new Error('DAEMON_DOWN')));
    sock.on('connect', () => {
      sock.write(JSON.stringify({ id: ++seq, method, params, ctx: CTX, auth }) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      try { done(resolve, JSON.parse(buf.slice(0, idx))); }
      catch { done(reject, new Error('DAEMON_BAD_JSON')); }
    });
    sock.on('error', () => done(reject, new Error('DAEMON_DOWN')));
    sock.on('close', () => done(reject, new Error('DAEMON_DOWN')));
  });
}

async function dispatch(method, params) {
  if (method === 'initialize') {
    initialized = true;
    const pv = typeof params?.protocolVersion === 'string' && PROTOCOLS.has(params.protocolVersion)
      ? params.protocolVersion : '2024-11-05';
    return {
      protocolVersion: pv,
      capabilities: { tools: {} },
      serverInfo: { name: 'xiangchu-mem', version: PKG.version },
    };
  }
  if (!initialized) throw rpcError(-32002, 'server not initialized');
  if (method === 'ping') return {};
  if (method === 'tools/list') {
    return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
  }
  if (method === 'tools/call') {
    if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
      throw rpcError(-32602, '缺少有效的工具名称');
    }
    const tool = TOOL_MAP.get(params.name);
    if (!tool) throw rpcError(-32602, `未知工具: ${params.name}`);
    const clean = validateArgs(tool, params.arguments);
    try {
      const res = await callDaemon(tool.method, clean);
      if (res.ok) return { content: [{ type: 'text', text: JSON.stringify(res.result, null, 0) }] };
      const code = res.error?.code ?? 'ERROR';
      const detail = res.error?.detail;
      return { content: [{ type: 'text', text: detail ? `${code}: ${detail}` : code }], isError: true };
    } catch {
      return { content: [{ type: 'text', text: `daemon 没在跑: ${SOCK_PATH}` }], isError: true };
    }
  }
  throw rpcError(-32601, `未知方法: ${method}`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const raw of rl) {
  const line = raw.trim();
  if (!line) continue;
  let req;
  try { req = JSON.parse(line); } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } });
    continue;
  }
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: '无效请求' } });
    continue;
  }
  const hasId = Object.hasOwn(req, 'id') && req.id !== undefined;
  if (!hasId || req.method === 'notifications/initialized') continue;
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32600, message: '无效的 JSON-RPC 2.0 请求' } });
    continue;
  }
  try {
    const result = await dispatch(req.method, req.params);
    send({ jsonrpc: '2.0', id: req.id, result });
  } catch (e) {
    send({ jsonrpc: '2.0', id: req.id, error: { code: e.rpcCode ?? -32603, message: e.message || '内部错误' } });
  }
}
