// fish-heart 回归测试 —— 2026-11 这一轮修掉的问题，逐条钉死。
// 用法：node test/regressions.mjs
//
// 和 smoke.mjs 的分工：smoke 验「基本行为对不对」，本文件验「修过的坑没复发」。
// 接线层（perceiveText）需要 @deepseek-ai/schemastery；没装就跳过那一段，纯逻辑照跑。

import assert from 'node:assert/strict';
import path from 'node:path';
import {
  createState, normalizeState, applyEvent, tick, deriveTier,
  settleSpokenGap, defaultDataDir,
} from '../lib/heart.js';

let pass = 0;
let fail = 0;
let skip = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log('  ok   ' + name); }
  catch (e) { fail += 1; console.log('  FAIL ' + name + '\n       ' + (e?.message ?? e)); }
};

const S = () => createState();

console.log('fish-heart regressions\n');

// ── 夸的边际递减：30 分钟滑动窗口，第 4 次起封底 0（不扣分）──────────────
check('夸的边际递减：+6 / +3 / +1.5 / +0', () => {
  const s = S();
  const t0 = Date.now();
  s.wishes.find((w) => w.id === 'praise').fulfilled = true; // 排除「念头达成 +5」干扰
  const j0 = s.dims.joy;
  applyEvent(s, { kind: 'praise' }, t0);
  const j1 = s.dims.joy;
  applyEvent(s, { kind: 'praise' }, t0 + 1000);
  const j2 = s.dims.joy;
  applyEvent(s, { kind: 'praise' }, t0 + 2000);
  const j3 = s.dims.joy;
  applyEvent(s, { kind: 'praise' }, t0 + 3000);
  const j4 = s.dims.joy;
  assert.equal(j1 - j0, 6, '第 1 次应 +6');
  assert.equal(j2 - j1, 3, '第 2 次应 +3');
  assert.equal(j3 - j2, 2, '第 3 次应 +1.5（取整 2）');
  assert.equal(j4 - j3, 0, '第 4 次应 +0（封底，不能变负）');
});

check('窗口滑过 30 分钟后重新按 ×1 计', () => {
  const s = S();
  const t0 = Date.now();
  applyEvent(s, { kind: 'praise' }, t0);
  applyEvent(s, { kind: 'praise' }, t0 + 1000);
  const j = s.dims.joy;
  applyEvent(s, { kind: 'praise' }, t0 + 31 * 60 * 1000);
  assert.equal(s.dims.joy - j, 6);
});

// ── 好奇：80 起边际变小，88 硬顶（以前高频发问能冲到 100）──────────────
check('好奇硬顶 88：20 连问不越界', () => {
  const s = S();
  const t0 = Date.now();
  for (let i = 0; i < 20; i += 1) applyEvent(s, { kind: 'curious' }, t0 + i);
  assert.ok(s.dims.curiosity <= 88, 'curiosity=' + s.dims.curiosity);
});

// ── 反刍的向下通道（以前只会涨，哄完还在牛角尖里）──────────────────────
check('反刍向下通道：道歉 −8 比单纯哄 −4 降得多', () => {
  const a = S(); a.dims.rumination = 50;
  applyEvent(a, { kind: 'comfort', text: '对不起，我错了' }, Date.now());
  const b = S(); b.dims.rumination = 50;
  applyEvent(b, { kind: 'comfort', text: '别生气了' }, Date.now());
  assert.ok(a.dims.rumination < b.dims.rumination, `${a.dims.rumination} vs ${b.dims.rumination}`);
});

check('抱一下也降反刍 −2', () => {
  const s = S(); s.dims.rumination = 50;
  applyEvent(s, { kind: 'hug' }, Date.now());
  assert.ok(s.dims.rumination < 50, 'rumination=' + s.dims.rumination);
});

// ── 责怪原句：剥掉注入头，只留末 40 字（以前存的是 [QQ线…] 前缀）──────
check('recentBlame 剥掉 [..]/【..】 注入头，只留原话', () => {
  const s = S();
  applyEvent(s, { kind: 'blame', text: '[QQ线:回话须调工具] [QQ会话 group:1] 你他妈真废物' }, Date.now());
  const last = s.recentBlame.at(-1).text;
  assert.ok(!last.includes('[QQ线'), last);
  assert.ok(!last.includes('【'), last);
  assert.ok(last.endsWith('废物'), last);
  assert.ok(last.length <= 40, last);
});

check('recentBlame 最多留 5 条，旧的被挤掉', () => {
  const s = S();
  for (let i = 0; i < 7; i += 1) applyEvent(s, { kind: 'blame', text: '第' + i + '条' }, Date.now() + i);
  assert.equal(s.recentBlame.length, 5);
  assert.ok(s.recentBlame.at(-1).text.includes('第6条'));
});

