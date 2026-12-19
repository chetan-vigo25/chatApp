// node --test __tests__/scheduledListPlan.test.mjs
// Decision step of utils/scheduledListSync: which server rows to restore into
// SQLite and which local pending rows were cancelled on another device.
import test from 'node:test';
import assert from 'node:assert';
import { planScheduledSync, toLocalScheduledRow } from '../src/utils/scheduledListPlan.js';

const ME = '69a5185acf2a2ed928da5ffd';
const PEER = '6a72cf2d26d07447d7a146a0';
const CHAT = `u_${ME}_${PEER}`;
const GROUP = '6a7ac21426d07447d75a4448';
const NOW = Date.parse('2026-12-17T09:00:00.000Z');
const iso = (mins) => new Date(NOW + mins * 60000).toISOString();

const srv = (id, mins, extra = {}) => ({
  chatId: CHAT, messageId: id, clientMessageId: null, chatType: 'private', groupId: null,
  senderId: ME, receiverId: PEER, messageType: 'text', text: `t ${id}`, status: 'scheduled',
  isScheduled: true, scheduleTime: iso(mins), createdAt: iso(-10), isGroup: false, ...extra,
});
const local = (id, mins, extra = {}) => ({
  id, serverMessageId: id, chatId: CHAT, senderId: ME, text: `t ${id}`, status: 'scheduled',
  scheduleTime: iso(mins), timestamp: NOW - 10 * 60000, ...extra,
});

test('maps a 1:1 server row to the local scheduled shape', () => {
  const m = toLocalScheduledRow(srv('a', 60), ME);
  assert.equal(m.id, 'a');
  assert.equal(m.serverMessageId, 'a');
  assert.equal(m.status, 'scheduled');
  assert.equal(m.isScheduled, true);
  assert.equal(m.chatType, 'private');
  assert.equal(m.receiverId, PEER);
  assert.equal(m.groupId, undefined);
  assert.equal(m.senderType, 'self');
  assert.ok(m.scheduleTimeLabel && /,/.test(m.scheduleTimeLabel));
  assert.equal(m.tempId, undefined);
});

test('maps a group server row with groupId and no receiver', () => {
  const m = toLocalScheduledRow(srv('g', 60, { chatId: GROUP, chatType: 'group', groupId: GROUP, receiverId: null, isGroup: true }), ME);
  assert.equal(m.chatType, 'group');
  assert.equal(m.groupId, GROUP);
  assert.equal(m.receiverId, null);
  assert.equal(m.chatId, GROUP);
});

test("ignores another sender's rows and rows without id/chat/time", () => {
  assert.equal(toLocalScheduledRow(srv('x', 60, { senderId: PEER }), ME), null);
  assert.equal(toLocalScheduledRow(srv('', 60), ME), null);
  assert.equal(toLocalScheduledRow(srv('y', 60, { chatId: null }), ME), null);
  assert.equal(toLocalScheduledRow(srv('z', 60, { scheduleTime: null }), ME), null);
});

test('restores rows missing locally (reinstall / new phone)', () => {
  const { upserts, cancels } = planScheduledSync({
    serverRows: [srv('a', 60), srv('b', 120)], hasMore: false, localRows: [], currentUserId: ME, now: NOW,
  });
  assert.deepEqual(upserts.map((m) => m.id), ['a', 'b']);
  assert.equal(cancels.length, 0);
});

test('does not rewrite rows already present locally (by id, server id or temp id)', () => {
  const { upserts } = planScheduledSync({
    serverRows: [srv('a', 60), srv('b', 60), srv('c', 60, { clientMessageId: 'temp_sched_1' })],
    hasMore: false,
    localRows: [local('a', 60), { ...local('temp_x', 60), id: 'temp_x', serverMessageId: 'b' }, { ...local('temp_sched_1', 60), serverMessageId: null, tempId: 'temp_sched_1' }],
    currentUserId: ME, now: NOW,
  });
  assert.deepEqual(upserts, []);
});

test('skips a server row whose local temp row is not bound yet (no twin)', () => {
  const { upserts } = planScheduledSync({
    serverRows: [srv('new', 60)],
    hasMore: false,
    localRows: [{ id: 'temp_sched_9', tempId: 'temp_sched_9', serverMessageId: null, chatId: CHAT, text: 't new', status: 'scheduled', scheduleTime: iso(60), timestamp: NOW }],
    currentUserId: ME, now: NOW,
  });
  assert.equal(upserts.length, 0);
});

test('marks a future local row the server no longer lists as cancelled', () => {
  const { cancels } = planScheduledSync({
    serverRows: [srv('a', 60)], hasMore: false,
    localRows: [local('a', 60), local('gone', 90)], currentUserId: ME, now: NOW,
  });
  assert.deepEqual(cancels.map((m) => m.id), ['gone']);
});

test('never cancels a row that is already due (delivery paths own it)', () => {
  const { cancels } = planScheduledSync({
    serverRows: [], hasMore: false, localRows: [local('due', -1)], currentUserId: ME, now: NOW,
  });
  assert.equal(cancels.length, 0);
});

test('never cancels a young row or an unbound temp row', () => {
  const { cancels } = planScheduledSync({
    serverRows: [], hasMore: false,
    localRows: [
      local('young', 60, { timestamp: NOW - 5000 }),
      { id: 'temp_sched_2', tempId: 'temp_sched_2', serverMessageId: null, chatId: CHAT, status: 'scheduled', scheduleTime: iso(60), timestamp: NOW - 600000 },
    ],
    currentUserId: ME, now: NOW,
  });
  assert.equal(cancels.length, 0);
});

test('with hasMore, only judges rows due within the page that was returned', () => {
  const { cancels } = planScheduledSync({
    serverRows: [srv('a', 60)], hasMore: true,
    localRows: [local('a', 60), local('early', 30), local('late', 600)],
    currentUserId: ME, now: NOW,
  });
  assert.deepEqual(cancels.map((m) => m.id), ['early']);
});

test('an empty server list cancels every eligible future row', () => {
  const { upserts, cancels } = planScheduledSync({
    serverRows: [], hasMore: false, localRows: [local('a', 60), local('b', 120)], currentUserId: ME, now: NOW,
  });
  assert.equal(upserts.length, 0);
  assert.deepEqual(cancels.map((m) => m.id).sort(), ['a', 'b']);
});

test('includeFailed: a failed server row marks the local row failed, never restores or cancels it', () => {
  const { upserts, cancels, failed } = planScheduledSync({
    serverRows: [srv('ok', 60), { ...srv('bad', -5), status: 'failed' }, { ...srv('ghost', 30), status: 'failed' }],
    hasMore: false,
    localRows: [local('ok', 60), local('bad', -5)],
    currentUserId: ME, now: NOW,
  });
  assert.deepEqual(failed.map((m) => m.id), ['bad']);
  assert.equal(upserts.length, 0); // 'ghost' is not resurrected as pending
  assert.equal(cancels.length, 0);
});
