'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { Api, TelegramClient, errors, extensions, helpers } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { AuthKey } = require('telegram/crypto/AuthKey');
const { FullPacketCodec } = require('telegram/network/connection/TCPFull');
const { MessageContainer, RPCResult, TLMessage } = require('telegram/tl/core');
const { createPrivateUserStorageGroup: create, verifyPrivateUserStorageGroup: verify } = require('../master-storage');
const { attempts } = require('./helpers/catalog-net-guard.cjs');

const createId = Api.channels.CreateChannel.CONSTRUCTOR_ID;
const editId = Api.channels.EditForumTopic.CONSTRUCTOR_ID;
const pinId = Api.channels.UpdatePinnedForumTopic.CONSTRUCTOR_ID;
const ackId = Api.MsgsAck.CONSTRUCTOR_ID;
const dialogsId = Api.messages.GetDialogs.CONSTRUCTOR_ID;
const account = { username: 'test-user', accountId: 'usr_gramjs' };
const title = 'test-user [BG:usr_gramjs]';
const success = { title, channelId: '123', botApiChatId: -100123 };
const timeouts = { connect: 1000, search: 1000, create: 250, topic: 250, close: 250 };
test.after(() => assert.deepEqual(attempts, []));

function readFrames(bytes, container) {
  const reader = new extensions.BinaryReader(bytes);
  const frames = [];
  while (reader.tellPosition() < bytes.length) {
    const msgId = reader.readLong();
    const seqNo = reader.readInt();
    const body = reader.read(reader.readInt());
    const id = body.readUInt32LE(0);
    if (id === MessageContainer.CONSTRUCTOR_ID) {
      frames.push(...readFrames(body.subarray(8), { msgId, seqNo }));
    } else {
      const request = id === dialogsId ? new extensions.BinaryReader(body).tgReadObject() : undefined;
      frames.push({ id, msgId, seqNo, container, request });
    }
  }
  return frames;
}

function replyState(socket, frame) {
  socket.reply(frame, new Api.updates.State({ pts: 0, qts: 0, date: 0, seq: 0, unreadCount: 0 }));
}

