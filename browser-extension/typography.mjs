export const SIZE_OPTIONS = Object.freeze([12, 14, 16, 18, 20, 22, 24, 26, 28]);
export const FONT_FAMILIES = Object.freeze({default: '默认字体', sans: '无衬线', serif: '衬线', mono: '等宽'});

const fonts = {
  sans: 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif',
  serif: 'Georgia, "Songti SC", "Noto Serif CJK SC", SimSun, serif',
  mono: 'ui-monospace, Menlo, Consolas, "PingFang SC", monospace'
};
const defaults = {panel: {size: 14, family: 'default'}, article: {size: 0, family: 'default'}};

// Separate keys let two sidebar windows change different controls concurrently.
const storageKey = (target, field) => 'pmcTypography.' + target + '.' + field;
const keys = Object.keys(defaults).flatMap(target => Object.keys(defaults[target]).map(field => storageKey(target, field)));

export function fontFamilyCss(family) {
  return Object.hasOwn(fonts, family) ? fonts[family] : '';
}

function valid(target, field, value) {
  if (field === 'family') return typeof value === 'string' && Object.hasOwn(FONT_FAMILIES, value);
  return SIZE_OPTIONS.includes(value) || (target === 'article' && value === 0);
}

export async function getTypography() {
  const stored = await chrome.storage.local.get(keys);
  const settings = {panel: {...defaults.panel}, article: {...defaults.article}};
  for (const [target, values] of Object.entries(settings)) {
    for (const field of Object.keys(values)) {
      const value = stored[storageKey(target, field)];
      if (valid(target, field, value)) values[field] = value;
    }
  }
  return settings;
}

export async function setTypographyField(target, field, value) {
  if (!Object.hasOwn(defaults, target) || !Object.hasOwn(defaults[target], field) || !valid(target, field, value)) {
    throw Error('请选择列表中的字号或字体。');
  }
  await chrome.storage.local.set({[storageKey(target, field)]: value});
}

export function resetTypography() {
  return chrome.storage.local.remove(keys);
}

export function watchTypography(callback, target) {
  const watched = target ? keys.filter(key => key.startsWith('pmcTypography.' + target + '.')) : keys;
  let revision = 0;
  const listener = async (changes, area) => {
    if (area !== 'local' || !watched.some(key => Object.hasOwn(changes, key))) return;
    const current = ++revision;
    const settings = await getTypography();
    if (current === revision) await callback(settings);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => {
    revision++;
    chrome.storage.onChanged.removeListener(listener);
  };
}
