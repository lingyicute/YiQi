import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const BASE = process.env.BASE_URL || 'http://localhost:4173';
const browser = await chromium.launch({ headless: true });
let passed = 0, failed = 0;
const session = { mode: 'pvp', side: 'B', size: 9, moves: [{ x: 1, y: 1 }, { x: -1, y: -1 }, { x: -1, y: -1 }], elapsed: 12, over: false };
async function test(name, run, options = {}) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(String(err)));
  try {
    await page.addInitScript(({ settings, save }) => {
      // These are deterministic UI tests, not a substitute for e2e-ai.mjs.
      Object.defineProperty(window, 'WebAssembly', { value: undefined });
      if (!sessionStorage.getItem('fixture-installed')) {
        localStorage.setItem('yiqi.settings', JSON.stringify(settings));
        if (save) localStorage.setItem('yiqi.session', JSON.stringify(save));
        sessionStorage.setItem('fixture-installed', '1');
      }
    }, { settings: options.settings ?? { mode: 'pvp', boardSize: 9, sound: false }, save: options.save });
    await page.goto(BASE);
    await page.waitForFunction(() => window.yiqi, null, { timeout: 5000 });
    await run(page);
    assert.deepEqual(errors, [], 'no uncaught browser exceptions');
    passed++; console.log(`✓ ${name}`);
  } catch (err) {
    failed++; console.error(`✗ ${name}: ${err.message}`);
  } finally { await page.close(); }
}