async function fixture(t, onCreate, { bare = false, onTopic, onState = replyState, dialogs, beforeWrite } = {}) {
  const authKey = new AuthKey();
  await authKey.setKey(Buffer.alloc(256, 0x33));
  const session = new StringSession();
  session.setDC(2, '127.0.0.1', 80);
  session.setAuthKey(authKey);
  process.env.BEATGALER_MASTER_SESSION = session.save();
  process.env.TELEGRAM_API_ID = '12345';
  process.env.TELEGRAM_API_HASH = 'fake-api-hash';

  const responses = new Map();
  const outgoing = new Map();
  const instrumented = new WeakSet();
  const codec = new FullPacketCodec();
  const sent = [];
  const received = [];
  const dialogRequests = [];
  const entered = Promise.withResolvers();
  const opened = [];
  const dcLookups = [];
  let connectedAuthKey;
  let client;
  let nextPacket = 0;

  class MemorySocket {
    buffer = Buffer.alloc(0);
    readable = Promise.withResolvers();
    closed = false;

    async connect() {
      opened.push(this);
      // Observe outbound payloads before encryption, then count only actual writes.
      // Substitute server-side TL messages at the inverse boundary for replies.
      const state = client._sender._state;
      connectedAuthKey ??= client._sender.authKey;
      if (instrumented.has(state)) return;
      instrumented.add(state);
      const encrypt = state.encryptMessageData.bind(state);
      state.encryptMessageData = async plain => {
        const cipher = await encrypt(plain);
        const frames = readFrames(plain);
        if (beforeWrite && frames.some(frame => frame.id === createId)) await beforeWrite();
        outgoing.set(cipher.toString('hex'), frames);
        return cipher;
      };
      state.decryptMessageData = async packet => {
        const response = responses.get(packet.readUInt32LE());
        if (response.obj instanceof Api.BadServerSalt || response.obj instanceof Api.BadMsgNotification) {
          received.push({ notice: response.obj, writes: sent.length, socket: this });
        }
        return response;
      };
    }

    write(packet) {
      if (this.closed) throw new Error('memory connection closed');
      const key = packet.subarray(8, -4).toString('hex');
      const frames = outgoing.get(key);
      assert.ok(frames, 'real TCPFull write must have a corresponding encrypted frame');
      outgoing.delete(key);
      for (const frame of frames) this.dispatch(frame);
    }

    dispatch(frame) {
      switch (frame.id) {
        case ackId: return;
        case createId:
          entered.resolve();
          onCreate(this, frame, sent, () => sent.push({ ...frame, socket: this }));
          return;
        case editId:
        case pinId:
          if (onTopic) onTopic(this, frame);
          else this.reply(frame, new Api.Updates({ updates: [], users: [], chats: [], date: 0, seq: 0 }));
          return;
        case dialogsId:
          dialogRequests.push(frame);
          this.reply(frame, (typeof dialogs === 'function' ? dialogs(frame.request) : dialogs) ||
            new Api.messages.Dialogs({ dialogs: [], messages: [], chats: [], users: [] }));
          return;
        case Api.updates.GetState.CONSTRUCTOR_ID:
          onState(this, frame);
          return;
        case Api.InvokeWithLayer.CONSTRUCTOR_ID:
          this.reply(frame, new Api.Updates({ updates: [], users: [], chats: [], date: 0, seq: 0 }));
          return;
        default: assert.fail(`Unexpected outgoing TL constructor ${frame.id.toString(16)}`);
      }
    }

    enqueue(frame, response) {
      const body = Buffer.alloc(4);
      body.writeUInt32LE(++nextPacket);
      responses.set(nextPacket, new TLMessage(frame.msgId.add(1), 0, response));
      if (!this.closed) this.buffer = Buffer.concat([this.buffer, codec.encodePacket(body)]);
      this.readable.resolve();
    }

    reply(frame, response) {
      this.enqueue(frame, response instanceof Api.RpcError
        ? new RPCResult(frame.msgId, undefined, response)
        : new RPCResult(frame.msgId, response.getBytes()));
    }

    async readExactly(size) {
      while (this.buffer.length < size && !this.closed) {
        await this.readable.promise;
        this.readable = Promise.withResolvers();
      }
      if (this.closed) throw new Error('memory connection closed');
      const result = this.buffer.subarray(0, size);
      this.buffer = this.buffer.subarray(size);
      return result;
    }

    async close() {
      this.closed = true;
      this.readable.resolve();
    }
  }

  class Client extends TelegramClient {
    constructor(session, id, hash, options) {
      const baseLogger = new extensions.Logger('none');
      options = { ...options, baseLogger };
      super(session, id, hash, bare
        ? { ...options, networkSocket: MemorySocket, requestRetries: 2, floodSleepThreshold: 60 }
        : options);
      client = this;
    }
    async getDC(id) {
      dcLookups.push(id);
      return { id, ipAddress: '127.0.0.1', port: 80 };
    }
    async getMe() { return undefined; }
  }

  const load = Module._load;
  t.mock.method(Module, '_load', function (request, ...args) {
    if (request === 'telegram') return { TelegramClient: Client, Api, extensions: { PromisedNetSockets: MemorySocket } };
    return load.call(this, request, ...args);
  });
  t.after(async () => {
    // Only for the pre-existing AuthKey timer after DC migration. Release the
    // synthetic key so the old sender can finish waiting for it in this test.
    if (connectedAuthKey && !connectedAuthKey.getKey()) await connectedAuthKey.setKey(authKey.getKey());
  });
  return {
    sent, received, dialogRequests, entered: entered.promise, opened, dcLookups,
    probe: () => client.invoke(new Api.updates.GetState()), close: () => client.destroy(),
  };
}

function channelFixture(id = 123) {
  return new Api.Channel({
    id: helpers.returnBigInt(id),
    title: id === 123 ? title : `Other ${id}`,
    creator: true, megagroup: true, forum: true, accessHash: helpers.returnBigInt(42),
    photo: new Api.ChatPhotoEmpty(), date: 0,
  });
}

function complete(socket, frame) {
  socket.reply(frame, new Api.Updates({ updates: [], chats: [channelFixture()], users: [], date: 0, seq: 0 }));
}

