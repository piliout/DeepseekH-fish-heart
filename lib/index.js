// fish-heart —— DSH 情绪记录（host 插件接线层）。
//
// 职责：把 lib/heart.js 的「硬状态情绪记录」接到 DSH 上——
//   1. HTTP 路由 /api/fish-heart/state 与 /command（供任何桥接按需读写）；
//   2. settings 命名空间 fish-heart（可热改配置）；
//   3. 事件感知（best-effort）：关键词判断被夸/被责怪/被哄/被抱。
//
// 只记录、不注入：心境由模型自己从人格卡 + 对话临场判断，本插件不替它定。
// 消息收发、人格卡、记忆、日记一律不碰——由宿主桥接 / 其它插件负责。

import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import {
  createState, normalizeState, tick, applyEvent, settleSpokenGap,
  loadState, saveState, defaultDataDir,
} from './heart.js';

export const name = 'fish-heart';
export const inject = ['connection'];

// ── 配置 schema（settings 命名空间 = entry id = fish-heart）─────────────────
// 字段必须带 .extra('volatile', true)：DSH 0.2.x 的 settings 写入只认 volatile 字段，
// 且 volatile 表示「热改不重挂载」。用 .extra 而非 .volatile()（后者只存在于 DSH 自带
// 的 schemastery，本包钉的 ^3.18.1 那份没有，见 qq-mode-console 的同类注释）。
export const Config = z.object({
  enabled: z.boolean().default(true).description('总开关：关掉后不感知，数据保留').extra('volatile', true),
  perceiveFromDsh: z.boolean().default(true).description('是否直接监听 DSH 的 user/message（只吃 QQ 线的消息；默认开）').extra('volatile', true),
  aliases: z.string().default('').description('她的别名，逗号分隔（群里只有叫到这些名字 / 带「你·您」才算在跟她说话；留空则只认「你·您」）').extra('volatile', true),
  bedtime: z.string().default('23:30').description('作息：入睡时间 HH:mm').extra('volatile', true),
  wakeAt: z.string().default('07:30').description('作息：起床时间 HH:mm').extra('volatile', true),
});

const CONFIG_DEFAULTS = {
  enabled: true, perceiveFromDsh: true, aliases: '',
  bedtime: '23:30', wakeAt: '07:30',
};

// ── 简单情绪感知（关键词，best-effort）──────────────────────────────────────
// 只做可证明的判断，不猜语义；命中才 applyEvent。攻击/责怪词才进 blame，避免误伤正常聊天。

// 收窄：去掉裸 强/牛/夸（「勉强」「牛奶」「自卖自夸」全误伤），只留能证明是夸的组合
const PRAISE_RE = /(真棒|太棒|很棒|最棒|棒呆|棒极了|棒棒|厉害|好棒|好看|可爱|喜欢你|爱你|不错|爱了|太强|真强|好强|牛逼|牛啊|牛批|神了|绝了)/i;
const BLAME_RE = /(你他妈|废物|傻逼|煞笔|滚蛋|傻x|智障|猪脑子|去死)/i;
// 「抱抱/摸摸」不再列进 comfort：它们由 hug 分支管（含满足「想被抱」的念头）。
// 两边都留会互相截胡——以前「对不起，抱抱」只算 hug，责怪一分不降。
// 「乖」要排除「不乖」：`一点都不乖` 是责怪，不是哄（用后行断言，只否定紧邻的那个字）。
const COMFORT_RE = /(对不起|我错了|别生气|抱歉|(?<!不)乖|没事|不哭|心疼你)/i;
const HUG_RE = /(抱抱|摸摸|贴贴)/i;
const DISMISS_RE = /^(哦|嗯|随便|不知道|关你屁事|关我屁事)[。！？!?.…~～\s]*$/i;
// 「想听你说今天怎么样」：对方分享今天 / 今天过得怎么样的句式
const TODAY_RE = /(我今天|今天(?:有点|特别|好|挺|去|吃|上班|加班|忙|累|烦|开心|难过|遇到|做了|去了|买了|收到))/i;
const CURIOUS_RE = /(你知道吗|什么是|为什么|怎么做|教我|科普|讲一下)/;

