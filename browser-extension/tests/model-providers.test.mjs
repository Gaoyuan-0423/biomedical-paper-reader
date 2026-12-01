import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PROVIDERS, getProvider, getModelSettings, setModelMode, saveModelSettings, clearModelCredentials,
  getModelCredentials, requestDesktopPermission, hasModelPermission} from '../model-providers.mjs';

function makeArea() {
  const values = {};
  return {values,
    async set(changes) { Object.assign(values, changes); },
    async get(keys) { return Object.fromEntries([].concat(keys).map(name => [name, values[name]])); },
    async remove(key) { delete values[key]; },
    async setAccessLevel({accessLevel}) { assert.equal(accessLevel, 'TRUSTED_CONTEXTS'); }
  };
}

function browser(t) {
  const local = makeArea(), session = makeArea(), requested = [];
  const granted = new Set();
  let allow = true;
  t.mock.method(globalThis, 'navigator', () => ({locks: {request: (_name, fn) => fn()}}), {getter:true});
  globalThis.chrome = {storage:{local,session}, permissions:{
    async request({origins}) { requested.push(...origins); if (allow) origins.forEach(o => granted.add(o)); return allow; },
    async contains({origins}) { return origins.every(o => granted.has(o)); }
  }};
  t.after(() => { delete globalThis.chrome; });
  return {local, session, requested, deny: () => { allow = false; }};
}

const input = {provider:'deepseek', model:'deepseek-flash', apiKey:'example-ephemeral'};

test('new users start independently, pre-existing desktop users keep their preference', async t => {
  const {local,requested} = browser(t);
  assert.equal((await getModelSettings()).mode, 'plugin');
  await local.set({pmcConnection:'existing-pair'});
  assert.equal((await getModelSettings()).mode, 'desktop');
  await setModelMode('plugin');
  assert.equal((await getModelSettings()).mode, 'plugin');
  assert.deepEqual(requested, []);
});

test('only the selected endpoint is requested and a default key expires with the session', async t => {
  const {local,session,requested} = browser(t);
  await saveModelSettings(input);
  assert.equal(await getModelCredentials('deepseek'), input.apiKey);
  assert.equal(await getModelCredentials('zhipu'), '');
  assert.equal((await getModelSettings()).hasKey, true);
  assert.ok(!JSON.stringify(local.values).includes(input.apiKey));
  await session.remove('pmcSessionModelKey');
  assert.equal((await getModelSettings()).hasKey, false);
  assert.deepEqual(requested, [getProvider('deepseek').originPattern]);
  assert.equal(await hasModelPermission('deepseek'), true);
  assert.equal(await hasModelPermission('zhipu'), false);
});

test('persisting a key and moving it back to the session updates the right storage area', async t => {
  const {local,session} = browser(t);
  await saveModelSettings({...input, remember:true});
  assert.ok(!JSON.stringify(session.values).includes(input.apiKey));
  assert.equal((await getModelSettings()).remember, true);
  await saveModelSettings({...input, apiKey:'', model:'another-model'});
  assert.ok(!JSON.stringify(local.values).includes(input.apiKey));
  assert.equal(await getModelCredentials('deepseek'), input.apiKey);
  assert.equal((await getModelSettings()).model, 'another-model');
  await assert.rejects(saveModelSettings({provider:'zhipu', model:'glm-5.3-flash', apiKey:''}));
  assert.equal(await getModelCredentials('deepseek'), input.apiKey);
  await saveModelSettings({provider:'zhipu',model:'glm-5.3-flash',apiKey:'second-example'});
  assert.equal(await getModelCredentials('deepseek'), '');
  assert.equal(await getModelCredentials('zhipu'), 'second-example');
  await clearModelCredentials('zhipu');
  assert.equal((await getModelSettings()).hasKey, false);
});

test('cancelled host permission keeps prior settings, grants are limited to declared hosts', async t => {
  const {deny,requested} = browser(t);
  await saveModelSettings(input);
  deny();
  await assert.rejects(saveModelSettings({...input, provider:'zhipu'}));
  assert.equal(await getModelCredentials('deepseek'), input.apiKey);
  await assert.rejects(requestDesktopPermission());
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.host_permissions, ['https://pmc.ncbi.nlm.nih.gov/*']);
  const hosts = PROVIDERS.map(p => p.originPattern).concat('http://127.0.0.1/*');
  assert.deepEqual(manifest.optional_host_permissions.sort(), [...hosts, 'https://www.frontiersin.org/*', 'https://journals.plos.org/*',
    'https://www.nature.com/*', 'https://link.springer.com/*'].sort());
  assert.ok(requested.every(p => hosts.includes(p)));
  for (const p of PROVIDERS) assert.equal(new URL(p.endpoint).origin + '/*', p.originPattern);
  assert.throws(() => getProvider('https://example.org'));
});
