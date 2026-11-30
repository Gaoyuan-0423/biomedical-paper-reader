// No desktop service or paid key is required. Run with Playwright and installed
// Chrome/Edge: node app/tests/browser_pmc_standalone.cjs [chrome|msedge ...]
// Set PMC_CHECK_ARCHIVE=1 to start a disposable BioReader only after standalone
// reading has passed and verify optional archiving using its actual pairing UI.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {once} = require('node:events');
const {chromium} = require('playwright');
const {openPanel, openArticle, preapproveOptionalHost, startDesktop, until} = require('./browser_pmc_extension.cjs');

const extension = process.env.BIOREADER_TEST_EXTENSION_DIR || path.resolve(__dirname, '../../browser-extension');
const services = {
  deepseek: {origin:'https://api.deepseek.com', path:'/chat/completions'},
  zhipu: {origin:'https://open.bigmodel.cn', path:'/api/paas/v4/chat/completions'}
};
const keyFor = id => 'test-only-fake-reader-' + id;
const keys = Object.keys(services).map(keyFor);
const hasKey = data => keys.some(key => String(data).includes(key));
const localPermission = 'http://127.0.0.1/*';
const textQuestion = '请解释选中的短句。';

function modelInterceptor(panel) {
  const calls = [], problems = [];
  let redirect = false, archiveUrl = null;
  async function handle({requestId, request}) {
    const url = new URL(request.url);
    const provider = Object.entries(services).find(([,service]) => service.origin + service.path === request.url)?.[0];
    const headers = Object.fromEntries(Object.entries(request.headers).map(([k,v]) => [k.toLowerCase(), v]));
    if (request.url === archiveUrl && request.method === 'POST') {
      assert.ok(!hasKey(JSON.stringify(request)), 'Model credential reached the archive bridge');
      calls.push({archive:true});
      return panel.command('Fetch.continueRequest', {requestId});
    }
    if (request.method === 'OPTIONS' && (provider || request.url === archiveUrl)) {
      assert.ok(!hasKey(JSON.stringify(request)), 'Preflight exposed the model key');
      if (!provider) return panel.command('Fetch.continueRequest', {requestId});
      return panel.command('Fetch.fulfillRequest', {requestId, responseCode:204, responseHeaders:[
        {name:'Access-Control-Allow-Origin',value:headers.origin || '*'},
        {name:'Access-Control-Allow-Methods',value:'POST'},
        {name:'Access-Control-Allow-Headers',value:'Authorization, Content-Type'}
      ]});
    }
    assert.ok(provider, 'Unexpected sidebar HTTP destination: ' + url.origin + url.pathname);
    assert.equal(request.method, 'POST');
    assert.ok(headers.authorization === 'Bearer ' + keyFor(provider), 'Credential does not match the chosen provider');
    assert.ok(!headers.cookie && !headers.referer, 'Provider received a cookie or referrer');
    assert.ok(!hasKey(request.postData), 'Credential included in model input');
    const prompt = JSON.parse(request.postData).messages.at(-1).content;
    const evidence = prompt.split('<资料>')[1].split('</资料>')[0];
    const id = evidence.match(/\[P[1-9]\d*\]/)[0];
    const selection = prompt.includes('读者问题：' + textQuestion);
    calls.push({provider, selection, evidence});
    if (redirect) {
      return panel.command('Fetch.fulfillRequest', {requestId, responseCode:307, responseHeaders:[
        {name:'Location', value:'https://unrelated.invalid/test-redirect'}
      ]});
    }
    const body = JSON.stringify({choices:[{finish_reason:'stop', message:{
      role:'assistant', content:'## ' + (selection ? '选区测试解读' : '整篇测试解读') + '\n\n来源 ' + id + '。'
    }}]});
    return panel.command('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[
      {name:'Content-Type',value:'application/json'}
    ],body:Buffer.from(body).toString('base64')});
  }
  panel.events.on('Fetch.requestPaused', async event => {
    try { await handle(event); } catch (err) {
      problems.push(err.message);
      await panel.command('Fetch.failRequest',{requestId:event.requestId,errorReason:'BlockedByClient'});
    }
  });
  return {calls, problems, redirect(value) { redirect = value; }, archive(url) { archiveUrl = url; }};
}

async function selectProvider(panel, id) {
  await panel.evaluate(`(() => { const el=document.getElementById('model-provider'); el.value=${JSON.stringify(id)}; el.dispatchEvent(new Event('change')); })()`);
  await panel.value('model-key', keyFor(id));
  assert.equal(await panel.evaluate("document.getElementById('model-remember').checked"),false);
  await panel.click('model-save');
  await until(() => panel.evaluate("document.getElementById('connection').hidden"), 'model settings saved');
}