/**
 * 一条入站文本 → 情绪事件。
 * 只做可证明的判断，不猜语义；命中才 applyEvent。
 *
 * @param {object} state
 * @param {string} text 可能是带 `[QQ会话 group:…]` 头的整段提示词
 * @param {number} now
 * @param {{isGroup?:boolean, aliases?:string, mentionedSelf?:boolean, who?:string}} opts
 *   群聊归因：只有「对着她说」的话才算她的账（别人互夸互骂都不算）。
 *   桥接若知道「是否 @ 了她」就传 mentionedSelf；不知道就只靠别名 / 你·您 判。
 * @returns {string|null} 命中的事件种类；未命中返回 null
 */
export function perceiveText(state, text, now = Date.now(), opts = {}) {
  const raw = String(text ?? '');
  // 跳过桥接注入的唤醒提示/系统块（它们带【当前时间】【当前角色】【会话令牌】），
  // 否则一整段人格卡会当成“用户消息”喂进情绪词表（实测误判成责怪）
  if (/^【当前时间】/.test(raw) || raw.includes('【当前角色】') || raw.includes('【会话令牌】')) return null;
  // 先留一份「没剥 @」的文本：这条要是 @ 了别人，别人的「我喜欢你」就不算对她说的。
  // 引用必须先剥：桥接把引用原文附在末尾（`[引用]\n原文`），里面的 @ 和「你」会把归因带偏。
  const s0 = raw
    .replace(/\[引用\][\s\S]*$/, ' ')
    .replace(/\[引用[^\]]*\]/g, ' ')
    .replace(/【转发[\s\S]*$/, ' ');
  const atOther = opts.mentionedSelf !== true && /@[^\s，,。！？!?]+/.test(s0);
  const s = s0.replace(/@[^\s，,。！？!?]+/g, ' ').trim();
  if (!s) return null;
  // 群聊只认「对着她说」的话：@她 / 带「你·您」/ 叫她的别名（aliases 可配）。
  // 责怪严格（必须指向她）：群友骂别人、骂第三方，不该记到她头上。
  // 本插件拿不到「主人」概念，所以正向也不额外放宽——宁可少记，不要错记。
  if (opts.isGroup === true) {
    const names = String(opts.aliases ?? '').split(/[,，\s]+/).filter(Boolean);
    const aimed = opts.mentionedSelf === true
      || names.some((a) => s.includes(a))
      || (!atOther && /你|您/.test(s));
    if (!aimed) return null;
  }
  if (BLAME_RE.test(s)) { applyEvent(state, { kind: 'blame', text: s }, now); return 'blame'; }
  // 同句既抱又道歉（"对不起，抱抱"）→ 按「哄」算，降得多；只有身体接触才走 hug。
  if (HUG_RE.test(s) && !COMFORT_RE.test(s)) { applyEvent(state, { kind: 'hug' }, now); return 'hug'; }
  if (COMFORT_RE.test(s)) { applyEvent(state, { kind: 'comfort', text: s }, now); return 'comfort'; }
  // 好奇先于夸：「为什么这么厉害」是在问，不是在夸
  if (CURIOUS_RE.test(s)) { applyEvent(state, { kind: 'curious' }, now); return 'curious'; }
  // 「不厉害」不是夸
  if (PRAISE_RE.test(s) && !/不(厉害|棒|可爱|强)/.test(s)) { applyEvent(state, { kind: 'praise', who: opts.who }, now); return 'praise'; }
  if (TODAY_RE.test(s)) { applyEvent(state, { kind: 'wish-fulfilled', wishId: 'today' }, now); return 'wish-fulfilled'; }
  if (DISMISS_RE.test(s)) { applyEvent(state, { kind: 'dismiss' }, now); return 'dismiss'; }
  return null;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (c && typeof c === 'object' && c.type === 'text' ? String(c.text ?? '') : ''))
    .join(' ');
}

