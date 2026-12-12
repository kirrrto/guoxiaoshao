/** Headless browser QA for build.mjs output; never controls the user's desktop. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { inspectMembershipLayout } from './membership-layout.mjs';
import { inspectNotificationLayout } from './notification-layout.mjs';
import { inspectStockLayout } from './stock-layout.mjs';
import { inspectDeadlineLayout } from './deadline-layout.mjs';
import { inspectConfigurationLayout } from './configuration-layout.mjs';
const require = createRequire(import.meta.url);
const args = process.argv.slice(2), directory = path.resolve(args[0] || path.join(os.tmpdir(), 'guoxiaoshao-ui-preview'));
const colorScheme = args.includes('--dark') ? 'dark' : 'light';
const membershipFontPreview = args.includes('--membership-fonts-only');
const notificationFontPreview = args.includes('--notification-fonts-only');
const stockFontPreview = args.includes('--stock-fonts-only');
const deadlineFontPreview = args.includes('--v350-fonts-only');
const stockFontScenarios = ['stock-old-expanded', 'stock-mixed-expanded', 'stock-unknown', 'stock-offline'];
const fontPreview = membershipFontPreview || notificationFontPreview || stockFontPreview || deadlineFontPreview;
let playwright;
try { playwright = require('playwright'); }
catch { playwright = require(path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')); }
const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
if (!Array.isArray(manifest.snapshots) || !manifest.snapshots.length) throw Error('No layout snapshots in preview manifest');
if (!Array.isArray(manifest.sourceHashes) || !manifest.sourceHashes.length) throw Error('Preview source hashes missing; rebuild before layout verification.');
if (deadlineFontPreview && !manifest.v350Preview) throw Error('--v350-fonts-only requires --v350-only');
if (membershipFontPreview && !manifest.membershipNativePreview) throw Error('--membership-fonts-only requires a --membership-native-only build');
if (membershipFontPreview && args.includes('--images-only')) throw Error('--membership-fonts-only cannot be combined with --images-only');
if (notificationFontPreview && !manifest.notificationTestPreview) throw Error('--notification-fonts-only requires a --notification-test-only build');
if (notificationFontPreview && (membershipFontPreview || args.includes('--images-only'))) throw Error('--notification-fonts-only cannot be combined with another filter');
if (stockFontPreview && (membershipFontPreview || notificationFontPreview || args.includes('--images-only'))) throw Error('--stock-fonts-only cannot be combined with another filter');
if (stockFontPreview && (!manifest.snapshots.length || manifest.snapshots.some(item => item.page !== 'follow' || !item.expectedStock))) throw Error('--stock-fonts-only requires a --stock-only build');
const membershipFontScenarios = ['payment-ready', 'payment-expired', 'payment-annual', 'payment-upgrade-monthly', 'payment-upgrade-annual'];
const notificationFontScenarios = ['notification-test-ready', 'notification-test-accepted', 'notification-test-authorized', 'notification-test-authorized-no-quota', 'notification-test-pending-other', 'notification-test-not-received', 'notification-test-rules'];
const selected = membershipFontPreview
  ? manifest.snapshots.filter(item => [320, 375].includes(item.width) && membershipFontScenarios.includes(item.scenario))
  : notificationFontPreview ? manifest.snapshots.filter(item => [320, 375].includes(item.width) && notificationFontScenarios.includes(item.scenario))
  : stockFontPreview ? manifest.snapshots.filter(item => [320, 375].includes(item.width) && stockFontScenarios.includes(item.scenario))
  : args.includes('--images-only') ? manifest.snapshots.filter(item => item.page === 'query' && ['member', 'longcontent'].includes(item.scenario)) : manifest.snapshots;
if (!selected.length) throw Error('No layout snapshots match the requested checks');
if (membershipFontPreview && membershipFontScenarios.some(scenario => [320, 375].some(width => !selected.some(item => item.scenario === scenario && item.width === width)))) throw Error('Membership font stress requires both widths and all five account states');
if (notificationFontPreview && notificationFontScenarios.some(scenario => [320, 375].some(width => !selected.some(item => item.scenario === scenario && item.width === width)))) throw Error('Notification font stress requires both widths and every interaction state');
if (stockFontPreview && (selected.length !== 8 || stockFontScenarios.some(scenario => [320, 375].some(width => !selected.some(item => item.scenario === scenario && item.width === width))))) throw Error('Stock font stress requires both widths and all four inventory states');
function verifyPreviewSources() {
  for (const source of manifest.sourceHashes) {
    const current = crypto.createHash('sha256').update(fs.readFileSync(path.join(manifest.source, source.file))).digest('hex');
    if (current !== source.sha256) throw Error(`Preview source changed: ${source.file}. Re-run build.mjs before layout verification.`);
  }
}
verifyPreviewSources();
const screenshotBase = deadlineFontPreview ? 'screenshots-v350-fonts' : membershipFontPreview ? 'screenshots-membership-fonts' : notificationFontPreview ? 'screenshots-notification-fonts' : stockFontPreview ? 'screenshots-stock-fonts' : 'screenshots';
const screenshots = path.join(directory, colorScheme === 'dark' ? `${screenshotBase}-dark` : screenshotBase); fs.mkdirSync(screenshots, { recursive: true });
let browser;
const configuredExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
try { browser = await playwright.chromium.launch({ headless: true, ...(configuredExecutable ? { executablePath: configuredExecutable } : {}) }); }
catch (error) {
  const executable = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(file => fs.existsSync(file));
  if (!executable) throw error;
  browser = await playwright.chromium.launch({ headless: true, executablePath: executable });
}
const report = { renderer: 'headless Chromium rendering generated WXML/WXSS approximation; not WeChat', generatedAt: new Date().toISOString(), snapshots: [], screenshotDirectory: screenshots };
const context = await browser.newContext({ deviceScaleFactor: 1, colorScheme });
report.colorScheme = colorScheme;
report.fontScale = fontPreview ? 1.3 : 1;
report.fontScaleProfile = fontPreview ? 'All computed font sizes and line heights scaled 1.3x in Chromium; not native WeChat font scaling evidence' : null;
report.sourceHashes = manifest.sourceHashes || [];
report.buttonConstraintProfile = manifest.buttonConstraintProfile || null;
report.membershipNativePreview = Boolean(manifest.membershipNativePreview);
report.notificationTestPreview = Boolean(manifest.notificationTestPreview);
report.buttonConstraintCss = manifest.buttonConstraintCss || '';
report.rpxRoundingProfile = manifest.rpxRoundingProfile || null;
if (!manifest.remoteImages) await context.route(/^https?:/, route => route.abort());
try {
  const page = await context.newPage();
  await page.goto(pathToFileURL(path.join(directory, 'index.html')).href);
  const indexTargets = await page.evaluate(() => {
    const pageSelect = document.querySelector('#page'), scenarioSelect = document.querySelector('#scenario'), widthSelect = document.querySelector('#width');
    const values = control => [...control.options].map(option => option.value), choose = (control, value) => { control.value = value; control.dispatchEvent(new Event('change')); };
    const targets = [];
    for (const pageName of values(pageSelect)) {
      choose(pageSelect, pageName);
      for (const scenario of values(scenarioSelect)) {
        choose(scenarioSelect, scenario);
        for (const width of values(widthSelect)) {
          choose(widthSelect, width);
          targets.push({ page: pageName, scenario, width: Number(width), file: document.querySelector('#frame').getAttribute('src') });
        }
      }
    }
    return targets;
  });
  const invalidTargets = indexTargets.filter(target => !manifest.snapshots.some(item => item.page === target.page && item.scenario === target.scenario && item.width === target.width && item.file === target.file) || !fs.existsSync(path.join(directory, target.file)));
  const missingTargets = manifest.snapshots.filter(item => !indexTargets.some(target => target.file === item.file));
  report.indexNavigation = { total: indexTargets.length, invalidTargets, missingTargets };
  for (const item of selected) {
    await page.setViewportSize({ width: item.width, height: deadlineFontPreview ? 600 : 900 });
    await page.goto(pathToFileURL(path.join(directory, item.file)).href);
    await page.evaluate(() => document.fonts.ready);
    if (fontPreview) await page.evaluate(() => {
      // Read before writing: inherited sizes must not be multiplied repeatedly.
      const sizes = [...document.querySelectorAll('body *')].map(element => {
        const style = getComputedStyle(element);
        return { element, fontSize: parseFloat(style.fontSize), lineHeight: parseFloat(style.lineHeight) || 0 };
      });
      for (const { element, fontSize, lineHeight } of sizes) {
        element.style.fontSize = fontSize * 1.3 + 'px';
        if (lineHeight) element.style.lineHeight = lineHeight * 1.3 + 'px';
      }
    });
    if (manifest.remoteImages) await page.waitForFunction(() => [...document.images].every(image => image.complete), null, { timeout: 20000 }).catch(() => {});
    const metrics = await page.evaluate(() => {
      const width = document.documentElement.clientWidth;
      const scopedScroll = element => { for (let p = element.parentElement; p && p !== document.body; p = p.parentElement) { const style = getComputedStyle(p); if (['auto', 'scroll', 'hidden'].includes(style.overflowX)) return true; } return false; };
      const elements = [...document.querySelectorAll('body *')];
      const overflow = elements.filter(element => { const r = element.getBoundingClientRect(); return r.width > 0 && (r.right > width + 1 || r.left < -1) && !scopedScroll(element); }).map(element => ({ tag: element.tagName, class: element.className, right: Math.round(element.getBoundingClientRect().right * 10) / 10, text: element.textContent.slice(0, 60) }));
      const clippedText = elements.filter(element => { const s = getComputedStyle(element); return !['INPUT', 'TEXTAREA', 'SCRIPT', 'STYLE', 'IMG'].includes(element.tagName) && element.children.length === 0 && element.textContent.trim() && s.overflowX === 'hidden' && element.scrollWidth > element.clientWidth + 1; }).map(element => ({ class: element.className, text: element.textContent.slice(0, 80) }));
      const images = [...document.images].map(image => ({ src: image.src, complete: image.complete, naturalWidth: image.naturalWidth, loaded: image.complete && image.naturalWidth > 0 }));
      const alternativeGeometry = [], alternativeLayoutErrors = [];
      const bounds = element => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; };
      const contentBounds = element => {
        const r = element.getBoundingClientRect(), s = getComputedStyle(element);
        const left = r.left + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft);
        const right = r.right - parseFloat(s.borderRightWidth) - parseFloat(s.paddingRight);
        return { left, right, width: right - left };
      };
      for (const panel of document.querySelectorAll('.alternative-panel')) {
        const colors = panel.querySelector('.alternative-colors'), chips = [...panel.querySelectorAll('.alternative-chip')];
        const columns = [...panel.querySelectorAll('.alternative-color-column')];
        const stores = panel.querySelector('.alternative-stores'), rows = [...panel.querySelectorAll('.alternative-store')];
        const grid = colors && contentBounds(colors), gap = colors && (parseFloat(getComputedStyle(colors).columnGap) || 0);
        const chipsBounds = chips.map(bounds), columnBounds = columns.map(bounds), storeBounds = rows.map(bounds);
        const geometry = { colors: grid, colorGap: gap, columns: columnBounds, chips: chipsBounds, stores: stores && contentBounds(stores), storeRows: storeBounds, queryRows: [] };
        alternativeGeometry.push(geometry);
        const close = (a, b) => Math.abs(a - b) <= 1.5;
        if (grid && chips.length) {
          const expectedWidth = (grid.width - gap) / 2;
          // Check the columns and the button inside each column separately.
          // Keep the direct-button path so pre-fix snapshots still detect the
          // original second-column wrap under integer rpx conversion stress.
          const cells = columns.length ? columnBounds : chipsBounds;
          if (columns.length && columns.length !== chips.length) alternativeLayoutErrors.push('Color columns and buttons have different counts');
          cells.forEach((r, index) => {
            if (!close(r.width, expectedWidth)) alternativeLayoutErrors.push(`Color column ${index + 1} width ${r.width.toFixed(1)}; expected ${expectedWidth.toFixed(1)}`);
            const expectedLeft = grid.left + index % 2 * (expectedWidth + gap);
            if (!close(r.x, expectedLeft)) alternativeLayoutErrors.push(`Color ${index + 1} is not in its expected column`);
            if (index % 2 && !close(r.y, cells[index - 1].y)) alternativeLayoutErrors.push(`Colors ${index} and ${index + 1} are not on the same row`);
            if (columns.length && chipsBounds[index]) {
              const content = contentBounds(columns[index]), chip = chipsBounds[index];
              if (!close(chip.x, content.left) || !close(chip.right, content.right)) alternativeLayoutErrors.push(`Color ${index + 1} does not fill its column content`);
            }
            if (index % 2 && chipsBounds[index - 1].right >= chipsBounds[index].x) alternativeLayoutErrors.push(`Colors ${index} and ${index + 1} have no horizontal separation`);
          });
        }
        if (stores) {
          const expected = contentBounds(stores);
          storeBounds.forEach((r, index) => {
            if (!close(r.x, expected.left) || !close(r.right, expected.right)) alternativeLayoutErrors.push(`Store ${index + 1} does not fill its row (${r.width.toFixed(1)} / ${expected.width.toFixed(1)})`);
          });
        }
        for (const readButton of panel.querySelectorAll('.alternative-read-button')) {
          const expected = contentBounds(readButton.parentElement), r = bounds(readButton);
          if (!close(r.x, expected.left) || !close(r.right, expected.right)) alternativeLayoutErrors.push('Read-records action does not fill its row');
        }
        for (const row of panel.querySelectorAll('.alternative-query-row')) {
          const button = row.querySelector('.alternative-query-button');
          const copy = row.querySelector('.alternative-query-copy') || row.querySelector('.alternative-query-color');
          if (!button || !copy) { alternativeLayoutErrors.push('Query row is missing its copy or action'); continue; }
          const expected = contentBounds(row), action = bounds(button), label = bounds(copy);
          geometry.queryRows.push({ row: expected, button: action, copy: label, hint: row.querySelector('.alternative-query-hint')?.textContent || '' });
          if (action.width > expected.width / 2 + 1.5) alternativeLayoutErrors.push('Query action occupies more than half of its row');
          if (!close(action.right, expected.right)) alternativeLayoutErrors.push('Query action is not aligned with the right edge');
          if (label.right > action.x - 1) alternativeLayoutErrors.push('Query copy overlaps its action');
          if (button.scrollWidth > button.clientWidth + 1) alternativeLayoutErrors.push('Query action label is clipped');
        }
      }
      const calendarLayoutErrors = [];
      for (const grid of document.querySelectorAll('.calendar-grid')) {
        const cells = [...grid.children], firstWeek = cells.slice(0, 7).map(bounds);
        if (cells.length % 7 || firstWeek.length !== 7) calendarLayoutErrors.push('Calendar grid is not grouped into seven columns');
        if (firstWeek.some((cell, index) => cell.width <= 0 || Math.abs(cell.y - firstWeek[0].y) > 1 || index > 0 && cell.x < firstWeek[index - 1].right - 1)) calendarLayoutErrors.push('Calendar weekday columns wrap or overlap');
      }
      const dialog = document.querySelector('.opening-calendar-panel');
      if (dialog) {
        const r = bounds(dialog);
        if (r.x < 0 || r.right > width + 1 || r.y < 0 || r.bottom > innerHeight + 1) calendarLayoutErrors.push('Opening calendar dialog exceeds the viewport');
      }
      return { viewport: width, scrollWidth: document.documentElement.scrollWidth, bodyHeight: document.body.scrollHeight, overflow, clippedText, images, alternativeGeometry, alternativeLayoutErrors, calendarLayoutErrors };
    });
    if (item.page === 'markets') {
      metrics.marketLayoutErrors = await page.evaluate(({ expectImage, expectPassInfo, expectedCategory }) => {
        const errors = [];
        const bounds = selector => document.querySelector(selector)?.getBoundingClientRect();
        const controls = bounds('.markets-controls'), details = bounds('.markets-details');
        if (!controls || !details) return ['Missing market configuration or result'];
        const editor = bounds('.markets-editor');
        if (!editor || !editor.width || !editor.height) errors.push('The selected regional configuration must have a visible editor');
        if (innerWidth >= 900 ? details.left < controls.right || Math.abs(controls.top - details.top) > 1 : details.top < controls.bottom - 1) {
          errors.push('Configuration and results must stack below 900px and sit side by side above it');
        }
        if (document.querySelectorAll('.markets-region').length !== 4 || document.querySelectorAll('.markets-region--selected').length !== 1) {
          errors.push('Exactly one of the four regions must be selected');
        }
        const categories = document.querySelector('.market-categories');
        const expectedLabel = document.querySelector('.markets-page .page-title')?.textContent.trim() === 'Regional stores' ? 'Category' : '产品类别';
        if (categories?.getAttribute('aria-label') !== expectedLabel) errors.push('Category selector lacks its localized accessible name');
        const selected = categories?.querySelectorAll('button.market-category--selected[aria-pressed="true"]');
        if (selected?.length !== 1 || (expectedCategory && selected[0].textContent.trim() !== expectedCategory)) errors.push('Incorrect selected regional category');
        for (const options of document.querySelectorAll('.market-options')) {
          if (!options.getAttribute('aria-label') || options.querySelectorAll('button.market-option--selected[aria-pressed="true"]').length !== 1) {
            errors.push('Each finish or storage control must identify its group and current choice');
          }
        }
        const tile = document.querySelector('.markets-editor .market-product-tile');
        if (Boolean(tile) !== expectImage) errors.push('Product tile must match available artwork');
        for (const image of document.querySelectorAll('.market-product-tile img')) {
          if (!image.src.startsWith('data:image/') || !image.complete || !image.naturalWidth) errors.push('Invalid packaged regional product thumbnail');
          const frame = image.parentElement.getBoundingClientRect(), media = image.getBoundingClientRect();
          if (media.left < frame.left - 1 || media.top < frame.top - 1 || media.right > frame.right + 1 || media.bottom > frame.bottom + 1) {
            errors.push('The entire product image must fit inside its tile');
          }
        }
        if (tile && !tile.querySelector('img')) errors.push('Empty regional product tile');
        const passInfo = document.querySelector('button[data-preview-action="onQueryPassInfo"]');
        if (Boolean(passInfo) !== expectPassInfo || passInfo?.disabled) errors.push('The monthly or annual access prompt must be tappable only in its members-only scenario');
        for (const control of document.querySelectorAll('.markets-page button, .market-field, .market-model')) {
          const rect = control.getBoundingClientRect();
          if (rect.width < 43.99 || rect.height < 43.99) errors.push('Undersized control: ' + control.textContent.trim());
        }
        return errors;
      }, { expectImage: item.expectedMarketImage ?? true, expectPassInfo: item.expectedQueryPassPrompt === true,
        expectedCategory: ({ 'hk-mac': 'Mac', 'jp-ipad': 'iPad' })[item.scenario] });
    }
    if (item.page === 'admin') {
      metrics.operatorControlErrors = await page.evaluate(saving => {
        const errors = [];
        for (const control of document.querySelectorAll('button, input, textarea')) {
          const label = control.getAttribute('aria-label') || control.textContent.trim();
          const rect = control.getBoundingClientRect();
          if (!label || rect.width < 43.99 || rect.height < 43.99 || parseFloat(getComputedStyle(control).fontSize) < 11.99) {
            errors.push(`Undersized or unnamed control: ${label}`);
          }
        }
        if (saving && !['textarea', '[data-preview-action="onReloadConfig"]', '[data-preview-action="onSaveConfig"]'].every(selector => document.querySelector(selector)?.disabled)) {
          errors.push('The editor, reload and save controls must lock together while saving');
        }
        return errors;
      }, item.scenario === 'operator-saving');
    }
    Object.assign(metrics, await page.evaluate(inspectMembershipLayout, item.expectedMembership ? { ...item.expectedMembership, fontScale: report.fontScale } : null));
    Object.assign(metrics, await page.evaluate(inspectNotificationLayout, item.expectedNotification || null));
    if (item.scenario.startsWith('nudge-')) {
      metrics.notificationLayoutErrors.push(...await page.evaluate(() => {
        const dialog = document.querySelector('.reminder-dialog');
        if (!dialog) return ['Reminder authorization dialog is missing'];
        const errors = [];
        for (const button of dialog.querySelectorAll('button')) {
          if (button.getBoundingClientRect().height < 43.5) errors.push(`Reminder action is shorter than 44px: ${button.textContent.trim()}`);
        }
        for (const element of dialog.querySelectorAll('.reminder-detail, .reminder-footnote')) {
          if (parseFloat(getComputedStyle(element).fontSize) < 11.99) errors.push(`Reminder explanation is below 12px: ${element.className}`);
        }
        return errors;
      }));
    }
    Object.assign(metrics, await page.evaluate(inspectStockLayout, item.expectedStock || null));
    Object.assign(metrics, await page.evaluate(inspectDeadlineLayout, { saving: item.scenario === 'v350-saving', conflict: item.scenario === 'v350-edit-conflict', unavailable: item.fixture?.error || item.fixture?.loading }));
    Object.assign(metrics, await page.evaluate(inspectConfigurationLayout, {
      expected: item.scenario.startsWith('v350-mac-studio-') && Boolean(item.fixture?.sheet),
      expanded: Boolean(item.fixture?.configurationsExpanded),
    }));
    metrics.calendarLayoutErrors.push(...await page.evaluate(expectedLaunchPoster => {
      const errors = [], entry = document.querySelector('.query-guide-entry'), selection = document.querySelector('.selection-card');
      if (entry && selection) {
        const editor = document.querySelector('.query-workspace--editing .query-editor-slot');
        const card = (editor || selection).getBoundingClientRect(), guide = entry.getBoundingClientRect();
        if (innerWidth >= 900 && selection.closest('.query-workspace--setup')) {
          const support = entry.closest('.query-support')?.getBoundingClientRect();
          if (card.width <= 0 || !support || support.left < card.right || Math.abs(support.top - card.top) > 1 ||
              guide.left < support.left - 1 || guide.right > support.right + 1 || guide.right > innerWidth + 1) {
            errors.push('Desktop setup must align the guide column to the right of selection');
          }
        } else if (card.bottom > guide.top + 1) errors.push('Query selection and actions must precede the buying guide');
      }
      for (const button of document.querySelectorAll('.selection-summary-change, .history-edit')) {
        const label = button.querySelector('.ui-action-label'), chevron = button.querySelector('.ui-chevron');
        if (label) {
          const range = document.createRange(); range.selectNodeContents(label);
          if (range.getClientRects().length > 1 || label.scrollWidth > label.clientWidth + 1) errors.push('Selection edit button label wrapped or clipped');
        }
        if (label && chevron && label.getBoundingClientRect().right > chevron.getBoundingClientRect().left + 1) errors.push('Selection edit button label overlaps its chevron');
      }
      if (expectedLaunchPoster !== undefined) {
        const posters = [...document.querySelectorAll('.guide-launch')], steps = document.querySelector('.guide-steps');
        if (expectedLaunchPoster !== Boolean(posters.length)) errors.push('Guide shows the wrong poster mode for its entry');
        if (expectedLaunchPoster && (!steps || posters.some(poster => poster.getBoundingClientRect().bottom > steps.getBoundingClientRect().top))) errors.push('Buying guide must follow the poster in the same page');
      }
      return errors;
    }, item.expectedLaunchPoster));
    metrics.v3LayoutErrors = [];
    if (item.scenario.startsWith('v3-')) {
      metrics.v3LayoutErrors = await page.evaluate(({ scenario, expectedDndPeriodCount }) => {
        const errors = [];
        if (expectedDndPeriodCount !== undefined) {
          const periods = [...document.querySelectorAll('.dnd-period')];
          if (periods.length !== expectedDndPeriodCount) errors.push(`Expected ${expectedDndPeriodCount} DND periods, received ${periods.length}`);
          if (periods.some(period => period.querySelectorAll('.dnd-time').length !== 2)) errors.push('Each DND period must retain both time controls');
          const add = [...document.querySelectorAll('button')].find(button => button.textContent.includes('新增免打扰时段'));
          if (!add || add.disabled !== (expectedDndPeriodCount === 8)) errors.push('DND add action does not enforce the displayed maximum');
        }
        if (scenario.startsWith('v3-authorization-')) {
          const panel = document.querySelector('.reminder-status-strip') || document.querySelector('.reminder-card');
          const buttons = panel?.querySelectorAll('button[data-preview-action="onSubscribe"]') || [];
          const button = buttons[0];
          if (buttons.length !== 1) errors.push('The page must retain exactly one direct authorization action');
          if (document.querySelector('.authorization-panel') || document.querySelector('.config-sheet-panel')) errors.push('Direct authorization must not open a second-level sheet');
          if (!panel || !button) errors.push('Inline reminder center or direct action is missing');
          else {
            const action = button.getBoundingClientRect(), bounds = panel.getBoundingClientRect();
            if (action.width < 44 || action.height < 44) errors.push('Authorization action is smaller than a 44px touch target');
            if (action.left < bounds.left || action.right > bounds.right + 1 || action.top < bounds.top || action.bottom > bounds.bottom + 1) errors.push('Authorization action falls outside its inline card');
            if (!/到货[\s\S]*断货/.test(panel.textContent)) errors.push('The reminder card must distinguish both reminder types');
            if (scenario.endsWith('-sync-error') && panel.querySelectorAll('button[data-preview-action="onRetryAuthorizationSync"]').length !== 1) errors.push('Pending grants need an independent inline sync retry');
          }
        }
        return errors;
      }, { scenario: item.scenario, expectedDndPeriodCount: item.expectedDndPeriodCount });
    }
    // Only the status/time/authorization classes audited on the follow page;
    // this is not a global font rule or a claim about native text scaling.
    metrics.followFunctionalText = item.page === 'follow' ? await page.evaluate(() => {
      const selector = '.follow-sync-copy > span:not(.follow-sync-dot), .follow-sync-time, .reminder-inline-balance, .reminder-inline-balance > span, .reminder-details-toggle.ui-action, .follow-status, .follow-stock-time, .follow-stock-detail';
      return [...document.querySelectorAll(selector)].filter(element => {
        const box = element.getBoundingClientRect(), style = getComputedStyle(element);
        return box.width > 0 && box.height > 0 && style.visibility !== 'hidden';
      }).map(element => ({ class: element.className, text: element.textContent.trim(), fontSize: parseFloat(getComputedStyle(element).fontSize) }));
    }) : [];
    metrics.followFontErrors = metrics.followFunctionalText.filter(element => element.fontSize < 11.99).map(element => `${element.class || element.text}: ${element.fontSize}px below 12px`);
    if (item.scenario === 'v343-retired-follow' && metrics.followFunctionalText.length !== 6) metrics.followFontErrors.push(`Expected 6 audited functional text nodes, received ${metrics.followFunctionalText.length}`);
    const bodyText = await page.locator('body').innerText();
    const missingText = (item.expectedText || []).filter(text => !bodyText.replace(/\s+/g, '').includes(text.replace(/\s+/g, '')));
    const forbiddenTextFound = (item.forbiddenText || []).filter(text => bodyText.replace(/\s+/g, '').includes(text.replace(/\s+/g, '')));
    if (item.scenario.startsWith('alternatives-') && !metrics.alternativeGeometry.length) metrics.alternativeLayoutErrors.push('Alternative controls are missing from this scenario');
    if (item.expectedAlternativeCounts) {
      const actual = await page.evaluate(() => ({ colors: document.querySelectorAll('.alternative-chip').length, stores: document.querySelectorAll('.alternative-store').length, queries: document.querySelectorAll('.alternative-query-button').length }));
      for (const [key, expected] of Object.entries(item.expectedAlternativeCounts)) {
        if (actual[key] !== expected) metrics.alternativeLayoutErrors.push(`Expected ${expected} ${key} controls, received ${actual[key]}`);
      }
    }
    const record = { ...item, ...metrics, missingText, forbiddenTextFound }; report.snapshots.push(record);
    if (item.expectedStock && (item.width === 375 || stockFontPreview)) {
      const name = item.file.replace('.html', '.png');
      await page.screenshot({ path: path.join(screenshots, name), fullPage: true }); record.screenshot = name;
      const firstScreen = item.file.replace('.html', '-first-screen.png');
      await page.screenshot({ path: path.join(screenshots, firstScreen), fullPage: false }); record.firstScreenScreenshot = firstScreen;
    }
    if (item.expectedReleaseNoteCount !== undefined) {
      record.releaseNoteCount = await page.locator('.release-note').count();
      if (record.releaseNoteCount !== item.expectedReleaseNoteCount || record.releaseNoteCount > 3) throw Error(`Release pagination rendered ${record.releaseNoteCount} versions; expected ${item.expectedReleaseNoteCount}: ${item.file}`);
      if (record.releaseNoteCount && item.width === 375) {
        const name = item.file.replace('.html', '-notes.png');
        await page.locator('.release-notes').screenshot({ path: path.join(screenshots, name) });
        record.notesScreenshot = name;
      }
    }
    if (item.width === 375 && ['payment-ready', 'payment-member', 'payment-expired', 'payment-upgrade-annual'].includes(item.scenario)) {
      const name = item.file.replace('.html', '-membership.png');
      await page.locator('.membership-card').screenshot({ path: path.join(screenshots, name) });
      record.membershipScreenshot = name;
    }
    if (manifest.membershipNativePreview && (membershipFontPreview || ['payment-ready', 'payment-member', 'payment-expired'].includes(item.scenario))) {
      await page.evaluate(() => window.scrollTo(0, 0));
      const firstScreen = item.file.replace('.html', '-first-screen.png');
      await page.screenshot({ path: path.join(screenshots, firstScreen), fullPage: false });
      record.firstScreenScreenshot = firstScreen;
      for (const [selector, suffix] of [['.account-header', 'account'], ['.membership-card', 'membership'], ['.account-link', 'utilities']]) {
        const region = suffix === 'utilities' ? page.locator(selector).first().locator('..') : page.locator(selector);
        if (!await region.count()) continue; // Missing regions remain a failing geometry check.
        const name = item.file.replace('.html', `-${suffix}.png`);
        await region.screenshot({ path: path.join(screenshots, name) });
        record[`${suffix}Screenshot`] = name;
      }
      await page.evaluate(() => window.scrollTo(0, 0));
    }
    if (manifest.notificationTestPreview && (notificationFontPreview || [320, 375, 430, 1024].includes(item.width))) {
      await page.evaluate(() => window.scrollTo(0, 0));
      const firstScreen = item.file.replace('.html', '-first-screen.png');
      await page.screenshot({ path: path.join(screenshots, firstScreen), fullPage: false });
      record.firstScreenScreenshot = firstScreen;
    }
    const representative = item.width === 375 && ['member', 'free'].includes(item.scenario) || item.scenario.startsWith('sheet-') || item.width === 320 && ['longcontent', 'history-longcontent', 'history-balance-cap', 'operator-longcontent'].includes(item.scenario) || item.width === 375 && ['mine', 'follow'].includes(item.page) && item.scenario === 'expired' || item.width === 430 && item.page === 'query' && item.scenario === 'member' || item.width === 375 && item.scenario.startsWith('monitor-') || item.width === 375 && item.scenario.startsWith('history-') && (item.page === 'history' || item.scenario === 'history-free-first');
    if (representative || item.scenario.startsWith('onboarding-') && item.width === 375 || /^(?:payment|notification-test|alternatives|orders|nudge)-/.test(item.scenario)) { const name = item.file.replace('.html', '.png'); await page.screenshot({ path: path.join(screenshots, name), fullPage: true }); record.screenshot = name; }
    if (item.fixture && [320, 375, 430, 1024].includes(item.width) || item.scenario.startsWith('v3-') && [320, 375].includes(item.width) || item.scenario.startsWith('v2-') && (item.width === 375 || [320, 1024].includes(item.width) && (item.page === 'guide' || item.scenario.startsWith('v2-promotion-') || item.scenario === 'v2-calendar-modal') || item.width === 320 && ['v2-longcontent', 'v2-context-checkout'].includes(item.scenario) || item.width === 1024 && ['v2-member', 'v2-context-checkout'].includes(item.scenario))) {
      const name = item.file.replace('.html', '.png');
      await page.screenshot({ path: path.join(screenshots, name), fullPage: true }); record.screenshot = name;
      const firstScreen = item.file.replace('.html', '-first-screen.png');
      await page.screenshot({ path: path.join(screenshots, firstScreen), fullPage: false }); record.firstScreenScreenshot = firstScreen;
      if (item.page === 'query' && await page.locator('.result-next-action').count()) {
        const actionScreenshot = item.file.replace('.html', '-action.png');
        await page.locator('.result-next-action').evaluate(element => window.scrollTo(0, window.scrollY + element.getBoundingClientRect().top - 150));
        await page.locator('.result-next-action').screenshot({ path: path.join(screenshots, actionScreenshot) }); record.actionScreenshot = actionScreenshot;
      }
      if (item.page === 'mine' && await page.locator('.membership-shop').count()) {
        const offerScreenshot = item.file.replace('.html', '-offer.png');
        await page.locator('.membership-shop').evaluate(element => window.scrollTo(0, window.scrollY + element.getBoundingClientRect().top - 100));
        await page.locator('.membership-shop').screenshot({ path: path.join(screenshots, offerScreenshot) }); record.offerScreenshot = offerScreenshot;
      }
      if (item.fixture?.configurationsExpanded) {
        await page.locator('.configuration-copy').scrollIntoViewIfNeeded();
        const configurationScreenshot = item.file.replace('.html', '-configurations-end.png');
        await page.screenshot({ path: path.join(screenshots, configurationScreenshot), fullPage: false }); record.configurationScreenshot = configurationScreenshot;
      }
      if (item.fixture?.sheet) {
        await page.locator('.config-sheet-panel .hot-city-chips').scrollIntoViewIfNeeded();
        const storesScreenshot = item.file.replace('.html', '-stores.png');
        await page.screenshot({ path: path.join(screenshots, storesScreenshot), fullPage: false }); record.storesScreenshot = storesScreenshot;
      }
    }
    if (item.scenario === 'v3-dnd-two' && item.width === 375) {
      const name = item.file.replace('.html', '-reminders.png');
      await page.locator('.reminder-card').screenshot({ path: path.join(screenshots, name) });
      record.remindersScreenshot = name;
    }
    if (item.scenario === 'alternatives-premium' || item.scenario === 'alternatives-free' && item.width === 320) {
      const panel = page.locator('.alternative-panel'), panelBounds = await panel.boundingBox();
      await page.setViewportSize({ width: item.width, height: Math.ceil(panelBounds.height) + 180 });
      await panel.evaluate(element => window.scrollTo(0, window.scrollY + element.getBoundingClientRect().top - 40));
      const name = item.file.replace('.html', '-panel.png');
      await panel.screenshot({ path: path.join(screenshots, name) });
      record.panelScreenshot = name;
    }
    if (item.width === 375 && ['orders-single', 'orders-pending', 'orders-error'].includes(item.scenario)) {
      // A full-page capture pins the floating tab bar at the first viewport's
      // bottom. Also inspect the records at a real scroll position.
      await page.locator('[data-preview-action="onToggleOrders"]').evaluate(element => window.scrollTo(0, window.scrollY + element.getBoundingClientRect().top - 80));
      const name = item.file.replace('.html', '-records.png');
      await page.screenshot({ path: path.join(screenshots, name), fullPage: false });
      record.recordsScreenshot = name;
    }
    if (item.width === 375 && item.scenario === 'monitor-template-missing') {
      await page.setViewportSize({ width: 375, height: 850 });
      const firstScreen = item.file.replace('.html', '-first-screen.png');
      await page.screenshot({ path: path.join(screenshots, firstScreen), fullPage: false });
      record.firstScreenScreenshot = firstScreen;
    }
  }
} finally { await context.close(); await browser.close(); }
verifyPreviewSources();
report.summary = { total: report.snapshots.length, indexNavigationFailures: report.indexNavigation.invalidTargets.length + report.indexNavigation.missingTargets.length, expressionErrors: manifest.expressionErrors || 0, missingText: report.snapshots.filter(x => x.missingText.length).length, forbiddenText: report.snapshots.filter(x => x.forbiddenTextFound.length).length, horizontalOverflow: report.snapshots.filter(x => x.scrollWidth > x.width + 1 || x.overflow.length).length, clippedText: report.snapshots.filter(x => x.clippedText.length).length, failedImages: report.snapshots.flatMap(x => x.images).filter(x => !x.loaded).length, alternativeLayoutFailures: report.snapshots.filter(x => x.alternativeLayoutErrors.length).length, calendarLayoutFailures: report.snapshots.filter(x => x.calendarLayoutErrors.length).length, membershipLayoutFailures: report.snapshots.filter(x => x.membershipLayoutErrors.length).length, notificationLayoutFailures: report.snapshots.filter(x => x.notificationLayoutErrors.length).length, v3LayoutFailures: report.snapshots.filter(x => x.v3LayoutErrors.length).length, stockLayoutFailures: report.snapshots.filter(x => x.stockLayoutErrors.length).length, followFontFailures: report.snapshots.filter(x => x.followFontErrors.length).length, deadlineLayoutFailures: report.snapshots.filter(x => x.deadlineLayoutErrors.length).length, configurationLayoutFailures: report.snapshots.filter(x => x.configurationLayoutErrors.length).length };
if (report.snapshots.some(item => item.page === 'markets')) {
  report.summary.marketLayoutFailures = report.snapshots.filter(item => item.marketLayoutErrors?.length).length;
  if (report.summary.marketLayoutFailures) process.exitCode = 1;
}
if (report.snapshots.some(item => item.page === 'admin')) {
  report.summary.operatorControlFailures = report.snapshots.filter(item => item.operatorControlErrors.length).length;
  if (report.summary.operatorControlFailures) process.exitCode = 1;
}
const reportBase = deadlineFontPreview ? 'layout-metrics-v350-fonts' : membershipFontPreview ? 'membership-font-metrics' : notificationFontPreview ? 'notification-font-metrics' : stockFontPreview ? 'layout-metrics-stock-fonts' : 'layout-metrics';
fs.writeFileSync(path.join(directory, `${reportBase}${colorScheme === 'dark' ? '-dark' : ''}.json`), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.summary));
if (report.summary.indexNavigationFailures || report.summary.expressionErrors || report.summary.missingText || report.summary.forbiddenText || report.summary.horizontalOverflow || report.summary.clippedText || report.summary.failedImages || report.summary.alternativeLayoutFailures || report.summary.calendarLayoutFailures || report.summary.membershipLayoutFailures || report.summary.notificationLayoutFailures || report.summary.v3LayoutFailures || report.summary.stockLayoutFailures || report.summary.followFontFailures || report.summary.deadlineLayoutFailures || report.summary.configurationLayoutFailures) process.exitCode = 1;