async function checkArchive(context,channel,id,panel,pmc,work,interceptor) {
  const desktop = await startDesktop(path.join(work,'library'));
  try {
    const desktopPage = await context.newPage();
    await desktopPage.goto(desktop.bootstrap);
    await desktopPage.locator('#btn-settings').click();
    await desktopPage.locator('#pmc-settings summary').click();
    await desktopPage.locator('#pmc-pair').click();
    await desktopPage.locator('#pmc-pair-code').waitFor({state:'visible'});
    const code = await desktopPage.locator('#pmc-pair-code').inputValue();
    interceptor.archive(new URL(desktop.bootstrap).origin + '/api/pmc-browser/save');
    await preapproveOptionalHost(context,channel,id,localPermission);
    await pmc.bringToFront();
    await panel.status('paper-title','GenBank');
    await until(() => panel.evaluate("!document.getElementById('workspace').hidden && !document.getElementById('reading').hidden && !document.getElementById('save').disabled && document.getElementById('answer').textContent.includes('选区测试解读')"), 'restored answer ready for archiving');
    await panel.click('save');
    await until(() => panel.evaluate("!!document.getElementById('pair-code').getClientRects().length"),'archive pairing controls');
    await panel.value('pair-code',code);
    await panel.evaluate("document.querySelector('#pair-form button[type=submit]').click()");
    await panel.status('analysis-status','已保存本机连接码');
    assert.equal(await panel.evaluate("document.getElementById('model-mode').value"),'plugin');
    await panel.click('save');
    await panel.status('record-status','已保存到 BioReader');
    await panel.click('save');
    await panel.status('record-status','相同解读');
    assert.equal(interceptor.calls.filter(c=>c.archive).length,2);
    await desktopPage.bringToFront();
    await desktopPage.reload();
    await desktopPage.locator('.paper-open').filter({hasText:'GenBank'}).click();
    await desktopPage.locator('#view-preview').click();
    const item = desktopPage.locator('#pmc-saved-readings > div > details');
    await item.locator('.markdown-body').waitFor({state:'visible'});
    assert.equal(await item.evaluate(node => node.open),true,'First reading should open on a paper with empty notes');
    assert.ok((await item.innerText()).includes('选区测试解读'));
    assert.equal(await item.count(),1);
  } finally {
    if (desktop.child.exitCode !== null || desktop.child.signalCode !== null) throw Error('Temporary desktop service exited unexpectedly');
    const ended = once(desktop.child,'exit');
    desktop.child.stdin.end();
    await ended;
  }
}