// ── 公开视图（HTTP /state 返回，避免把内部字段全抖出去）──────────────────────
function publicView(state) {
  const { dims, expectation, blamePressure, tier, moodLabel, wishes, sleep } = state;
  return {
    tier,
    tierLabel: { daily: '日常', wronged: '委屈', sullen: '闷', angry: '生气', afraid: '害怕', avoidant: '回避' }[tier] ?? tier,
    moodLabel,
    dims,
    expectation,
    blamePressure,
    lastSpokeAt: Number(state.lastSpokeAt) || 0,
    wishes: wishes.map((w) => ({ id: w.id, label: w.label, fulfilled: w.fulfilled })),
    sleep: { asleep: sleep.asleep, bedtime: sleep.bedtime, wakeAt: sleep.wakeAt, lateNight: sleep.lateNight },
    recentBlameCount: (state.recentBlame ?? []).length,
  };
}

// ── 装配 ────────────────────────────────────────────────────────────────────

export function apply(ctx, config = {}) {
  const cfg = { ...CONFIG_DEFAULTS, ...(config && typeof config === 'object' ? config : {}) };
  const dataDir = defaultDataDir();
  const stateFile = path.join(dataDir, 'state.json');

  let state;
  try {
    state = loadState(stateFile);
  } catch (error) {
    ctx.logger?.warn?.('fish-heart: 状态读取失败，从零开始', error?.message ?? error);
    state = createState();
  }

  // settings 里的作息热更新：每次 tick 前同步进 state，settleSleep 才能读到
  const syncSleepCfg = () => {
    if (typeof cfg.bedtime === 'string' && cfg.bedtime) state.sleep.bedtime = cfg.bedtime;
    if (typeof cfg.wakeAt === 'string' && cfg.wakeAt) state.sleep.wakeAt = cfg.wakeAt;
  };
  // ⚠️ tick 会改内存态（疲惫按钟点涨、情绪向基线回落），但以前只在「事件」时才落盘
  // → DSH 重启会把 tick 累积的漂移全部丢掉。这里加节流落盘：最多 10 分钟写一次。
  const PERSIST_THROTTLE_MS = 10 * 60 * 1000;
  let lastPersistAt = 0;
  let persistFn = null; // 由下面的 persist 赋值（避免 tickNow 先跑时的 TDZ）

  const persistThrottled = (now = Date.now()) => {
    if (!persistFn) return;
    if (now - lastPersistAt < PERSIST_THROTTLE_MS) return;
    // 写失败不能占掉这 10 分钟的窗口：否则一次 EPERM/磁盘满会把后面所有 tick 都吞掉
    if (persistFn()) lastPersistAt = now;
  };

  const tickNow = (now = Date.now()) => {
    syncSleepCfg();
    tick(state, now);
    persistThrottled(now);
  };

  const persist = () => {
    try { saveState(stateFile, state); return true; } catch (error) {
      ctx.logger?.warn?.('fish-heart: 状态写入失败', error?.message ?? error);
      return false;
    }
  };
  persistFn = persist;

  // 1) 命令直连接口（供宿主桥接按需读写状态 / 喂感知）
  ctx.inject(['connection'], (c) => {
    const conn = c.get('connection');
    if (!conn || typeof conn.fetch?.register !== 'function') return;

    c.effect(() => conn.fetch.register({
      path: '/api/fish-heart/state',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => {
        try { tickNow(Date.now()); } catch {}
        return Response.json({ ok: true, value: publicView(state) }, { headers: { 'cache-control': 'no-store' } });
      },
    }));

    c.effect(() => conn.fetch.register({
      path: '/api/fish-heart/command',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (req) => {
        const body = await req.json().catch(() => ({}));
        const action = String(body?.action ?? '');
        const now = Date.now();
        switch (action) {
          case 'status':
            try { tickNow(now); } catch {}
            return Response.json({ ok: true, value: publicView(state) });
          case 'calm':
            state.blamePressure = 0;
            state.tier = 'daily';
            state.recentBlame = [];
            try { tickNow(now); } catch {}
            persist();
            return Response.json({ ok: true, value: publicView(state) });
          case 'reset':
            state = createState(now);
            persist();
            return Response.json({ ok: true, value: publicView(state) });
          case 'tick':
            try { tickNow(now); } catch {}
            persist();
            return Response.json({ ok: true, value: publicView(state) });
          case 'perceive': {
            const text = String(body?.text ?? '');
            if (!text.trim()) return Response.json({ ok: false, error: 'text 不能为空' }, { status: 400 });
            const event = perceive(text, { who: body?.who, isPrivate: body?.private === true });
            return Response.json({ ok: true, event: event ?? null, value: publicView(state) });
          }
          case 'spoke': // 桥接主动开口时记一笔；下一条私聊按 30 分钟~6 小时补 ignore
            state.lastSpokeAt = now;
            persist();
            return Response.json({ ok: true, value: publicView(state) });
          case 'event': {
            const kind = String(body?.kind ?? '');
            if (['praise', 'blame', 'comfort', 'hug', 'ignore', 'dismiss', 'curious', 'wish-fulfilled'].includes(kind)) {
              applyEvent(state, { kind, text: body?.text }, now);
              try { tickNow(now); } catch {}
              persist();
              return Response.json({ ok: true, value: publicView(state) });
            }
            return Response.json({ ok: false, error: `未知事件类型：${kind}` }, { status: 400 });
          }
          default:
            return Response.json({ ok: false, error: `未知命令：${action}` }, { status: 400 });
        }
      },
    }));
  });

  // 2) 事件感知（best-effort）：被夸/被责怪/被哄/被抱
  const perceive = (text, { who = '', isPrivate = false } = {}) => {
    if (cfg.enabled === false) return null;
    if (!text) return null;
    const raw = String(text);
    // 群聊归因：DSH 的消息头带 `[QQ会话 group:…]` / `[QQ会话 private:…]`
    const isGroup = /\[QQ会话\s+group:/.test(raw);
    const privateLine = isPrivate === true || /\[QQ会话\s+private:/.test(raw);
    const now = Date.now();
    const before = JSON.stringify(state);
    // 主动开口后的「被无视」：只对私聊补记（群聊里任何群友说话都算“回了”，信号不可靠）
    const settled = settleSpokenGap(state, { now, isPrivate: privateLine });
    const kind = perceiveText(state, raw, now, {
      isGroup, aliases: String(cfg.aliases ?? ''), who: String(who || ''),
    });
    if (settled || JSON.stringify(state) !== before) {
      try { tickNow(now); } catch {}
      persist();
    }
    return settled ? settled.kind : kind;
  };

  try {
    ctx.on('agent/created', ({ agent }) => {
      const actx = agent?.ctx;
      if (!actx || typeof actx.on !== 'function') return;
      actx.on('session/event', (session, event) => {
        try {
          if (!cfg.perceiveFromDsh) return; // 开关关闭才不监听；默认 perceiveFromDsh=true（见 CONFIG_DEFAULTS）
          // dsh-mnemon 实测：session/event 回调是 (session, event) 两个参数；
          // user/message 的 event.data 就是消息体（含 source/content），别当 payload 包一层。
          if (!event || event.type !== 'user/message') return;
          const source = event.data?.source;
          if (source && source.kind && source.kind !== 'user') return; // 跳过 skill/system 等非用户消息
          const text = extractText(event.data?.content);
          // 只吃 QQ 线：dsh-onebot-qq 的提示词头带 `[QQ线:回话须调工具] [QQ会话 group:…]`；
          // 网页/工作线没有这个标记 —— 否则跟主人的界面聊天会把情绪读乱。
          if (!/\[QQ(线|会话)/.test(String(text || ''))) return;
          perceive(text);
        } catch {}
      });
    });
  } catch {}

  ctx.logger?.info?.('fish-heart: 已装配；数据目录', dataDir);
}
