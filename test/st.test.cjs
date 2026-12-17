'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const entry = require('../index.js');
const { makeMessages, sampleMarkdown } = require('./support.cjs');

function fixture() {
  const requests = [], prompts = [], saves = [];
  const manager = { selectedProfile: 'main', profiles: ['main', 'memory'].map(id => ({
    id, name: id, mode: 'cc', api: 'oai', model: 'mock', 'secret-id': 'ref-' + id,
  })) };
  let ctx = {
    extensionSettings: { connectionManager: manager, disabledExtensions: [] },
    CONNECT_API_MAP: { oai: { selected: 'openai', source: 'openai' }, custom: { selected: 'openai', source: 'custom' } },
    name1: 'Kha', characterId: '0', characters: [{ name: 'Miên', avatar: 'mien.png' }],
    chatMetadata: { integrity: 'a' }, chat: makeMessages(5, { systemAt: 2 }), chatId: 'first',
    getCurrentChatId() { return ctx.chatId; },
    saveSettingsDebounced() {},
    async saveMetadata() { saves.push(structuredClone(ctx.chatMetadata)); },
    extensionPrompts: {},
    isToolCallingSupported: () => true,
    setExtensionPrompt(...args) {
      prompts.push(args);
      ctx.extensionPrompts[args[0]] = { value: args[1] };
    },
    ConnectionManagerRequestService: {
      async sendRequest(...args) {
        requests.push(args);
        const { events, oldRanges } = JSON.parse(args[1][1].content);
        const indices = events.map(e => e.index);
        const previous = oldRanges.length ? ` Previous obligation settled (#${oldRanges[0][0]}).` : '';
        return { content: JSON.stringify({ indices, markdown: sampleMarkdown(indices[0]) + previous, complete: true }) };
      },
    },
  };
  const host = entry.bridge(() => ctx);
  const app = entry.createApp(host);
  app.refresh();
  app.setProfile('memory');
  return { app, manager, requests, saves, get ctx() { return ctx; }, get prompt() { return prompts.at(-1); },
    switchTo(next) { ctx = { ...ctx, ...next }; app.refresh(); } };
}

// ST 1.19.1 reindexes shallow copies after filtering system messages and swipe.
function promptCopy(ctx, type = 'normal') {
  const rows = ctx.chat.filter(m => !m.is_system || (ctx.isToolCallingSupported() && Array.isArray(m.extra?.tool_invocations)));
  if (type === 'swipe') rows.pop();
  return rows.map((m, index) => ({ ...m, mes: 'regex: ' + m.mes, index }));
}

function send(f, type = 'normal') {
  f.app.beforeGeneration(type);
  const rows = promptCopy(f.ctx, type);
  f.app.intercept(rows, 8192, null, type);
  return rows.map(m => m.index);
}