async function run(channel) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(),'bioreader-independent-'));
  const downloads = path.join(work,'downloads');
  fs.mkdirSync(downloads);
  const context = await chromium.launchPersistentContext(path.join(work,'profile'), {
    channel, headless:true, ignoreDefaultArgs:['--disable-extensions'], args:['--enable-unsafe-extension-debugging']
  });
  let interceptor;
  try {
    const cdp = await context.browser().newBrowserCDPSession();
    const {id} = await cdp.send('Extensions.loadUnpacked',{path:extension});
    await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
    const [first,second] = channel==='msedge' ? ['zhipu','deepseek'] : ['deepseek','zhipu'];
    const pmc = await openArticle(context,'PMC3531190');
    const panel = await openPanel(context,cdp,id,pmc);
    interceptor = modelInterceptor(panel);
    await panel.command('Fetch.enable',{patterns:[{urlPattern:'http*',requestStage:'Request'}]});
    await panel.status('paper-title','GenBank');
    const permission = origin => panel.evaluate('chrome.permissions.contains({origins:['+JSON.stringify(origin)+']})');
    assert.equal(await panel.evaluate("document.getElementById('model-mode').value"),'plugin');
    assert.equal(await permission(localPermission),false);
    for (const service of Object.values(services)) assert.equal(await permission(service.origin+'/*'),false);
    // Preapproving only this site avoids an unattended native confirmation bubble.
    // The extension itself still requests the selected host from its settings button.
    await preapproveOptionalHost(context,channel,id,services[first].origin+'/*');
    await pmc.bringToFront();
    await selectProvider(panel,first);
    assert.equal(await permission(services[first].origin+'/*'),true);
    assert.equal(await permission(services[second].origin+'/*'),false);
    await panel.click('analyze');
    await panel.status('answer','整篇测试解读');
    assert.ok(interceptor.calls.some(c => c.provider===first && !c.selection));
    await panel.evaluate("document.querySelector('#answer .ref').click()");
    await panel.status('record-status','已在原文中定位');
    assert.ok(await pmc.evaluate(() => document.getAnimations().some(a => a.id==='bioreader-pmc-citation')));
    await panel.click('download');
    const wholeFile = await until(() => fs.readdirSync(downloads).find(n=>n.includes('全文') && n.endsWith('.md')), 'article Markdown');
    const whole = fs.readFileSync(path.join(downloads,wholeFile),'utf8');
    assert.ok(whole.includes('GenBank') && whole.includes('引用的原文段落') && !hasKey(whole));

    await preapproveOptionalHost(context,channel,id,services[second].origin+'/*');
    await pmc.bringToFront();
    await panel.click('connection-toggle');
    await selectProvider(panel,second);
    assert.equal(await permission(services[second].origin+'/*'),true);
    const selected = await pmc.evaluate(() => {
      const node = document.querySelector('article .main-article-body section.abstract p').firstChild;
      const r=new Range(); r.setStart(node,0); r.setEnd(node,Math.min(node.length,26));
      getSelection().removeAllRanges(); getSelection().addRange(r); return r.toString().trim();
    });
    assert.ok(selected.length>8);
    await panel.click('selection-mode');
    await panel.status('selected-text',selected);
    await panel.value('question',textQuestion);
    await panel.click('analyze');
    await panel.status('answer','选区测试解读');
    const selectedCalls = interceptor.calls.filter(c=>c.selection);
    assert.equal(selectedCalls.length,1);
    assert.equal(selectedCalls[0].provider,second);
    assert.equal(selectedCalls[0].evidence.split('\n').slice(2).join('\n').trim(),selected);
    await panel.evaluate("document.querySelector('#answer .ref').click()");
    await panel.status('record-status','已在原文中定位');
    assert.ok(await pmc.evaluate(s=>document.getAnimations().some(a=>a.id==='bioreader-pmc-citation' && a.effect.target.textContent.includes(s)),selected));
    await panel.click('download');
    const selectionFile = await until(()=>fs.readdirSync(downloads).find(n=>n.includes('选段') && n.endsWith('.md')), 'selection Markdown');
    const selectionMd = fs.readFileSync(path.join(downloads,selectionFile),'utf8');
    assert.ok(selectionMd.includes(selected) && selectionMd.includes(textQuestion) && !hasKey(selectionMd));
    assert.ok(!hasKey(await panel.evaluate('chrome.storage.local.get(null).then(JSON.stringify)')));
    assert.equal(await panel.evaluate("chrome.storage.local.get('pmcConnection').then(r=>Boolean(r.pmcConnection))"),false);
    assert.equal(await permission(localPermission),false);
    const tabsCannotReadKey=await panel.evaluate(`(async()=>{
      const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
      const [r]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:async()=>{
        try { return !JSON.stringify(await chrome.storage.session.get(null)).includes('test-only-fake-reader-'); }
        catch { return true; }
      }});
      return r.result;
    })()`);
    assert.equal(tabsCannotReadKey,true,'Article content script could read the test model key');

    const peer=await openArticle(context,'PMC6232579');
    await panel.status('paper-title','Heaviside');
    assert.equal(await panel.evaluate("document.getElementById('reading').hidden"),true);
    await peer.close(); await pmc.bringToFront();
    await panel.status('paper-title','GenBank');
    await panel.status('answer','选区测试解读');
    assert.equal(await panel.evaluate("document.querySelectorAll('#history option').length"),2);
    // A malicious redirect must never send the key (or even the body) to a new host.
    interceptor.redirect(true);
    await panel.click('whole-mode');
    const before=interceptor.calls.length;
    await panel.click('analyze');
    await until(()=>interceptor.calls.length>before,'controlled redirect');
    await until(()=>panel.evaluate("!document.getElementById('analyze').disabled && !!document.getElementById('analysis-status').textContent"),'redirect rejected');
    assert.equal(await panel.evaluate("document.querySelectorAll('#history option').length"),2);
    assert.equal(await permission(localPermission),false);
    assert.deepEqual(interceptor.problems,[]);
    if (process.env.PMC_CHECK_ARCHIVE) {
      const modelCalls = interceptor.calls.filter(c => c.provider).length;
      await checkArchive(context,channel,id,panel,pmc,work,interceptor);
      assert.equal(interceptor.calls.filter(c => c.provider).length, modelCalls);
      assert.deepEqual(interceptor.problems,[]);
    }
    console.log(channel,context.browser().version(),'native standalone panel: both providers, source-scoped prompts, highlights, Markdown, history, isolated keys and redirect rejection passed' +
      (process.env.PMC_CHECK_ARCHIVE ? ', optional desktop archiving passed' : ''));
  } finally {
    if (interceptor?.problems.length) console.error(interceptor.problems);
    await context.close();
    fs.rmSync(work,{recursive:true,force:true});
  }
}
(async()=>{ for (const channel of process.argv.slice(2).length?process.argv.slice(2):['chrome','msedge']) await run(channel); })()
  .catch(e=>{ console.error(e); process.exitCode=1; });
