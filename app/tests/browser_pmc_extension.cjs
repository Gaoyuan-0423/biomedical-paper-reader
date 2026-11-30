// Usage: node app/tests/browser_pmc_extension.cjs [chrome|msedge ...]
// Requires Playwright, installed browsers and a BioReader Python environment.
// Reads a public PMC article. Set PMC_SNAPSHOT_DIR to a directory containing its
// downloaded PMC3531190.html and PMC6232579.html for network-independent replay.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {randomBytes} = require('node:crypto');
const {once, EventEmitter} = require('node:events');
const {createInterface} = require('node:readline');
const {setTimeout: delay} = require('node:timers/promises');
const {chromium} = require('playwright');

const app = path.resolve(__dirname, '..');
const extension = path.resolve(app, '../browser-extension');
const pageUrl = 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3531190/';
const question = '这段话介绍了什么？';
const preserved = '这是读者已有的笔记。';
const mockModel = `
import re, sys
sys.path.insert(0, "backend")
import llm, service
async def complete(base, key, model, messages, **options):
    assert key == "test-only-key"
    prompt = messages[-1]["content"]
    evidence = prompt.split("<资料>", 1)[1]
    citation = re.search(r"\\[P[1-9]\\d*\\]", evidence).group()
    heading = "测试选段回答" if "读者问题：" in prompt else "测试全文回答"
    return "## " + heading + "\\n\\n已核对本文原段落 " + citation + "。"
llm.chat_once = complete
service.run()
`;

async function until(read, description, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(80);
  }
  throw Error('Timed out: ' + description);
}

async function startDesktop(library) {
  const python = process.env.BIOREADER_TEST_PYTHON || path.join(app, '.desktop-venv', 'bin', 'python');
  const child = spawn(python, ['-u', '-c', mockModel], {cwd: app, stdio: ['pipe', 'pipe', 'inherit']});
  const token = randomBytes(32).toString('hex');
  fs.mkdirSync(library);
  child.stdin.write(JSON.stringify({token, diagnostic_data: library}) + '\n');
  try {
    const lines = createInterface({input: child.stdout});
    const [line] = await Promise.race([once(lines, 'line'), once(child, 'exit').then(() => { throw Error('Service exited before ready'); })]);
    lines.close();
    const ready = JSON.parse(line);
    return {child, bootstrap: ready.url + '/?desktop_token=' + token};
  } catch (err) {
    child.kill();
    throw err;
  }
}

// Preapprove a site in the temporary profile's browser-managed extension settings.
// The extension must still call permissions.request before permissions.contains
// becomes true. No private profile or extension manifest is modified.
async function preapproveOptionalHost(context, channel, extensionId, host) {
  const settings = await context.newPage();
  try {
    await settings.goto(channel === 'msedge' ? 'edge://extensions/' : 'chrome://extensions/');
    await settings.evaluate(([id, origin]) => chrome.developerPrivate.addHostPermission(id, origin), [extensionId, host]);
  } finally {
    await settings.close();
  }
}

// Chromium exposes the native sidebar as a separate target outside the tabs list.
// Use the public CDP target protocol so every click operates on the real sidebar.
async function openPanel(context, browserCDP, extensionId, pmcTab) {
  const trigger = await context.newPage();
  const panelUrl = 'chrome-extension://' + extensionId + '/panel.html';
  await trigger.goto(panelUrl);
  const triggerCDP = await context.newCDPSession(trigger);
  const id = (await triggerCDP.send('Target.getTargetInfo')).targetInfo.targetId;
  const browserWindow = await trigger.evaluate(async () => (await chrome.windows.getCurrent()).id);
  const opened = await triggerCDP.send('Runtime.evaluate', {
    expression: `chrome.sidePanel.open({windowId:${browserWindow}}).then(()=>true)`,
    awaitPromise: true, userGesture: true, returnByValue: true
  });
  assert.equal(opened.result.value, true, 'Native side panel did not open');
  const target = await until(async () => (await browserCDP.send('Target.getTargets')).targetInfos.find(
    t => t.type === 'page' && t.url === panelUrl && t.targetId !== id), 'native sidebar');
  const {sessionId} = await browserCDP.send('Target.attachToTarget', {targetId: target.targetId, flatten: false});
  const pending = new Map();
  const events = new EventEmitter();
  browserCDP.on('Target.receivedMessageFromTarget', event => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message);
    if (message.method) events.emit(message.method, message.params);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  let sequence = 0;
  async function command(method, params) {
    const id = ++sequence;
    let timer;
    const ack = new Promise((resolve, reject) => {
      timer = setTimeout(() => { pending.delete(id); reject(Error('Native side panel stopped responding to ' + method)); }, 10000);
      pending.set(id, resolve);
    });
    await browserCDP.send('Target.sendMessageToTarget', {sessionId, message: JSON.stringify({
      id, method, params
    })});
    const msg = await ack.finally(() => clearTimeout(timer));
    if (msg.error) throw Error('Sidebar protocol failed: ' + msg.error.message);
    return msg.result;
  }
  async function evaluate(expression) {
    const answer = await command('Runtime.evaluate', {expression, awaitPromise:true, userGesture:true, returnByValue:true});
    if (answer.exceptionDetails) throw Error('Sidebar interaction failed: ' +
      (answer.exceptionDetails.exception?.description || answer.exceptionDetails.text));
    return answer.result.value;
  }
  await trigger.close();
  await pmcTab.bringToFront();
  const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
  const value = (id, val) => evaluate(`(() => {const el=document.getElementById(${JSON.stringify(id)}); el.value=${JSON.stringify(val)}; el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  const status = (id, match) => until(async () => String(await evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`)).includes(match), id + ' ' + match);
  return {evaluate, click, value, status, events, command};
}

