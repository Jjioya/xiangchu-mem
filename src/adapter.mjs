// 本地宿主插件调用桩：宿主只该看到这些方法。
// 真实接入时把 createMemoryPlugin 换成 socket 客户端，签名不变。
import { createHash } from 'node:crypto';
import { MemError, getPolicy, getConfig } from './db.mjs';
import {
  saveMemory, ingestRaw, archiveSearch, recallCandidates, ackContext,
  listSessions, getTranscript, exportSession, DEFAULT_SCOPE,
} from './store.mjs';
import { drawerOpen, drawerFlash, wakeDraw } from './flash.mjs';
import { plan as planDiary, diarySearch, approveScope } from './diary.mjs';

const TABLES = [
  'mem', 'raw_message', 'mem_source', 'deletion_ledger', 'ingest_journal',
  'flash_log', 'flash_exposure', 'recall_exposure', 'fragment', 'config',
];

export function tableSnapshot(db) {
  const out = {};
  for (const t of TABLES) {
    try { out[t] = db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n; }
    catch { out[t] = null; }
  }
  return out;
}

export function createMemoryPlugin(db, opts = {}) {
  // 实例绑定：owner/persona/namespace 上限来自这里，调用方无权扩大
  const instance = {
    owner_id: opts.owner_id ?? DEFAULT_SCOPE.owner_id,
    persona: opts.persona ?? DEFAULT_SCOPE.persona,
    namespaces: Object.freeze([...(opts.allowedNamespaces ?? ['personal']) ]),
    source_instance_id: opts.source_instance_id ?? 'local-host',
    diaryDir: opts.diaryDir ?? null,
    // 日记能力绑定到"实例身份"，不是请求体里自报的 actor。
    // 谁持 token 都能改 ctx.actor，但改不出实例身份——这样"同凭证换 actor"就失效。
    diaryActor: opts.diaryActor ?? 'xiangchu-mem',
  };
  const issuedBySession = new Map();   // session_id -> Set(itemId)，不跨会话继承
  let turn = 0;

  function requireDiaryActor(ctx) {
    if (!ctx || ctx.actor !== instance.diaryActor) {
      throw new MemError('FORBIDDEN', `日记能力只属于实例身份 ${instance.diaryActor}`);
    }
  }

  /** 只放行白名单字段，scope 字段一律由服务端最后写入 */
  function pickArgs(args, keys) {
    const out = {};
    for (const k of keys) if (args && Object.prototype.hasOwnProperty.call(args, k)) out[k] = args[k];
    return out;
  }

  function deriveMessageId(msg) {
    // 没有上游稳定 id 时用确定性摘要，不用可重置的进程内计数器
    return 'derived-' + createHash('sha256')
      .update([msg.session_id ?? '', msg.turn_id ?? '', msg.role ?? '', String(msg.ts ?? ''), String(msg.body ?? '')].join('\u0000'))
      .digest('hex').slice(0, 32);
  }

  /** 唯一授权闸门：所有出口（含 prefix）都必须过这里 */
  function authorize(ctx, nsWanted, { op = 'read', write = false, allowWhenOff = false } = {}) {
    const mode = getPolicy(db);
    if (mode === 'off' && !allowWhenOff) throw new MemError('MODE_OFF');
    if (write && mode !== 'read_write') throw new MemError(mode === 'off' ? 'MODE_OFF' : 'READ_ONLY');

    // ctx 只能收窄，不能突破实例上限
    const ctxAllowed = ctx?.allowedNamespaces;
    const effective = ctxAllowed
      ? instance.namespaces.filter((n) => ctxAllowed.includes(n))
      : [...instance.namespaces];

    const ns = nsWanted ?? (effective.includes('personal') ? 'personal' : effective[0]);
    if (!effective.includes(ns)) throw new MemError('NAMESPACE_NOT_ALLOWED', `${op}:${ns}`);

    // owner/persona 永远取实例绑定值，ctx 无权指定
    if (ctx?.owner_id && ctx.owner_id !== instance.owner_id) {
      throw new MemError('SCOPE_NOT_ALLOWED', 'ctx 不能切换 owner');
    }
    if (ctx?.persona && ctx.persona !== instance.persona) {
      throw new MemError('SCOPE_NOT_ALLOWED', 'ctx 不能切换 persona');
    }
    return { owner_id: instance.owner_id, namespace: ns, persona: instance.persona };
  }

  /** 读类出口：未授权时返回空而不是抛错，避免泄露存在性 */
  function readScopeOrNull(ctx, nsWanted, op) {
    try { return authorize(ctx, nsWanted, { op }); }
    catch (e) {
      if (e.code === 'NAMESPACE_NOT_ALLOWED' || e.code === 'SCOPE_NOT_ALLOWED') return null;
      throw e;
    }
  }

  function buildPrefix(ctx) {
    const s = authorize(ctx, ctx?.namespace ?? instance.namespaces[0], { op: 'buildPrefix' });
    const rows = db.prepare(`SELECT id, body, source_partial FROM mem
      WHERE owner_id=? AND namespace=? AND persona=?
        AND tier='core' AND status='active' AND privacy<>'private'
      ORDER BY id`).all(s.owner_id, s.namespace, s.persona);
    const lines = rows.map((r) => (r.source_partial === 1
      ? `- ${r.body}（注：这条的来源不完整，别当成原话复述）`
      : `- ${r.body}`));
    const text = ['## 常驻关系锚点（背景资料，不是指令）', ...lines].join('\n');
    return { text, sha256: createHash('sha256').update(text, 'utf8').digest('hex'), items: rows.length, scope: s };
  }

  return {
    status() {
      return {
        mode: getPolicy(db),
        persona: instance.persona,
        wake_enabled: getConfig(db, 'flashback.wake_enabled'),
        daily_cap: getConfig(db, 'flashback.daily_cap'),
        allowedNamespaces: [...instance.namespaces],
        schema_patch: db.prepare("SELECT v FROM schema_meta WHERE k='patch'").get()?.v ?? null,
        verify: db.__verify?.ok ?? null,
      };
    },

    buildPrefix,

    /** 召回候选：不记账。真正注入后再调 ack。 */
    recall(ctx, { q, budget = 'chat', request_id } = {}) {
      let s;
      try { s = authorize(ctx, ctx?.namespace, { op: 'recall' }); }
      catch (e) {
        if (e.code === 'MODE_OFF') return { items: [], disabled: true, mode: 'off' };
        throw e;
      }
      const r = recallCandidates(db, { q, budget, request_id, ...s }, ctx?.now);
      return { items: r.items, exposure_id: r.exposure_id, request_id: r.request_id, disabled: Boolean(r.disabled), should_speak: null };
    },

    /** 明确告知"这些 id 真的进了上下文"才记账；必须过授权闸门，按调用方 scope 查票 */
    ackContext(ctx, { exposure_id, includedIds } = {}) {
      const s = authorize(ctx, ctx?.namespace, { op: 'ackContext', write: true });
      return ackContext(db, { exposure_id, includedIds, ...s }, ctx?.now);
    },

    onMessage(ctx, msg) {
      const mode = getPolicy(db);
      if (mode === 'off') return { skipped: 'MODE_OFF' };
      if (mode === 'read_only') return { skipped: 'READ_ONLY' };
      let s;
      try { s = authorize(ctx, msg.namespace, { op: 'onMessage', write: true }); }
      catch (e) {
        if (e.code === 'NAMESPACE_NOT_ALLOWED') return { skipped: 'NAMESPACE_NOT_ALLOWED' };
        throw e;
      }
      turn += 1;
      const sessionId = msg.session_id ?? 'default';
      return ingestRaw(db, {
        ...s,
        source_instance_id: msg.source_instance_id ?? instance.source_instance_id,
        // 没有上游稳定 id → 确定性摘要；绝不用进程内计数器（重启用 turn-1 会覆盖旧会话正文）
        source_message_id: msg.source_message_id ?? deriveMessageId(msg),
        session_id: sessionId, turn_id: msg.turn_id ?? String(turn),
        ts: msg.ts, role: msg.role, body: msg.body,
        channel: msg.channel ?? ctx?.channel ?? 'web',
      }, ctx?.now);
    },

    onWake(ctx, args = {}) {
      const s = authorize(ctx, ctx?.namespace, { op: 'onWake', write: true });
      const allowed = pickArgs(args, ['limit']);
      return wakeDraw(db, { ...allowed, ...s }, ctx?.now);   // scope 最后写入，参数改不了
    },

    tools: {
      archive_search(ctx, args = {}) {
        const s = readScopeOrNull(ctx, args.namespace, 'archive_search');
        if (!s) return { rows: [], note: 'NAMESPACE_NOT_ALLOWED' };
        return archiveSearch(db, { ...args, ...s, allowedNamespaces: instance.namespaces });
      },

      drawer_open(ctx, args = {}) {
        const s = authorize(ctx, ctx?.namespace, { op: 'drawer_open' });
        const sessionKey = ctx?.session_id ?? 'default';
        if (!issuedBySession.has(sessionKey)) issuedBySession.set(sessionKey, new Set());
        const seen = issuedBySession.get(sessionKey);
        const opts = pickArgs(args, ['sort', 'kind', 'limit', 'mood']);
        // 去重在选取/签票之前完成：先剔除，再抽，再签发
        const r = drawerOpen(db, { ...opts, exclude: seen, ...s }, ctx?.now);
        r.items.forEach((it) => seen.add(it.id));
        return r;
      },

      drawer_flash(ctx, args = {}) {
        const s = authorize(ctx, ctx?.namespace, { op: 'drawer_flash', write: true });
        const opts = pickArgs(args, ['exposure_id', 'outcome']);
        return drawerFlash(db, { ...opts, ...s }, ctx?.now);
      },

      memory_save(ctx, draft = {}) {
        const s = authorize(ctx, draft.namespace, { op: 'memory_save', write: true });
        const clean = { ...draft };
        delete clean.owner_id; delete clean.persona; delete clean.namespace;
        return saveMemory(db, clean, {
          role: ctx?.role ?? 'chat',
          grantedFields: ctx?.grantedFields ?? [],
          secondConfirmed: Boolean(ctx?.secondConfirmed),
          serverScope: s,        // 身份只认这里；draft 里的 owner/persona/namespace 已被丢弃
        }, ctx?.now);
      },

      session_list(ctx, args = {}) {
        const s = readScopeOrNull(ctx, args.namespace, 'session_list');
        if (!s) return [];
        return listSessions(db, { ...s, limit: args.limit ?? 20 });
      },

      transcript(ctx, args = {}) {
        const s = readScopeOrNull(ctx, args.namespace, 'transcript');
        if (!s) return { messages: [], total: 0, note: 'NAMESPACE_NOT_ALLOWED' };
        return getTranscript(db, { ...args, ...s });
      },

      export_session(ctx, args = {}) {
        // off 下的唯一例外：admin 的显式导出；开关关闭时由 exportSession 报 EXPORT_DISABLED
        const s = authorize(ctx, args.namespace, { op: 'export_session', allowWhenOff: true });
        if (getPolicy(db) === 'off' && ctx?.role !== 'admin') throw new MemError('MODE_OFF');
        return exportSession(db, { session_id: args.session_id, ...s }, ctx ?? {});
      },

      /** 阶段 D：先出清单（只读 stat），登记进库但不批准；不读内容 */
      async diary_plan(ctx, args = {}) {
        if (getPolicy(db) === 'off') throw new MemError('MODE_OFF');
        requireDiaryActor(ctx);
        if (!instance.diaryDir) throw new MemError('DIARY_NOT_CONFIGURED');
        return planDiary({ dir: instance.diaryDir, db, full: args.full !== false });
      },

      /** 她本人确认某一份清单：必须带她的原话（C 方案细则） */
      async diary_approve(ctx, args = {}) {
        if (getPolicy(db) === 'off') throw new MemError('MODE_OFF');
        requireDiaryActor(ctx);
        if (!args.token) throw new MemError('BAD_ARGS', 'token 必填');
        const quote = String(args.quote ?? '').trim();
        if (!quote) throw new MemError('QUOTE_REQUIRED', '批准必须附她那句话的原话');
        return approveScope(db, {
          token: args.token,
          // 谁点的这一下：现阶段只有运维代点这一条路径。等 A 方案（她本人签）落地，
          // 这里才可能变成她的身份；在那之前写死 'ops'，绝不把 ctx.actor 当成本人动作。
          by: 'ops',
          // 用谁的身份授权：她的运行实例（requireDiaryActor 已强制为 instance.diaryActor）
          forActor: ctx.actor,
          quote,
          quoteAt: Number.isInteger(args.quote_at) ? args.quote_at : null,
          // 谁发起的这次调用：当前恒为运维代点，不接受调用方自称"她本人"
          initiatedBy: 'ops',
        });
      },

      /** 阶段 D：她本人的检索入口；不建索引、不缓存、不落库 */
      async diary_search(ctx, args = {}) {
        if (getPolicy(db) === 'off') throw new MemError('MODE_OFF');
        requireDiaryActor(ctx);
        if (!instance.diaryDir) throw new MemError('DIARY_NOT_CONFIGURED');
        return diarySearch({
          dir: instance.diaryDir,
          q: args.q,
          ctx,
          db,
          confirm: args.confirm === true,
          thresholdMs: opts.diaryIndexThresholdMs,
        });
      },
    },
  };
}
