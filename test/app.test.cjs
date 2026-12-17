'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const entry = require('../index.js');
const { makeHost, sampleMarkdown } = require('./support.cjs');

function setup(options) {
  const host = makeHost(options);
  const app = entry.createApp(host);
  app.refresh();
  app.setProfile('p-mem');
  return { host, app };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

test('chưa chọn profile không phát sinh yêu cầu', async () => {
  const { host, app } = setup();
  app.setProfile('');
  assert.equal(app.view().buttons.generate.enabled, false);
  await assert.rejects(app.generate(), { code: 'PROFILE_REQUIRED' });
  assert.deepEqual(host.requests, []);
  assert.deepEqual(host.calls, []);
});

test('profile riêng: chọn Memory hợp lệ, trùng chat bị chặn, profile biến mất bị chặn', async () => {
  const { host, app } = setup();
  app.setProfile('p-mem');
  assert.equal(app.view().profileOk, true);
  assert.match(app.view().profileText, /Profile Memory/);
  assert.equal(host.state.settings.profileId, 'p-mem');
  assert.equal(JSON.stringify(app.view()).includes('secret-id'), false);

  const reloaded = entry.createApp(host);
  reloaded.refresh();
  assert.equal(reloaded.view().profileId, 'p-mem');
  assert.equal(reloaded.view().profileOk, true);

  app.setProfile('p-chat');
  assert.equal(app.view().profileOk, false);
  assert.match(app.view().profileText, /trùng profile của chat/);

  app.setProfile('p-gone');
  assert.equal(app.view().profileOk, false);
  assert.match(app.view().profileText, /không còn/);

  host.state.profiles = 'throw';
  app.refresh();
  assert.equal(app.view().profileOk, false);
  assert.match(app.view().profileText, /Không đọc được danh sách profile/);
  assert.deepEqual(host.calls, []);
});

test('tạo nháp bằng profile riêng không lưu, duyệt mới lưu đúng chat và không sửa tin', async () => {
  const { host, app } = setup();
  const before = clone(host.state.messages);
  const ref = host.state.messages;
  app.setProfile('p-mem');
  app.setScope({ mode: 'replace', from: 30, to: 59 });

  const preview = await app.generate();
  assert.equal(preview.plan.eventCount, 29);
  assert.equal(app.view().draftSource, 'model');
  assert.equal(app.view().status, 'empty');
  assert.deepEqual(host.calls, []);
  assert.match(app.view().draftText, /## Open & Off-Page/);
  assert.match(app.view().notes.join('\n'), /Kiểm tra bản nháp/);

  const saved = await app.approve();
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, '1');
  assert.equal(app.view().status, 'ready');
  assert.equal(host.calls.length, 1);
  assert.equal(host.calls[0].key, 'solo:chat-a');
  const doc = host.calls[0].doc;
  assert.equal(doc.author, 'model');
  assert.equal(doc.enabled, true);
  assert.equal(doc.sources.length, 29);
  assert.equal(doc.sources.some((s) => s.index === 41), false);
  assert.equal(JSON.stringify(doc).includes('secret'), false);
  assert.equal(JSON.stringify(doc).includes('url'), false);

  assert.equal(host.state.messages, ref);
  assert.deepEqual(host.state.messages, before);
});

test('mỗi chat một sổ: đổi chat thấy sổ riêng, quay lại khôi phục đúng sổ cũ', async () => {
  const { host, app } = setup();
  app.setProfile('p-mem');
  app.setScope({ mode: 'replace', from: 0, to: 29 });
  await app.generate();
  await app.approve();
  const markdownA = app.view().currentMarkdown;
  assert.ok(markdownA.length > 0);

  host.setChat('chat-b');
  app.refresh();
  assert.equal(app.view().status, 'empty');
  assert.equal(app.view().currentMarkdown, '');
  assert.equal(app.view().chatLine.includes('chat-b'), true);

  host.setChat('chat-a');
  app.refresh();
  assert.equal(app.view().profileId, 'p-mem');
  assert.equal(app.view().status, 'ready');
  assert.equal(app.view().currentMarkdown, markdownA);
  assert.equal(host.calls.length, 1);
});

test('sửa nguồn sau xem trước làm nháp cũ và chặn duyệt, không ghi gì', async () => {
  const { host, app } = setup();
  app.setScope({ mode: 'replace', from: 0, to: 29 });
  await app.generate();
  assert.equal(app.view().draftSource, 'model');

  host.state.messages[4].mes += ' (đã sửa)';
  app.markSourcesChanged();
  assert.equal(app.view().notes.some((n) => n.includes('Nguồn đã đổi')), true);
  await assert.rejects(app.approve(), { code: 'DRAFT_STALE' });
  assert.deepEqual(host.calls, []);
  assert.equal(app.view().status, 'empty');
});

test('đổi nguồn ngầm trong lúc chờ phải bỏ phản hồi', async () => {
  const { host, app } = setup();
  const response = app.generate();
  host.state.messages[4].mes += ' (đổi)';
  await assert.rejects(response, { code: 'DRAFT_STALE' });
  assert.equal(app.view().hasDraft, false);
  assert.deepEqual(host.calls, []);
});

test('không tạo hai yêu cầu song song', async () => {
  const { app, host } = setup();
  const response = app.generate();
  assert.equal(app.view().busy, true);
  await assert.rejects(app.generate(), { code: 'BUSY' });
  await response;
  assert.equal(host.requests.length, 1);
});

test('sửa tay phải lưu trước khi duyệt và được đánh dấu nguồn manual', async () => {
  const { host, app } = setup();
  app.setScope({ mode: 'replace', from: 0, to: 29 });
  await app.generate();
  const manual = sampleMarkdown(2);
  app.setDraftManual(manual);
  assert.equal(app.view().draftSource, 'manual');
  const saved = await app.approve();
  assert.equal(saved.ok, true);
  const doc = host.calls[0].doc;
  assert.equal(doc.author, 'manual');
  assert.equal(doc.markdown, manual);
  assert.equal(doc.sources.length, 30);
});

test('tắt giữ nội dung, bật lại dùng lại, xóa rỗng nhưng không đụng tin nhắn', async () => {
  const { host, app } = setup();
  const before = clone(host.state.messages);
  app.setScope({ mode: 'replace', from: 0, to: 29 });
  await app.generate();
  await app.approve();
  const markdown = app.view().currentMarkdown;

  await app.disable();
  assert.equal(app.view().status, 'disabled');
  assert.equal(app.view().currentMarkdown, markdown);
  assert.equal(host.calls[1].doc.enabled, false);
  assert.equal(host.calls[1].doc.markdown, markdown);

  await app.enable();
  assert.equal(app.view().status, 'ready');

  await app.clear();
  assert.equal(app.view().status, 'empty');
  assert.equal(app.view().currentMarkdown, '');
  assert.equal(host.calls[3].doc, null);
  assert.deepEqual(host.state.messages, before);
});

test('lưu lỗi không đổi trạng thái trong bộ nhớ và không tạo sổ dở', async () => {
  const { host, app } = setup();
  app.setScope({ mode: 'replace', from: 0, to: 29 });
  await app.generate();
  host.state.failSave = true;
  await assert.rejects(app.approve(), { code: 'SAVE_FAILED' });
  assert.equal(app.view().status, 'empty');
  assert.equal(app.view().hasDraft, true);
  assert.equal(host.calls.length, 0);
});

test('gói tin dự kiến vượt 1 MiB bị chặn trước khi lưu', async () => {
  const big = [];
  big.push({ is_user: false, is_system: false, mes: 'A'.repeat(400000), extra: {}, swipe_id: 0 });
  big.push({ is_user: true, is_system: false, mes: 'B'.repeat(400000), extra: {}, swipe_id: 0 });
  big.push({ is_user: false, is_system: false, mes: 'C'.repeat(400000), extra: {}, swipe_id: 0 });
  const { host, app } = setup({ messages: big });
  app.setScope({ mode: 'replace' });
  await assert.rejects(app.generate(), { code: 'REQUEST_TOO_LARGE' });
  assert.deepEqual(host.requests, []);
  assert.deepEqual(host.calls, []);
});

test('áp dụng trần 120k, 150k và giá trị tự nhập; nhớ cấu hình sau tải lại', async () => {
  const messages = [{ mes: 'A'.repeat(450000) }];
  const { host, app } = setup({ messages });
  assert.equal(app.view().requestTokenMode, '150000');
  app.setRequestTokenLimit('120000');
  await assert.rejects(app.generate(), { code: 'REQUEST_TOO_LARGE' });
  assert.equal(host.requests.length, 0);
  app.setRequestTokenLimit('150000');
  await app.generate();
  assert.equal(host.requests.length, 1);
  messages[0].mes = 'A'.repeat(510000);
  app.markSourcesChanged();
  await assert.rejects(app.generate(), { code: 'REQUEST_TOO_LARGE' });
  assert.equal(host.requests.length, 1);
  for (const invalid of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => app.setRequestTokenLimit('custom', invalid), { code: 'INVALID_TOKEN_LIMIT' });
  }
  app.setRequestTokenLimit('custom', 180000);
  app.refresh();
  assert.equal(app.view().requestTokenMode, 'custom');
  assert.equal(app.view().customRequestTokens, 180000);
  await app.generate();
  assert.equal(host.requests.length, 2);
  app.setRequestTokenLimit('120000');
  app.setRequestTokenLimit('custom');
  assert.equal(app.view().customRequestTokens, 180000);
  app.setRequestTokenLimit('custom', 100000);
  await assert.rejects(app.generate(), { code: 'REQUEST_TOO_LARGE' });
  assert.equal(host.requests.length, 2);
});

test('bổ sung vùng dùng sổ đã duyệt làm nguồn trước và chỉ thêm tin thiếu', async () => {
  const { host, app } = setup();
  app.setScope({ mode: 'replace', from: 0, to: 29 });
  await app.generate();
  await app.approve();
  const firstDoc = host.calls[0].doc;

  app.setScope({ mode: 'extend', from: 24, to: 44 });
  const preview = await app.generate();
  assert.equal(preview.plan.eventCount, 14);
  assert.deepEqual(preview.plan.addedRanges, [[30, 40], [42, 44]]);
  assert.equal((await app.approve()).revision, '2');
  const doc = host.calls[1].doc;
  assert.equal(doc.sources.length, firstDoc.sources.length + 14);
  assert.equal(doc.sources.filter((s) => s.index === 41).length, 0);
});

test('bổ sung khi chưa có sổ bị từ chối, không ghi', async () => {
  const { host, app } = setup();
  app.setScope({ mode: 'extend', from: 0, to: 29 });
  await assert.rejects(app.generate(), { code: 'STALE' });
  assert.deepEqual(host.calls, []);
});
