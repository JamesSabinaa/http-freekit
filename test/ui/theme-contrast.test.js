import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const styles = fs.readFileSync(new URL('../../src/ui/styles.css', import.meta.url), 'utf8');

function block(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = styles.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]+)\\}`));
  assert.ok(match, `missing CSS block ${selector}`);
  return match[1];
}

function variable(css, name) {
  const match = css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'));
  assert.ok(match, `missing --${name}`);
  return match[1];
}

function luminance(hex) {
  if (hex.length === 4) hex = '#' + [...hex.slice(1)].map(channel => channel.repeat(2)).join('');
  const channels = hex.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255);
  const linear = channels.map(channel => channel <= 0.04045
    ? channel / 12.92
    : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(left, right) {
  const first = luminance(left);
  const second = luminance(right);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function assertNormalTextContrast(foreground, background, label) {
  assert.ok(contrast(foreground, background) >= 4.5, `${label} must meet 4.5:1 contrast`);
}

test('built-in normal-text palette meets contrast on its declared surfaces', () => {
  const dark = block(':root');
  const light = block('[data-theme="light"]');

  assertNormalTextContrast(variable(dark, 'text-lowlight'), variable(dark, 'bg-main'), 'dark lowlight text');
  assertNormalTextContrast(variable(dark, 'text-watermark'), variable(dark, 'bg-main'), 'dark watermark text');
  assertNormalTextContrast(variable(light, 'text-watermark'), variable(light, 'bg-main'), 'light watermark on main');
  assertNormalTextContrast(variable(light, 'text-watermark'), variable(light, 'bg-container'), 'light watermark on container');

  for (const backgroundName of [
    'action-bg',
    'action-hover-bg',
    'jvm-action-bg',
    'jvm-action-hover-bg',
    'status-pill-1xx',
    'status-pill-2xx',
    'status-pill-3xx',
    'status-pill-4xx',
    'status-pill-5xx'
  ]) {
    assertNormalTextContrast('#ffffff', variable(dark, backgroundName), backgroundName);
  }
});

test('High Contrast gives white input and highlight surfaces an effective black foreground', () => {
  const highContrast = block('[data-theme="high-contrast"]');
  assert.equal(variable(highContrast, 'input-text-color').toLowerCase(), '#000000');
  assert.equal(variable(highContrast, 'highlight-text-color').toLowerCase(), '#000000');
  assert.match(styles, /\[data-theme="high-contrast"\] input,[\s\S]*?color:\s*var\(--input-text-color\) !important;/);
  assert.match(styles, /\.detail-pill\.pill-muted\s*\{[\s\S]*?color:\s*var\(--highlight-text-color\);/);
  assert.match(styles, /\.context-menu-item:hover,[\s\S]*?color:\s*var\(--highlight-text-color\);/);
  assert.match(styles, /\.filter-hint-item:hover\s*\{[\s\S]*?color:\s*var\(--highlight-text-color\);/);
});

test('breakpoint values and interceptor panels use readable text on input backgrounds', () => {
  for (const [panel, text = panel] of [
    ['.breakpoint-edit-value'],
    ['.intercept-card-config .config-code-block'],
    ['.android-device-item', '.android-device-model'],
    ['.jvm-process-item', '.jvm-process-name']
  ]) {
    assert.match(block(panel), /background:\s*var\(--bg-input\);/);
    assert.match(block(text), /color:\s*var\(--input-text-color\);/);
    for (const selector of [':root', '[data-theme="light"]', '[data-theme="high-contrast"]']) {
      const palette = block(selector);
      assertNormalTextContrast(variable(palette, 'input-text-color'), variable(palette, 'bg-input'), text);
    }
  }
});

test('response summary labels and values remain readable on each built-in theme', () => {
  const declarations = css => Object.fromEntries([...css.matchAll(/([\w-]+):\s*([^;]+);/g)]
    .map(([, name, value]) => [name, value.trim()]));
  const findBlock = selector => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return styles.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]+)\\}`))?.[1] || '';
  };
  const summary = declarations(block('.detail-summary-item'));
  const label = declarations(block('.detail-summary-label'));
  const value = declarations(block('.detail-summary-value'));
  for (const theme of ['dark', 'light', 'high-contrast']) {
    const selector = `[data-theme="${theme}"]`;
    const palette = { ...declarations(block(':root')), ...declarations(findBlock(selector)) };
    const resolve = color => color.replace(/var\((--[\w-]+)\)/g, (_, name) => resolve(palette[name]));
    const item = { ...summary, ...declarations(findBlock(`${selector} .detail-summary-item`)) };
    const labelStyle = { ...label, ...declarations(findBlock(`${selector} .detail-summary-label`)) };
    const valueStyle = { ...value, ...declarations(findBlock(`${selector} .detail-summary-value`)) };
    const background = resolve(item.background);
    const inheritedColor = item.color || 'var(--text-main)';
    assertNormalTextContrast(resolve(labelStyle.color || inheritedColor), background, `${theme} summary labels`);
    assertNormalTextContrast(resolve(valueStyle.color || inheritedColor), background, `${theme} summary values`);
    if (theme === 'high-contrast') {
      const badgeStyle = declarations(findBlock(`${selector} .detail-summary-item .status-badge`));
      for (const family of [1, 2, 3, 4, 5]) {
        const statusStyle = declarations(block(`.status-${family}xx`));
        assertNormalTextContrast(resolve(badgeStyle.color || statusStyle.color || inheritedColor),
          background, `High Contrast summary status ${family}xx`);
      }
    }
  }
});

test('accent text meets contrast on base and tinted surfaces without changing decorative accents', () => {
  const mix = (foreground, background, opacity) => '#' + foreground.slice(1).match(/../g)
    .map((channel, index) => Math.round(parseInt(channel, 16) * opacity
      + parseInt(background.slice(1 + index * 2, 3 + index * 2), 16) * (1 - opacity))
      .toString(16).padStart(2, '0')).join('');
  for (const selector of [':root', '[data-theme="light"]']) {
    const theme = block(selector);
    const accent = variable(theme, 'pop-color');
    const text = variable(theme, 'pop-text-color');
    assert.equal(accent, '#e1421f', 'decorative accent stays unchanged');
    for (const surface of ['bg-main', 'bg-lowlight', 'bg-container', 'bg-input', 'bg-highlight']) {
      const background = variable(theme, surface);
      assertNormalTextContrast(text, background, `${selector} accent text on ${surface}`);
      for (const opacity of [0.06, 0.07, 0.14]) {
        assertNormalTextContrast(text, mix(accent, background, opacity), `${selector} tinted ${surface}`);
      }
    }
  }
});