async function openArticle(context, id) {
  const page = await context.newPage();
  const url = 'https://pmc.ncbi.nlm.nih.gov/articles/' + id + '/';
  if (process.env.PMC_SNAPSHOT_DIR) {
    const body = fs.readFileSync(path.join(process.env.PMC_SNAPSHOT_DIR, id + '.html'), 'utf8')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
    await page.route('**/*', route => route.request().url() === url
      ? route.fulfill({contentType:'text/html; charset=utf-8', body}) : route.abort());
  }
  await page.goto(url, {waitUntil:'domcontentloaded', timeout:35000});
  await page.locator('article .main-article-body').waitFor();
  return page;
}

async function run(channel) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bioreader-pmc-e2e-'));
  const downloads = path.join(work, 'downloads');
  fs.mkdirSync(downloads);
  let desktop, context;
  try {
    desktop = await startDesktop(path.join(work, 'library'));
    context = await chromium.launchPersistentContext(path.join(work, 'profile'), {
      channel, headless: !process.env.HEADED, ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--enable-unsafe-extension-debugging', '--no-default-browser-check'], acceptDownloads: true
    });
    const browserCDP = await context.browser().newBrowserCDPSession();
    const {id} = await browserCDP.send('Extensions.loadUnpacked', {path: extension});
    await preapproveOptionalHost(context, channel, id, 'http://127.0.0.1/*');
    await browserCDP.send('Browser.setDownloadBehavior', {behavior:'allow', downloadPath:downloads, eventsEnabled:true});
    const desktopPage = context.pages()[0];
    desktopPage.setDefaultTimeout(10000);
    await desktopPage.goto(desktop.bootstrap);
    await desktopPage.locator('#btn-settings').click();
    await desktopPage.locator('#set-api-key').fill('test-only-key');
    await desktopPage.locator('#settings-save').click();
    await desktopPage.locator('#btn-settings').click();
    await desktopPage.locator('#pmc-settings summary').click();
    await desktopPage.locator('#pmc-pair').click();
    await desktopPage.locator('#pmc-pair-code').waitFor({state:'visible'});
    const code = await desktopPage.locator('#pmc-pair-code').inputValue();
    assert.match(code, /^BR1:\d+:[0-9a-f]{64}$/);
    await desktopPage.locator('#settings-close').click();

    const pmc = await openArticle(context, 'PMC3531190');
    const panel = await openPanel(context, browserCDP, id, pmc);
    await panel.status('paper-title', 'GenBank');
    await panel.evaluate("(() => {const mode = document.querySelector('#model-mode'); mode.value='desktop'; mode.dispatchEvent(new Event('change'));})()");
    await until(() => panel.evaluate("document.querySelector('#pair-code').getClientRects().length > 0"), 'desktop connection controls');
    await panel.value('pair-code', code);
    await panel.evaluate("document.querySelector('#pair-form button[type=submit]').click()");
    await panel.status('analysis-status','已保存本机连接码');
    await panel.click('analyze');
    await panel.status('answer','测试全文回答');
    await panel.status('history','全文速读');
    await panel.evaluate("document.querySelector('#answer .ref').click()");
    await panel.status('record-status','已在原文中定位');
    assert.equal(await pmc.evaluate(() => document.getAnimations().filter(a => a.id === 'bioreader-pmc-citation').length), 1);
    await panel.click('download');
    const filename = await until(() => fs.readdirSync(downloads).find(n => n.endsWith('.md')), 'downloaded Markdown');
    const md = fs.readFileSync(path.join(downloads, filename),'utf8');
    for (const expected of ['GenBank', pageUrl, '全文速读', '测试全文回答', '引用的原文段落']) assert.ok(md.includes(expected));
    await panel.click('save');
    await panel.status('record-status','已保存到 BioReader');
    await panel.click('save');
    await panel.status('record-status','找到相同解读');

    await panel.click('deep-mode');
    await panel.status('analyze','开始精读');
    await panel.click('analyze');
    await panel.status('history','全文精读');
    await panel.click('download');
    const deepFile = await until(() => fs.readdirSync(downloads).find(n => n.includes('精读') && n.endsWith('.md')), 'in-depth Markdown');
    assert.ok(fs.readFileSync(path.join(downloads, deepFile), 'utf8').includes('全文精读'));
    await panel.click('save');
    await panel.status('record-status','已保存到 BioReader');

    const peer = await openArticle(context, 'PMC6232579');
    await panel.status('paper-title', 'Heaviside');
    assert.equal(await panel.evaluate("document.getElementById('reading').hidden"), true);
    await pmc.bringToFront();
    await panel.status('paper-title', 'GenBank');
    await until(() => panel.evaluate("!document.getElementById('reading').hidden && document.getElementById('answer').textContent.includes('测试全文回答')"),
      'saved answer restored on its original tab');
    await peer.close();

    await desktopPage.bringToFront();
    await desktopPage.reload();
    const open = desktopPage.locator('.paper-open').filter({hasText:'GenBank'});
    await open.click();
    await desktopPage.locator('#view-edit').click();
    await Promise.all([
      desktopPage.waitForResponse(r => r.request().method() === 'PATCH' && /\/api\/papers\/[^/]+$/.test(r.url()) && r.ok()),
      desktopPage.locator('#editor').fill(preserved)
    ]);
    await pmc.bringToFront();
    await panel.status('paper-title','GenBank');
    const selected = await pmc.evaluate(() => {
      const p = document.querySelector('article .main-article-body > section:not(.abstract) p');
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      let node;
      while (walker.nextNode()) { if (walker.currentNode.length > 28) { node = walker.currentNode; break; } }
      const range = document.createRange();
      range.setStart(node, 1);
      range.setEnd(node, 27);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return range.toString().trim();
    });
    await panel.click('selection-mode');
    await panel.status('selected-text', selected);
    await panel.value('question', question);
    await panel.click('analyze');
    await panel.status('answer', '测试选段回答');
    await panel.evaluate("document.querySelector('#answer .ref').click()");
    await panel.status('record-status', '已在原文中定位');
    assert.ok(await pmc.evaluate(text => document.getAnimations().some(animation =>
      animation.id === 'bioreader-pmc-citation' && animation.effect.target.textContent.includes(text)), selected));
    await panel.click('download');
    const selectedFile = await until(() => fs.readdirSync(downloads).find(n => n.includes('选段') && n.endsWith('.md')), 'selection Markdown');
    const selectedMD = fs.readFileSync(path.join(downloads, selectedFile), 'utf8');
    for (const expected of [selected, question, '测试选段回答', '引用的原文段落']) assert.ok(selectedMD.includes(expected));
    await panel.click('save');
    await panel.status('record-status', '已保存到 BioReader');
    await panel.click('save');
    await panel.status('record-status', '找到相同解读');

    await desktopPage.bringToFront();
    await desktopPage.reload();
    await open.click();
    await desktopPage.locator('#view-preview').click();
    assert.equal(await desktopPage.locator('.paper-open').count(), 1);
    const cards = desktopPage.locator('#pmc-saved-readings > div > details');
    await until(async () => (await cards.count()) === 3, 'three readings on one paper');
    assert.equal(await cards.locator(':scope > summary').filter({hasText:'全文速读'}).count(), 1);
    assert.equal(await cards.locator(':scope > summary').filter({hasText:'全文精读'}).count(), 1);
    const selectionCard = cards.filter({hasText:question});
    await selectionCard.locator(':scope > summary').click();
    await selectionCard.locator(':scope > blockquote').waitFor({state:'visible'});
    assert.ok((await selectionCard.innerText()).includes(selected));
    assert.ok((await selectionCard.innerText()).includes('测试选段回答'));
    await selectionCard.locator('details summary').click();
    assert.ok((await selectionCard.locator('details blockquote').innerText()).includes(selected));
    assert.equal(await desktopPage.locator('#preview').innerText(), preserved);
    console.log(channel, context.browser().version(), 'native sidebar: pairing, quick and deep readings, selection, citations, tab isolation, all three Markdown files, duplicate saves and desktop reopen passed');
  } finally {
    if (context) await context.close();
    if (desktop && desktop.child.exitCode === null && desktop.child.signalCode === null) {
      const done = once(desktop.child,'exit');
      desktop.child.stdin.end();
      await done;
    }
    fs.rmSync(work,{recursive:true, force:true});
  }
}
module.exports = {until, preapproveOptionalHost, openPanel, openArticle, startDesktop};

if (require.main === module) (async () => {
  for (const channel of process.argv.slice(2).length ? process.argv.slice(2) : ['chrome','msedge']) await run(channel);
})().catch(err => { console.error(err); process.exitCode = 1; });
