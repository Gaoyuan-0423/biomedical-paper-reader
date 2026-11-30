// A key belongs to exactly one official origin. Page URLs and saved article data
// are never used to construct a model endpoint or choose a credential.
export const PROVIDERS = Object.freeze([
  Object.freeze({id: 'deepseek', label: 'DeepSeek', defaultModel: 'deepseek-flash',
    keyPage: 'https://platform.deepseek.com/api_keys', endpoint: 'https://api.deepseek.com/chat/completions', originPattern: 'https://api.deepseek.com/*'}),
  Object.freeze({id: 'zhipu', label: '智谱 GLM', defaultModel: 'glm-5.3-flash',
    keyPage: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys', endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', originPattern: 'https://open.bigmodel.cn/*'})
]);
const CONFIG = 'pmcModelConfig', MODE = 'pmcModelMode', SESSION = 'pmcSessionModelKey';
const DESKTOP_ORIGIN = 'http://127.0.0.1/*';

export function getProvider(id) {
  const provider = PROVIDERS.find(entry => entry.id === id);
  if (!provider) throw Error('请选择支持的模型服务。');
  return provider;
}

export function hasModelPermission(provider) {
  return chrome.permissions.contains({origins: [getProvider(provider).originPattern]});
}

export async function requestDesktopPermission() {
  if (!await chrome.permissions.request({origins: [DESKTOP_ORIGIN]})) {
    throw Error('连接桌面版需要允许访问本机 BioReader。');
  }
}

// Keep simultaneous saves in separate sidebar windows from interleaving the
// local and session storage writes. Both Chrome and Edge provide Web Locks.
function settingsChange(work) {
  return navigator.locks.request('pmc-model-settings', work);
}

async function storedKey(provider, config) {
  if (config?.provider !== provider) return '';
  if (config.remember) return config.apiKey || '';
  const entry = (await chrome.storage.session.get(SESSION))[SESSION];
  return entry?.provider === provider ? entry.apiKey : '';
}

export async function getModelSettings() {
  const data = await chrome.storage.local.get([CONFIG, MODE, 'pmcConnection']);
  const config = data[CONFIG];
  const provider = PROVIDERS.find(p => p.id === config?.provider) || PROVIDERS[0];
  const savedMode = data[MODE];
  const mode = savedMode === 'plugin' || savedMode === 'desktop' ? savedMode : data.pmcConnection ? 'desktop' : 'plugin';
  return {mode, provider: provider.id, model: config?.model || provider.defaultModel,
    remember: config?.remember === true, hasKey: Boolean(await storedKey(provider.id, config))};
}

export async function getModelCredentials(provider) {
  getProvider(provider);
  const data = await chrome.storage.local.get(CONFIG);
  return storedKey(provider, data[CONFIG]);
}

export function setModelMode(mode) {
  if (mode !== 'desktop' && mode !== 'plugin') throw Error('解读方式无效。');
  return chrome.storage.local.set({[MODE]: mode});
}

export async function saveModelSettings({provider, model, apiKey, remember = false}) {
  const service = getProvider(provider);
  const name = String(model || '').trim();
  const entered = String(apiKey || '').trim();
  if (!name || name.length > 150 || /[\u0000-\u001f\u007f]/.test(name)) throw Error('请填写有效的模型名称。');
  if (entered && (!/^[!-~]+$/.test(entered) || entered.length > 2048)) throw Error('API Key 格式有误，请重新粘贴。');
  // Request before the first await: optional host grants require a user gesture.
  if (!await chrome.permissions.request({origins: [service.originPattern]})) {
    throw Error('已取消模型服务的访问授权，原设置已保留。');
  }
  await settingsChange(async () => {
    await chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'});
    const key = entered || await getModelCredentials(provider);
    if (!key) throw Error('请输入此服务的 API Key。');
    const config = {provider, model: name, remember: remember === true};
    if (config.remember) {
      await chrome.storage.local.set({[CONFIG]: {...config, apiKey: key}});
      await chrome.storage.session.remove(SESSION);
    } else {
      await chrome.storage.session.set({[SESSION]: {provider, apiKey: key}});
      await chrome.storage.local.set({[CONFIG]: config});
    }
  });
}

export async function clearModelCredentials(provider) {
  getProvider(provider);
  await settingsChange(async () => {
    const config = (await chrome.storage.local.get(CONFIG))[CONFIG];
    if (config?.provider !== provider) return;
    await chrome.storage.session.remove(SESSION);
    await chrome.storage.local.set({[CONFIG]: {provider, model: config.model, remember: false}});
  });
}