// ── 心情标签：双阈值防抖 + 最多两个 + close 组只取最强 ─────────────────
check('标签进入 55 / 退出 45：50 分不横跳', () => {
  const s = S();
  const t0 = Date.now();
  s.dims.joy = 60; s.moodLabel = '平常';
  tick(s, t0);
  assert.ok(s.moodLabel.includes('开心'), '60 应进「开心」：' + s.moodLabel);
  s.dims.joy = 50;
  tick(s, t0 + 60_000);
  assert.ok(s.moodLabel.includes('开心'), '50 应保持（未到退出阈值）：' + s.moodLabel);
  s.dims.joy = 44;
  tick(s, t0 + 120_000);
  assert.ok(!s.moodLabel.includes('开心'), '44 应退出：' + s.moodLabel);
});

check('50 分（未到进入阈值）不会进「走神」', () => {
  const s = S();
  s.dims.rumination = 50; s.moodLabel = '平常';
  tick(s, Date.now());
  assert.ok(!s.moodLabel.includes('走神'), s.moodLabel);
});

check('标签最多两个', () => {
  const s = S();
  s.dims.attachment = 90; s.dims.intimacy = 90; s.dims.joy = 90;
  s.dims.rumination = 90; s.dims.pressure = 90; s.dims.curiosity = 90;
  s.moodLabel = '平常';
  tick(s, Date.now());
  const n = s.moodLabel.split('·').length;
  assert.ok(n <= 2, s.moodLabel);
});

// ── 念头过期：每天最多扣 2 分（没人说话的日子不该固定变难过）──────────
check('念头过期扣分每天封顶 2', () => {
  const s = S();
  const t0 = Date.now();
  const j0 = s.dims.joy;
  for (const w of s.wishes) { w.fulfilled = false; w.expiresAt = t0 - 1000; }
  tick(s, t0);
  assert.ok(j0 - s.dims.joy <= 2, '一次 tick 扣了 ' + (j0 - s.dims.joy));
});

// ── 档位：45–65 按亲密分叉 ────────────────────────────────────────────
check('责怪 55：亲密 80 → 闷，亲密 40 → 生气', () => {
  const a = S(); a.blamePressure = 55; a.dims.intimacy = 80;
  tick(a, Date.now());
  assert.equal(deriveTier(a), 'sullen');
  const b = S(); b.blamePressure = 55; b.dims.intimacy = 40;
  tick(b, Date.now());
  assert.equal(deriveTier(b), 'angry');
});

// ── 接线层：群聊归因（@别人、骂第三方都不该记她头上）────────────────────
let perceiveText = null;
try {
  ({ perceiveText } = await import('../lib/index.js'));
} catch (e) {
  skip += 1;
  console.log('  skip 接线层测试（未安装 @deepseek-ai/schemastery：' + (e?.code || e?.message) + '）');
}

if (perceiveText) {
  const hit = (text, opts) => perceiveText(S(), text, Date.now(), opts);
  const G = (aliases = '鲸宝,小鲸鱼') => ({ isGroup: true, aliases });

  check('群 @别人「@1 饱饱 我喜欢你」→ 不算夸她', () => {
    assert.equal(hit('@1360596091 饱饱 我喜欢你', G()), null);
  });
  check('群 @别人但点名「@1 鲸宝真棒」→ 仍算夸', () => {
    assert.equal(hit('@1 鲸宝真棒', G()), 'praise');
  });
  check('群「你真棒」→ 算夸', () => assert.equal(hit('你真棒', G()), 'praise'));
  check('群裸「傻逼」没有指向 → 不算责怪', () => assert.equal(hit('傻逼', G()), null));
  check('群「你就是个傻逼」→ 算责怪', () => assert.equal(hit('你就是个傻逼', G()), 'blame'));
  check('私聊「傻逼」→ 算责怪', () => assert.equal(hit('傻逼', { isGroup: false }), 'blame'));
  check('aliases 留空时只认「你·您」', () => {
    assert.equal(hit('鲸宝真棒', { isGroup: true, aliases: '' }), null);
    assert.equal(hit('你真棒', { isGroup: true, aliases: '' }), 'praise');
  });
  check('「一点都不乖」不是哄；「对不起，我不乖」是哄', () => {
    assert.equal(hit('一点都不乖', {}), null);
    assert.equal(hit('对不起，我不乖', {}), 'comfort');
  });
  check('「为什么这么厉害」算好奇，不算夸', () => {
    assert.equal(hit('为什么这么厉害', { isGroup: false }), 'curious');
  });
  check('「不厉害」不算夸', () => assert.equal(hit('不厉害', { isGroup: false }), null));
  check('「抱抱」→ hug；「对不起，抱抱」→ comfort', () => {
    assert.equal(hit('抱抱', {}), 'hug');
    assert.equal(hit('对不起，抱抱', {}), 'comfort');
  });
  check('群里「我今天…」没指向她 → 不满足念头', () => {
    assert.equal(hit('我今天去上班了', G()), null);
    assert.equal(hit('鲸宝我今天去上班了', G()), 'wish-fulfilled');
  });
  check('引用块里的「你」不算指向她', () => {
    const text = '[QQ会话 group:1｜本条消息ID 7] [小明(QQ:2)]: 这个好看\n\n[引用]\n你真棒';
    assert.equal(hit(text, G()), null);
  });
  check('引用块里 @别人 不影响正常回复的归因', () => {
    const text = '[QQ会话 group:1] [小明(QQ:2)]: 你真好看\n\n[引用]\n@99 我喜欢你';
    assert.equal(hit(text, G()), 'praise');
  });
}

