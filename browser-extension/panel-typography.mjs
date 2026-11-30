import {FONT_FAMILIES, SIZE_OPTIONS, fontFamilyCss, getTypography, resetTypography,
  setTypographyField, watchTypography} from './typography.mjs';

const toggle = document.getElementById('font-toggle');
const settings = document.getElementById('font-settings');
const status = document.getElementById('font-status');
const fields = [];

toggle.addEventListener('click', () => {
  settings.hidden = !settings.hidden;
  toggle.setAttribute('aria-expanded', String(!settings.hidden));
});
settings.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented) {
    settings.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    toggle.focus();
  }
});

function render(preferences) {
  const style = document.documentElement.style;
  style.setProperty('--panel-font-size', preferences.panel.size + 'px');
  const family = fontFamilyCss(preferences.panel.family);
  if (family) style.setProperty('--panel-font-family', family);
  else style.removeProperty('--panel-font-family');
  for (const {select, target, field} of fields) {
    select.value = String(preferences[target][field]);
  }
}

async function save(write, success = '') {
  status.textContent = '';
  try {
    await write();
    status.textContent = success;
  } catch {
    status.textContent = '字体设置未能保存，请重试。';
    try { render(await getTypography()); } catch { /* Keep the last applied style. */ }
  }
}

for (const target of ['panel', 'article']) {
  for (const field of ['size', 'family']) {
    const select = document.getElementById(target + '-font-' + field);
    if (field === 'size') {
      if (target === 'article') select.add(new Option('网页默认', '0'));
      for (const size of SIZE_OPTIONS) select.add(new Option(size + ' px', String(size)));
    } else {
      for (const [value, label] of Object.entries(FONT_FAMILIES)) select.add(new Option(label, value));
    }
    fields.push({select, target, field});
    select.addEventListener('change', () => {
      const value = field === 'size' ? Number(select.value) : select.value;
      save(() => setTypographyField(target, field, value));
    });
  }
}
document.getElementById('font-reset').addEventListener('click', () => {
  save(resetTypography, '已恢复默认字体和字号。');
});

let receivedChange = false;
watchTypography(preferences => {
  receivedChange = true;
  render(preferences);
});
try {
  const preferences = await getTypography();
  if (!receivedChange) render(preferences);
} catch {
  status.textContent = '暂时无法读取已保存的字体设置。';
}