function recordSuccess(socket, frame, _sent, record) {
  record();
  complete(socket, frame);
}

function rpcError(errorCode, errorMessage) {
  return new Api.RpcError({ errorCode, errorMessage });
}

function badNotice(target, errorCode) {
  const fields = { badMsgId: target.msgId, badMsgSeqno: target.seqNo, errorCode };
  return errorCode === 48
    ? new Api.BadServerSalt({ ...fields, newServerSalt: helpers.returnBigInt(99) })
    : new Api.BadMsgNotification(fields);
}

for (const { code, container = false, rejection } of [
  { code: 16 }, { code: 17 }, { code: 32 }, { code: 33 }, { code: 48 },
  { code: 48, container: true },
  { code: 32, rejection: rpcError(400, 'CHANNELS_TOO_MUCH') },
  { code: 32, rejection: rpcError(403, 'CHAT_WRITE_FORBIDDEN') },
  { code: 32, rejection: rpcError(420, 'FLOOD_WAIT_1') },
]) {
  test(`GramJS resends only after matching notice ${code}${container ? ' for the container' : ''}${rejection ? ` before RPC ${rejection.errorCode}` : ''}`, async t => {
    const second = Promise.withResolvers();
    const { sent, received, entered, opened } = await fixture(t, (_socket, _frame, writes, record) => {
      record();
      if (writes.length === 2) second.resolve();
    });
    const pending = create({ ...account, timeouts: { ...timeouts, create: 1000 } });
    // If an assertion fails before the fake peer replies, observe the deadline.
    pending.catch(() => {});
    t.after(() => pending.catch(() => {}));
    await Promise.race([entered, pending]);
    await delay(25);
    assert.equal(sent.length, 1);
    assert.deepEqual(received, []);
    const [first] = sent;
    const target = container ? first.container : first;
    assert.ok(target, 'wire packet must contain the targeted container');
    const notice = badNotice(target, code);
    first.socket.enqueue(first, notice);
    assert.equal(await Promise.race([second.promise.then(() => true), pending.then(() => false, () => false)]), true,
      'matching notice must trigger the second socket write');
    await delay(25);
    assert.equal(sent.length, 2);
    assert.deepEqual(received, [{ notice, writes: 1, socket: first.socket }]);
    const retry = sent[1];
    assert.notEqual(retry.msgId.toString(), first.msgId.toString());
    assert.equal(retry.socket, first.socket);
    assert.equal(opened.length, 1);
    if (container) {
      const stale = badNotice(target, code);
      retry.socket.enqueue(retry, stale);
      await delay(25);
      assert.deepEqual(received[1], { notice: stale, writes: 2, socket: first.socket });
      assert.equal(sent.length, 2, 'a notice for the old container must not resend the new message');
    }
    if (rejection) {
      retry.socket.reply(retry, rejection);
      await assert.rejects(pending, {
        code: rejection.errorCode, creationOutcome: 'definitive_rejection',
      });
    } else {
      complete(retry.socket, retry);
      assert.deepEqual(await pending, success);
    }
    assert.equal(sent.length, 2);
  });
}

for (const code of [20, 18]) {
  test(`GramJS does not resend after bad-message code ${code}`, async t => {
    const { sent, opened } = await fixture(t, (socket, frame, _writes, record) => {
      record();
      socket.enqueue(frame, badNotice(frame, code));
    });
    await assert.rejects(create({ ...account, timeouts }), error =>
      error instanceof errors.BadMessageError && error.code === code && error.creationOutcome === 'uncertain');
    assert.equal(sent.length, 1);
    assert.equal(opened.length, 1);
  });
}