test('Auto Hide: hook của ST chỉ lọc sau duyệt, giữ 10 tin gần nhất và không ghi chat', async () => {
  const f = fixture();
  f.switchTo({ chat: makeMessages(13) });
  const original = structuredClone(f.ctx.chat);
  await f.app.generate();
  assert.equal(send(f).length, 13);
  await f.app.approve();
  const key = require('../manifest.json').generate_interceptor;
  const disconnect = entry.connect({ eventTypes: {} }, f.app);
  try {
    assert.equal(typeof globalThis[key], 'function');
    const rows = promptCopy(f.ctx);
    globalThis[key](rows, 8192, null, 'normal');
    assert.deepEqual(rows.map(m => m.index), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    globalThis[key](f.ctx.chat, 8192, null, 'normal');
    assert.deepEqual(f.ctx.chat, original);
  } finally { disconnect(); }
  assert.equal(globalThis[key], undefined);
  assert.equal(f.saves.length, 1);
});

test('Auto Hide: đúng nguồn rời rạc sau /hide, giữ tin mới và tool, không lọc khi sổ tắt hoặc xóa', async () => {
  const f = fixture();
  f.app.setScope({ from: 0, to: 0 });
  await f.app.generate();
  f.app.setAutoHide(true, 0);
  await f.app.approve();
  f.app.setScope({ mode: 'extend', from: 3, to: 4 });
  await f.app.generate();
  assert.deepEqual(send(f), [1, 2, 3]);
  await f.app.approve();
  f.ctx.chat.push({ is_system: true, extra: { tool_invocations: [{}] }, mes: 'tool' }, { is_user: true, mes: 'new' });
  const original = structuredClone(f.ctx.chat);
  assert.deepEqual(send(f), [1, 4, 5]);
  f.app.setAutoHide(true, 2);
  assert.deepEqual(send(f), [1, 3, 4, 5]);
  f.app.setAutoHide(false, 0);
  assert.equal(send(f).length, 6);
  assert.ok(f.prompt[1]);
  f.app.setAutoHide(true, 0);
  await f.app.disable();
  assert.equal(send(f).length, 6);
  await f.app.enable();
  assert.deepEqual(send(f), [1, 4, 5]);
  await f.app.clear();
  assert.equal(send(f).length, 6);
  assert.deepEqual(f.ctx.chat, original);
});

test('Auto Hide: giữ ngữ cảnh nếu prompt bị rút, nguồn đổi, tạo lại hoặc bản sao không khớp', async () => {
  const f = fixture();
  f.app.setAutoHide(true, 0);
  await f.app.generate();
  await f.app.approve();
  assert.deepEqual(send(f, 'continue'), [3]);
  assert.deepEqual(send(f, 'swipe'), [0, 1, 2]);
  assert.deepEqual(send(f, 'regenerate'), [0, 1, 2, 3]);
  f.app.beforeGeneration('normal');
  const reordered = promptCopy(f.ctx).reverse();
  f.app.intercept(reordered, 8192, null, 'normal');
  assert.equal(reordered.length, 4);
  const rows = promptCopy(f.ctx);
  f.ctx.extensionPrompts.if_memory_book.value = '';
  f.app.intercept(rows, 8192, null, 'normal');
  assert.equal(rows.length, 4);
  f.app.beforeGeneration('normal');
  f.ctx.chat[0].mes += ' edited';
  f.app.intercept(rows, 8192, null, 'normal');
  assert.equal(rows.length, 4);
  assert.equal(send(f).length, 4);
  assert.equal(f.app.view().status, 'stale');
  assert.equal(f.prompt[1], '');
});

test('Auto Hide: giữ câu hỏi khi vuốt với mức 0, không dùng sổ ở chat khác', async () => {
  const f = fixture();
  f.app.setAutoHide(true, 0);
  f.app.setScope({ from: 0, to: 3 });
  await f.app.generate();
  await f.app.approve();
  assert.deepEqual(send(f), [3]);
  assert.deepEqual(send(f, 'swipe'), [2]);
  f.ctx.chatMetadata = { integrity: 'other' };
  f.ctx.chatId = 'other';
  const rows = promptCopy(f.ctx);
  f.app.intercept(rows, 8192, null, 'normal');
  assert.equal(rows.length, 4);
  assert.equal(f.prompt[1], '');
});

test('Auto Hide: đổi profile không mất thiết lập; giá trị sai không làm ẩn thêm tin', () => {
  const f = fixture();
  assert.equal(f.app.view().autoHide, true);
  assert.equal(f.app.view().keepRecent, 10);
  f.app.setAutoHide(false, 0);
  f.app.setProfile('main');
  f.app.refresh();
  assert.equal(f.app.view().autoHide, false);
  assert.equal(f.app.view().keepRecent, 0);
  f.app.setAutoHide(true, 3);
  assert.equal(f.ctx.extensionSettings.ifMemoryBook.profileId, 'main');
  assert.throws(() => f.app.setAutoHide(true, -1));
  assert.throws(() => f.app.setAutoHide(true, 1.2));
  assert.equal(f.app.view().keepRecent, 3);
  f.ctx.extensionSettings.ifMemoryBook.keepRecent = -1;
  f.app.refresh();
  assert.equal(f.app.view().keepRecent, 10);
});

test('ST: gửi đúng profile, không gửi tin ẩn, chỉ chèn bản đã duyệt và giữ nó khi có tin mới', async () => {
  const f = fixture();
  const chat = structuredClone(f.ctx.chat);
  await f.app.generate();
  assert.equal(f.requests.length, 1);
  const [profile, messages, limit, options] = f.requests[0];
  assert.equal(profile, 'memory');
  assert.ok(limit >= 8192);
  assert.equal(options.includePreset, false);
  assert.equal(options.stream, false);
  assert.deepEqual(JSON.parse(messages[1].content).events.map(e => e.index), [0, 2, 3, 4]);
  assert.equal(f.prompt[1], '');
  assert.equal(f.saves.length, 0);
  await f.app.approve();
  assert.equal(f.saves.length, 1);
  assert.deepEqual(f.ctx.chat, chat);
  assert.equal(f.manager.selectedProfile, 'main');
  assert.equal(f.prompt[2], 0);
  assert.equal(f.prompt[4], false);
  assert.deepEqual(JSON.parse(f.prompt[1].split('\n')[1]).ranges, [[0, 0], [2, 4]]);
  assert.doesNotMatch(JSON.stringify(f.saves), /ref-memory|Tin mẫu số/);
  f.ctx.chat.push({ is_user: true, mes: 'new question' });
  f.app.markSourcesChanged();
  assert.ok(f.prompt[1]);
  f.ctx.chat.push({ mes: 'new reply' });
  f.app.markSourcesChanged();
  f.app.setScope({ mode: 'extend' });
  await f.app.generate();
  const data = JSON.parse(f.requests[1][1][1].content);
  assert.equal(data.markdown, sampleMarkdown(0));
  assert.deepEqual(data.events.map(e => e.index), [5, 6]);
  await f.app.approve();
  assert.equal(f.app.state().doc.sources.length, 6);
  await f.app.disable();
  assert.equal(f.prompt[1], '');
  await f.app.enable();
  assert.ok(f.prompt[1]);
  f.ctx.chat[2].is_system = true;
  f.app.beforeGeneration();
  assert.ok(f.prompt[1]);
  assert.equal(f.app.view().status, 'ready');
  await f.app.clear();
  assert.equal(f.app.view().hasDoc, false);
});

test('ST: sổ đã duyệt vẫn bổ sung được sau khi /hide rồi tải lại chat', async () => {
  const f = fixture();
  await f.app.generate();
  await f.app.approve();
  const original = structuredClone(f.ctx.chatMetadata.ifMemoryBook);
  for (const source of original.sources) f.ctx.chat[source.index].is_system = true;
  f.ctx.chat.push(
    { mes: 'Hidden outside the approved note', is_system: true },
    { mes: 'New question', is_user: true },
    { mes: 'New reply' },
  );
  f.app.refresh();
  assert.equal(f.app.view().status, 'ready');
  assert.ok(f.prompt[1]);
  f.app.setScope({ mode: 'extend', from: 0, to: 7 });
  await f.app.generate();
  const data = JSON.parse(f.requests[1][1][1].content);
  assert.equal(data.markdown, original.markdown);
  assert.deepEqual(data.oldRanges, [[0, 0], [2, 4]]);
  assert.deepEqual(data.events.map(event => event.index), [6, 7]);
  await f.app.approve();
  assert.deepEqual(f.app.state().doc.sources.slice(0, original.sources.length), original.sources);

  f.ctx.chat[2].is_system = false;
  f.app.refresh();
  assert.equal(f.app.view().status, 'ready');
  f.ctx.chat[2].is_system = true;
  f.ctx.chat[2].swipe_id++;
  f.app.refresh();
  assert.equal(f.app.view().status, 'stale');
  assert.equal(f.prompt[1], '');
  f.ctx.chat[2].swipe_id--;
  f.ctx.chat[2].mes += ' (edited)';
  f.app.refresh();
  assert.equal(f.app.view().status, 'stale');
});

test('ST: tùy chọn Hide sau duyệt lưu sổ trước và chỉ Hide tin mới đã duyệt', async () => {
  const f = fixture();
  const commands = [];
  assert.equal(f.app.view().hideOnApprove, false);
  f.app.setHideOnApprove(true);
  f.app.refresh();
  assert.equal(f.app.view().hideOnApprove, true);
  f.ctx.executeSlashCommandsWithOptions = async command => {
    commands.push(command);
    const [, from, to = from] = command.match(/^\/hide (\d+)(?:-(\d+))?$/);
    const saved = f.saves.at(-1).ifMemoryBook.sources;
    for (let index = Number(from); index <= Number(to); index++) {
      assert.ok(saved.some(source => source.index === index));
      f.ctx.chat[index].is_system = true;
    }
  };
  const original = structuredClone(f.ctx.chat);
  await f.app.generate();
  assert.deepEqual(commands, []);
  assert.deepEqual(f.ctx.chat, original);
  await f.app.approve();
  assert.deepEqual(commands, ['/hide 0', '/hide 2-4']);
  assert.equal(f.app.view().status, 'ready');
  assert.ok(f.prompt[1]);

  f.ctx.chat.push({ mes: 'New question', is_user: true }, { mes: 'New reply' });
  f.app.markSourcesChanged();
  await f.app.generate();
  await f.app.approve();
  assert.deepEqual(commands, ['/hide 0', '/hide 2-4', '/hide 5-6']);
  assert.equal(f.app.view().status, 'ready');
});

test('ST: lưu lỗi không Hide, Hide lỗi vẫn giữ sổ đã duyệt', async () => {
  const f = fixture();
  let attempted = 0;
  const saveMetadata = f.ctx.saveMetadata;
  f.ctx.saveMetadata = async () => { throw new Error('Save failed'); };
  f.ctx.executeSlashCommandsWithOptions = async () => {
    attempted++;
    throw new Error('Hide failed');
  };
  f.app.setHideOnApprove(true);
  await f.app.generate();
  await assert.rejects(f.app.approve(), { code: 'SAVE_FAILED' });
  assert.equal(attempted, 0);
  f.ctx.saveMetadata = saveMetadata;
  await f.app.approve();
  assert.equal(attempted, 1);
  assert.equal(f.app.view().status, 'ready');
  assert.match(f.app.view().notes.join(' '), /chưa Hide đủ/);
  assert.equal(f.saves.length, 1);
});

test('ST: ngữ cảnh mới, đổi tên, nhánh trước/sau nguồn, chat tạm và nhóm', async () => {
  const f = fixture();
  await f.app.generate();
  await f.app.approve();
  const parent = f.ctx;
  const snapshot = structuredClone(f.saves[0]);
  f.switchTo({ chatId: 'renamed', chatMetadata: structuredClone(snapshot) });
  assert.ok(f.prompt[1]);
  f.switchTo({ chatId: 'branch', chatMetadata: { ...structuredClone(snapshot), main_chat: 'renamed', integrity: 'b' }, chat: parent.chat.slice(0, 3) });
  assert.equal(f.prompt[1], '');
  assert.equal(f.app.view().currentMarkdown, '');
  f.switchTo({ chatId: 'other swipe', chatMetadata: { ...structuredClone(snapshot), integrity: 'c' }, chat: [...parent.chat.slice(0, 4), { mes: 'other' }] });
  assert.equal(f.app.view().hasDoc, false);
  f.switchTo({ chatId: 'full branch', chatMetadata: { ...structuredClone(snapshot), integrity: 'd' }, chat: structuredClone(parent.chat) });
  assert.ok(f.prompt[1]);
  await f.app.clear();
  f.switchTo(parent);
  assert.ok(f.prompt[1]);
  f.switchTo({ chatId: undefined, characterId: undefined });
  assert.equal(f.prompt[1], '');
  assert.equal(f.app.view().hasDoc, false);
  await assert.rejects(f.app.generate(), { code: 'NO_SOURCE' });
  f.switchTo({ ...parent, groupId: 'group' });
  assert.equal(f.prompt[1], '');
  await assert.rejects(f.app.generate(), { code: 'GROUP_UNSUPPORTED' });
  assert.equal(f.requests.length, 1);
});

test('ST: từ chối profile không tách biệt, thiếu cấu hình, bị tắt hoặc thay đổi giữa chừng', async () => {
  const f = fixture();
  f.manager.selectedProfile = 'memory';
  await assert.rejects(f.app.generate(), { code: 'PROFILE_SAME_AS_CHAT' });
  f.manager.selectedProfile = 'main';
  const profile = f.manager.profiles[1];
  profile.api = 'custom';
  await assert.rejects(f.app.generate(), { code: 'PROFILE_INCOMPLETE' });
  profile.api = 'oai';
  f.ctx.extensionSettings.disabledExtensions.push('connection-manager');
  await assert.rejects(f.app.generate(), { code: 'PROFILE_LIST_UNAVAILABLE' });
  f.ctx.extensionSettings.disabledExtensions.length = 0;
  assert.equal(f.requests.length, 0);
  await f.app.generate();
  f.manager.profiles.pop();
  f.app.refreshProfiles();
  assert.equal(f.app.view().buttons.approve.enabled, false);
  await assert.rejects(f.app.approve());
  assert.equal(f.saves.length, 0);
});

test('ST: chỉ nhận JSON hoàn chỉnh, không để lỗi nhà cung cấp lọt ra UI, không tự gọi lại', async () => {
  const f = fixture();
  const service = f.ctx.ConnectionManagerRequestService;
  let calls = 0;
  service.sendRequest = async () => { calls++; throw new Error('private detail'); };
  await assert.rejects(f.app.generate(), { code: 'REQUEST_FAILED', message: 'REQUEST_FAILED' });
  assert.equal(calls, 1);
  service.sendRequest = async () => ({ content: '{"complete":false}' });
  await assert.rejects(f.app.generate(), { code: 'INVALID_RESULT' });
  assert.equal(f.app.view().busy, false);
  assert.equal(f.app.view().hasDraft, false);
  assert.equal(f.saves.length, 0);
});

test('ST: giữ lại phản hồi hỏng để chỉ đúng chỗ cắt, và xoá khi thử lại', async () => {
  const f = fixture();
  const service = f.ctx.ConnectionManagerRequestService;
  const indices = [0, 2, 3, 4];
  const truncated = '{"indices":[0,2,3,4],"markdown":"## Voice & Ties\\nA part';
  service.sendRequest = async () => ({ content: truncated });
  await assert.rejects(f.app.generate(), { code: 'INVALID_RESULT' });
  const diag = f.app.view().diagnostic;
  assert.equal(diag.code, 'INVALID_RESULT');
  assert.equal(diag.shape, 'JSON hỏng giữa chừng');
  assert.equal(diag.truncated, true);
  assert.equal(diag.chars, truncated.length);
  assert.equal(diag.expected, indices.length);
  assert.match(diag.head, /^\{"indices"/);
  assert.equal(diag.lines.some(l => /thiếu "complete": true/.test(l)), true);

  service.sendRequest = async () => ({ content: JSON.stringify({ indices, markdown: sampleMarkdown(0), complete: true }) });
  await f.app.generate();
  assert.equal(f.app.view().diagnostic, null);
  assert.equal(f.app.view().hasDraft, true);
});

test('ST: báo rõ khi model trả lời bằng lời thay vì JSON', async () => {
  const f = fixture();
  f.ctx.ConnectionManagerRequestService.sendRequest = async () => ({ content: 'I cannot help with that.' });
  await assert.rejects(f.app.generate(), { code: 'INVALID_RESULT' });
  const diag = f.app.view().diagnostic;
  assert.equal(diag.shape, 'không phải JSON');
  assert.equal(diag.indices, null);
  assert.match(diag.head, /cannot help/);
});

test('ST: không dùng lại prompt trong lúc tắt sổ, khôi phục sổ khi lưu thất bại', async () => {
  const f = fixture();
  await f.app.generate();
  await f.app.approve();
  const saved = f.prompt[1];
  const pending = Promise.withResolvers();
  f.ctx.saveMetadata = () => pending.promise;
  const disabling = f.app.disable();
  assert.equal(f.prompt[1], '');
  f.app.beforeGeneration('normal');
  assert.equal(f.prompt[1], '');
  pending.reject(new Error('storage unavailable'));
  await assert.rejects(disabling, { code: 'SAVE_FAILED' });
  assert.equal(f.prompt[1], saved);
  assert.equal(f.ctx.chatMetadata.ifMemoryBook.enabled, true);
});

test('ST: không dùng ghi chú của chat khác dù đổi chat không phát sự kiện', async () => {
  const f = fixture();
  await f.app.generate();
  await f.app.approve();
  f.ctx.chatMetadata = { integrity: 'unrelated' };
  await assert.rejects(f.app.disable(), { code: 'DRAFT_STALE' });
  assert.equal(f.ctx.chatMetadata.ifMemoryBook, undefined);
  assert.equal(f.prompt[1], '');
});

test('ST: phản hồi muộn không thể thay bản nháp ở chat khác', async () => {
  const f = fixture();
  const service = f.ctx.ConnectionManagerRequestService;
  const reply = Promise.withResolvers();
  service.sendRequest = () => reply.promise;
  const pending = f.app.generate();
  f.switchTo({ chatId: 'second', chatMetadata: { integrity: 'second' } });
  reply.resolve({ content: '{}' });
  await assert.rejects(pending, { code: 'EPOCH_STALE' });
  assert.equal(f.app.view().hasDraft, false);
  assert.equal(f.prompt[1], '');
});
