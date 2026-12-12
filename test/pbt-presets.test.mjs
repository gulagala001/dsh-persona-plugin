import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonaStore } from '../src/store.mjs';
import { importPersonalityFile } from '../src/shared/personality.mjs';

const preset = (n, name = '角色-' + n) => ({ id: 'user:aaaaaaaa-bbbb-4ccc-8ddd-' + String(n).padStart(12, '0'),
  name, text: '稿-' + n, modules: { style: '中', presentation: 'A' } });
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'persona-test-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

// 27844729. The union retains both meanings of a colliding ID and every
// legacy session still points at its own record after repeated migrations.
test('all preset overlap classes round-trip across the old 100-item boundary', t => {
  for (const count of [1, 50, 51, 101]) for (const collision of ['id', 'name', 'both', 'same', 'distinct']) {
    const root = temporary(t), dir = join(root, 'new'), old = join(root, 'old');
    mkdirSync(join(old, 'sessions'), { recursive: true });
    const saved = Array.from({ length: count }, (_, i) => preset(i, 'É-' + i));
    const legacy = saved.map((row, i) => collision === 'same' ? { ...row, modules: { presentation: 'A', style: '中' } }
      : { ...preset(['both', 'id'].includes(collision) ? i : count + i, ['both', 'name'].includes(collision) ? 'e\u0301-' + i : 'new-' + i), text: '旧-' + i });
    const store = new PersonaStore(dir);
    store.update({ identitySavedPresets: saved, identityPreset: saved[0].id });
    const requested = legacy.at(-1);
    writeFileSync(join(old, 'sessions/from-old.json'), JSON.stringify({ id: 'from-old', personalityPreset: requested.id }));
    store.migrateLegacy({ identitySavedPresets: legacy }, old);
    const revision = store.revision();
    store.migrateLegacy({ identitySavedPresets: [] }, old);
    const resumed = new PersonaStore(dir);
    const rows = resumed.config().identitySavedPresets;
    assert.deepEqual(rows.slice(0, count), saved);
    assert.equal(rows.length, count * (collision === 'same' ? 1 : 2), collision);
    assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
    assert.equal(new Set(rows.map(row => row.name.normalize().toLowerCase())).size, rows.length);
    assert.equal(resumed.choice('from-old'), rows.at(-1).id);
    assert.equal(rows.at(-1).text, requested.text);
    assert.equal(resumed.config().identityPreset, saved[0].id);
    assert.equal(resumed.revision(), revision);
  }
});

test('import suffixes never split a Unicode code point at the 80-unit boundary', () => {
  for (let n = 70; n <= 78; n++) {
    const name = 'a'.repeat(n) + '😀' + 'b'.repeat(78 - n);
    const raw = JSON.stringify({ format: 'dsh.persona', version: 1, modules: {}, name });
    let config = {};
    for (let i = 0; i < 12; i++) {
      config = importPersonalityFile(config, raw);
      const added = config.identitySavedPresets.at(-1);
      assert(added.name.length <= 80 && added.name.isWellFormed(), String(n));
    }
  }
});

test('submitted drafts and returned fork modules cannot mutate durable data or the settings revision', t => {
  for (const source of ['draft', 'snapshot', 'fork']) {
    const dir = temporary(t), store = new PersonaStore(dir);
    const draft = { identitySavedPresets: [preset(1)], identityCustomModules: { style: '写作' } };
    const snapshot = store.update(draft);
    const rev = store.revision();
    store.saveForkModules('fork', { style: 'original' });
    const target = source === 'draft' ? draft : snapshot;
    target.identitySavedPresets[0].modules.style = 'edited';
    target.identityCustomModules.style = 'edited';
    if (source === 'fork') store.forkModules('fork').style = 'other';
    assert.equal(store.revision(), rev);
    assert.deepEqual(store.config(), new PersonaStore(dir).config());
    assert.equal(store.forkModules('fork').style, 'original');
    assert.throws(() => store.saveForkModules('second', { style: null }));
    assert.equal(new PersonaStore(dir).forkModules('second'), undefined);
  }
});

test('failed reads and renames preserve stored bytes, the last receipt and no partial draft', t => {
  for (const saved of ['null', 'false', '0', '{}', '[', '""']) {
    const dir = temporary(t), file = join(dir, 'state.json');
    writeFileSync(file, saved);
    assert.throws(() => new PersonaStore(dir));
    assert.equal(readFileSync(file, 'utf8'), saved);
  }
  const dir = temporary(t), store = new PersonaStore(dir), rev = store.revision();
  mkdirSync(join(dir, 'state.json'));
  assert.throws(() => store.update({ identityPrompt: 'draft' }));
  assert.deepEqual(readdirSync(dir), ['state.json']);
  assert.equal(store.revision(), rev);
});
