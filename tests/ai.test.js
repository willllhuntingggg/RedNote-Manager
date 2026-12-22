'use strict';

const test = require('node:test');
const assert = require('node:assert');
const RNAI = require('../src/ai.js');
const C = require('../src/core.js');

test('RNAI cleanJsonText 能够正确提取并清洗各种 Markdown 与杂文字符', () => {
  // 1. 标准 JSON
  assert.strictEqual(RNAI.cleanJsonText('{"status":"ok"}'), '{"status":"ok"}');

  // 2. 带 ```json 代码块
  const fenced = '```json\n{"items":{"note1":{"category":"学习干货","decision":"干货保值"}}}\n```';
  assert.strictEqual(
    RNAI.cleanJsonText(fenced),
    '{"items":{"note1":{"category":"学习干货","decision":"干货保值"}}}'
  );

  // 3. 含有首尾杂乱问候语
  const chatty = 'Here is your analysis result:\n{"items":{"123":{"decision":"时效过期"}}}\nHope this helps!';
  assert.strictEqual(RNAI.cleanJsonText(chatty), '{"items":{"123":{"decision":"时效过期"}}}');

  // 4. 自动剔除尾随逗号 (Trailing Commas)
  const trailing = '{"items":{"123":{"decision":"时效过期",},},}';
  assert.strictEqual(RNAI.cleanJsonText(trailing), '{"items":{"123":{"decision":"时效过期"}}}');

  // 5. 自动剔除单行与多行注释
  const withComments = '// 结果如下\n{\n  /* 注释 */\n  "items": {\n    "n1": { "category": "美食探店" }\n  }\n}';
  assert.strictEqual(RNAI.cleanJsonText(withComments), '{\n  \n  "items": {\n    "n1": { "category": "美食探店" }\n  }\n}');

  // 6. 空值兜底
  assert.strictEqual(RNAI.cleanJsonText(null), '{}');
  assert.strictEqual(RNAI.cleanJsonText(''), '{}');
});

test('RNAI parseAiJsonSafely 具备多重降级与防崩溃韧性 (解决末尾逗号与引号异常)', () => {
  // 1. 真实复现用户碰到的 V8 报错场景：line 116 包含尾随逗号
  const userCaseBadJson = `{
    "items": {
      "note_001": {
        "category": "美食探店",
        "decision": "普通浏览",
        "reason": "常规探店分享",
      },
      "note_002": {
        "category": "学习干货",
        "decision": "干货保值",
        "reason": "系统化实用指南",
      },
    },
  }`;
  const parsed1 = RNAI.parseAiJsonSafely(userCaseBadJson, ['note_001', 'note_002']);
  assert.ok(parsed1.items);
  assert.strictEqual(parsed1.items.note_001.category, '美食探店');
  assert.strictEqual(parsed1.items.note_002.decision, '干货保值');

  // 2. reason 中含有未转义的双引号场景 (例如: "reason": "包含了"限时优惠"等说明")
  const unescapedQuoteJson = `{
    "items": {
      "note_101": {
        "category": "生活家居",
        "decision": "时效过期",
        "reason": "包含了"限时特惠"等字样"
      },
      "note_102": {
        "category": "数码科技",
        "decision": "干货保值",
        "reason": "实用评测"
      }
    }
  }`;
  const parsed2 = RNAI.parseAiJsonSafely(unescapedQuoteJson, ['note_101', 'note_102']);
  assert.ok(parsed2.items);
  assert.strictEqual(parsed2.items.note_101.decision, '时效过期');
  assert.ok(parsed2.items.note_101.reason.includes('限时特惠'));
  assert.strictEqual(parsed2.items.note_102.category, '数码科技');

  // 3. 数组格式返回能够自动兼容
  const arrayFormatJson = `[
    { "id": "note_201", "category": "职场提升", "decision": "干货保值", "reason": "面试技巧" }
  ]`;
  const parsed3 = RNAI.parseAiJsonSafely(arrayFormatJson, ['note_201']);
  assert.ok(Array.isArray(parsed3) || (parsed3.items && parsed3.items.note_201));
});

