const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const ai = require('../src/ai.js');

function area(data = {}) {
  return {
    data,
    get: async keys => Object.fromEntries([].concat(keys).map(key => [key, data[key]])),
    set: async items => Object.assign(data, structuredClone(items)),
    remove: async key => { delete data[key]; },
  };
}
const success = {ok: true, json: async () => ({choices: [{message: {content: JSON.stringify({
  items: {'rn-test-note': {label: '家常菜做法', decision: '干货保值', reason: '实用食谱'}},
})}}]})};

test('限制 HTTPS 地址，保留代理路径，千问按地域和空间绑定域名', () => {
  const custom = baseUrl => ai.resolveBaseUrl({provider: 'custom', baseUrl});
  for (const url of ['http://example.net', 'https://user:pass@example.net', 'https://example.net/?key=1',
    'https://example.net/#x', 'https://*.example.net', 'https://localhost:8080']) assert.throws(() => custom(url));
  assert.equal(custom('https://example.net/proxy/v1/chat/completions/'), 'https://example.net/proxy/v1');
  assert.throws(() => ai.resolveBaseUrl({provider:'qwen', workspace:'foo.other.net'}));
  assert.equal(ai.resolveBaseUrl({provider:'qwen', workspace:'ws-a', region:'ap-southeast-1'}),
    'https://ws-a.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1');
});

test('各平台只发送专属参数，测试不携带真实笔记或跟随重定向', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => { calls.push({url, options}); return success; });
  for (const provider of Object.keys(ai.PROVIDERS)) {
    const cfg = {provider, workspace:'ws-a', apiKey:'abc', baseUrl:'https://example.net/v1'};
    if (provider === 'custom') cfg.model = 'deepseek-chat';
    assert.deepEqual(await ai.testConnection(cfg), {ok:true});
    const {url, options} = calls.pop();
    const body = JSON.parse(options.body);
    assert.equal(url, ai.resolveBaseUrl(cfg) + '/chat/completions');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.Authorization, 'Bearer abc');
    assert.match(body.messages[1].content, /rn-test-note/);
    assert.equal('thinking' in body, provider === 'deepseek');
    assert.equal('max_completion_tokens' in body, provider === 'openai');
    assert.equal('max_tokens' in body, provider !== 'openai');
    assert.equal('enable_thinking' in body, ['qwen','siliconflow'].includes(provider));
    if (provider === 'custom') assert.equal(body.model, 'deepseek-chat');
  }
});

test('侧边栏拒绝授权、测试失败、切换、清除和会话过期均隔离配置', async t => {
  const read = file => fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
  const {window: w} = new JSDOM(read('sidepanel/sidepanel.html'), {runScripts:'outside-only'});
  t.after(() => w.close());
  const local = area({'rn:ai_config': {apiKey:'legacy',model:'deepseek-chat'}, 'rn:ai_label_pool':['私人标签']});
  const session = area();
  const calls = [], grants = [], alerts = [];
  let grant = false, ok = false;
  w.chrome = {
    storage: {local, session},
    permissions: {request: async spec => { grants.push(spec.origins[0]); return grant; }, contains: async () => false},
    runtime: {onMessage:{addListener(){}}},
    tabs: {query:async () => [], onActivated:{addListener(){}}, onUpdated:{addListener(){}}},
  };
  w.alert = message => alerts.push(message);
  w.fetch = async (url, options) => {
    calls.push({url,options});
    return ok ? success : {ok:false,status:401,text:async () => 'secret-qwen'};
  };
  for (const file of ['core.js','oolo.js','ai.js','sidepanel/sidepanel.js']) w.eval(read(file));
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const get = id => w.document.getElementById(id);
  const click = async id => { get(id).click(); await tick(); };
  const edit = async (id,value) => {
    const el = get(id);
    el.value = value;
    el.dispatchEvent(new w.Event(el.tagName === 'SELECT' ? 'change' : 'input'));
    await tick();
  };
  await tick();
  assert.equal(get('rn-ai-key').value, 'legacy');
  await edit('rn-provider','qwen');
  assert.equal(get('rn-ai-key').value, '');
  await edit('rn-workspace','ws-a');
  await edit('rn-ai-key','secret-qwen');
  await click('rn-ai-test');
  assert.equal(grants[0], 'https://ws-a.cn-beijing.maas.aliyuncs.com/*');
  assert.equal(calls.length, 0);
  grant = true;
  await click('rn-ai-test');
  assert.match(get('rn-test-result').textContent,/401/);
  assert.doesNotMatch(get('rn-test-result').textContent,/secret-qwen/);
  assert.equal((await w.RNAI.loadConfig()).apiKey,'legacy');
  ok = true;
  await click('rn-ai-test');
  assert.equal((await w.RNAI.loadConfig()).apiKey,'secret-qwen');
  assert.doesNotMatch(JSON.stringify(local.data),/secret-qwen/);
  assert.doesNotMatch(calls[1].options.body,/私人标签/);
  await edit('rn-region','ap-southeast-1');
  assert.equal(get('rn-ai-key').value,'');
  await edit('rn-provider','deepseek');
  await click('rn-ai-test');
  assert.equal((await w.RNAI.loadConfig()).apiKey,'legacy');
  await edit('rn-provider','qwen');
  await click('rn-ai-test');
  await click('rn-btn-ai');
  assert.match(alerts.at(-1),/权限/);
  assert.equal(calls.length,2);
  await session.remove('rn:ai_config:qwen');
  assert.equal((await w.RNAI.loadConfig()).provider,'qwen');
  assert.equal((await w.RNAI.loadConfig()).apiKey,'');
  await edit('rn-provider','custom');
  await edit('rn-base-url','https://example.net/v1/chat/completions');
  await edit('rn-model-id','my-model');
  await edit('rn-ai-key','secret-custom');
  await click('rn-ai-test');
  assert.equal(calls.at(-1).url,'https://example.net/v1/chat/completions');
  await edit('rn-base-url','https://other.net');
  assert.equal(get('rn-ai-key').value,'');
  await click('rn-clear-key');
  assert.equal((await w.RNAI.loadConfig()).apiKey,'');
  assert.equal((await w.RNAI.loadConfig('deepseek')).apiKey,'legacy');
  assert.deepEqual(local.data['rn:ai_label_pool'],['私人标签']);
});

test('生成标签和分批分类共享启动配置，中途修改不会转发密钥或笔记', async t => {
  const cfg = {provider:'qwen', workspace:'ws-test', apiKey:'session-key'};
  const notes = Array.from({length:21}, (_, i) => ({id:String(i), title:'家常菜做法'}));
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({url, options});
    const response = requests.length === 1 ? {labels:[{name:'家常菜做法',notes:[0]}]}
      : {items: Object.fromEntries(notes.map(note => [note.id,
        {label:'家常菜做法', decision:'干货保值', reason:'实用食谱'}]))};
    return {ok:true, json:async () => ({choices:[{message:{content:JSON.stringify(response)}}]})};
  });
  const tags = await ai.analyzeNotes(cfg, notes, () => {
    Object.assign(cfg, {provider:'openai',apiKey:'replacement'});
  });
  assert.equal(Object.keys(tags).length,21);
  assert.equal(requests.length,3);
  for (const {url,options} of requests) {
    assert.equal(url,'https://ws-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
    assert.equal(options.headers.Authorization,'Bearer session-key');
    assert.equal(JSON.parse(options.body).model,'qwen3.5-flash');
  }
});
