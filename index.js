'use strict';

(function (root) {
  const VERSION = '1.1.3';
  const validKeep = n => Number.isSafeInteger(n) && n >= 0;
  const validTokenMode = mode => ['120000', '150000', 'custom'].includes(mode);
  const validTokenCount = n => Number.isSafeInteger(n) && n > 0;
  const formatTokens = new Intl.NumberFormat('vi-VN');
  const ERROR_TEXT = {
    BUSY: 'Đang có một bản xem trước; chờ hoàn tất rồi thử lại.',
    DRAFT_STALE: 'Nguồn đã đổi sau khi xem trước; tạo lại bản xem trước trước khi duyệt.',
    EPOCH_STALE: 'Kết quả đến sau khi đổi chat hoặc nguồn; đã bỏ, không lưu.',
    STALE: 'Sổ cũ không còn khớp nguồn. Khôi phục tin gốc và persona lúc duyệt sổ, hoặc viết lại phần đã tóm tắt.',
    INVALID_RANGE: 'Khoảng không hợp lệ: số tin bắt đầu từ 0, cần Từ ≤ Đến và không vượt số tin trong chat.',
    INVALID_MODE: 'Chế độ chọn vùng không hợp lệ.',
    NO_NEW_MESSAGES: 'Không có tin mới trong vùng đã chọn.',
    INVALID_TOKEN_LIMIT: 'Nhập giới hạn token là một số nguyên lớn hơn 0.',
    REQUEST_TOO_LARGE: 'Phạm vi vượt giới hạn một lượt. Chọn đoạn nhỏ hơn, nhất là khi tin nhắn chứa HTML hoặc tracker dài.',
    MARKDOWN_TOO_LARGE: 'Sổ vượt 12.000 ký tự hoặc ước lượng 6.000 token.',
    INVALID_MARKDOWN: 'Nội dung sổ không hợp lệ hoặc rỗng.',
    NO_DRAFT: 'Chưa có bản nháp để duyệt.',
    NO_PLAN: 'Cần bản xem trước để giữ nguyên phạm vi.',
    NO_SOURCE: 'Chưa có nguồn hợp lệ cho chat này.',
    SAVE_FAILED: 'Không lưu được sổ vào chat SillyTavern.',
    INVALID_RESULT: 'AI trả về JSON thiếu hoặc hỏng — thường do bị cắt vì vùng chọn quá dài. Chọn ít tin hơn rồi thử lại.',
    INVALID_CITATION: 'Bản nháp thiếu dẫn chứng mới hoặc dẫn tin ngoài phạm vi.',
    PROFILE_REQUIRED: 'Chưa chọn profile Memory.',
    PROFILE_MISSING: 'Profile đã chọn không còn trong danh sách.',
    PROFILE_SAME_AS_CHAT: 'Profile trùng profile của chat; chọn profile khác.',
    PROFILE_LIST_UNAVAILABLE: 'Không đọc được danh sách profile.',
    PROFILE_UNSUPPORTED: 'Profile không thuộc tuyến Chat Completion được hỗ trợ.',
    GROUP_UNSUPPORTED: 'Chat nhóm chưa hỗ trợ: thiếu ánh xạ người nói gốc.',
    EXTEND_DROPS_OLD: 'Bản bổ sung phải giữ nội dung sổ cũ.',
    PROFILE_INCOMPLETE: 'Lưu lại profile với model, Secret và địa chỉ riêng nếu dùng Custom.',
    REQUEST_FAILED: 'Không tạo được bản nháp. Kiểm tra profile Memory, khóa API và giới hạn ngữ cảnh của model.',
  };

  function loadAdapter() {
    if (root.RoxieMemoryAdapter) return root.RoxieMemoryAdapter;
    if (typeof require === 'function') {
      try { return require('./lib/adapter.js'); } catch (err) { /* browser */ }
    }
    throw new Error('ADAPTER_MISSING');
  }

  function createApp(host) {
    const A = loadAdapter();
    const defaultTokenMode = String(A.LIMITS.defaultRequestTokens);
    const listeners = new Set();
    const state = {
      meta: null, scope: null, profiles: [], profileCheck: null, profileId: '',
      doc: null, status: 'empty', plan: null, draft: null, busy: null, notice: null,
      diagnostic: null, autoHide: true, keepRecent: 10, hideOnApprove: false,
      requestTokenMode: defaultTokenMode, customRequestTokens: A.LIMITS.defaultRequestTokens,
      mode: 'replace', from: null, to: null, exclusions: [],
    };
    let epoch = 0;
    let regenerating = false;

    function view() { return A.viewModel(state); }

    function emit() {
      const vm = view();
      for (const fn of listeners) fn(vm);
      return vm;
    }

    function readSource(messages = host.readChat()) {
      const meta = { ...host.getChatMeta(), voice: '', exclusions: state.exclusions.slice() };
      const scope = A.buildScope(A.readChatMessages(messages), meta);
      meta.fingerprint = A.scopeFingerprint(scope, meta);
      return { scope, meta };
    }

    let injected = '';
    function syncPrompt() {
      state.status = A.docStatus(state.doc, state.scope, state.meta);
      const safe = state.status === 'ready' && state.meta.chatKey && !state.groupBlocked && !state.busy?.saving &&
        !(regenerating && state.doc.sources.at(-1).index === state.scope.total - 1);
      injected = safe ? A.core().inject(state.doc.markdown, A.ranges(state.doc.sources)) : '';
      host.setPrompt(injected);
    }

    function intercept(promptRows, _contextSize, _abort, type) {
      if (!state.autoHide || !injected || state.busy?.saving || host.getPrompt() !== injected) return;
      const original = host.readChat();
      if (!Array.isArray(promptRows) || promptRows === original || promptRows.length <= state.keepRecent) return;
      const { scope, meta } = readSource(original);
      if (meta.chatKey !== state.meta.chatKey || meta.owner !== state.meta.owner ||
          A.docStatus(state.doc, scope, meta) !== 'ready') {
        markSourcesChanged();
        return;
      }

      // ST 1.19.1 reindexes after filtering and rewrites mes (regex, files, reasoning).
      // Verify the whole shallow-copy mapping before touching the generation buffer.
      const tools = host.canUseTools();
      const visible = scope.rows.filter(({ index }) => !original[index].is_system ||
        (tools && Array.isArray(original[index].extra?.tool_invocations)));
      if (type === 'swipe') visible.pop();
      if (visible.length !== promptRows.length) return;
      const covered = new Set(state.doc.sources.map(s => s.index));
      let keep = state.keepRecent;
      for (let i = visible.length - 1; i >= 0; i--) {
        const row = visible[i], source = original[row.index], copy = promptRows[i];
        if (copy?.index !== i || copy.extra !== source.extra || copy.is_user !== source.is_user ||
            copy.is_system !== source.is_system || copy.send_date !== source.send_date) return;
        if (row.role === 'system' || row.role === 'tool' || !row.content.trim()) continue;
        if (keep > 0) {
          covered.delete(row.index);
          keep--;
        }
      }
      if (type === 'continue') covered.delete(visible.at(-1).index);
      if (type === 'swipe' || type === 'regenerate') {
        // The reply is gone from the prompt, so its question is active again.
        const question = visible.findLast(row => row.role === 'user');
        if (question) covered.delete(question.index);
      }
      let write = 0;
      for (let i = 0; i < visible.length; i++) {
        if (!covered.has(visible[i].index)) promptRows[write++] = promptRows[i];
      }
      promptRows.length = write;
    }

    function loadProfiles() {
      let listError = false;
      try {
        state.profiles = host.getProfiles().map(({ id, name, api, chatCompletion, incomplete }) =>
          ({ id, name, api, chatCompletion, incomplete })).filter(p => p.id);
      } catch {
        state.profiles = [];
        listError = true;
      }
      state.profileCheck = A.checkProfile(state.profileId, {
        profiles: state.profiles, listError, chatProfileId: host.getChatProfileId(),
      });
    }

    function requireProfile() {
      loadProfiles();
      if (!state.profileCheck.ok) throw A.fail(state.profileCheck.code);
    }

    function invalidate() {
      epoch++;
      state.busy?.controller?.abort();
      state.busy = null;
      state.plan = null;
      if (state.draft) state.draft.stale = true;
    }

    function refresh() {
      invalidate();
      host.setPrompt('');
      regenerating = false;
      state.draft = null;
      state.notice = null;
      state.diagnostic = null;
      state.from = state.to = null;
      const settings = host.getSettings();
      state.profileId = settings.profileId || '';
      state.autoHide = settings.autoHide !== false;
      state.keepRecent = validKeep(settings.keepRecent) ? settings.keepRecent : 10;
      state.hideOnApprove = settings.hideOnApprove === true;
      state.requestTokenMode = validTokenMode(settings.requestTokenMode) ? settings.requestTokenMode : defaultTokenMode;
      state.customRequestTokens = validTokenCount(settings.customRequestTokens)
        ? settings.customRequestTokens : A.LIMITS.defaultRequestTokens;
      const base = host.getChatMeta();
      state.groupBlocked = base.kind === 'group';
      state.doc = base.chatKey && !state.groupBlocked ? A.sanitizeDoc(host.loadDoc(base.chatKey)) : null;
      state.exclusions = state.doc?.exclusions || [];
      Object.assign(state, readSource());
      // ST copies metadata into checkpoints, even when it truncates the messages.
      if (state.doc && state.doc.owner !== (base.owner || base.chatKey) &&
          A.docStatus(state.doc, state.scope, state.meta) === 'stale') {
        state.doc = null;
        state.exclusions = [];
        Object.assign(state, readSource());
        state.notice = 'Sổ gốc không khớp điểm rẽ. Hãy viết sổ từ các tin của nhánh này.';
      }
      syncPrompt();
      state.mode = ['ready', 'disabled'].includes(state.status) ? 'extend' : 'replace';
      loadProfiles();
      return emit();
    }

    function markSourcesChanged() {
      const fresh = readSource();
      if (fresh.meta.chatKey !== state.meta?.chatKey || fresh.meta.owner !== state.meta?.owner) return refresh();
      if (fresh.meta.fingerprint !== state.meta.fingerprint && !state.busy?.saving) {
        invalidate();
        state.notice = null;
      }
      Object.assign(state, fresh);
      syncPrompt();
      if (state.status === 'stale' && !state.draft) state.mode = 'replace';
      return emit();
    }

    function beforeGeneration(type) {
      // /hide may change is_system without emitting a message event.
      regenerating = type === 'swipe' || type === 'regenerate';
      return markSourcesChanged();
    }

    function refreshProfiles() {
      loadProfiles();
      if (!state.busy?.saving && !state.profileCheck.ok && (state.draft || state.busy)) invalidate();
      return emit();
    }

    function saveSettings() {
      host.saveSettings({
        profileId: state.profileId, autoHide: state.autoHide,
        keepRecent: state.keepRecent, hideOnApprove: state.hideOnApprove,
        requestTokenMode: state.requestTokenMode, customRequestTokens: state.customRequestTokens,
      });
    }

    function setProfile(id) {
      if (state.profileId !== id) {
        invalidate();
        state.profileId = id || '';
        saveSettings();
      }
      return refreshProfiles();
    }

    function setAutoHide(enabled, keepRecent) {
      if (typeof enabled !== 'boolean') throw new TypeError('autoHide');
      if (!validKeep(keepRecent)) throw new TypeError('keepRecent');
      state.autoHide = enabled;
      state.keepRecent = keepRecent;
      saveSettings();
      return emit();
    }

    function setHideOnApprove(enabled) {
      if (state.busy) throw A.fail('BUSY');
      state.hideOnApprove = enabled === true;
      saveSettings();
      return emit();
    }

    function setRequestTokenLimit(mode, customTokens = state.customRequestTokens) {
      if (state.busy) throw A.fail('BUSY');
      if (!validTokenMode(mode) || !validTokenCount(customTokens)) throw A.fail('INVALID_TOKEN_LIMIT');
      state.requestTokenMode = mode;
      state.customRequestTokens = customTokens;
      saveSettings();
      return emit();
    }

    function setScope({ mode, from, to }) {
      if (state.busy) throw A.fail('BUSY');
      const read = v => v === '' || v == null ? null : Number(v);
      state.mode = mode === 'extend' ? 'extend' : 'replace';
      state.from = read(from);
      state.to = read(to);
      state.plan = state.draft = state.notice = null;
      return emit();
    }

    function verifySource(fingerprint) {
      const fresh = readSource();
      if (fresh.meta.fingerprint !== fingerprint || fresh.meta.owner !== state.meta.owner) {
        markSourcesChanged();
        throw A.fail('DRAFT_STALE');
      }
    }

    async function generate() {
      if (state.busy) throw A.fail('BUSY');
      if (state.groupBlocked) throw A.fail('GROUP_UNSUPPORTED');
      if (!state.meta?.chatKey || !state.scope?.total) throw A.fail('NO_SOURCE');
      verifySource(state.meta.fingerprint);
      requireProfile();
      const extend = state.mode === 'extend';
      if (extend && !['ready', 'disabled'].includes(state.status)) throw A.fail('STALE');
      const plan = A.planSelection(state.scope, state, extend ? state.doc.sources : []);
      const request = A.planRequest({ plan, meta: state.meta, markdown: extend ? state.doc.markdown : '' });
      if (request.bytes > A.LIMITS.sourceBytes || plan.eventCount > 512) throw A.fail('REQUEST_TOO_LARGE');
      const requestTokenLimit = state.requestTokenMode === 'custom'
        ? state.customRequestTokens : Number(state.requestTokenMode);
      if (request.estimatedTokens > requestTokenLimit) {
        const error = A.fail('REQUEST_TOO_LARGE');
        error.detail = 'Vùng chọn cần khoảng ' + formatTokens.format(request.estimatedTokens)
          + ' token đầu vào, vượt giới hạn ' + formatTokens.format(requestTokenLimit) + '.';
        throw error;
      }
      const token = { epoch, controller: new AbortController() };
      const { profileId } = state;
      const { fingerprint } = state.meta;
      state.busy = token;
      state.notice = null;
      state.diagnostic = null;
      emit();
      try {
        const text = await host.request(profileId, request.messages, token.controller.signal);
        if (token.epoch !== epoch || token !== state.busy) throw A.fail('EPOCH_STALE');
        verifySource(fingerprint);
        requireProfile();
        let result;
        try {
          result = A.applyResultText(state.doc || A.emptyDoc(), plan, text, state.meta);
        } catch (err) {
          // Keep the raw reply so the panel can show what actually came back.
          state.diagnostic = A.describeReply(text, err.code, plan);
          throw err;
        }
        state.diagnostic = null;
        state.plan = plan;
        state.draft = { markdown: result.markdown, source: 'model', profileId, fingerprint, stale: false };
        state.notice = 'Kiểm tra bản nháp. Chỉ khi duyệt, sổ mới được dùng trong chat.';
        return { ok: true, plan };
      } finally {
        if (state.busy === token) {
          state.busy = null;
          emit();
        }
      }
    }

    function setDraftManual(text) {
      if (state.busy) throw A.fail('BUSY');
      if (!state.plan || !state.draft) throw A.fail('NO_PLAN');
      const doc = A.applyManualText(state.doc || A.emptyDoc(), state.plan, text, state.meta);
      state.draft = { ...state.draft, source: 'manual', markdown: doc.markdown };
      state.notice = 'Đã sửa bản nháp. Duyệt để dùng trong chat.';
      return emit();
    }

    async function save(doc, notice, hideRows = []) {
      if (state.busy) throw A.fail('BUSY');
      verifySource(state.meta.fingerprint);
      const { chatKey, owner } = state.meta;
      const token = { epoch, saving: true };
      state.busy = token;
      host.setPrompt('');
      emit();
      try {
        await host.saveDoc(chatKey, doc);
        if (token.epoch !== epoch) throw A.fail('EPOCH_STALE');
        if (hideRows.length) {
          const { scope, meta } = readSource();
          if (meta.chatKey !== chatKey || meta.owner !== owner) throw A.fail('EPOCH_STALE');
          try {
            if (A.docStatus(doc, scope, meta) !== 'ready') throw A.fail('STALE');
            await host.hideMessages(chatKey, owner, hideRows);
            notice = 'Đã duyệt và Hide ' + hideRows.length + ' tin vừa thêm vào sổ.';
          } catch {
            notice = 'Đã lưu sổ nhưng chưa Hide đủ tin. Kiểm tra trạng thái từng tin trong chat.';
          }
          const current = host.getChatMeta();
          if (token.epoch !== epoch || current.chatKey !== chatKey || current.owner !== owner) {
            throw A.fail('EPOCH_STALE');
          }
        }
        refresh();
        state.notice = notice;
        return { ok: true, revision: doc?.revision, status: state.status };
      } finally {
        if (state.busy === token) {
          state.busy = null;
          markSourcesChanged();
        } else emit();
      }
    }

    async function approve() {
      if (state.busy) throw A.fail('BUSY');
      const draft = state.draft;
      if (!draft) throw A.fail('NO_DRAFT');
      if (draft.stale || !state.plan || draft.profileId !== state.profileId) throw A.fail('DRAFT_STALE');
      verifySource(draft.fingerprint);
      requireProfile();
      const doc = A.applyManualText(state.doc || A.emptyDoc(), state.plan, draft.markdown, state.meta);
      doc.author = draft.source;
      const hideRows = state.hideOnApprove ? state.plan.selected : [];
      return save(doc, 'Đã duyệt. Sổ được đưa vào ngữ cảnh từ lượt tiếp theo.', hideRows);
    }

    function setEnabled(enabled) {
      if (!state.doc) throw A.fail('NO_DOC');
      if (enabled && state.status === 'stale') throw A.fail('STALE');
      return save({ ...state.doc, enabled }, enabled ? 'Đã bật lại sổ.' : 'Đã tắt sổ. Nội dung vẫn được giữ.');
    }

    function subscribe(fn) {
      listeners.add(fn);
      fn(view());
      return () => listeners.delete(fn);
    }

    return {
      version: VERSION, refresh, view, subscribe, setProfile, setAutoHide, setHideOnApprove, intercept, setScope, setDraftManual, approve,
      setRequestTokenLimit,
      disable: () => setEnabled(false), enable: () => setEnabled(true),
      clear: () => save(null, 'Đã xóa sổ của chat này.'),
      markSourcesChanged, beforeGeneration, refreshProfiles, generate,
      state: () => ({ doc: A.sanitizeDoc(state.doc), status: state.status }),
    };
  }

  // ---- Giao diện trong panel native của ST ----

  // Keep user content out of the markup. The standalone preview shares this renderer.
  function bindReader($) {
    const panes = $('panes');
    const draft = $('draft');
    let lastDraft = '', lastSaved = '', editing = false;
    const tools = $('tools');
    const expand = open => tools.setAttribute('aria-expanded', String(open));
    tools.addEventListener('click', () => expand(tools.getAttribute('aria-expanded') !== 'true'));
    function select(side) {
      panes.dataset.pane = side;
      $('savedTab').setAttribute('aria-pressed', String(side === 'saved'));
      $('draftTab').setAttribute('aria-pressed', String(side === 'draft'));
    }
    function paint(target, markdown) {
      target.textContent = '';
      for (const line of markdown.split('\n')) {
        const block = document.createElement('span');
        if (line.startsWith('## ')) {
          block.className = 'rmx-chapter';
          const marker = document.createElement('span');
          marker.hidden = true;
          marker.textContent = '## ';
          const heading = document.createElement('span');
          heading.textContent = line.slice(3);
          block.append(marker, heading);
        } else {
          block.textContent = line;
        }
        target.appendChild(block);
      }
    }
    function count() {
      const text = draft.value;
      $('count').textContent = [...text].length + ' ký tự · ~' + Math.ceil(new TextEncoder().encode(text).length / 3.35) + ' token';
    }
    function edit(on) {
      editing = on;
      draft.hidden = !on;
      draft.readOnly = !on;
      $('draftRead').hidden = on;
      $('edit').hidden = on;
      $('saveEdit').hidden = !on;
      $('approve').hidden = on;
      $('cancel').hidden = !on;
      if (on) {
        select('draft');
        draft.focus();
      }
    }
    $('savedTab').addEventListener('click', () => select('saved'));
    $('draftTab').addEventListener('click', () => select('draft'));
    $('edit').addEventListener('click', () => edit(true));
    $('cancel').addEventListener('click', () => {
      draft.value = lastDraft;
      edit(false);
      count();
    });
    draft.addEventListener('input', count);
    function update(saved, next, enabled) {
      $('brief').textContent = $('selection').textContent;
      if (!lastDraft && next) expand(false);
      if (!next && !saved) expand(true);
      const both = !!saved && !!next;
      $('tabs').hidden = !both;
      panes.dataset.both = both ? '1' : '0';
      $('savedPane').hidden = !saved;
      $('draftPane').hidden = !next;
      $('empty').hidden = !!(saved || next);
      if (lastSaved !== saved) paint($('old'), saved);
      if (lastDraft !== next || lastSaved !== saved || !panes.dataset.pane) {
        if (lastDraft !== next || !next) edit(false);
        select(next ? 'draft' : 'saved');
      }
      if (!editing) draft.value = next;
      if (lastDraft !== next) paint($('draftRead'), next);
      lastSaved = saved;
      lastDraft = next;
      count();
      $('edit').disabled = $('saveEdit').disabled = !enabled;
    }
    return { update, select, finish: () => edit(false), dirty: () => editing && draft.value !== lastDraft };
  }

  // Only constant UI markup; profile names, chat labels and notes are plain text.
  const panelMarkup = `
    <summary class="rmx-head">
      <svg class="rmx-book" viewBox="0 0 26 30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true">
        <path d="M5 2.5h17v23H5a3 3 0 0 0-3 3v-23a3 3 0 0 1 3-3Z"/><path d="M2 28h21M6 3v22M12 3v10l3-2 3 2V3"/>
      </svg>
      <span class="rmx-heading"><span class="rmx-title">IF-MemoryBook</span><span class="rmx-chat" id="rmx-chat"></span></span>
      <span class="rmx-tag" id="rmx-tag"></span>
    </summary>
    <div class="rmx-body">
      <button class="rmx-tools" id="rmx-tools" type="button" aria-expanded="true" aria-controls="rmx-source">Nguồn &amp; profile <small id="rmx-brief"></small></button>
      <div class="rmx-source" id="rmx-source">
        <label class="rmx-field" for="rmx-profile">Profile Memory
          <select id="rmx-profile" aria-describedby="rmx-profileHint"></select>
        </label>
        <p class="rmx-hint" id="rmx-profileHint"></p>
        <label class="rmx-field" for="rmx-requestTokenMode">Giới hạn token đầu vào
          <select id="rmx-requestTokenMode" aria-describedby="rmx-requestTokenHint">
            <option value="120000">120k</option>
            <option value="150000" selected>150k</option>
            <option value="custom">Tự nhập</option>
          </select>
        </label>
        <div id="rmx-customRequestTokenField" hidden>
          <label class="rmx-field" for="rmx-customRequestTokens">Số token tối đa
            <input id="rmx-customRequestTokens" type="number" min="1" step="1" inputmode="numeric" required>
          </label>
        </div>
        <p class="rmx-hint" id="rmx-requestTokenHint">Ước lượng trước khi gửi. Model của profile có giới hạn ngữ cảnh riêng.</p>
        <div class="rmx-caption rmx-auto">
          <label><input id="rmx-autoHide" type="checkbox" aria-describedby="rmx-hideHint">Auto Hide</label>
          <label>Giữ <input id="rmx-keepRecent" type="number" min="0" step="1" inputmode="numeric" required> tin gần nhất</label>
        </div>
        <p class="rmx-hint" id="rmx-hideHint">Khi dùng sổ đã duyệt, không gửi lại tin đã phủ cho AI. Tin gốc vẫn hiện trong chat.</p>
        <div class="rmx-caption rmx-auto">
          <label><input id="rmx-hideOnApprove" type="checkbox" aria-describedby="rmx-hideOnApproveHint">Hide tin vừa duyệt trong SillyTavern</label>
        </div>
        <p class="rmx-hint" id="rmx-hideOnApproveHint">Sau khi lưu sổ, dùng /hide cho tin vừa tóm tắt. Trạng thái ẩn được lưu trong chat và có thể đổi lại bằng /unhide.</p>
        <div class="rmx-caption">Phạm vi <small id="rmx-total"></small></div>
        <div class="rmx-modes" role="radiogroup" aria-label="Cách cập nhật sổ">
          <label class="rmx-mode"><input type="radio" name="rmx-mode" value="replace" id="rmx-replace" checked><span>Viết lại</span></label>
          <label class="rmx-mode"><input type="radio" name="rmx-mode" value="extend" id="rmx-extend"><span>Bổ sung</span></label>
        </div>
        <div class="rmx-range">
          <label class="rmx-field">Từ tin<input type="number" id="rmx-from" inputmode="numeric" min="0" step="1" placeholder="0"></label>
          <label class="rmx-field">Đến tin<input type="number" id="rmx-to" inputmode="numeric" min="0" step="1" placeholder="Cuối"></label>
          <button type="button" id="rmx-applyScope">Áp dụng</button>
        </div>
        <details class="rmx-info"><summary id="rmx-selection" aria-live="polite">Chi tiết nguồn</summary>
          <ul class="rmx-summary" id="rmx-summary"></ul>
          <p>Để trống cả hai ô để chọn toàn bộ. Số tin bắt đầu từ #0, đúng như số thứ tự trong chat. Bổ sung chỉ đọc tin chưa có trong sổ.</p>
        </details>
        <button type="button" class="rmx-primary" id="rmx-generate">Tạo bản nháp bằng AI</button>
        <p class="rmx-hint">Gửi tin đã chọn tới profile Memory. Khi bổ sung, AI nhận cả sổ cũ.</p>
      </div>
      <div class="rmx-reader" id="rmx-compare">
        <p class="rmx-status" id="rmx-statusLine" aria-live="polite"></p>
        <div class="rmx-error" id="rmx-error" role="alert" hidden></div>
        <details class="rmx-info rmx-diag" id="rmx-diag" hidden><summary>Chi tiết phản hồi AI</summary>
          <ul class="rmx-summary" id="rmx-diagLines"></ul>
          <p class="rmx-diagHead" id="rmx-diagHead"></p>
        </details>
        <p class="rmx-empty" id="rmx-empty">Chọn profile riêng và phạm vi tin. Chỉ sổ đã duyệt mới được đưa vào chat.</p>
        <div class="rmx-tabs" id="rmx-tabs" role="group" aria-label="So sánh ký ức" hidden>
          <button type="button" id="rmx-savedTab" aria-controls="rmx-savedPane">Sổ hiện tại</button>
          <button type="button" id="rmx-draftTab" aria-controls="rmx-draftPane">Bản nháp</button>
        </div>
        <div class="rmx-panes" id="rmx-panes">
          <div class="rmx-pane rmx-saved" id="rmx-savedPane" hidden>
            <h4>Sổ hiện tại</h4><div id="rmx-old" class="rmx-pre"></div>
          </div>
          <div class="rmx-pane rmx-new" id="rmx-draftPane" hidden>
            <h4>Bản nháp</h4><div id="rmx-draftRead" class="rmx-pre"></div>
            <textarea class="rmx-draft" id="rmx-draft" aria-label="Nội dung bản nháp Markdown" spellcheck="false" hidden readonly></textarea>
            <span class="rmx-count" id="rmx-count"></span>
            <div class="rmx-actions">
              <button type="button" id="rmx-edit">Sửa tay</button>
              <button type="button" id="rmx-cancel" hidden>Hủy sửa</button>
              <button type="button" id="rmx-saveEdit" class="rmx-primary" hidden>Lưu bản sửa</button>
              <button type="button" id="rmx-approve" class="rmx-primary" disabled>Duyệt sổ</button>
            </div>
          </div>
        </div>
        <div class="rmx-notes" id="rmx-notes" role="status" aria-live="polite"></div>
      </div>
    </div>
    <details class="rmx-more"><summary>Quản lý sổ</summary>
      <p class="rmx-status">Sổ tối đa 12.000 ký tự, khoảng 6.000 token. Tắt sổ vẫn giữ nội dung.</p>
      <div class="rmx-actions">
        <button type="button" id="rmx-reload">Tải lại chat</button>
        <button type="button" id="rmx-disable">Tắt sổ</button>
        <button type="button" id="rmx-enable">Bật lại</button>
        <button type="button" id="rmx-clear" class="rmx-danger">Xóa sổ…</button>
      </div>
    </details>`;

  function mountPanel(hostElement, app) {
    const section = document.createElement('details');
    section.className = 'rmx-panel';
    section.innerHTML = panelMarkup;
    hostElement.append(section);
    const $ = id => section.querySelector('#rmx-' + id);
    const reader = bindReader($);
    const from = $('from'), to = $('to'), profile = $('profile');
    const autoHide = $('autoHide'), keepRecent = $('keepRecent');
    const hideOnApprove = $('hideOnApprove');
    const requestTokenMode = $('requestTokenMode'), customRequestTokens = $('customRequestTokens');
    let pendingRange = false;
    let displayedChat;
    async function run(fn) {
      $('error').hidden = true;
      try { await fn(); } catch (err) {
        if (err.code === 'EPOCH_STALE') return;
        $('error').textContent = err.detail || ERROR_TEXT[err.code] || err.message || 'Không thể cập nhật sổ.';
        $('error').hidden = false;
      }
    }
    function discard() {
      return !reader.dirty() || root.confirm('Bỏ thay đổi chưa lưu trong bản nháp?');
    }
    function lines(target, tag, values) {
      target.textContent = '';
      for (const text of values) {
        const item = document.createElement(tag);
        item.textContent = text;
        target.append(item);
      }
    }
    function render(vm) {
      if (displayedChat !== vm.chatKey) {
        displayedChat = vm.chatKey;
        pendingRange = false;
        $('error').hidden = true;
        reader.finish();
      }
      $('tag').textContent = vm.status === 'ready' ? 'Đang dùng' : vm.status === 'disabled' ? 'Đã tắt' : '';
      $('chat').textContent = $('chat').title = vm.chatLine;
      $('statusLine').textContent = vm.scopeLine;
      if (profile.options.length !== vm.profileOptions.length + 1 || vm.profileOptions.some((p, i) =>
          profile.options[i + 1].value !== p.id || profile.options[i + 1].textContent !== p.label)) {
        profile.replaceChildren(new Option('Chọn profile riêng', ''));
        for (const p of vm.profileOptions) profile.append(new Option(p.label, p.id));
      }
      profile.value = vm.profileId;
      requestTokenMode.value = vm.requestTokenMode;
      requestTokenMode.disabled = vm.busy;
      $('customRequestTokenField').hidden = vm.requestTokenMode !== 'custom';
      customRequestTokens.value = String(vm.customRequestTokens);
      customRequestTokens.disabled = vm.busy || vm.requestTokenMode !== 'custom';
      autoHide.checked = vm.autoHide;
      autoHide.disabled = vm.busy;
      hideOnApprove.checked = vm.hideOnApprove;
      hideOnApprove.disabled = vm.busy;
      keepRecent.value = String(vm.keepRecent);
      keepRecent.disabled = vm.busy || !vm.autoHide;
      $('profileHint').textContent = vm.profileOk ? 'Dùng riêng cho ký ức.' : vm.profileText;
      $('profileHint').dataset.ok = vm.profileOk ? '1' : '0';
      $('replace').checked = vm.mode === 'replace';
      $('extend').checked = vm.mode === 'extend';
      if (!pendingRange) { from.value = vm.from; to.value = vm.to; }
      $('total').textContent = vm.total + ' tin';
      $('selection').textContent = pendingRange ? 'Phạm vi chưa áp dụng' : vm.selection;
      lines($('summary'), 'li', vm.lines);
      lines($('notes'), 'p', vm.notes.filter(n => n !== vm.profileText));
      $('diag').hidden = !vm.diagnostic;
      if (vm.diagnostic) {
        lines($('diagLines'), 'li', vm.diagnostic.lines);
        $('diagHead').textContent = vm.diagnostic.head + (vm.diagnostic.tail ? ' … ' + vm.diagnostic.tail : '');
      }
      for (const control of [from, to, profile, $('replace'), $('extend'), $('applyScope'), $('reload'), $('disable'), $('enable'), $('clear')]) {
        control.disabled = vm.busy;
      }
      $('generate').disabled = !vm.buttons.generate.enabled;
      $('generate').textContent = vm.busy ? 'Đang xử lý…' : vm.hasDraft ? 'Tạo lại bằng AI' : 'Tạo bản nháp bằng AI';
      $('generate').title = vm.buttons.generate.reason;
      $('approve').disabled = pendingRange || !vm.buttons.approve.enabled;
      $('approve').title = vm.buttons.approve.reason;
      $('disable').hidden = !vm.hasDoc || !vm.buttons.disable.enabled;
      $('enable').hidden = !vm.hasDoc || !vm.buttons.enable.enabled;
      $('clear').hidden = !vm.buttons.clear.enabled;
      reader.update(vm.currentMarkdown, vm.draftText, vm.buttons.manual.enabled);
    }
    function applyScope() {
      if (from.validity.badInput || to.validity.badInput || !from.validity.valid || !to.validity.valid ||
          (!from.value !== !to.value) || Number(from.value) > Number(to.value) ||
          Number(from.value) < 0 || Number(to.value) >= app.view().total) {
        throw new Error('Nhập đủ hai số tin theo thứ tự (số tin bắt đầu từ 0), hoặc để trống cả hai.');
      }
      const mode = $('extend').checked ? 'extend' : 'replace';
      if (mode === 'extend' && !app.view().hasDoc) throw new Error('Duyệt sổ đầu tiên trước khi bổ sung.');
      pendingRange = false;
      reader.finish();
      app.setScope({ mode, from: from.value, to: to.value });
    }
    autoHide.addEventListener('change', () => run(() => app.setAutoHide(autoHide.checked, app.view().keepRecent)));
    requestTokenMode.addEventListener('change', () => run(() => app.setRequestTokenLimit(requestTokenMode.value)));
    customRequestTokens.addEventListener('change', () => run(() =>
      app.setRequestTokenLimit('custom', customRequestTokens.valueAsNumber)));
    hideOnApprove.addEventListener('change', () => run(() => app.setHideOnApprove(hideOnApprove.checked)));
    keepRecent.addEventListener('change', () => run(() => {
      if (!validKeep(keepRecent.valueAsNumber)) {
        keepRecent.value = String(app.view().keepRecent);
        throw new Error('Số tin cần giữ phải là số nguyên từ 0 trở lên.');
      }
      app.setAutoHide(autoHide.checked, keepRecent.valueAsNumber);
    }));
    profile.addEventListener('change', () => run(() => {
      if (discard()) app.setProfile(profile.value);
      else render(app.view());
    }));
    for (const input of [from, to]) input.addEventListener('input', () => {
      pendingRange = true;
      $('selection').textContent = 'Phạm vi chưa áp dụng';
      $('approve').disabled = true;
    });
    for (const radio of [$('replace'), $('extend')]) radio.addEventListener('change', () => {
      run(() => { if (discard()) applyScope(); });
      render(app.view());
    });
    $('applyScope').addEventListener('click', () => run(() => { if (discard()) applyScope(); }));
    $('generate').addEventListener('click', () => run(async () => {
      if (!discard()) return;
      if (requestTokenMode.value === 'custom' && !validTokenCount(customRequestTokens.valueAsNumber)) {
        throw A.fail('INVALID_TOKEN_LIMIT');
      }
      if (pendingRange) applyScope();
      reader.finish();
      await app.generate();
      reader.select('draft');
      $('compare').scrollIntoView({ block: 'nearest' });
    }));
    $('saveEdit').addEventListener('click', () => run(() => {
      app.setDraftManual($('draft').value);
      reader.finish();
      render(app.view());
    }));
    $('approve').addEventListener('click', () => run(() => {
      if (pendingRange || reader.dirty()) throw new Error('Áp dụng phạm vi và lưu bản sửa trước khi duyệt.');
      return app.approve();
    }));
    $('reload').addEventListener('click', () => run(() => {
      if (discard()) { pendingRange = false; app.refresh(); }
    }));
    $('disable').addEventListener('click', () => run(() => app.disable()));
    $('enable').addEventListener('click', () => run(() => app.enable()));
    $('clear').addEventListener('click', () => run(() => {
      if (root.confirm('Xóa sổ và bản nháp của chat này? Tin nhắn vẫn được giữ.')) return app.clear();
    }));
    const unsubscribe = app.subscribe(render);
    return () => { unsubscribe(); section.remove(); };
  }

  // getContext() returns a snapshot; character, persona and metadata change between chats.
  function bridge(context) {
    const current = typeof context === 'function' ? context : () => context;
    const A = loadAdapter();
    function getChatMeta() {
      const c = current();
      const kind = c.groupId ? 'group' : 'solo';
      const chatId = String(c.getCurrentChatId?.() ?? c.chatId ?? '');
      const card = kind === 'solo' ? c.characters?.[c.characterId] : null;
      const character = card?.name || (kind === 'group' ? 'Nhóm' : 'Chưa chọn nhân vật');
      const characterKey = card?.avatar ? 'char:' + card.avatar : '';
      const chatKey = characterKey && chatId && c.chatMetadata ? 'solo:' + characterKey + ':' + chatId : '';
      return {
        kind, chatKey, characterKey, character, persona: c.name1 || '',
        owner: c.chatMetadata?.integrity || chatKey,
        label: character + (chatId ? ' · ' + chatId : ''),
      };
    }

    function getProfiles() {
      const c = current();
      const settings = c.extensionSettings;
      const list = settings.connectionManager?.profiles;
      if (settings.disabledExtensions?.includes('connection-manager') || !Array.isArray(list) ||
          typeof c.ConnectionManagerRequestService?.sendRequest !== 'function') throw A.fail('PROFILE_LIST_UNAVAILABLE');
      return list.map(p => {
        const route = c.CONNECT_API_MAP?.[p.api];
        const chatCompletion = p.mode === 'tc' ? false : c.CONNECT_API_MAP
          ? route?.selected === 'openai' && !!route.source : undefined;
        const custom = (route?.source || p.api) === 'custom';
        // Do not let ST fall back to the active profile's key or custom endpoint.
        const incomplete = !p.model || !p['secret-id'] || (custom && !p['api-url']?.trim());
        return { id: p.id, name: p.name, api: p.api, chatCompletion, incomplete };
      });
    }

    return {
      getChatMeta, getProfiles,
      readChat: () => current().chat || [],
      getChatProfileId: () => current().extensionSettings.connectionManager?.selectedProfile,
      getPrompt: () => current().extensionPrompts?.if_memory_book?.value,
      canUseTools: () => current().isToolCallingSupported?.() === true,
      getSettings: () => current().extensionSettings.ifMemoryBook || {},
      saveSettings(patch) {
        const c = current();
        c.extensionSettings.ifMemoryBook = { ...c.extensionSettings.ifMemoryBook, ...patch };
        c.saveSettingsDebounced();
      },
      async request(id, messages, signal) {
        let result;
        try {
          // The note alone may reach 6000 tokens, so the reply budget needs
          // headroom or the JSON is cut mid-string and cannot be parsed.
          result = await current().ConnectionManagerRequestService.sendRequest(id, messages, 8192,
            { stream: false, signal, extractData: true, includePreset: false, includeInstruct: false });
        } catch {
          throw A.fail(signal.aborted ? 'EPOCH_STALE' : 'REQUEST_FAILED');
        }
        if (typeof result?.content !== 'string') throw A.fail('INVALID_RESULT');
        return result.content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
      },
      loadDoc(key) {
        return key && key === getChatMeta().chatKey ? current().chatMetadata.ifMemoryBook : null;
      },
      async saveDoc(key, doc) {
        const c = current();
        const meta = getChatMeta();
        if (!key || key !== meta.chatKey || !c.chatMetadata || typeof c.saveMetadata !== 'function') throw A.fail('SAVE_FAILED');
        const metadata = c.chatMetadata;
        const previous = metadata.ifMemoryBook;
        if (doc) metadata.ifMemoryBook = { ...doc, owner: meta.owner };
        else delete metadata.ifMemoryBook;
        try {
          await c.saveMetadata();
        } catch {
          if (previous === undefined) delete metadata.ifMemoryBook;
          else metadata.ifMemoryBook = previous;
          throw A.fail('SAVE_FAILED');
        }
      },
      async hideMessages(key, owner, rows) {
        const expected = new Map(rows.map(row => [row.index, row]));
        for (const [from, to] of A.ranges(rows)) {
          const meta = getChatMeta();
          const c = current();
          if (meta.chatKey !== key || meta.owner !== owner) throw A.fail('EPOCH_STALE');
          const actual = A.buildScope(A.readChatMessages(c.chat.slice(from, to + 1))).rows;
          if (actual.length !== to - from + 1 ||
              actual.some((row, offset) => row.hidden || row.hash !== expected.get(from + offset)?.hash)) {
            throw A.fail('STALE');
          }
          const range = from === to ? String(from) : from + '-' + to;
          const result = await c.executeSlashCommandsWithOptions('/hide ' + range, { handleParserErrors: false });
          if (result?.isAborted || result?.isError ||
              actual.some((_, offset) => c.chat[from + offset]?.is_system !== true)) {
            throw A.fail('HIDE_FAILED');
          }
        }
      },
      setPrompt(text) {
        // ST 1.19.1: IN_PROMPT = 0, depth 0, no World Info scan, SYSTEM = 0.
        current().setExtensionPrompt('if_memory_book', text, 0, 0, false, 0);
      },
    };
  }

  function connect(context, app) {
    const { eventSource, eventTypes } = context;
    const subscriptions = [];
    function on(names, fn) {
      for (const name of names) {
        const type = eventTypes[name];
        if (type == null) continue;
        eventSource.on(type, fn);
        subscriptions.push([type, fn]);
      }
    }
    on(['CHAT_CHANGED', 'CHAT_CREATED', 'GROUP_CHAT_CREATED', 'CHAT_RENAMED'], app.refresh);
    on(['MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPE_DELETED',
      'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED'], app.markSourcesChanged);
    on(['GENERATION_AFTER_COMMANDS'], app.beforeGeneration);
    on(['GENERATION_ENDED', 'GENERATION_STOPPED'], () => app.beforeGeneration());
    on(['CONNECTION_PROFILE_CREATED', 'CONNECTION_PROFILE_UPDATED', 'CONNECTION_PROFILE_DELETED',
      'CONNECTION_PROFILE_LOADED', 'APP_READY'], app.refreshProfiles);
    root.ifMemoryBookAutoHide = app.intercept;
    return () => {
      if (root.ifMemoryBookAutoHide === app.intercept) delete root.ifMemoryBookAutoHide;
      for (const [type, fn] of subscriptions) eventSource.removeListener(type, fn);
    };
  }

  async function boot() {
    // prompt.js first: core.js reads it on load.
    await import('./prompt.js');
    await import('./lib/core.js');
    await import('./lib/adapter.js');
    const current = () => root.SillyTavern.getContext();
    const target = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!target || target.querySelector('.rmx-panel')) return;
    const host = bridge(current);
    const app = createApp(host);
    app.refresh();
    const unmount = mountPanel(target, app);
    const disconnect = connect(current(), app);
    return () => { disconnect(); unmount(); host.setPrompt(''); };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createApp, mountPanel, bridge, connect, version: VERSION };
  } else if (typeof document !== 'undefined') {
    const start = () => boot().catch(() => console.error('[IF-MemoryBook] Không thể tải extension.'));
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