test('RNAI cleanApiKey 能够正确清理各种带前缀、引号及隐形字符的密钥', () => {
  // 1. 标准 key
  assert.strictEqual(RNAI.cleanApiKey('sk-1234567890abcdef'), 'sk-1234567890abcdef');
  // 2. 带 Bearer 前缀
  assert.strictEqual(RNAI.cleanApiKey('Bearer sk-1234567890abcdef'), 'sk-1234567890abcdef');
  assert.strictEqual(RNAI.cleanApiKey('bearer  sk-1234567890abcdef'), 'sk-1234567890abcdef');
  // 3. 带双引号、单引号或反引号
  assert.strictEqual(RNAI.cleanApiKey('"sk-1234567890abcdef"'), 'sk-1234567890abcdef');
  assert.strictEqual(RNAI.cleanApiKey("'sk-1234567890abcdef'"), 'sk-1234567890abcdef');
  assert.strictEqual(RNAI.cleanApiKey('`sk-1234567890abcdef`'), 'sk-1234567890abcdef');
  // 4. 带键名前缀 (api_key: sk-... 或 API_KEY=sk-...)
  assert.strictEqual(RNAI.cleanApiKey('api_key: sk-1234567890abcdef'), 'sk-1234567890abcdef');
  assert.strictEqual(RNAI.cleanApiKey('API_KEY = sk-1234567890abcdef'), 'sk-1234567890abcdef');
  assert.strictEqual(RNAI.cleanApiKey('token: sk-1234567890abcdef'), 'sk-1234567890abcdef');
  // 5. 带有全角空格、不可见零宽字符、BOM与制表符/换行符
  assert.strictEqual(RNAI.cleanApiKey('\uFEFF\u200Bsk-1234567890abcdef\u00A0\r\n\t'), 'sk-1234567890abcdef');
  // 6. 空值处理
  assert.strictEqual(RNAI.cleanApiKey(null), '');
  assert.strictEqual(RNAI.cleanApiKey(undefined), '');
  assert.strictEqual(RNAI.cleanApiKey('   '), '');
});

test('RNAI testConnection 与 analyzeNotes 参数与密钥校验', async () => {
  // 空 Key 时 testConnection 必须优雅返回未授权错误，不抛异常
  const resEmpty = await RNAI.testConnection({ apiKey: '' });
  assert.strictEqual(resEmpty.ok, false);
  assert.match(resEmpty.error, /API Key/);

  // 空 Key 时 analyzeNotes 必须抛出明确提示
  await assert.rejects(
    async () => {
      await RNAI.analyzeNotes({ apiKey: ' ' }, [{ id: '1', title: 'test' }]);
    },
    /未配置 DeepSeek API Key/
  );

  // 空笔记数组时直接返回空对象，不发起网络请求
  const resBlank = await RNAI.analyzeNotes({ apiKey: 'sk-test' }, []);
  assert.deepStrictEqual(resBlank, {});
});

test('旧模型设置自动迁移，旧缓存中的默认兜底标签可重新分析', async (t) => {
  const tag = { category: '其他', decision: '普通浏览', reason: '日常照片' };
  const storage = {
    'rn:ai_config': { model: 'deepseek-reasoner', apiKey: 'sk-test' },
    'rn:ai_tags': {
      fallback: { ...tag, reason: '' },
      oldExpired: { ...tag, decision: '时效过期' },
      oldAd: { ...tag, decision: '营销广告' },
      valid: tag,
    },
  };
  globalThis.chrome = {
    storage: {
      local: {
        get: async keys => Object.fromEntries(keys.map(key => [key, storage[key]])),
        set: async values => Object.assign(storage, values),
      },
    },
  };
  t.after(() => { delete globalThis.chrome; });

  assert.strictEqual((await RNAI.loadConfig()).model, 'deepseek-flash');
  assert.strictEqual(storage['rn:ai_config'].model, 'deepseek-flash');
  assert.strictEqual(storage['rn:ai_config'].apiKey, 'sk-test');
  const { category, ...advice } = tag;
  assert.deepStrictEqual(await RNAI.loadSavedTags(), { valid: advice });
  assert.deepStrictEqual(await RNAI.saveTags({ rejected: { ...tag, decision: '未知' } }), { valid: advice });
});