test('notice for a different transmitted message does not resend CreateChannel', async t => {
  const other = Promise.withResolvers();
  const otherWrites = [];
  let probing = false;
  const { sent, received, entered, opened, probe } = await fixture(t, (_socket, _frame, _writes, record) => record(), {
    onState(socket, frame) {
      if (!probing) return replyState(socket, frame);
      otherWrites.push(frame);
      if (otherWrites.length === 1) other.resolve(frame);
      else replyState(socket, frame);
    },
  });
  const pending = create({ ...account, timeouts: { ...timeouts, create: 1000 } });
  pending.catch(() => {});
  t.after(() => pending.catch(() => {}));
  await Promise.race([entered, pending]);
  const [first] = sent;
  probing = true;
  const probeResult = probe();
  probeResult.catch(() => {});
  const otherFrame = await Promise.race([other.promise, pending]);
  assert.notEqual(otherFrame.msgId.toString(), first.msgId.toString());
  const notice = badNotice(otherFrame, 32);
  first.socket.enqueue(first, notice);
  await delay(25);
  assert.deepEqual(received, [{ notice, writes: 1, socket: first.socket }]);
  assert.equal(sent.length, 1);
  complete(first.socket, first);
  assert.deepEqual(await pending, success);
  assert.equal((await probeResult).className, 'updates.State');
  assert.equal(otherWrites.length, 2);
  assert.equal(sent.length, 1);
  assert.equal(opened.length, 1);
});

test('real GramJS creates on one write in the success case', async t => {
  const { sent, opened } = await fixture(t, recordSuccess);
  assert.deepEqual(await create({ ...account, timeouts }), success);
  assert.equal(sent.length, 1);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].closed, true);
});

function dialogFixture(channel, date) {
  const peer = new Api.PeerChannel({ channelId: channel.id });
  const dialog = new Api.Dialog({
    peer, topMessage: 1, readInboxMaxId: 0, readOutboxMaxId: 0,
    unreadCount: 0, unreadMentionsCount: 0, unreadReactionsCount: 0,
    notifySettings: new Api.PeerNotifySettings(),
  });
  const message = new Api.Message({ id: 1, peerId: peer, date, message: 'test' });
  return { channel, dialog, message };
}

function dialogPage(entries, count) {
  const fields = {
    dialogs: entries.map(entry => entry.dialog),
    messages: entries.flatMap(entry => entry.message ? [entry.message] : []),
    chats: entries.flatMap(entry => entry.channel ? [entry.channel] : []),
    users: [],
  };
  return count === undefined ? new Api.messages.Dialogs(fields) : new Api.messages.DialogsSlice({ count, ...fields });
}

test('real GramJS decodes and adopts a creator forum from dialog bytes', async t => {
  const dialogs = dialogPage([dialogFixture(channelFixture(), 0)]);
  const { sent } = await fixture(t, recordSuccess, { dialogs });
  assert.deepEqual(await create({ ...account, timeouts }), success);
  assert.equal(sent.length, 0);
});

for (const omission of ['none', 'missing entity', 'missing message', 'duplicate peer', 'archive folder', 'changing count']) {
  test(`real GramJS scans two dialog pages with ${omission}`, async t => {
    const batch = Array.from({ length: 101 }, (_, i) => dialogFixture(channelFixture(1000 + i), 200 - i));
    const tail = batch[100];
    batch[0].dialog.pinned = true;
    tail.dialog.folderId = 1;
    if (omission === 'missing entity' || omission === 'changing count') delete tail.channel;
    if (omission === 'missing message') delete tail.message;
    if (omission === 'duplicate peer') Object.assign(tail, batch[0], {
      message: new Api.Message({ id: 1, peerId: batch[0].dialog.peer, date: 100, message: 'test' }),
    });
    if (omission === 'archive folder') {
      batch[0].dialog = new Api.DialogFolder({
        folder: new Api.Folder({ id: 1, title: 'Archive' }), peer: batch[0].dialog.peer, topMessage: 1,
        unreadMutedPeersCount: 0, unreadUnmutedPeersCount: 0, unreadMutedMessagesCount: 0, unreadUnmutedMessagesCount: 0,
      });
    }
    const { sent, dialogRequests } = await fixture(t, recordSuccess, {
      dialogs: request => {
        if (request.limit === 1) return dialogPage(batch.slice(0, 1), omission === 'changing count' ? 100 : 101);
        if (!request.excludePinned) return dialogPage(batch.slice(0, 100), 101);
        return dialogPage([tail]);
      },
    });
    if (omission === 'none') {
      await assert.doesNotReject(async () => assert.deepEqual(await create({ ...account, timeouts }), success));
    } else if (omission === 'missing message') {
      await assert.rejects(create({ ...account, timeouts }), {
        name: 'TypeError', creationOutcome: 'not_sent',
      });
    } else {
      await assert.rejects(create({ ...account, timeouts }), {
        code: 'STORAGE_RECONCILIATION_INCOMPLETE', creationOutcome: 'not_sent',
      });
    }
    assert.deepEqual(dialogRequests.map(frame => frame.request.limit), [1, 100, 100]);
    assert.equal(dialogRequests[2].request.offsetId, 1);
    assert.equal(sent.length, omission === 'none' ? 1 : 0);
  });
}

