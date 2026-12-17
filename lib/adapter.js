'use strict';

// Chỉ logic thuần, không I/O, không gọi model, không đọc/ghi chat.
// Lõi dùng chung cấu trúc sổ với Roxiechat, chỉ dẫn tiếng Anh cho SillyTavern.
(function (root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.RoxieMemoryAdapter = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  const VERSION = '1.1.3';

  // Đơn vị: byte UTF-8 và ước lượng ceil(byte/3.35).
  // Không phải tokenizer của model nào; không dùng để hứa chi phí.
  const LIMITS = Object.freeze({
    markdownChars: 12000,
    markdownRawChars: 24000,
    markdownTokens: 6000,
    // Trần ước lượng cho đầu vào. Model của profile vẫn có giới hạn riêng.
    defaultRequestTokens: 150000,
    sourceBytes: 4194304,
    tokenRatio: 3.35,
  });

  function fail(code, status) {
    const err = new Error(code);
    err.code = code;
    err.status = status || 422;
    return err;
  }

  let cachedCore = null;
  function core() {
    if (cachedCore) return cachedCore;
    if (typeof require === 'function') {
      try { cachedCore = require('./core.js'); } catch (err) { /* browser: nạp qua import() */ }
    }
    if (!cachedCore && root.RoxieMemoryCore) cachedCore = root.RoxieMemoryCore;
    if (!cachedCore) throw fail('CORE_MISSING', 500);
    return cachedCore;
  }

  function hash32(text) {
    let h = 0x811c9dc5 >>> 0;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  function utf8Bytes(text) {
    const s = typeof text === 'string' ? text : '';
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length;
    if (typeof Buffer !== 'undefined') return Buffer.byteLength(s, 'utf8');
    return s.length;
  }

  function charCount(text) {
    return [...String(text || '')].length;
  }

  function estimateTokens(text) {
    const bytes = utf8Bytes(text);
    return bytes ? Math.ceil(bytes / LIMITS.tokenRatio) : 0;
  }

  // ST numbers messages 0..n-1 (mesid). Keep that number so the panel matches
  // what the chat shows; a dropped message leaves a gap, it does not renumber.
  function readChatMessages(chat) {
    return (Array.isArray(chat) ? chat : []).map((mes, i) => {
      const content = typeof mes?.mes === 'string' ? mes.mes : '';
      const hasTools = Array.isArray(mes?.extra?.tool_invocations) && mes.extra.tool_invocations.length > 0;
      const sourceRole = hasTools ? 'tool' : mes?.is_user ? 'user' : 'assistant';
      const role = !hasTools && mes?.is_system ? 'system' : sourceRole;
      const display = typeof mes?.extra?.display_text === 'string' && mes.extra.display_text !== content
        ? mes.extra.display_text : null;
      return {
        index: i,
        role,
        sourceRole,
        content,
        display,
        swipeId: Number.isInteger(mes?.swipe_id) ? mes.swipe_id : null,
        empty: !content.trim(),
      };
    });
  }

  function buildScope(messages, options) {
    const opts = options || {};
    const exclusions = new Set((opts.exclusions || []).map(Number));
    const rows = (Array.isArray(messages) ? messages : []).map((m) => {
      const reason = m.role === 'system' ? 'system'
        : m.role === 'tool' ? 'tool'
          : (m.empty || !String(m.content || '').trim()) ? 'empty'
            : exclusions.has(m.index) ? 'excluded' : null;
      return {
        id: 'm' + m.index,
        index: m.index,
        role: m.role,
        sourceRole: m.sourceRole || m.role,
        content: String(m.content || ''),
        hidden: !!reason,
        hiddenReason: reason,
        display: m.display || null,
        // ST Hide sets is_system. Keep the original speaker in the source hash
        // so existing approvals still match after Hide/Unhide.
        hash: hash32([m.sourceRole || m.role, m.swipeId === null ? '' : m.swipeId, m.content].join('\u0000')),
      };
    });
    const last = rows[rows.length - 1];
    return {
      rows,
      total: rows.length,
      hidden: rows.filter((r) => r.hidden).map((r) => ({ index: r.index, reason: r.hiddenReason })),
      pendingUser: last?.sourceRole === 'user' ? last.index : null,
      displayMismatch: rows.filter((r) => r.display !== null).length,
      sourceBytes: rows.reduce((sum, r) => sum + utf8Bytes(r.content), 0),
    };
  }

  function scopeFingerprint(scope, meta) {
    const parts = [meta.chatKey, meta.kind, meta.persona, meta.character,
      (meta.exclusions || []).join(','), scope.total];
    for (const row of scope.rows) parts.push([row.index, row.role, row.hidden ? row.hiddenReason : '', row.hash].join(':'));
    return hash32(parts.join('\n'));
  }

  function ranges(rows) {
    const out = [];
    for (const row of rows) {
      if (!Number.isSafeInteger(row?.index)) continue;
      const last = out[out.length - 1];
      if (last && last[1] + 1 === row.index) last[1] = row.index;
      else out.push([row.index, row.index]);
    }
    return out;
  }

  function pick(row) {
    return { id: row.id, index: row.index, role: row.role, content: row.content, hash: row.hash, hidden: row.hidden };
  }

  function matchesSource(row, source, scope) {
    return row && row.id === source.id && source.index !== scope.pendingUser &&
      row.hash === source.hash && (!row.hidden ||
        (row.hiddenReason === 'system' && row.content.trim()));
  }

  function planSelection(scope, options, priorSources) {
    const opts = options || {};
    const prior = Array.isArray(priorSources) ? priorSources : [];
    const mode = opts.mode === 'extend' ? 'extend' : 'replace';
    const all = opts.from == null && opts.to == null;
    const priorById = new Map(prior.map(source => [source.id, source]));
    const rows = mode === 'extend' ? scope.rows.map(row => {
      const source = priorById.get(row.id);
      if (!source) return row;
      if (!matchesSource(row, source, scope)) throw fail('STALE', 409);
      // A manually hidden, approved row still belongs to the old note.
      return row.hidden ? { ...row, role: row.sourceRole, hidden: false } : row;
    }) : scope.rows;
    const result = core().select(rows, {
      mode,
      from: all ? undefined : opts.from,
      to: all ? undefined : opts.to,
    }, prior);
    const hiddenReason = new Map(scope.rows.map((r) => [r.index, r.hiddenReason]));
    const selected = result.selected.map(pick);
    const covered = result.covered.map(pick);
    return {
      mode,
      selected,
      covered,
      skipped: result.skipped.map((s) => ({ index: s.index, reason: hiddenReason.get(s.index) || s.reason || 'skipped' })),
      remaining: result.remaining,
      selectedRanges: ranges(result.selected),
      ranges: ranges(result.covered),
      oldRanges: mode === 'extend' ? ranges(result.covered.filter((r) => priorById.has(r.id))) : [],
      addedRanges: ranges(result.selected),
      eventCount: selected.length,
    };
  }

  function planRequest(args) {
    const plan = args.plan;
    const meta = args.meta;
    const docMarkdown = plan.mode === 'extend' ? String(args.markdown || '') : '';
    const messages = core().buildMessages({
      character: { name: meta.character, user: meta.persona, voice: meta.voice || '' },
      markdown: docMarkdown,
      oldRanges: plan.oldRanges,
      newRanges: plan.selectedRanges,
      rows: plan.selected,
    });
    const serialized = JSON.stringify(messages);
    return {
      messages,
      eventCount: plan.selected.length,
      eventChars: plan.selected.reduce((sum, row) => sum + charCount(row.content), 0),
      oldRanges: plan.oldRanges,
      newRanges: plan.selectedRanges,
      bytes: utf8Bytes(serialized),
      estimatedTokens: estimateTokens(serialized),
    };
  }

  function emptyDoc() {
    return { schema: 2, revision: '0', enabled: false, markdown: '', author: null, sources: [], owner: '', identity: '', exclusions: [] };
  }

  // Metadata is copied by ST at a branch point. Never promote trial/sample notes.
  function sanitizeDoc(raw) {
    if (raw?.schema !== 2 || !['model', 'manual'].includes(raw.author) ||
        typeof raw.markdown !== 'string' || !raw.owner || !raw.identity ||
        !Array.isArray(raw.sources) || !raw.sources.length ||
        !raw.sources.every(s => Number.isSafeInteger(s?.index) && s.id === 'm' + s.index && typeof s.hash === 'string')) return null;
    return {
      schema: 2,
      revision: /^(0|[1-9]\d{0,8})$/.test(String(raw.revision)) ? String(raw.revision) : '0',
      enabled: raw.enabled === true,
      markdown: raw.markdown,
      author: raw.author,
      sources: raw.sources.map(({ index, id, hash }) => ({ index, id, hash })),
      owner: String(raw.owner),
      identity: String(raw.identity),
      exclusions: Array.isArray(raw.exclusions) ? raw.exclusions.filter(Number.isSafeInteger) : [],
    };
  }

  // A draft covers an exact snapshot. A saved note covers only the cited sources.
  function identity(meta) {
    return JSON.stringify([meta.kind, meta.characterKey, meta.character, meta.persona]);
  }

  function docStatus(doc, scope, meta) {
    if (!doc || (!doc.markdown && !doc.sources.length)) return 'empty';
    if (doc.identity !== identity(meta)) return 'stale';
    let previous = -1;
    for (const source of doc.sources) {
      const row = scope.rows[source.index];
      if (!matchesSource(row, source, scope) || source.index <= previous) return 'stale';
      previous = source.index;
    }
    if (!doc.sources.length) return 'stale';
    try {
      if (core().validateMarkdown(doc.markdown, estimateTokens) !== doc.markdown) return 'stale';
    } catch (err) {
      return 'stale';
    }
    return doc.enabled ? 'ready' : 'disabled';
  }

  function nextDoc(doc, args) {
    const revision = String(Number(doc.revision || 0) + 1);
    const sources = args.plan.covered.filter((row) => !row.hidden)
      .map((row) => ({ index: row.index, id: row.id, hash: row.hash }));
    if (!sources.length) throw fail('NO_NEW_MESSAGES');
    return {
      schema: 2,
      revision,
      enabled: true,
      markdown: args.markdown,
      author: args.author,
      sources,
      owner: args.meta.owner || args.meta.chatKey,
      identity: identity(args.meta),
      exclusions: (args.meta.exclusions || []).slice(),
    };
  }

  // Explains a rejected reply without leaking chat content beyond what the
  // operator can already see: size, shape, and a short head of the text.
  function describeReply(text, code, plan) {
    const raw = typeof text === 'string' ? text : '';
    const expected = plan ? plan.selected.length : 0;
    let shape = 'không phải chuỗi';
    let indices = null;
    let markdownChars = null;
    if (raw) {
      try {
        const data = JSON.parse(raw);
        shape = data && typeof data === 'object' ? 'object' : typeof data;
        if (Array.isArray(data?.indices)) indices = data.indices.length;
        if (typeof data?.markdown === 'string') markdownChars = charCount(data.markdown);
      } catch (err) {
        shape = raw.trim().startsWith('{') ? 'JSON hỏng giữa chừng' : 'không phải JSON';
      }
    }
    return {
      code: code || '',
      chars: charCount(raw),
      truncated: /"complete"\s*:\s*true/.test(raw) ? false : true,
      shape,
      indices,
      expected,
      markdownChars,
      head: raw.replace(/\s+/g, ' ').slice(0, 160),
      tail: raw.length > 200 ? raw.replace(/\s+/g, ' ').slice(-80) : '',
    };
  }


  function applyResultText(doc, plan, text, meta) {
    if (!plan || !plan.selected.length) throw fail('NO_PLAN', 400);
    const data = core().parseResult(text, plan.selected, plan.oldRanges);
    const markdown = core().validateMarkdown(data, estimateTokens);
    return nextDoc(doc, { plan, markdown, author: 'model', meta });
  }

  function applyManualText(doc, plan, text, meta) {
    if (!plan || !plan.covered.length) throw fail('NO_PLAN', 400);
    const markdown = core().validateMarkdown(text, estimateTokens);
    core().checkCitations(markdown, plan.covered, [], false);
    return nextDoc(doc, { plan, markdown, author: 'manual', meta });
  }

  const PROFILE_TEXT = Object.freeze({
    PROFILE_REQUIRED: 'Chưa chọn profile Memory.',
    PROFILE_LIST_UNAVAILABLE: 'Không đọc được danh sách profile (Connection Manager tắt hoặc lỗi).',
    PROFILE_MISSING: 'Profile đã chọn không còn trong danh sách.',
    PROFILE_SAME_AS_CHAT: 'Profile trùng profile của chat — chọn profile khác.',
    PROFILE_UNSUPPORTED: 'Chọn profile Chat Completion trong Connection Manager.',
    PROFILE_INCOMPLETE: 'Lưu lại profile với model, Secret và địa chỉ riêng nếu dùng Custom.',
  });

  // Chỉ tuyến Chat Completion; Text Completion/khác bị coi là chưa hỗ trợ.
  const CHAT_APIS = new Set(['openai', 'claude', 'openrouter', 'google', 'makersuite', 'vertexai',
    'mistralai', 'custom', 'deepseek', 'xai', 'ai21', 'perplexity', 'groq', 'cohere', 'fireworks',
    'pollinations', 'moonshot', 'zai', 'siliconflow', 'minimax', 'cometapi', 'electronhub', 'chutes',
    'azure_openai', 'nanogpt', 'aimlapi', 'workers_ai', 'oai']);

  function checkProfile(profileId, args) {
    const opts = args || {};
    if (opts.listError) return { ok: false, code: 'PROFILE_LIST_UNAVAILABLE', text: PROFILE_TEXT.PROFILE_LIST_UNAVAILABLE };
    if (!profileId) return { ok: false, code: 'PROFILE_REQUIRED', text: PROFILE_TEXT.PROFILE_REQUIRED };
    const list = Array.isArray(opts.profiles) ? opts.profiles : [];
    const found = list.find((p) => p && p.id === profileId);
    if (!found) return { ok: false, code: 'PROFILE_MISSING', text: PROFILE_TEXT.PROFILE_MISSING };
    if (opts.chatProfileId && opts.chatProfileId === profileId) {
      return { ok: false, code: 'PROFILE_SAME_AS_CHAT', text: PROFILE_TEXT.PROFILE_SAME_AS_CHAT };
    }
    if (!(found.chatCompletion ?? CHAT_APIS.has(String(found.api || '')))) {
      return { ok: false, code: 'PROFILE_UNSUPPORTED', text: PROFILE_TEXT.PROFILE_UNSUPPORTED };
    }
    if (found.incomplete) return { ok: false, code: 'PROFILE_INCOMPLETE', text: PROFILE_TEXT.PROFILE_INCOMPLETE };
    return {
      ok: true,
      code: 'OK',
      text: 'Profile: ' + (found.name || found.id) + (found.api ? ' · ' + found.api : ''),
      profile: { id: found.id, name: found.name || '', api: found.api || '' },
    };
  }

  const STATUS_TEXT = Object.freeze({
    empty: 'Chưa có sổ',
    ready: 'Sẵn sàng',
    disabled: 'Đang tắt',
    stale: 'Cũ — nguồn đã đổi',
  });

  function statusText(status) {
    return STATUS_TEXT[status] || STATUS_TEXT.empty;
  }

  function rangeText(list) {
    return list.map(([a, b]) => (a === b ? '#' + a : '#' + a + '–' + b)).join(', ') || 'không có';
  }

  function viewModel(input) {
    const state = input || {};
    const meta = state.meta || {};
    const scope = state.scope;
    const plan = state.plan;
    const profile = state.profileCheck || { ok: false, code: 'PROFILE_REQUIRED', text: PROFILE_TEXT.PROFILE_REQUIRED };
    const lines = [];
    if (scope) {
      lines.push('Tổng ' + scope.total + ' tin · bỏ ' + scope.hidden.length + ' tin'
        + (scope.hidden.length ? ' (' + scope.hidden.map((h) => '#' + h.index + ' ' + h.reason).join(', ') + ')' : ''));
      if (scope.pendingUser) lines.push('Lượt người dùng #' + scope.pendingUser + ' đang chờ trả lời — không đưa vào sổ.');
      if (scope.displayMismatch) lines.push(scope.displayMismatch + ' tin có bản hiển thị khác nội dung gốc; sổ dùng nội dung gốc.');
      const bytes = scope.sourceBytes;
      lines.push('Nguồn: ' + bytes + ' byte UTF-8 · ước lượng ' + Math.ceil(bytes / LIMITS.tokenRatio)
        + ' token nguồn (ước lượng, không phải tokenizer model).');
    }
    if (plan) {
      lines.push('Chọn ' + plan.eventCount + ' tin · ' + rangeText(plan.addedRanges)
        + ' · phủ ' + rangeText(plan.ranges) + ' · còn ' + plan.remaining + ' tin ngoài vùng.');
      if (plan.skipped.length) {
        lines.push('Bỏ qua: ' + plan.skipped.map((s) => '#' + s.index + ' ' + s.reason).join(', '));
      }
    }
    const status = state.status || 'empty';
    const draft = state.draft;
    const author = state.doc && state.doc.author;
    const authorText = author === 'model' ? 'AI' : author === 'manual' ? 'Sửa tay' : '';
    const notes = [];
    if (state.groupBlocked) notes.push('Chat nhóm chưa hỗ trợ. Hãy mở chat với một nhân vật.');
    else if (!meta.chatKey) notes.push('Mở chat đã lưu với một nhân vật để dùng sổ.');
    if (!profile.ok) notes.push(profile.text);
    if (state.busy) notes.push(state.busy.saving ? 'Đang lưu sổ…' : 'Đang tạo bản nháp…');
    else if (draft?.stale) notes.push('Nguồn đã đổi hoặc profile không còn hợp lệ. Hãy tạo lại bản nháp.');
    else if (state.notice) notes.push(state.notice);
    const canGenerate = !state.groupBlocked && !state.busy && !!meta.chatKey && scope?.total > 0 && profile.ok;
    const canApprove = canGenerate && !!draft && !draft.stale && !!plan && draft.profileId === state.profileId;
    const d = state.diagnostic;
    const diagnostic = d ? {
      code: d.code,
      shape: d.shape,
      chars: d.chars,
      truncated: d.truncated,
      indices: d.indices,
      expected: d.expected,
      markdownChars: d.markdownChars,
      head: d.head,
      tail: d.tail,
      lines: [
        'Loại: ' + d.shape + ' · ' + d.chars + ' ký tự'
          + (d.truncated ? ' · thiếu "complete": true' : ' · có "complete": true'),
        d.indices === null
          ? 'Không đọc được "indices".'
          : 'indices: ' + d.indices + ' / cần ' + d.expected + '.',
        d.markdownChars === null ? 'Không đọc được "markdown".' : 'markdown: ' + d.markdownChars + ' ký tự.',
      ],
    } : null;
    return {
      version: VERSION,
      total: scope?.total || 0,
      selection: plan ? `${plan.eventCount} tin mới · bỏ ${plan.skipped.length} tin`
        : state.from != null && state.to != null ? `Tin #${state.from} đến #${state.to}` : 'Toàn bộ · chi tiết nguồn',
      title: 'Sổ ký ức',
      chatKey: meta.chatKey,
      chatLine: (meta.kind === 'group' ? 'Chat nhóm: ' : 'Chat: ') + (meta.label || 'chưa rõ chat'),
      scopeLine: statusText(status)
        + (state.doc && state.doc.sources.length ? ' · phủ ' + state.doc.sources.length + ' tin' : '')
        + (authorText ? ' · ' + authorText : ''),
      profileText: profile.text,
      profileOk: !!profile.ok,
      profileOptions: (state.profiles || []).map((p) => ({ id: p.id, label: (p.name || p.id) + (p.api ? ' · ' + p.api : '') })),
      profileId: state.profileId || '',
      autoHide: state.autoHide,
      hideOnApprove: state.hideOnApprove,
      keepRecent: state.keepRecent,
      requestTokenMode: state.requestTokenMode,
      customRequestTokens: state.customRequestTokens,
      lines,
      notes,
      diagnostic,
      draftText: draft ? (draft.markdown || draft.text) : '',
      draftSource: draft ? draft.source : null,
      draftStale: !!(draft && draft.stale),
      hasDraft: !!draft,
      busy: !!state.busy,
      currentMarkdown: state.doc ? state.doc.markdown : '',
      hasDoc: !!(state.doc && (state.doc.markdown || state.doc.sources.length)),
      status,
      statusText: statusText(status),
      docAuthor: author || null,
      mode: state.mode === 'extend' ? 'extend' : 'replace',
      from: state.from == null ? '' : String(state.from),
      to: state.to == null ? '' : String(state.to),
      buttons: {
        generate: { enabled: canGenerate, reason: canGenerate ? '' : (!profile.ok ? profile.text : 'Cần chat có nguồn hợp lệ.') },
        manual: { enabled: !!plan && !state.busy, reason: plan ? '' : 'Cần bản xem trước để giữ nguyên phạm vi.' },
        approve: { enabled: canApprove, reason: canApprove ? '' : 'Cần bản nháp còn khớp nguồn.' },
        disable: { enabled: !!state.doc && !!state.doc.enabled, reason: '' },
        enable: { enabled: !!state.doc && !state.doc.enabled, reason: '' },
        clear: { enabled: !!state.doc && (!!state.doc.markdown || state.doc.sources.length > 0), reason: '' },
      },
    };
  }

  return {
    VERSION,
    LIMITS,
    fail,
    hash32,
    utf8Bytes,
    estimateTokens,
    charCount,
    core,
    readChatMessages,
    buildScope,
    scopeFingerprint,
    ranges,
    planSelection,
    planRequest,
    emptyDoc,
    sanitizeDoc,
    docStatus,
    applyResultText,
    describeReply,
    applyManualText,
    checkProfile,
    statusText,
    rangeText,
    viewModel,
    PROFILE_TEXT,
  };
});