test('连接测试使用真实分类格式校验 HTTP 200 的响应', async (t) => {
  const responses = ['   ', 'null', JSON.stringify({
    items: { different_id: { label: '家常菜做法', decision: '干货保值', reason: '实用食谱' } },
  }), JSON.stringify({
    items: { 'rn-test-note': { label: '家常菜做法', decision: '干货保值', reason: '实用食谱' } },
  })];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.strictEqual(body.model, 'deepseek-flash');
    assert.deepStrictEqual(body.thinking, { type: 'disabled' });
    assert.deepStrictEqual(body.response_format, { type: 'json_object' });
    assert.match(body.messages[1].content, /rn-test-note/);
    const content = responses.shift();
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  });

  for (let i = 0; i < 3; i++) {
    const result = await RNAI.testConnection({ apiKey: 'sk-test', model: 'deepseek-chat' });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /未返回有效的分类结果/);
  }
  assert.deepStrictEqual(await RNAI.testConnection({ apiKey: 'sk-test' }), { ok: true });
});

test('只接受已有单标签或待分类结果，跳过未请求的 ID 及无效字段', async (t) => {
  const tag = { label: '旅行记录', decision: '普通浏览', reason: '日常照片' };
  const labels = ['旅行记录'];
  const responses = [
    JSON.stringify({ items: {
      valid: { ...tag, reason: '日常照片 /* 随拍 */' },
      badLabel: { ...tag, label: '新的类别' },
      multiple: { ...tag, label: ['旅行记录', '学习资料'] },
      unassigned: { ...tag, label: null },
      badDecision: { ...tag, decision: '营销推广' },
      badReason: { ...tag, reason: false },
      unexpectedId: tag,
    } }),
    '{"items":{"valid":{"label":"旅行记录","decision":"普通浏览","reason":"有"引号"的标题"},' +
      '"missingField":{"label":null,"reason":"实用经验"},' +
      '"truncated":{"label":null,"decision":"普通浏览","reason":"被截断"',
  ];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.strictEqual(body.model, 'deepseek-v4-pro');
    assert.deepStrictEqual(body.thinking, { type: 'disabled' });
    const content = responses.shift();
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  });
  const config = { apiKey: 'sk-test', model: 'deepseek-v4-pro' };

  const first = await RNAI.analyzeNotes(config, [
    'valid', 'badLabel', 'multiple', 'unassigned', 'badDecision', 'badReason', 'missingId',
  ].map(id => ({ id })), null, labels);
  assert.deepStrictEqual(Object.keys(first), ['valid', 'unassigned']);
  assert.equal(first.unassigned.label, null);
  assert.strictEqual(first.valid.reason, '日常照片 /* 随拍 */');

  const partial = await RNAI.analyzeNotes(config, [
    'valid', 'missingField', 'truncated',
  ].map(id => ({ id })), null, labels);
  assert.deepStrictEqual(Object.keys(partial), ['valid']);
  assert.strictEqual(partial.valid.reason, '有"引号"的标题');
});

