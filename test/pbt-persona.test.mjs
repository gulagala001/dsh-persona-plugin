import assert from 'node:assert/strict';
import test from 'node:test';
import { Session } from '@deepseek-ai/dsh-session';
import { readPromptSnapshot, writePromptSnapshot, PERSONA_SNAPSHOT, STYLE_SNAPSHOT } from '../src/shared/prompt-snapshot.mjs';
import { applyPersonality, renderPersonality } from '../src/shared/prompt.mjs';
import { retireEntry } from '../src/shared/retirement.mjs';
import { createSettingsClient } from '../src/client/settings-client.mjs';

// 1427b803, a6d404d8. Snapshot lookup follows the copied event prefix,
// not a later parent preference or the order of equivalent module keys.
test('all fork prefixes see exactly the last admitted persona and prompt style', () => {
  const session = Session.create('prefix'), expected = [{ persona: undefined, style: undefined }];
  for (let i = 0; i < 42; i++) {
    const state = { ...expected.at(-1) };
    if (i % 3 === 0) {
      state.persona = { identity: '角色 ' + i, style: 'literal $& {{style}} 😀' };
      writePromptSnapshot(session, PERSONA_SNAPSHOT, state.persona);
      const before = session.seq;
      writePromptSnapshot(session, PERSONA_SNAPSHOT, { style: state.persona.style, identity: state.persona.identity });
      assert.equal(session.seq, before);
    } else if (i % 3 === 1) {
      state.style = 'style-' + i;
      writePromptSnapshot(session, STYLE_SNAPSHOT, state.style);
    } else session.append('turn/start', { turn: i });
    expected.push(state);
    assert.deepEqual(readPromptSnapshot(session, PERSONA_SNAPSHOT), state.persona);
    assert.equal(readPromptSnapshot(session, STYLE_SNAPSHOT), state.style);
  }
  const all = session.snapshotEvents();
  for (let end = 0; end <= all.length; end++) {
    const branch = Session.create('branch-' + end, all.slice(0, end));
    for (const [type, key] of [[PERSONA_SNAPSHOT, 'persona'], [STYLE_SNAPSHOT, 'style']]) {
      assert.deepEqual(readPromptSnapshot(session, type, end), expected[end][key]);
      assert.deepEqual(readPromptSnapshot(branch, type), expected[end][key]);
      assert.deepEqual(readPromptSnapshot(session, type), expected.at(-1)[key]);
    }
  }
});

test('a mutable session adapter cannot turn edits into a stale native snapshot', () => {
  const event = { type: STYLE_SNAPSHOT, ignorable: true, data: { version: 1, value: 'a' } };
  const rows = [event, { type: 'other' }];
  const session = { seq: rows.length, eventAt: i => rows[i], snapshotEvents: () => rows };
  for (const value of ['a', 'b', '', 1, null, 'c']) {
    event.data.value = value;
    assert.equal(readPromptSnapshot(session, STYLE_SNAPSHOT), typeof value === 'string' ? value : undefined);
  }
  event.ignorable = false;
  assert.equal(readPromptSnapshot(session, STYLE_SNAPSHOT), undefined);
});

test('every subset of persona modules renders once, stays literal and is withheld from unseeded children', () => {
  const keys = ['identity', 'style', 'communication', 'presentation'];
  for (let mask = 0; mask < 16; mask++) for (const unseeded of [true, false]) {
    const modules = Object.fromEntries(keys.filter((_, i) => mask & (1 << i)).map(k => [k, k + ' {{value}} $& 😀']));
    const original = { sections: [{ name: 'host', text: 'kept' }] };
    const context = { agent: { session: { header: { origin: 'subagent', isSeeded: !unseeded } } } };
    const inject = value => applyPersonality(value, context, { forPrompt: () => ({ modules }) });
    const first = inject(original);
    assert.equal(inject(first), first);
    assert.equal(first.sections.length, !mask || unseeded ? 1 : 2);
    if (mask && !unseeded) {
      assert.equal(first.sections[1].interpolate, false);
      assert.equal(first.sections[1].text, renderPersonality(modules));
      for (const text of Object.values(modules)) assert(first.sections[1].text.includes(text));
    }
  }
});

// d6f10ebd, f143780e. Repeat release after every possible failed cleanup.
test('retirement retries only unconfirmed effects, preserving a replacement owner', async () => {
  for (let failAt = 0; failAt < 6; failAt++) for (const replace of [true, false]) {
    const root = {}, entry = {}, owners = new Map([[root, entry]]), calls = Array(6).fill(0);
    const steps = calls.map((_, i) => async () => {
      calls[i]++;
      if (i === failAt && calls[i] === 1) throw Error('unconfirmed');
    });
    const first = retireEntry(owners, root, entry, steps);
    assert.equal(first, entry.retryRetirement());
    await assert.rejects(first, /unconfirmed/);
    assert.equal(owners.get(root), entry);
    const next = {};
    if (replace) owners.set(root, next);
    await Promise.all([entry.retryRetirement(), entry.retryRetirement()]);
    assert.equal(owners.get(root), replace ? next : undefined);
    assert.deepEqual(calls, calls.map((_, i) => 1 + Number(i === failAt)));
  }
});

// 802cde92, 4ccd653f. Missing receipts are reconciled by a single read.
// A conflicting response never licenses a retry of the submitted patch.
test('lost write acknowledgements preserve the original revision and require authoritative equality', async t => {
  const saved = { fetch: globalThis.fetch, window: globalThis.window };
  t.after(() => { globalThis.fetch = saved.fetch; if (saved.window) globalThis.window = saved.window; else delete globalThis.window; });
  for (const status of ['lost', 409, 500, 200]) for (const applied of [false, true]) {
    let reads = 0, writes = 0, notified = 0;
    const before = { identityPrompt: 'old' }, patch = { identityPrompt: 'new' };
    const reply = (config, status = 200) => new Response(JSON.stringify(config), { status, headers: { ETag: '"' + 'f'.repeat(64) + '"' } });
    globalThis.window = { dispatchEvent: () => { notified++; } };
    globalThis.fetch = async (_, options) => {
      if (!options.method) return reply(++reads > 1 && applied ? patch : before);
      writes++;
      assert.equal(options.headers['If-Match'], '"' + 'f'.repeat(64) + '"');
      if (status === 'lost') throw Error('receipt unavailable');
      return status === 200 ? reply(patch) : reply({ error: 'refused', config: before }, status);
    };
    const client = createSettingsClient();
    await client.load();
    const success = status === 200 || status !== 409 && applied;
    assert.equal(await client.commit(patch), success);
    assert.equal(writes, 1);
    assert.equal(notified, Number(success));
    assert.equal(reads, status === 409 || status === 200 ? 1 : 2);
    client.dispose();
    assert.equal(await client.commit(patch), false);
  }
});