test('GramJS verification stops at the matching Channel without reading later pages', async t => {
  const firstPage = Array.from({ length: 100 }, (_, i) =>
    dialogFixture(channelFixture(i === 0 ? 123 : 1000 + i), 200 - i));
  const { sent, dialogRequests } = await fixture(t, recordSuccess, {
    dialogs: request => request.limit === 100 && !request.excludePinned
      ? dialogPage(firstPage, 101)
      : rpcError(500, 'DIALOG_PAGE_UNAVAILABLE'),
  });
  await assert.doesNotReject(async () => assert.equal(await verify({ botApiChatId: -100123, timeouts }), true));
  assert.deepEqual(dialogRequests.map(frame => frame.request.limit), [100]);
  assert.equal(sent.length, 0);
});

test('GramJS verification classifies an interrupted dialog scan as incomplete', async t => {
  const { sent, dialogRequests } = await fixture(t, recordSuccess, {
    dialogs: () => rpcError(400, 'CHANNEL_INVALID'),
  });
  await assert.rejects(verify({ botApiChatId: -100123, timeouts }), {
    code: 'STORAGE_RECONCILIATION_INCOMPLETE',
    message: 'Telegram storage reconciliation did not inspect every dialog.',
  });
  assert.deepEqual(dialogRequests.map(frame => frame.request.limit), [100]);
  assert.equal(sent.length, 0);
});

for (const [code, message, Type, exhausted = false] of [
  [400, 'CHANNELS_TOO_MUCH', errors.RPCError], [403, 'CHAT_WRITE_FORBIDDEN', errors.RPCError],
  [420, 'FLOOD_WAIT_0', errors.FloodWaitError], [420, 'FLOOD_WAIT_1', errors.FloodWaitError],
  [420, 'FLOOD_WAIT_120', errors.FloodWaitError], [420, 'FLOOD_TEST_PHONE_WAIT_120', errors.FloodTestPhoneWaitError],
  [400, 'EMAIL_UNCONFIRMED_5', errors.EmailUnconfirmedError],
  [401, 'AUTH_KEY_UNREGISTERED', errors.RPCError], [406, 'AUTH_KEY_DUPLICATED', errors.RPCError],
  [500, 'INTERNAL', errors.RPCError], [500, 'RPC_CALL_FAIL', Error, true],
  [420, 'MSG_WAIT_FAILED', Error, true],
  [303, 'USER_MIGRATE_3', Error, true], [400, 'CONNECTION_NOT_INITED', errors.RPCError],
]) {
  test(`real GramJS writes once on ${message}`, async t => {
    const { sent, opened, dcLookups } = await fixture(t, (socket, frame, writes, record) => {
      record();
      if (writes.length === 1) socket.reply(frame, rpcError(code, message));
      else complete(socket, frame);
    });
    const outcome = !exhausted && [400, 403, 420].includes(code) ? 'definitive_rejection' : 'uncertain';
    await assert.rejects(create({
      ...account, timeouts: { ...timeouts, create: exhausted ? 3000 : timeouts.create },
    }), error => {
      // Keep this predicate free of assertions so the original rejection is
      // reported by assert.rejects if native retries change the error.
      return error.creationOutcome === outcome && error.constructor === Type &&
        (exhausted ? error.message === 'Request was unsuccessful 1 time(s)' : error.code === code);
    });
    assert.equal(sent.length, 1);
    assert.equal(opened.length, 1);
    assert.deepEqual(dcLookups, message === 'USER_MIGRATE_3' ? [3] : []);
  });
}