test('时效和营销标签必须由标题原文支撑', async (t) => {
  const now = new Date(2026, 11, 21, 12);
  t.mock.timers.enable({ apis: ['Date'], now });
  const cases = [
    ['oldGuide', '2023 上海游玩攻略', '时效过期', '2023', '证据不足'],
    ['pastMonth', '门票优惠截至2023年6月', '时效过期', '优惠截至2023年6月', '时效过期'],
    ['pastDate', '门票优惠 2026-12-20 截止', '时效过期', '2026-12-20 截止', '时效过期'],
    ['today', '优惠截止2026年12月21日', '时效过期', '截止2026年12月21日', '证据不足'],
    ['future', '优惠截止2027年1月3日', '时效过期', '截止2027年1月3日', '证据不足'],
    ['invalidDate', '优惠截止2026年2月30日', '时效过期', '截止2026年2月30日', '证据不足'],
    ['ended', '报名已截止，等待录取通知', '时效过期', '报名已截止', '时效过期'],
    ['question', '这个活动已结束了吗？', '时效过期', '活动已结束', '证据不足'],
    ['review', '亲测好物推荐', '营销广告', '好物推荐', '证据不足'],
    ['madeUp', '我的家电测评', '营销广告', '品牌合作', '证据不足'],
    ['ad', '品牌合作｜购物节活动', '营销广告', '品牌合作', '营销广告'],
    ['negatedAd', '本篇非品牌合作，自费测评', '营销广告', '品牌合作', '证据不足'],
    ['unknown', '记录一下', '证据不足', '', '证据不足'],
  ];
  const items = {};
  for (const [id, , decision, evidence] of cases) {
    items[id] = { label: null, decision, evidence, reason: '判断理由' };
  }
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.match(body.messages[1].content, /判定日期（本地）：2026-12-21/);
    assert.match(body.messages[0].content, /证据不足/);
    const content = JSON.stringify({ items });
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  });

  const tags = await RNAI.analyzeNotes({ apiKey: 'sk-test' }, cases.map(([id, title]) => ({ id, title })), null, []);
  for (const [id, , , evidence, expectedDecision] of cases) {
    assert.strictEqual(tags[id].decision, expectedDecision, id);
    assert.strictEqual(tags[id].evidence, expectedDecision === '证据不足' ? undefined : evidence, id);
  }
});

test('首次按收藏生成标签，后续复用标签，并只为成组的待分类笔记补标签', async (t) => {
  const data = {};
  globalThis.chrome = { storage: { local: {
    get: async keys => Object.fromEntries(keys.map(key => [key, structuredClone(data[key])])),
    set: async values => Object.assign(data, structuredClone(values)),
  } } };
  t.after(() => { delete globalThis.chrome; });
  const cfg = { apiKey: 'sk-test', model: 'deepseek-flash' };
  const first = [{ title: '亲子露营路线' }, { title: '带娃逛展场馆预约' }];
  const extra = [{ title: '求职简历体检' }, { title: '面试题复盘' }, { title: '应届面试练习' }];
  const responses = [
    { labels: [{ name: '亲子出游', notes: [0, 1] }, { name: '待分类', notes: [0] }] },
    { labels: [{ name: '面试准备', notes: [0, 1, 2] }, { name: '装修记录', notes: [0, 0, 1] }] },
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const input = JSON.parse(JSON.parse(options.body).messages[1].content);
    assert.deepEqual(input.notes.map(note => note.title), responses.length === 2 ? first.map(n => n.title) : extra.map(n => n.title));
    const content = JSON.stringify(responses.shift());
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  });
  assert.deepEqual(await RNAI.prepareLabels(cfg, first, []), ['亲子出游']);
  assert.deepEqual(await RNAI.prepareLabels(cfg, first, extra.slice(0, 2)), ['亲子出游']);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(await RNAI.prepareLabels(cfg, first, extra), ['亲子出游', '面试准备']);
});

test('手动换标签保留建议，后续 AI 分析保留手动选择', async (t) => {
  const data = {};
  globalThis.chrome = { storage: { local: {
    get: async keys => Object.fromEntries(keys.map(key => [key, structuredClone(data[key])])),
    set: async values => Object.assign(data, structuredClone(values)),
  } } };
  t.after(() => { delete globalThis.chrome; });
  const initial = { label: '亲子出游', decision: '干货保值', reason: '可复用路线' };
  await RNAI.saveTags({ first: initial });
  const edited = await RNAI.saveManualLabel('first', '  周末活动  ');
  assert.equal(edited.first.label, '周末活动');
  assert.equal(edited.first.reason, initial.reason);
  assert.equal(C.matchesAiLabel(edited.first, 'label:周末活动'), true);
  assert.equal(C.matchesAiLabel(edited.first, 'label:干货保值'), false);
  await assert.rejects(RNAI.saveManualLabel('first', '标签一、标签二'), /一个/);
  const saved = await RNAI.saveTags({ first: initial });
  assert.equal(saved.first.label, '周末活动');
  assert.deepEqual(await RNAI.loadLabels(), ['周末活动']);
  const cleared = await RNAI.saveManualLabel('first', '');
  assert.equal(C.matchesAiLabel(cleared.first, 'unlabeled'), true);
});