// ── 2026-11-22：期待通道 / 夸按人 / 数据目录 ─────────────────────────────
{
  const t = 1_800_000_000_000;

  check('同一个人 30 分钟内连夸：6 / 3 / 2 / 0 递减', () => {
    const s = createState(0);
    const joy = [];
    for (let i = 0; i < 4; i += 1) {
      const before = s.dims.joy;
      applyEvent(s, { kind: 'praise', who: 'A' }, t + i * 1000);
      joy.push(s.dims.joy - before);
    }
    assert.deepEqual(joy, [6, 3, 2, 0]); // 1.5 被 clampDim 四舍五入到 2
  });

  check('不同人各算各的：A 夸满后 B 仍 +6', () => {
    const s = createState(0);
    for (let i = 0; i < 4; i += 1) applyEvent(s, { kind: 'praise', who: 'A' }, t + i * 1000);
    const before = s.dims.joy;
    applyEvent(s, { kind: 'praise', who: 'B' }, t + 5000);
    assert.equal(s.dims.joy - before, 6);
  });

  check('不带 who 的老调用退回全局窗口（行为不变）', () => {
    const s = createState(0);
    for (let i = 0; i < 4; i += 1) applyEvent(s, { kind: 'praise' }, t + i * 1000);
    const before = s.dims.joy;
    applyEvent(s, { kind: 'praise' }, t + 5000);
    assert.equal(s.dims.joy - before, 0);
  });

  check('旧版纯数字 praiseWindow 能读回（不丢窗口）', () => {
    const s = normalizeState({ praiseWindow: [t - 1000, t] });
    assert.equal(s.praiseWindow.length, 2);
    assert.deepEqual(s.praiseWindow[1], { t, who: '' });
  });

  check('期待：30 分钟内算回复，不记 ignore', () => {
    const s = createState(0);
    s.lastSpokeAt = t;
    assert.equal(settleSpokenGap(s, { now: t + 10 * 60000, isPrivate: true }), null);
    assert.equal(s.expectation, 0);
    assert.equal(s.lastSpokeAt, 0);
  });

  check('期待：30 分钟~6 小时补一次 ignore（+12）', () => {
    const s = createState(0);
    s.lastSpokeAt = t;
    const r = settleSpokenGap(s, { now: t + 45 * 60000, isPrivate: true });
    assert.equal(r?.kind, 'ignore');
    assert.equal(s.expectation, 12);
    assert.equal(s.lastSpokeAt, 0);
  });

  check('期待：超过 6 小时不记（多半在睡觉）', () => {
    const s = createState(0);
    s.lastSpokeAt = t;
    assert.equal(settleSpokenGap(s, { now: t + 7 * 3600000, isPrivate: true }), null);
    assert.equal(s.expectation, 0);
  });

  check('期待：群聊不自动记，标记保留给私聊', () => {
    const s = createState(0);
    s.lastSpokeAt = t;
    assert.equal(settleSpokenGap(s, { now: t + 45 * 60000, isPrivate: false }), null);
    assert.equal(s.expectation, 0);
    assert.equal(s.lastSpokeAt, t);
  });

  check('FISH_HEART_DIR 优先于 DSH_HOME', () => {
    const dir = path.join('D:', 'custom-heart');
    assert.equal(defaultDataDir({ FISH_HEART_DIR: dir, DSH_HOME: '/x' }), dir);
  });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败${skip ? ' / 1 段跳过' : ''}`);
if (fail > 0) process.exitCode = 1;