test('GramJS local serialization error with a definitive numeric code is uncertain', async t => {
  const local = Object.assign(new Error('serialization failed'), { code: 400 });
  t.mock.method(Api.channels.CreateChannel.prototype, 'getBytes', () => { throw local; });
  const { sent, opened } = await fixture(t, recordSuccess);
  await assert.rejects(create({ ...account, timeouts }), error => {
    assert.equal(error, local);
    assert.equal(error.creationOutcome, 'uncertain');
    return true;
  });
  assert.equal(sent.length, 0);
  assert.equal(opened.length, 1);
});

for (const cut of ['before bytes', 'after bytes', 'after response']) {
  test(`no writes after real GramJS loses its connection ${cut}`, async t => {
    const { sent, opened } = await fixture(t, (socket, frame, writes, record) => {
      if (cut !== 'before bytes') record();
      if (cut === 'after response' || writes.length > 1) complete(socket, frame);
      else void socket.close();
    }, { onTopic: socket => { void socket.close(); } });
    const pending = create({
      ...account, timeouts: { ...timeouts, create: cut === 'after bytes' ? 1500 : timeouts.create },
    });
    if (cut === 'after response') assert.deepEqual(await pending, success);
    else await assert.rejects(pending, {
      code: 'MASTER_DEADLINE_EXCEEDED', creationOutcome: 'uncertain',
    });
    if (cut !== 'after bytes') await delay(1200);
    assert.equal(sent.length, cut === 'before bytes' ? 0 : 1);
    assert.equal(opened.length, 1);
  });
}

test('a bad-message notice or RPC reply after the deadline cannot trigger another write', async t => {
  let reply;
  const { sent, opened } = await fixture(t, (socket, frame, _sent, record) => {
    record();
    reply = () => {
      socket.enqueue(frame, badNotice(frame, 48));
      complete(socket, frame);
    };
  });
  await assert.rejects(create({ ...account, timeouts }), {
    code: 'MASTER_DEADLINE_EXCEEDED', creationOutcome: 'uncertain',
  });
  assert.equal(opened[0].closed, true);
  reply();
  await delay(1200);
  assert.equal(sent.length, 1);
  assert.equal(opened.length, 1);
});

test('encryption that finishes after the deadline never reaches the socket', async t => {
  const encrypted = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { sent, opened } = await fixture(t, recordSuccess, {
    async beforeWrite() {
      encrypted.resolve();
      await release.promise;
    },
  });
  const pending = create({ ...account, timeouts });
  const failure = assert.rejects(pending, { code: 'MASTER_DEADLINE_EXCEEDED', creationOutcome: 'uncertain' });
  await Promise.race([encrypted.promise, pending]);
  await failure;
  assert.equal(opened[0].closed, true);
  release.resolve();
  await delay(1200);
  assert.equal(sent.length, 0);
  assert.equal(opened.length, 1);
});

test('closing real GramJS during creation never writes later', async t => {
  const { sent, entered, opened, close } = await fixture(t, (_socket, _frame, _sent, record) => record());
  const pending = create({ ...account, timeouts });
  const failure = assert.rejects(pending, { code: 'MASTER_DEADLINE_EXCEEDED', creationOutcome: 'uncertain' });
  await Promise.race([entered, pending]);
  await close();
  await failure;
  await delay(1200);
  assert.equal(sent.length, 1);
  assert.equal(opened.length, 1);
});

for (const cause of ['500', 'reconnection']) {
  test(`canary with native GramJS retry enabled writes twice after ${cause}`, async t => {
    const { sent, opened } = await fixture(t, (socket, frame, writes, record) => {
      record();
      if (writes.length > 1) complete(socket, frame);
      else if (cause === '500') socket.reply(frame, rpcError(500, 'RPC_CALL_FAIL'));
      else void socket.close();
    }, { bare: true });
    assert.deepEqual(await create({ ...account, timeouts: { ...timeouts, create: 3000 } }), success);
    assert.equal(sent.length, 2);
    assert.equal(opened.length, cause === '500' ? 1 : 2);
  });
}