try {
  await test('a 300px board corrects the default 300 × 150 canvas height', async page => {
    await page.setViewportSize({ width: 400, height: 800 });
    const dimensions = await page.evaluate(async () => {
      const canvas = document.getElementById('board');
      canvas.removeAttribute('width');
      canvas.removeAttribute('height');
      document.getElementById('boardWrap').style.width = '300px';
      window.yiqi.renderer.fitBoard();
      await new Promise(requestAnimationFrame);
      return [canvas.width, canvas.height];
    });
    assert.deepEqual(dimensions, [300, 300]);
  });

  await test('malformed settings fall back to a supported board and playable mode without WASM', async page => {
    await page.waitForFunction(() => window.yiqi.wasmUnsupported);
    assert.equal(await page.evaluate(() => window.yiqi.game.size), 19);
    assert.equal(await page.evaluate(() => window.yiqi.mode), 'pvp');
    assert.equal(await page.evaluate(() => window.yiqi.settings.mode), 'pvp');
  }, { settings: { boardSize: 0, mode: '__proto__' } });

  await test('null move in saved JSON cannot crash startup', async page => {
    assert.equal(await page.evaluate(() => window.yiqi.game.moveNumber), 0);
  }, { save: { ...session, moves: [null] } });

  await test('scoring phase and manual dead stones survive reload with timer stopped', async page => {
    await page.evaluate(() => {
      const app = window.yiqi;
      app.humanPlace(1, 1); app.humanPlace(-1, -1); app.humanPlace(-1, -1);
      app.toggleDeadAt(1, 1); app.saveSession();
    });
    await page.reload();
    assert.deepEqual(await page.evaluate(() => ({ phase: window.yiqi.phase, removed: [...window.yiqi.game.removedPoints()], timer: window.yiqi.timerRunning })), { phase: 'scoring', removed: [10], timer: false });
  });

  await test('restore visits a marked chain once and preserves neighboring live stones', async page => {
    const result = await page.evaluate(() => {
      const app = window.yiqi;
      const proto = Object.getPrototypeOf(app.game);
      const original = proto.groupAt;
      let visits = 0;
      proto.groupAt = function (...args) { visits++; return original.apply(this, args); };
      try { app.restoreSession(); } finally { proto.groupAt = original; }
      return { visits, removed: [...app.game.removedPoints()] };
    });
    assert.deepEqual(result, { visits: 1, removed: [10, 11] });
  }, { save: { ...session, phase: 'scoring', removed: [10, 11], moves: [
    { x: 1, y: 1 }, { x: 1, y: 2 }, { x: 2, y: 1 }, { x: -1, y: -1 }, { x: -1, y: -1 },
  ] } });

  await test('legacy two-pass save restores scoring', async page => {
    assert.equal(await page.evaluate(() => window.yiqi.phase), 'scoring');
  }, { save: session });

  await test('explicit resumed play phase is not inferred as scoring on reload', async page => {
    await page.evaluate(() => { window.yiqi.resumeFromScoring(); window.yiqi.saveSession(); });
    await page.reload();
    assert.equal(await page.evaluate(() => window.yiqi.phase), 'play');
  }, { save: { ...session, phase: 'scoring' } });

  await test('holding Enter on the pass button cannot pass for both players', async page => {
    await page.focus('#btnPass');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.deepEqual(await page.evaluate(() => [window.yiqi.phase, window.yiqi.game.moveNumber]), ['play', 1]);
  });

  await test('resuming on AI turn schedules the AI', async page => {
    const calls = await page.evaluate(async () => {
      const app = window.yiqi; app.enterScoring(false);
      app.mode = 'ai-hard'; app.humanColor = 1;
      Object.defineProperty(app.ai, 'ready', { get: () => true });
      let calls = 0;
      app.ai.chooseMove = async () => { calls++; return { x: 3, y: 3, isPass: false }; };
      app.resumeFromScoring();
      await Promise.resolve(); await Promise.resolve();
      return calls;
    });
    assert.equal(calls, 1);
  }, { save: { ...session, phase: 'scoring' } });

  await test('late ownership never overrides manual dead-stone decisions', async page => {
    assert.equal(await page.evaluate(async () => {
      const app = window.yiqi; app.enterScoring(false);
      let resolve;
      app.ai.finalOwnership = () => new Promise(r => { resolve = r; });
      const pending = app.autoMarkDead();
      app.toggleDeadAt(1, 1); app.toggleDeadAt(1, 1);
      resolve(new Float32Array(81).fill(-1)); await pending;
      return app.game.isRemoved(1, 1);
    }), false);
  }, { save: { ...session, phase: 'scoring' } });

  await test('late ownership from an old game cannot mark stones in a new scoring game', async page => {
    assert.equal(await page.evaluate(async () => {
      const app = window.yiqi; app.enterScoring(false);
      let resolve;
      app.ai.finalOwnership = () => new Promise(r => { resolve = r; });
      const pending = app.autoMarkDead();
      app.newGame(); app.humanPlace(1, 1); app.humanPlace(-1, -1); app.humanPlace(-1, -1);
      resolve(new Float32Array(81).fill(-1)); await pending;
      return app.game.isRemoved(1, 1);
    }), false);
  }, { save: { ...session, phase: 'scoring' } });

  await test('new game exits scoring controls and clears out-of-range hover', async page => {
    assert.deepEqual(await page.evaluate(() => {
      const app = window.yiqi; app.enterScoring(false); app.renderer.hover = { x: 18, y: 18 }; app.newGame();
      return { controls: document.getElementById('scoringActions').style.display, hover: app.renderer.hover };
    }), { controls: 'none', hover: null });
    await page.waitForTimeout(50);
  }, { save: { ...session, phase: 'scoring' } });

  await test('AI passing into scoring dismisses only a pending resignation', async page => {
    const result = await page.evaluate(async () => {
      const app = window.yiqi;
      app.mode = 'ai-hard';
      Object.defineProperty(app.ai, 'ready', { get: () => true });
      app.ai.finalOwnership = async () => null;
      app.ai.chooseMove = async () => ({ x: -1, y: -1, isPass: true });
      app.humanPlace(-1, -1);
      document.getElementById('btnResign').click();
      const opened = app.dialogOpen;
      await Promise.resolve();
      return [opened, app.phase, app.dialogOpen, app.over];
    });
    assert.deepEqual(result, [true, 'scoring', false, false]);
  });

  await test('resignation stops timer and exports a standard SGF result', async page => {
    assert.deepEqual(await page.evaluate(async () => {
      const app = window.yiqi; app.humanPlace(1, 1); app.confirmResign();
      let output;
      const original = URL.createObjectURL;
      const click = HTMLAnchorElement.prototype.click;
      URL.createObjectURL = blob => { output = blob; return 'blob:test'; };
      HTMLAnchorElement.prototype.click = () => {};
      try { app.exportSGF(); } finally { URL.createObjectURL = original; HTMLAnchorElement.prototype.click = click; }
      return { stopped: !app.timerRunning, result: (await output.text()).includes('RE[B+R]') };
    }), { stopped: true, result: true });
  });

  await test('scored game exports standard numeric SGF result', async page => {
    assert.equal(await page.evaluate(async () => {
      const app = window.yiqi; app.enterScoring(false); app.confirmScore();
      let output;
      const original = URL.createObjectURL, click = HTMLAnchorElement.prototype.click;
      URL.createObjectURL = blob => { output = blob; return 'blob:test'; };
      HTMLAnchorElement.prototype.click = () => {};
      try { app.exportSGF(); } finally { URL.createObjectURL = original; HTMLAnchorElement.prototype.click = click; }
      return /RE\[[BW]\+\d+(?:\.\d+)?\]/.test(await output.text());
    }), true);
  }, { save: { ...session, phase: 'scoring' } });

  await test('delayed game-over dialog cannot pop over a new game', async page => {
    await page.evaluate(() => { const app = window.yiqi; app.humanPlace(1, 1); app.confirmResign(); app.newGame(); });
    await page.waitForTimeout(750);
    assert.equal(await page.evaluate(() => window.yiqi.dialogOpen), false);
  });

  await test('delayed game-over dialog preserves a newly opened palette', async page => {
    await page.click('#btnConfirmScore');
    await page.click('#btnPalette');
    await page.waitForTimeout(750);
    assert.equal(await page.locator('#dialog .swatch.sel').isVisible(), true);
  }, { save: { ...session, phase: 'scoring' } });

  await test('download completion cannot touch or close a replacement dialog', async page => {
    assert.equal(await page.evaluate(async () => {
      const app = window.yiqi;
      app.openDialog('<div id="dlProgress"></div><button id="btnStartDl"></button><span id="dlPercent"></span><span id="dlSpeed"></span><span id="dlBytes"></span><i id="dlBarFill"></i>');
      let release, progress;
      app.ai.setup = cb => { progress = cb; return new Promise(r => { release = r; }); };
      const task = app.startDownload();
      app.showHelp(); progress(1, 2, 1); release(); await task;
      return app.dialogOpen && document.querySelector('.dlg-title').textContent.includes('规则说明');
    }), true);
  });
  await test('engine NN history matches replay across captures, passes, undo and new branches', async page => {
    const result = await page.evaluate(() => {
      const app = window.yiqi;
      const Game = app.game.constructor;
      let matched = true, replayedOnMove = 0;
      const verify = () => {
        const replay = new Game(app.game.size);
        let prev, prev2;
        for (const move of app.game.moves) {
          prev2 = prev; prev = replay.nnBoard();
          if (move.x === -1) replay.pass(); else replay.place(move.x, move.y);
        }
        matched &&= JSON.stringify(app.game.nnBoard(1)) === JSON.stringify(prev)
          && JSON.stringify(app.game.nnBoard(2)) === JSON.stringify(prev2);
      };
      for (const size of [9, 13, 19]) {
        app.settings.boardSize = size; app.newGame(); verify();
        for (const [x, y] of [[8,8], [0,0], [1,0], [8,7], [0,1], [-1,-1], [3,3]]) {
          let calls = 0;
          const place = Game.prototype.place;
          Game.prototype.place = function (...args) { calls++; return place.apply(this, args); };
          try { app.humanPlace(x, y); } finally { Game.prototype.place = place; }
          replayedOnMove += Math.max(0, calls - (x === -1 ? 0 : 1));
          verify();
        }
        app.undo(); verify();
        app.commitMove(4, 4, true); verify();
        app.undo(); app.undo(); verify();
        app.humanPlace(5, 5); verify();
      }
      return { matched, replayedOnMove };
    });
    assert.deepEqual(result, { matched: true, replayedOnMove: 0 });
  });
  for (const transition of ['unchanged', 'closed', 'replaced', 'replacement closed']) {
    await test(`pending model capability check respects dialog transition: ${transition}`, async page => {
      await page.waitForFunction(() => window.yiqi.wasmUnsupported);
      const title = await page.evaluate(async transition => {
        const app = window.yiqi;
        // Keep the capability probe pending without downloading any models.
        Object.defineProperty(window, 'WebAssembly', { value: { instantiate: async () => ({}) } });
        let release, requested;
        const adapter = new Promise(resolve => { release = resolve; });
        const started = new Promise(resolve => { requested = resolve; });
        Object.defineProperty(navigator, 'gpu', {
          configurable: true,
          value: { requestAdapter: () => { requested(); return adapter; } },
        });
        app.showHelp();
        const pending = app.showDownloadDialog();
        await started;
        if (transition === 'closed') app.closeDialog();
        if (transition.startsWith('replace')) app.showRecords();
        if (transition === 'replacement closed') app.closeDialog();
        release({});
        await pending;
        return app.dialogOpen ? document.querySelector('.dlg-title').textContent : null;
      }, transition);
      assert.equal(title, transition === 'unchanged' ? '下载 AI 模型' : transition === 'replaced' ? '战绩统计' : null);
    });
  }
  await test('Escape restores focus to the keyboard dialog opener', async page => {
    await page.focus('#btnPalette');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.classList.contains('swatch'));
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btnPalette');
  });

  await test('palette rerender keeps the original return-focus target', async page => {
    await page.click('#btnPalette');
    await page.click('[data-accent="teal"]');
    await page.waitForFunction(() => document.activeElement?.classList.contains('swatch'));
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btnPalette');
  });

  await test('clicking the board to dismiss the menu does not play a stone', async page => {
    await page.click('#btnMenu');
    await page.click('#board');
    assert.equal(await page.getAttribute('#btnMenu', 'aria-expanded'), 'false');
    assert.equal(await page.evaluate(() => window.yiqi.game.moveNumber), 0);
    await page.click('#board');
    assert.equal(await page.evaluate(() => window.yiqi.game.moveNumber), 1);
  });

  await test('a dialog opened from the closed menu returns focus to the menu button', async page => {
    await page.click('#btnMenu');
    await page.focus('[data-act="help"]');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.closest('#dialog'));
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btnMenu');
  });

  for (const unavailable of ['removed', 'disabled']) {
    await test(`an ${unavailable} dialog opener falls back to the board`, async page => {
      await page.evaluate(() => {
        const opener = document.createElement('button');
        opener.id = 'temporaryOpener';
        document.body.append(opener);
        opener.focus();
        window.yiqi.showHelp();
      });
      await page.waitForFunction(() => document.activeElement?.closest('#dialog'));
      const focused = await page.evaluate(unavailable => {
        const opener = document.getElementById('temporaryOpener');
        if (unavailable === 'removed') opener.remove();
        else opener.disabled = true;
        window.yiqi.closeDialog();
        return document.activeElement.id;
      }, unavailable);
      assert.equal(focused, 'board');
    });
  }
  await test('palette focuses the selected accent on open and after rerender', async page => {
    await page.click('#btnPalette');
    await page.waitForFunction(() => document.activeElement?.classList.contains('swatch'));
    assert.equal(await page.evaluate(() => document.activeElement.dataset.accent), 'teal');
    await page.click('.swatch[data-accent="red"]');
    await page.waitForFunction(() => document.activeElement?.classList.contains('swatch'));
    assert.equal(await page.evaluate(() => document.activeElement.dataset.accent), 'red');
  }, { settings: { mode: 'pvp', boardSize: 9, sound: false, accent: 'teal' } });

  await test('mode, board size and side chips expose their selected state', async page => {
    const pressed = selector => page.locator(selector).getAttribute('aria-pressed');
    assert.equal(await pressed('#modes [data-mode="pvp"]'), 'true');
    assert.equal(await pressed('#modes [data-mode="ai-hard"]'), 'false');
    await page.click('#sizes [data-size="13"]');
    assert.equal(await pressed('#sizes [data-size="13"]'), 'true');
    assert.equal(await pressed('#sizes [data-size="9"]'), 'false');
    await page.evaluate(() => window.yiqi.setMode('ai-hard'));
    assert.equal(await pressed('#modes [data-mode="ai-hard"]'), 'true');
    assert.equal(await pressed('#modes [data-mode="pvp"]'), 'false');
    await page.click('#sides [data-side="W"]');
    assert.equal(await pressed('#sides [data-side="W"]'), 'true');
    assert.equal(await pressed('#sides [data-side="B"]'), 'false');
  });

  await test('shortcuts keep working while a clicked button holds focus', async page => {
    await page.evaluate(() => { window.yiqi.humanPlace(2, 2); window.yiqi.humanPlace(3, 3); });
    await page.click('#btnPass');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btnPass');
    await page.keyboard.press('z');
    assert.equal(await page.evaluate(() => window.yiqi.game.moveNumber), 2);
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'board');
    await page.keyboard.press('Enter'); // 落子于光标处，而不是再次触发「停一手」
    assert.equal(await page.evaluate(() => window.yiqi.game.board[1][0]), 1);
    assert.equal(await page.evaluate(() => window.yiqi.phase), 'play');
  });

  await test('manual theme toggle keeps both theme-color metas in sync', async page => {
    await page.click('#btnTheme');
    const [theme, colors] = await page.evaluate(() => [
      document.documentElement.dataset.theme,
      [...document.querySelectorAll('meta[name="theme-color"]')].map(m => m.content),
    ]);
    assert.deepEqual(colors, Array(2).fill(theme === 'light' ? '#faf8fe' : '#14101c'));
  });

  await test('automatic theme follows system changes until manually locked', async page => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('meta[name="theme-color"]')].map(m => m.content)), ['#14101c', '#14101c']);
    await page.click('#btnTheme');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(30);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
    assert.equal(await page.evaluate(() => window.yiqi.settings.theme), 'light');
  });

  await test('a restored AI game survives the fallback to two-player mode', async page => {
    await page.waitForFunction(() => window.yiqi.wasmUnsupported && window.yiqi.mode === 'pvp');
    assert.equal(await page.evaluate(() => window.yiqi.game.moveNumber), 2);
    assert.equal(await page.evaluate(() => window.yiqi.game.board[2][2]), 1);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('yiqi.session')).mode), 'pvp');
    assert.equal(await page.evaluate(() => document.getElementById('btnPass').disabled), false);
  }, { settings: { mode: 'ai-hard', boardSize: 9, sound: false }, save: { mode: 'ai-hard', side: 'W', size: 9, moves: [{ x: 2, y: 2 }, { x: 6, y: 6 }], elapsed: 5, over: false } });

  await test('two-button dialogs focus the visible primary button and fall back when hidden', async page => {
    await page.evaluate(() => {
      window.yiqi.openDialog(
        '<div class="dlg-title">测试</div><div class="dlg-btns"><button class="btn-pill text" data-cmd="ok">取消</button><button class="btn-pill primary" data-cmd="again">确认</button></div>',
      );
    });
    await page.waitForFunction(() => document.activeElement?.dataset?.cmd === 'again');
    await page.evaluate(() => {
      window.yiqi.openDialog(
        '<div class="dlg-title">进度</div><div class="dlg-btns"><button class="btn-pill text" data-cmd="skipdl">跳过</button><button class="btn-pill primary" id="btnStartDl" data-cmd="startdl">开始下载</button></div>',
      );
      document.getElementById('btnStartDl').style.display = 'none';
    });
    await page.waitForFunction(() => document.activeElement?.dataset?.cmd === 'skipdl');
  });

  await test('clicking the currently selected locked AI mode chip still opens the download dialog', async page => {
    await page.waitForFunction(() => window.yiqi.wasmUnsupported);
    await page.evaluate(() => { window.yiqi.mode = 'ai-hard'; });
    await page.click('#modes .chip[data-mode="ai-hard"]');
    await page.waitForFunction(() => window.yiqi.dialogOpen);
    assert.equal(await page.evaluate(() => document.querySelector('.dlg-title')?.textContent), '无法启用 AI');
  });

  await test('a held touch cannot play for the next turn or in a new game', async page => {
    const counts = await page.evaluate(() => {
      const app = window.yiqi;
      const board = document.getElementById('board');
      const rect = board.getBoundingClientRect();
      const touch = type => board.dispatchEvent(new PointerEvent(type, {
        bubbles: true, pointerType: 'touch', pointerId: 7,
        clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
      }));
      const tap = between => {
        touch('pointerdown');
        between();
        touch('pointerup');
        return app.game.moveNumber;
      };
      return [tap(() => app.humanPlace(0, 0)), tap(() => app.newGame()), tap(() => {})];
    });
    assert.deepEqual(counts, [1, 0, 1]);
  });

  await test('keyboard move rejected by rules keeps the keyboard cursor visible', async page => {
    await page.evaluate(() => {
      const app = window.yiqi;
      app.humanPlace(1, 0); app.humanPlace(5, 5); app.humanPlace(0, 1);
      app.renderer.cursor = { x: 0, y: 0 };
      app.renderer.kbdCursor = true;
      document.getElementById('board').focus();
    });
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(() => ({
      kbdCursor: window.yiqi.renderer.kbdCursor,
      moves: window.yiqi.game.moveNumber,
    })), { kbdCursor: true, moves: 3 });
  });
} finally {
  await browser.close();
}
console.log(`UI regression E2E: ${passed} passed / ${failed} failed`);
process.exitCode = failed ? 1 : 0;
