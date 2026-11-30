import assert from 'node:assert/strict';
import test from 'node:test';
import {getTypography, setTypographyField, resetTypography, watchTypography, fontFamilyCss} from '../typography.mjs';

test('typography reads, writes and resets only display settings', async t => {
  const values = {'pmcTypography.article.size': -10, 'pmcTypography.panel.family': 'unknown', pmcConnection: 'unchanged'};
  const listeners = new Set();
  const changed = {addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn)};
  const local = {
    async get(keys) {
      assert.ok(Array.isArray(keys) && keys.every(key => key.startsWith('pmcTypography.')));
      return Object.fromEntries(keys.map(key => [key, values[key]]));
    },
    async set(fields) { Object.assign(values, fields); },
    async remove(keys) { for (const key of keys) delete values[key]; }
  };
  globalThis.chrome = {storage: {local, onChanged: changed}};
  t.after(() => { delete globalThis.chrome; });
  const defaults = {panel: {size: 14, family: 'default'}, article: {size: 0, family: 'default'}};
  assert.deepEqual(await getTypography(), defaults);
  await Promise.all([setTypographyField('panel', 'size', 20), setTypographyField('article', 'family', 'serif')]);
  await assert.rejects(setTypographyField('article', 'size', '20px'));
  await assert.rejects(setTypographyField('panel', 'family', '__proto__'));
  assert.equal(fontFamilyCss('inherit;'), '');
  const updates = [];
  const stop = watchTypography(settings => updates.push(settings.article), 'article');
  const [listen] = listeners;
  await listen({'pmcTypography.panel.size': {}}, 'local');
  await listen({'pmcTypography.article.family': {}}, 'sync');
  assert.equal(updates.length, 0);
  await listen({'pmcTypography.article.family': {}}, 'local');
  assert.deepEqual(updates, [{size: 0, family: 'serif'}]);
  assert.deepEqual((await getTypography()).panel, {size: 20, family: 'default'});
  stop();
  assert.equal(listeners.size, 0);
  await resetTypography();
  assert.deepEqual(await getTypography(), defaults);
  assert.equal(values.pmcConnection, 'unchanged');
});
