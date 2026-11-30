// Run with Playwright and Edge: node browser-extension/tests/standalone-depth.cjs
// Set PMC_SNAPSHOT_DIR to a directory containing PMC13697309.html for offline replay.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright');
const {openArticle, openPanel, preapproveOptionalHost, until} = require('../../app/tests/browser_pmc_extension.cjs');

const extension = path.resolve(__dirname, '..');
const paperId = 'PMC13697309';
const endpoint = 'https://api.deepseek.com/chat/completions';

// Installed in the native sidebar only. Observe the actual provider payload
// without sending requests or a key off the machine.
function mockCompletions(endpoint) {
  window.readingCalls = [];
  window.fetch = async (url, options) => {
    if (url !== endpoint || options.method !== 'POST') throw Error('Unexpected model request');
    const prompt = JSON.parse(options.body).messages.at(-1).content;
    const material = prompt.split('<资料>')[1].split('</资料>')[0];
    const ids = [...new Set(Array.from(material.matchAll(/\[(P[1-9]\d*)\]/g), match => match[1]))];
    if (!ids.length) throw Error('No source labels in model input');
    window.readingCalls.push(ids);
    // These valid grouped, full-width labels previously failed to become links.
    const labels = ids.slice(-2).map(id => id.toLowerCase()).join('，');
    const content = '原文定位测试【' + labels + '】。';
    return Response.json({choices:[{finish_reason:'stop', message:{content}}]});
  };
}

async function checkReading(panel, paper, button, label, records) {
  await panel.evaluate('window.readingCalls.length = 0');
  await panel.click(button);
  await panel.click('analyze');
  await until(() => panel.evaluate(`!document.getElementById('analyze').disabled`), label + ' completed');
  const selected = await panel.evaluate("document.querySelector('#history option:checked')?.textContent");
  assert.ok(selected?.includes(label), label + ': ' + await panel.evaluate("document.getElementById('analysis-status').textContent"));
  const calls = await panel.evaluate('window.readingCalls');
  const covered = new Set(calls.flat());
  const ref = await panel.evaluate(`(() => {
    const ref = document.querySelector('#answer .ref');
    if (ref) ref.click();
    return ref?.dataset.sourceId;
  })()`);
  assert.ok(covered.has(ref), 'Clickable result must refer to supplied evidence');
  await panel.status('record-status', '已在原文中定位 ' + ref);
  const target = records.find(p => p.id === ref);
  assert.ok(target);
  const highlighted = await paper.evaluate(() => {
    const node = document.getAnimations().find(a => a.id === 'bioreader-pmc-citation')?.effect.target;
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return {visible:rect.bottom > 0 && rect.top < innerHeight, text:node.textContent.trim().replace(/\s+/g, ' ')};
  });
  assert.ok(highlighted?.visible && highlighted.text.includes(target.text.slice(0, 40)), 'Must scroll to the cited original paragraph and highlight it');
  return {covered, calls:calls.length, ref};
}

async function run(channel) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'bioreader-depth-edge-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {channel, headless:true, ignoreDefaultArgs:['--disable-extensions'],
      args:['--enable-unsafe-extension-debugging']});
    const cdp = await context.browser().newBrowserCDPSession();
    const {id} = await cdp.send('Extensions.loadUnpacked', {path:extension});
    const paper = await openArticle(context, paperId);
    const panel = await openPanel(context, cdp, id, paper);
    await panel.status('paper-meta', paperId);
    await panel.evaluate('(' + mockCompletions.toString() + ')(' + JSON.stringify(endpoint) + ')');
    await preapproveOptionalHost(context, channel, id, new URL(endpoint).origin + '/*');
    await paper.bringToFront();
    await panel.value('model-key', 'test-only-fake-depth');
    await panel.click('model-save');
    await until(() => panel.evaluate("document.getElementById('connection').hidden"), 'standalone model configured');
    const records = await panel.evaluate(`(async () => {
      const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
      return (await chrome.tabs.sendMessage(tab.id, {type:'pmc:read'})).article.paragraphs;
    })()`);
    const quick = await checkReading(panel, paper, 'whole-mode', '速读', records);
    const deep = await checkReading(panel, paper, 'deep-mode', '精读', records);
    assert.equal(quick.calls, 1);
    assert.ok(quick.covered.size > 0 && quick.covered.size < records.length);
    assert.ok(deep.calls > quick.calls);
    assert.deepEqual(deep.covered, new Set(records.map(p => p.id)));
    assert.equal(await panel.evaluate("document.querySelectorAll('#history option').length"), 2);
    console.log(channel, context.browser().version(), paperId, records.length + ' paragraphs;',
      'quick', quick.covered.size, 'paragraphs,', quick.calls, 'call, jumped to', quick.ref + ';',
      'deep', deep.covered.size, 'paragraphs,', deep.calls, 'calls, jumped to', deep.ref);
  } finally {
    if (context) await context.close();
    await fs.rm(profile, {recursive:true, force:true});
  }
}

module.exports = {mockCompletions, checkReading};
if (require.main === module) run(process.argv[2] || 'msedge').catch(error => { console.error(error); process.exitCode = 1; });