test('RNAI DECISION_META 包含清理标签和证据不足状态', () => {
  const meta = RNAI.DECISION_META;
  assert.ok(meta['时效过期']);
  assert.ok(meta['营销广告']);
  assert.ok(meta['干货保值']);
  assert.ok(meta['普通浏览']);
  assert.ok(meta['证据不足']);

  assert.strictEqual(meta['时效过期'].type, 'warn');
  assert.strictEqual(meta['干货保值'].type, 'safe');
});

test('AI 标签与关键词联合过滤及筛选命中逻辑', () => {
  const mockCandidates = [
    { id: 'note_1', title: '2023上海迪士尼限时特惠门票抢购攻略', author: '旅游达人' },
    { id: 'note_2', title: 'Python高并发网络编程核心指南精讲', author: '代码极客' },
    { id: 'note_3', title: '好物推荐！这个美白精华亲测绝了赶紧冲', author: '种草小能手' },
    { id: 'note_4', title: '日常日落随拍调色分享', author: '摄影师' },
    { id: 'note_5', title: '2022考研英语真题限时领取已截止', author: '考研学长' },
  ];

  const mockAiTags = {
    note_1: { label: '出游路线', decision: '时效过期' },
    note_2: { label: '学习资料', decision: '干货保值' },
    note_3: { label: '购物参考', decision: '营销广告' },
    note_4: { label: null, decision: '普通浏览' },
    note_5: { label: '学习资料', decision: '时效过期' },
  };

  function filterVisible(candidates, query, tagFilter) {
    let list = (candidates || []).slice();
    if (query) {
      const terms = C.parseKeywords(query);
      list = list.filter((n) => C.matchKeywords(n, terms));
    }
    if (tagFilter && tagFilter !== 'all') {
      list = list.filter(n => C.matchesAiLabel(mockAiTags[n.id], tagFilter));
    }
    return list;
  }

  // 1. 无标签无关键词：返回全部 5 篇
  assert.strictEqual(filterVisible(mockCandidates, '', 'all').length, 5);

  assert.equal(filterVisible(mockCandidates, '', 'label:时效过期').length, 0);
  assert.deepEqual(filterVisible(mockCandidates, '', 'unlabeled').map(n => n.id), ['note_4']);
  assert.deepEqual(filterVisible(mockCandidates, '', 'label:学习资料').map(n => n.id), ['note_2', 'note_5']);
  const combined = filterVisible(mockCandidates, '限时', 'label:学习资料');
  assert.strictEqual(combined.length, 1);
  assert.strictEqual(combined[0].id, 'note_5');
});

test('基于 AI 筛选结果支持一键精准全选与反选 (explicitIds)', () => {
  const selected = new Map();
  const allCandidates = new Map([
    ['id_1', { id: 'id_1', title: '过期笔记1' }],
    ['id_2', { id: 'id_2', title: '优质笔记2' }],
    ['id_3', { id: 'id_3', title: '过期笔记3' }],
  ]);

  function selectAllExplicit(ids) {
    ids.forEach(id => {
      const note = allCandidates.get(id);
      if (note) selected.set(id, note);
    });
  }

  function invertExplicit(ids) {
    ids.forEach(id => {
      if (selected.has(id)) selected.delete(id);
      else {
        const note = allCandidates.get(id);
        if (note) selected.set(id, note);
      }
    });
  }

  // 场景：用户点击「⚠️ 时效过期」胶囊，当前可见为 ['id_1', 'id_3']
  const expiredIds = ['id_1', 'id_3'];

  // 点击全选命中：只全选当前筛选的过期笔记，绝不误选优质笔记 id_2
  selectAllExplicit(expiredIds);
  assert.strictEqual(selected.size, 2);
  assert.strictEqual(selected.has('id_1'), true);
  assert.strictEqual(selected.has('id_2'), false);
  assert.strictEqual(selected.has('id_3'), true);

  // 点击反选：取消已选中的过期笔记，重新反转
  invertExplicit(expiredIds);
  assert.strictEqual(selected.size, 0);
});
