/** 真 Chromium 回归：运行原版空帧监视函数，不 mock DOMParser/iframe/fetch。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { findBrowser } from './find-browser.mjs';
import { DRAWER_PATCH_JS } from '../lib/board-responsive.js';
import { registerBoardRoutes } from '../lib/board-route.js';

const SOURCE = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
const RETURN = "return { name: NS, inject: ['slots'], apply: apply };";
assert.equal(SOURCE.split(RETURN).length, 2, '测试只能暴露原闭包函数，不能重写恢复逻辑');
const TEST_SOURCE = SOURCE.replace(RETURN, 'return { watchBoardFrame: watchBoardFrame };');

test('board frame: 真实浏览器区分空文档与已渲染看板，恢复后仍保留正确数据端点', { timeout: 60000 }, async (t) => {
  const executablePath = findBrowser().path ?? chromium.executablePath();
  assert.ok(existsSync(executablePath), '必须安装真实 Chromium：npx playwright-core install chromium，或设置 CHROME_PATH');
  const requests = [];
  const dir = mkdtempSync(join(tmpdir(), 'an-live-frame-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const roots = ['current', 'other & tree'].map(name => join(dir, name, '.agents', 'notes'));
  const id = 'implemented/feature/2026-12-31-live.md';
  const write = (root, title, path = id) => {
    mkdirSync(join(root, 'implemented', 'feature'), { recursive: true });
    writeFileSync(join(root, path), `# Agent Note: ${title}\n\nStatus: implemented\n\n## Problem\n${title}`);
  };
  write(roots[0], '内联版本');
  write(roots[1], '同路径副本');
  write(roots[1], '其他笔记', 'implemented/feature/2026-12-30-second.md');
  const hosted = [join(dir, 'hosted', '.agents', 'notes'), join(dir, 'copy', '.agents', 'notes')];
  const custom = join(dir, 'custom');
  write(custom, '自定义笔记');
  const sampleRoots = { hosted, custom: [custom], fresh: [join(dir, 'fresh', '.agents', 'notes')] };
  write(hosted[0], '窄屏搜索');
  write(hosted[1], '窄屏搜索');
  write(hosted[0], '精确目标', 'implemented/feature/2026-12-29-live-full.md');
  write(hosted[0], '入口 [跳转](2026-12-29-live-full.md#problem)', 'implemented/feature/2026-12-30-link.md');
  let board, offline = false;
  registerBoardRoutes({ inject(_, mount) { mount({ webServer: { register(route) { board = route.handler; } } }); } }, {
    notesRootFor: key => offline ? undefined : sampleRoots[key] ?? roots
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const session = url.searchParams.get('session');
    if (session === 'live' || Object.hasOwn(sampleRoots, session)) {
      res.setHeader('content-security-policy', "style-src 'self' 'unsafe-inline'; font-src 'self'");
      board(req, res);
      /* 发送首屏后、首轮 /data 前修改，不能把首轮新指纹当成已应用。 */
      if (session === 'live' && url.pathname === '/agent-notes/ui') write(roots[0], '首刷版本');
      return;
    }
    requests.push({ path: url.pathname, session: url.searchParams.get('session'), cwd: url.searchParams.get('cwd') });
    if (url.pathname.endsWith('/parent')) { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><html><head></head><body></body></html>'); return; }
    if (url.pathname.endsWith('/data')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ revision: 'fixture', notes: [{ id: 'one' }] })); return;
    }
    if (url.pathname.endsWith('/slow.png')) { return; }
    if (url.pathname.endsWith('/fixture.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript' }); res.end('window.fixtureLoaded = true;'); return;
    }
    if (url.pathname.endsWith('/ui')) {
      const key = url.searchParams.get('session');
      if (key === 'error') { res.writeHead(503, { 'content-type': 'text/html' }); res.end('<h1>unavailable</h1>'); return; }
      if (key === 'empty') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(''); return; }
      const send = () => {
        if (res.destroyed) return;
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><html><head><title>fixture board</title><script src="fixture.js"></script></head>'
          + '<body><h1>真实笔记看板</h1>' + (key === 'loading' ? '<img src="slow.png">' : '')
          + '<script>window.__INLINE_DATA__=[{id:"one"}];window.ingestDataset=function(){};</script><script>'
          + DRAWER_PATCH_JS + '</script></body></html>');
      };
      if (key === 'delayed') setTimeout(send, 800); else send();
      return;
    }
    res.writeHead(404); res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/nested/dsh/`;
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    async function setup(key) {
      const page = await browser.newPage();
      page.setDefaultTimeout(12000);
      await page.goto(base + 'parent');
      await page.addScriptTag({ content: TEST_SOURCE + '\nwindow.watch = createAgentNotesClient(function(){return {createElement:function(){}};}).watchBoardFrame;' });
      const src = 'agent-notes/ui?session=' + key + '&cwd=' + encodeURIComponent('/repo with spaces/中文');
      await page.evaluate(async () => {
        const frame = document.createElement('iframe');
        frame.sandbox = 'allow-scripts allow-same-origin';
        const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
        document.body.append(frame);
        await loaded;
        window.frame = frame;
        window.phases = [];
      });
      return { page, src, start: () => page.evaluate(src => { window.stop = window.watch(window.frame, src, phase => window.phases.push(phase)); }, src) };
    }
    await t.test('正常导航不重复拉 HTML，也不替换已经显示的文档', async () => {
      const { page, src, start } = await setup('healthy');
      try {
        await page.evaluate(src => new Promise(resolve => { frame.addEventListener('load', resolve, { once: true }); frame.src = src; }), src);
        await start();
        await page.waitForFunction(() => phases.includes('ready'));
        assert.equal(await page.evaluate(() => frame.hasAttribute('srcdoc')), false);
        assert.equal(requests.filter(r => r.path.endsWith('/ui') && r.session === 'healthy').length, 1);
        await page.evaluate(() => stop());
      } finally { await page.close(); }
    });
    await t.test('非关键资源未加载完不遮挡已渲染的正文', async () => {
      const { page, src, start } = await setup('loading');
      try {
        await page.evaluate(src => { frame.src = src; }, src);
        await page.waitForFunction(() => frame.contentDocument?.readyState === 'interactive');
        await start();
        await page.waitForFunction(() => phases.includes('ready'));
        assert.equal(await page.evaluate(() => frame.contentDocument.readyState), 'interactive');
        assert.equal(await page.evaluate(() => frame.hasAttribute('srcdoc')), false);
        assert.equal(requests.filter(r => r.path.endsWith('/ui') && r.session === 'loading').length, 1);
        await page.evaluate(() => stop());
      } finally { await page.close(); }
    });
    await t.test('原生 about:blank 成功触发 load 但正文为空，必须由父页恢复', async () => {
      const { page, src, start } = await setup('blank');
      try {
        await start();
        await page.waitForFunction(() => phases.includes('ready'));
        await page.waitForFunction(() => frame.contentWindow.__agentNotesLive?.revision === 'fixture');
        const actual = await page.evaluate(() => ({
          url: frame.contentDocument.URL, base: frame.contentDocument.baseURI,
          count: frame.contentWindow.__INLINE_DATA__.length,
          script: frame.contentWindow.fixtureLoaded,
          data: frame.contentWindow.__agentNotesLive
        }));
        assert.equal(actual.url, 'about:srcdoc');
        assert.equal(actual.base, new URL(src, base + 'parent').href);
        assert.equal(actual.count, 1);
        assert.equal(actual.script, true, '脚本应按恢复后的 base URI 加载');
        assert.equal(await page.evaluate(() => {
          frame.contentWindow.history.replaceState(null, '', '#timeline');
          return frame.contentWindow.location.href;
        }), 'about:srcdoc#timeline', '片段历史必须归属恢复文档，不被 HTTP base 改写');
        assert.equal(await page.evaluate(() => {
          frame.contentWindow.history.replaceState(null, '', '#note=one');
          return frame.contentWindow.location.hash;
        }), '#note=one');
        assert.ok(actual.data.polls > 0);
        const dataRequest = requests.find(r => r.path === '/nested/dsh/agent-notes/data' && r.session === 'blank');
        assert.equal(dataRequest?.cwd, '/repo with spaces/中文', 'srcdoc 不能把 /data 错指向 about: 或丢掉 cwd');
        await page.evaluate(() => stop());
      } finally { await page.close(); }
    });
    await t.test('真实看板：首刷变更、来源标识、隐藏停表、失败恢复与抽屉换源', async () => {
      const { page } = await setup('live');
      try {
        await page.evaluate(() => { frame.src = '/agent-notes/ui?session=live'; });
        await page.waitForFunction(() => frame.contentWindow.__agentNotesLive?.applied === 1);
        const snapshot = () => page.evaluate(() => ({
          ...frame.contentWindow.__agentNotesLive,
          status: frame.contentDocument.getElementById('an-live-status').textContent,
          labels: [...frame.contentDocument.querySelectorAll('.an-source')].map(el => el.textContent),
          title: frame.contentDocument.getElementById('dr-headline').textContent,
          copyDisabled: frame.contentDocument.getElementById('btn-anchor-copy').disabled,
          anchor: frame.contentDocument.getElementById('dr-anchor-code').textContent,
          source: frame.contentDocument.getElementById('an-drawer-source').textContent
        }));
        const first = await snapshot();
        assert.match(first.status, /已同步.*当前工作树 1.*其他工作树 1.*同路径多版本 1/);
        assert.deepEqual(first.labels, ['当前工作树 · 另有 1 个同路径版本', '其他工作树']);
        await page.evaluate(id => frame.contentWindow.openConsole(id), id);
        const opened = await snapshot();
        assert.equal(opened.title, '首刷版本');
        assert.equal(opened.copyDisabled, false);
        assert.ok(opened.anchor.includes('.agents/notes/' + id));
        assert.ok(opened.source.includes('内容不同：' + roots[1]));
        assert.ok(opened.source.includes(roots[0]) && opened.source.includes(roots[1]));
        await page.evaluate(() => { frame.style.display = 'none'; });
        await page.waitForFunction(() => frame.contentWindow.__agentNotesLive.phase === 'paused');
        const paused = await snapshot();
        await page.evaluate(() => frame.contentWindow.dispatchEvent(new Event('focus')));
        assert.equal((await snapshot()).polls, paused.polls);
        rmSync(join(roots[0], id));
        offline = true;
        await page.evaluate(() => { frame.style.display = ''; });
        await page.waitForFunction(() => frame.contentWindow.__agentNotesLive.phase === 'error');
        assert.equal((await snapshot()).revision, first.revision);
        // 即便另一棵工作树仍可读，也不能用部分扫描的结果替换已经打开的正文。
        rmSync(roots[0], { recursive: true });
        writeFileSync(roots[0], '不是笔记目录');
        offline = false;
        await page.evaluate(() => frame.contentWindow.dispatchEvent(new Event('focus')));
        await page.waitForFunction(() => frame.contentWindow.__agentNotesLive.error === 'HTTP 500');
        const failed = await snapshot();
        assert.match(failed.status, /同步失败，将自动重试/);
        assert.equal(failed.revision, first.revision);
        assert.equal(failed.applied, first.applied);
        assert.deepEqual(failed.labels, opened.labels);
        assert.equal(failed.title, opened.title);
        assert.equal(failed.source, opened.source);
        assert.ok(await page.evaluate(() => !!frame.contentDocument.querySelector('#drawer-console.open')));
        rmSync(roots[0]);
        await page.evaluate(() => frame.contentWindow.dispatchEvent(new Event('focus')));
        await page.waitForFunction(() => frame.contentWindow.__agentNotesLive.applied === 2);
        const updated = await snapshot();
        assert.equal(updated.error, null);
        assert.equal(updated.title, '同路径副本');
        assert.equal(updated.copyDisabled, true);
        assert.equal(updated.anchor, id);
        assert.ok(updated.source.includes('其他工作树') && !updated.source.includes(roots[0]));
        assert.match(updated.status, /当前工作树 0.*其他工作树 2/);
        assert.doesNotMatch(updated.status, /多版本/);
        await page.evaluate(() => frame.contentWindow.dispatchEvent(new Event('focus')));
        await page.waitForFunction(last => frame.contentWindow.__agentNotesLive.lastSuccess > last, updated.lastSuccess);
        assert.equal((await snapshot()).applied, 2, '同指纹必须不重绘');
      } finally { await page.close(); }
    });
    async function hostedFrame(key, width = 400) {
      const { page } = await setup(key);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.evaluate(({ key, width }) => {
        frame.style.cssText = 'border:0;width:' + width + 'px;height:680px';
        frame.src = '/agent-notes/ui?session=' + key;
      }, { key, width });
      await page.waitForFunction(() => frame.contentWindow.__agentNotesLive?.phase === 'synced');
      return { page, ui: page.frameLocator('iframe'), errors };
    }
    await t.test('宿主空数组不恢复浏览器目录，首篇写入及删空都只显示本项目', async () => {
      const { page, ui, errors } = await hostedFrame('fresh');
      try {
        const deck = ui.locator('#deck-onboarding');
        const verifyEmpty = async () => {
          assert.equal(await deck.isVisible(), true);
          assert.match(await deck.innerText(), /当前项目暂无决策笔记/);
          assert.equal(await ui.locator('#btn-authorize-dir, #btn-mount-demo, #beacon-sync').count(), 0);
          assert.equal(await ui.locator('.canvas-view:visible').count(), 0);
          assert.deepEqual(await page.evaluate(() => frame.contentWindow.__INLINE_DATA__), []);
        };
        await verifyEmpty();
        assert.deepEqual(await page.evaluate(() => indexedDB.databases()), [], '不能启动上游已授权目录恢复');
        write(sampleRoots.fresh[0], '第一篇');
        await page.evaluate(() => frame.contentWindow.dispatchEvent(new Event('focus')));
        await ui.locator('.pillar-specimen').click();
        assert.equal(await ui.locator('#dr-headline').innerText(), '第一篇');
        const copyButton = ui.locator('#btn-anchor-copy');
        await page.evaluate(() => {
          const win = frame.contentWindow;
          Object.defineProperty(win.navigator, 'clipboard', { configurable: true, value: {
            writeText: () => new Promise((resolve, reject) => { win.finishCopy = { resolve, reject }; })
          } });
        });
        await copyButton.click();
        assert.doesNotMatch(await copyButton.innerText(), /已复制/);
        await page.evaluate(() => frame.contentWindow.finishCopy.reject(Error('denied')));
        assert.match(await copyButton.innerText(), /复制失败/);
        await copyButton.click();
        await page.evaluate(() => frame.contentWindow.finishCopy.resolve());
        assert.equal(await copyButton.innerText(), '已复制');
        const archived = join(sampleRoots.fresh[0], 'archived', 'feature');
        mkdirSync(archived, { recursive: true });
        const extra = join(archived, '2026-01-01-example.md');
        writeFileSync(extra, '# Agent Note: 封存样本\n\nStatus: archived\n');
        await page.evaluate(() => frame.contentWindow.dispatchEvent(new Event('focus')));
        await page.waitForFunction(() => frame.contentDocument.querySelector('#an-archived-card .kpi-num')?.textContent === '1');
        rmSync(extra);
        assert.equal(await deck.isVisible(), false);
        rmSync(join(sampleRoots.fresh[0], id));
        await page.evaluate(() => frame.contentWindow.dispatchEvent(new Event('focus')));
        await deck.waitFor({ state: 'visible' });
        await verifyEmpty();
        assert.equal(await ui.locator('#drawer-console.open').count(), 0);
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    });
    await t.test('窄屏下真实点击搜索、筛选、复位与抽屉链接；同内容副本不报差异', async () => {
      for (const width of [360, 400, 600]) {
        const { page, ui, errors } = await hostedFrame('hosted', width);
        try {
          assert.equal(await page.evaluate(() => frame.contentWindow.innerWidth), width);
          const query = ui.locator('#global-query');
          await query.click();
          await query.fill('窄屏搜索');
          const item = ui.locator('.popover-item');
          assert.equal(await item.evaluate(el => {
            const rect = el.getBoundingClientRect();
            return rect.left >= 0 && rect.right <= innerWidth;
          }), true, width + 'px 搜索结果应在视口内');
          await item.click({ timeout: 3000 });
          assert.equal(await ui.locator('#dr-headline').innerText(), '窄屏搜索');
          assert.ok((await ui.locator('#an-drawer-source').innerText()).includes('同内容副本：' + hosted[1]));
          assert.doesNotMatch(await ui.locator('#an-live-status').innerText(), /多版本|内容不同/);
          await ui.locator('#btn-console-close').click();
          await ui.locator('[data-view=directory]').click();
          assert.match(await ui.locator('.an-source').innerText(), /当前工作树 · 同内容副本 1/);
          const toolbar = ui.locator('.matrix-toolbar');
          assert.equal(await toolbar.evaluate(el => el.scrollWidth <= el.clientWidth && [...el.children].every(c => {
            const rect = c.getBoundingClientRect();
            return rect.left >= 0 && rect.right <= innerWidth;
          })), true, width + 'px 筛选项不应超出容器');
          await ui.locator('#select-status').selectOption('archived');
          assert.equal(await ui.locator('#matrix-matched-count').innerText(), '匹配 0 条');
          await ui.locator('#btn-reset-matrix-filter').click();
          assert.equal(await ui.locator('#matrix-matched-count').innerText(), '匹配 3 条');
          await ui.locator('.matrix-row-cell').filter({ hasText: '入口' }).click();
          await ui.locator('#dr-body-problem .md-deep-link').click();
          assert.equal(await ui.locator('#dr-headline').innerText(), '精确目标');
          assert.deepEqual(errors, []);
        } finally { await page.close(); }
      }
    });
    await t.test('自定义根不提供默认注释复制', async () => {
      const { page, ui, errors } = await hostedFrame('custom');
      try {
        await ui.locator('.pillar-specimen').click();
        assert.match(await ui.locator('#an-drawer-source').innerText(), /自定义目录/);
        assert.equal(await ui.locator('#btn-anchor-copy').isDisabled(), true);
        assert.equal(await ui.locator('#dr-anchor-code').innerText(), id);
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    });
    await t.test('HTTP 失败与空 HTML 只报错误，不冒充 ready 或无限恢复', async () => {
      for (const key of ['error', 'empty']) {
        const { page, start } = await setup(key);
        try {
          await start();
          await page.waitForFunction(() => phases.includes('error'));
          assert.equal(await page.evaluate(() => phases.includes('ready')), false);
          assert.equal(requests.filter(r => r.path.endsWith('/ui') && r.session === key).length, 1);
          await page.evaluate(() => stop());
        } finally { await page.close(); }
      }
    });
    await t.test('用户重试重新启动恢复；停止后迟到响应不写入文档', async () => {
      const { page, src, start } = await setup('error');
      try {
        await start();
        await page.waitForFunction(() => phases.includes('error'));
        await page.evaluate(src => { stop(); window.stop = watch(frame, src.replace('session=error', 'session=retry'), phase => phases.push(phase)); }, src);
        await page.waitForFunction(() => phases.includes('ready'));
        await page.evaluate(() => stop());
      } finally { await page.close(); }
      const delayed = await setup('delayed');
      try {
        await delayed.start();
        while (!requests.some(r => r.session === 'delayed')) await new Promise(resolve => setTimeout(resolve, 30));
        await delayed.page.evaluate(() => stop());
        await delayed.page.waitForTimeout(1100);
        assert.equal(await delayed.page.evaluate(() => frame.hasAttribute('srcdoc')), false);
        assert.equal(await delayed.page.evaluate(() => phases.includes('ready')), false);
      } finally { await delayed.page.close(); }
    });
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
