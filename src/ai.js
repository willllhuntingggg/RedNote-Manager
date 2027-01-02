// AI 分类、个人标签和服务商配置
(function () {
  'use strict';

  const C = typeof module !== 'undefined' && module.exports ? require('./core.js') : globalThis.RNCore;
  const DEFAULT_CONFIG = {
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    apiKey: '',
  };

  const STORAGE_KEY_CONFIG = 'rn:ai_config';
  const STORAGE_KEY_TAGS = 'rn:ai_tags';
  const STORAGE_KEY_LABELS = 'rn:ai_label_pool';
  let storageQueue = Promise.resolve();

  const SYSTEM_PROMPT = [
    '你是一个专业的小红书笔记分类与清理决策专家。',
    '用户会提供一组小红书笔记的 ID、标题及博主。请根据笔记信息，输出严格合法的 JSON 对象，不要输出任何非 JSON 字符。',
    '',
    '【分析维度】：',
    '1. label（主标签）：按笔记的主要用途，从用户标签列表中原样选一个。标题太模糊或没有合适的标签时返回 null。禁止新增、拼接多个标签或用清理建议作为标签。',
    '2. decision（辅助清理决策，五选一）：',
    '   - "时效过期"：标题明确说明活动已结束、已失效，或标题写明的截止日期早于判定日期。旧年份、限时字样、未来日期、数据统计日期和攻略版本都不足以证明过期；',
    '   - "营销广告"：标题明确写明商业合作、广告投放、购买链接或购买引导。种草、测评、产品名称、好物推荐或博主名称都不足以证明广告；',
    '   - "干货保值"：教程指南、工具代码、实用食谱、高价值知识等值得长期收藏的内容；',
    '   - "普通浏览"：标题确实体现日常随笔、风景晒图、生活记录等；',
    '   - "证据不足"：标题过短、含糊，或疑似过期、营销但缺少明确证据。',
    '3. reason（简要理由）：12字以内说明原因，不推断标题之外的事实。',
    '4. evidence（标题依据）：时效过期和营销广告必须原样摘录标题中能支持结论的连续文字。截止日期需连同截止用语一起摘录。其他标签填空字符串。',
    '例：「2023上海游玩攻略」的年份只用于识别攻略版本。「门票优惠截至2023年6月」在该月结束后可判为过期。',
    '',
    '【输出 JSON 结构】：',
    '{',
    '  "items": {',
    '    "<note_id>": {',
    '      "label": null,',
    '      "decision": "干货保值",',
    '      "reason": "系统化实用教程",',
    '      "evidence": ""',
    '    }',
    '  }',
    '}',
    '',
    '【格式严苛规范】：',
    '1. 必须输出严格符合标准 JSON 格式的对象，严禁在最后一个属性或最后一个对象后留有末尾逗号 (trailing comma)。',
    '2. 严禁在 reason 内容中使用半角双引号，如有引用请用中文引号「」或书名号《》代替。',
    '3. 只返回纯 JSON，不附带任何前缀或后缀说明。',
  ].join('\n');

  /**
   * 清洗用户输入的 API Key
   * 自动去除引号、Bearer 前缀、键名前缀、全角字符以及不可见的零宽字符/BOM
   */
  function cleanApiKey(raw) {
    if (!raw) return '';
    let k = String(raw).trim();
    // 移除全角空格、不可见零宽字符、BOM与制表符/换行符
    k = k.replace(/[\u200B-\u200D\uFEFF\u00A0\u3000\r\n\t]/g, '').trim();
    // 移除可能存在的引号包裹: "sk-..." 或 'sk-...'
    k = k.replace(/^["'`]|["'`]$/g, '').trim();
    // 移除用户误粘贴的 Bearer 前缀: Bearer sk-...
    k = k.replace(/^Bearer\s+/i, '').trim();
    // 移除键名前缀: api_key: sk-... 或 API_KEY=sk-...
    k = k.replace(/^(?:api[-_]?key|key|token)\s*[:=]\s*/i, '').trim();
    return k.trim();
  }

  /**
   * 清洗 LLM 输出的文本为合法 JSON
   * 自动剥离 Markdown 围栏、注释、以及尾随逗号 (trailing commas)
   */
  function cleanJsonText(raw) {
    if (!raw) return '{}';
    let s = String(raw).trim();

    // 剔除所有 markdown 代码块标记 (如 ```json 或 ```)
    s = s.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();

    // 提取首个 { 到最后一个 }，或首个 [ 到最后一个 ]
    const firstBrace = s.indexOf('{');
    const lastBrace = s.lastIndexOf('}');
    const firstBracket = s.indexOf('[');
    const lastBracket = s.lastIndexOf(']');

    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace >= firstBrace) {
      if (firstBracket === -1 || firstBrace < firstBracket) {
        s = s.slice(firstBrace, lastBrace + 1);
      } else if (lastBracket > firstBracket) {
        s = s.slice(firstBracket, lastBracket + 1);
      }
    } else if (firstBracket !== -1 && lastBracket !== -1 && lastBracket >= firstBracket) {
      s = s.slice(firstBracket, lastBracket + 1);
    }

    // 移除多行与单行注释
    s = s.replace(/\/\*[\s\S]*?\*\//g, '');
    s = s.replace(/^\s*\/\/.*$/gm, '');

    // 循环剔除尾随逗号 (trailing commas: ,} 或 ,])
    let prev;
    do {
      prev = s;
      s = s.replace(/,\s*([}\]])/g, '$1');
    } while (s !== prev);

    return s;
  }

  /**
   * 鲁棒解析 LLM 返回的 JSON 内容
   * 多重降级防护体系：
   * 1. 尝试清洗后的标准 JSON.parse
   * 2. 尝试清洗控制字符与非法换行后的 JSON.parse
   * 3. 若仍解析失败，启动正则逐条提取引擎 (逐项提取 id -> category, decision, reason)，
   *    确保即使个别记录含有未转义半角引号等语法残损，其余有效笔记全部正常完成打标，绝不抛出语法崩溃中断
   */
  function parseAiJsonSafely(raw, batchIds) {
    try {
      return JSON.parse(raw);
    } catch (e) {}

    const cleaned = cleanJsonText(raw);

    // 第 1 级尝试：标准清洗解析
    try {
      return JSON.parse(cleaned);
    } catch (e1) {
      // 降级尝试
    }

    // 第 2 级尝试：清理字符串内部未转义的控制字符 (0x00 - 0x1F)
    try {
      const sanitized = cleaned.replace(/[\u0000-\u0009\u000B-\u001F]+/g, ' ');
      return JSON.parse(sanitized);
    } catch (e2) {
      // 降级尝试
    }

    // 第 3 级尝试：正则语义逐条提取兜底引擎
    const items = Object.create(null);
    const ids = Array.isArray(batchIds) && batchIds.length > 0 ? batchIds : [];

    for (let k = 0; k < ids.length; k++) {
      const id = String(ids[k]);
      const escapedId = id.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const blockRegex = new RegExp('(?:^|[,{])\\s*["\']?' + escapedId + '["\']?\\s*:\\s*\\{([^{}]*)\\}');
      const blockMatch = cleaned.match(blockRegex);
      if (blockMatch) {
        const body = blockMatch[1];
        const catM = body.match(/["']category["']\s*:\s*["']([^"']+)["']/i);
        const labelM = body.match(/["']label["']\s*:\s*(?:"([^"]+)"|'([^']+)'|(null)(?=\s*[,}]|\s*$))/);
        const decM = body.match(/["']decision["']\s*:\s*["']([^"']+)["']/i);
        const evidenceM = body.match(/["']evidence["']\s*:\s*["']([^"']*)["']/i);
        const reaM = body.match(/["']reason["']\s*:\s*["']([\s\S]*?)["'](?=\s*[,}\n]|$)/i)
          || body.match(/["']reason["']\s*:\s*["']([^"'\r\n]+)/i);
        items[id] = {
          category: catM ? catM[1].trim() : '',
          ...(labelM ? { label: labelM[3] ? null : (labelM[1] || labelM[2]).trim() } : {}),
          decision: decM ? decM[1].trim() : '',
          reason: reaM ? reaM[1].trim() : '',
          evidence: evidenceM ? evidenceM[1].trim() : '',
        };
      }
    }

    if (ids.length > 0) {
      return { items: items };
    }

    // 通用提取：扫描所有 ID 格式
    const genericRegex = /["']([a-zA-Z0-9_-]{8,36})["']\s*:\s*\{([^{}]+)\}/g;
    let m;
    while ((m = genericRegex.exec(cleaned)) !== null) {
      const gId = m[1];
      const gBody = m[2];
      const catM = gBody.match(/["']category["']\s*:\s*["']([^"']+)["']/i);
      const decM = gBody.match(/["']decision["']\s*:\s*["']([^"']+)["']/i);
      const reaM = gBody.match(/["']reason["']\s*:\s*["']([^"']+)["']/i);
      items[gId] = {
        category: catM ? catM[1].trim() : '',
        decision: decM ? decM[1].trim() : '',
        reason: reaM ? reaM[1].trim() : '',
      };
    }

    return { items: items };
  }

  function resolveModel(model) {
    if (!model || model === 'deepseek-chat' || model === 'deepseek-reasoner') {
      return DEFAULT_CONFIG.model;
    }
    return model;
  }

  const PROVIDERS = {
    deepseek: { name: 'DeepSeek', baseUrl: DEFAULT_CONFIG.baseUrl, models: ['deepseek-flash', 'deepseek-v4-pro'], link: 'https://platform.deepseek.com/api_keys' },
    qwen: { name: '通义千问 · 阿里云百炼', models: ['qwen3.5-flash', 'qwen-plus'], link: 'https://help.aliyun.com/zh/model-studio/get-api-key' },
    siliconflow: { name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V4-Flash'], link: 'https://cloud.siliconflow.cn/account/ak' },
    openai: { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-5.4-mini'], link: 'https://platform.openai.com/api-keys' },
    custom: { name: '自定义（OpenAI 兼容）', models: [] },
  };

  function resolveBaseUrl({provider = 'deepseek', region = 'cn-beijing', workspace = '', baseUrl = ''}) {
    if (!Object.hasOwn(PROVIDERS, provider)) throw new Error('请选择 AI 服务商');
    if (provider === 'qwen') {
      if (!['cn-beijing', 'ap-southeast-1'].includes(region) ||
          !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(workspace.trim())) {
        throw new Error('请填写有效的百炼业务空间 ID');
      }
      return 'https://' + workspace.trim().toLowerCase() + '.' + region + '.maas.aliyuncs.com/compatible-mode/v1';
    }
    if (provider !== 'custom') return PROVIDERS[provider].baseUrl;
    let url;
    try { url = new URL(baseUrl.trim()); } catch {}
    if (!url || url.protocol !== 'https:' || url.username || url.password ||
        /[?#\\*\s]/.test(baseUrl.trim()) || /^(localhost\.?|0\.0\.0\.0|\[::1\])$/i.test(url.hostname) ||
        url.hostname.startsWith('127.')) {
      throw new Error('请填写 HTTPS 接口地址，不含账号、查询参数或锚点');
    }
    return url.href.replace(/\/+$/, '').replace(/\/chat\/completions$/, '').replace(/\/+$/, '');
  }

  function normalizeConfig(cfg = {}) {
    const provider = cfg.provider ?? 'deepseek';
    const baseUrl = resolveBaseUrl(cfg);
    const model = (cfg.model ?? PROVIDERS[provider].models[0] ?? '').trim();
    if (!model || /\s/.test(model)) throw new Error('请填写有效的模型 ID');
    const result = { provider, baseUrl, model: provider === 'deepseek' ? resolveModel(model) : model, apiKey: cleanApiKey(cfg.apiKey || '') };
    if (provider === 'qwen') Object.assign(result, { region: cfg.region || 'cn-beijing', workspace: cfg.workspace.trim() });
    return result;
  }

  function hostPermission(cfg) {
    return { origins: ['https://' + new URL(resolveBaseUrl(cfg)).hostname + '/*'] };
  }

  function buildJsonRequest({provider, model}, messages, maxTokens) {
    const body = { model, messages };
    if (provider === 'openai') {
      body.max_completion_tokens = maxTokens;
      if (/^gpt-5\.[24]/.test(model)) body.reasoning_effort = 'none';
    } else {
      body.max_tokens = maxTokens;
    }
    if (provider !== 'custom') body.response_format = { type: 'json_object' };
    if (provider === 'deepseek' && PROVIDERS.deepseek.models.includes(model)) {
      body.thinking = { type: 'disabled' };
    } else if (['qwen', 'siliconflow'].includes(provider) && PROVIDERS[provider].models.includes(model)) {
      body.enable_thinking = false;
    }
    return body;
  }

  async function requestJson(cfg, body) {
    if (!cfg.apiKey) throw new Error('未配置 ' + PROVIDERS[cfg.provider].name + ' API Key，请先在设置中填写');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35000);
    try {
      const res = await fetch(cfg.baseUrl + '/chat/completions', {
        method: 'POST', redirect: 'error', credentials: 'omit',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
        body: JSON.stringify(body), signal: controller.signal,
      });
      if (!res.ok) {
        // 服务端错误可能包含密钥或笔记原文，不直接展示。
        const hints = {
          400: '请检查模型 ID 和接口参数', 401: '请检查 API Key 和服务地域',
          402: '账户余额不足', 403: '请检查密钥权限和模型访问权限',
          404: '找不到接口或模型，请检查地址和模型 ID', 429: '请求受限，请检查额度或稍后再试',
        };
        const error = new Error((hints[res.status] || 'AI 服务请求失败') + ' (HTTP ' + res.status + ')');
        error.retryable = res.status >= 500 || res.status === 429;
        throw error;
      }
      return await res.json();
    } catch (error) {
      if (error?.retryable !== undefined) throw error;
      if (error?.name === 'SyntaxError') throw new Error('响应不是有效的 JSON，请检查接口地址');
      const failure = new Error(controller.signal.aborted ? 'AI 请求超时，请稍后再试' : '连接失败，请检查网络和接口地址');
      failure.retryable = true;
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }

  function buildClassificationRequest(config, batch, maxTokens, today, labels) {
    return buildJsonRequest(config, [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: '判定日期（本地）：' + today + '。用户标签：' + JSON.stringify(labels) +
        '。请分析以下 ' + batch.length + ' 篇小红书笔记：\n' + JSON.stringify(batch) },
    ], maxTokens);
  }

  function findLabel(labels, value) {
    const name = C.normalizeAiLabel(value).toLowerCase();
    if (name) return labels.find(label => label.toLowerCase() === name);
  }

  function mergeLabels(labels, additions) {
    const merged = [...labels];
    for (const value of additions) {
      const label = C.normalizeAiLabel(value);
      if (label && !findLabel(merged, label)) merged.push(label);
    }
    return merged;
  }

  function withTagLock(task) {
    if (globalThis.navigator?.locks) return navigator.locks.request(STORAGE_KEY_TAGS, task);
    const next = storageQueue.then(task);
    storageQueue = next.catch(() => {});
    return next;
  }

  async function loadLabels() {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) return [];
    const stored = await chrome.storage.local.get([STORAGE_KEY_LABELS]);
    const labels = stored[STORAGE_KEY_LABELS];
    return Array.isArray(labels) ? mergeLabels([], labels) : [];
  }

  async function prepareLabels(cfg, notes, uncategorized) {
    const existing = await loadLabels();
    const candidates = (existing.length ? uncategorized : notes).filter(note => note.title?.trim());
    const minSupport = existing.length ? 3 : 1;
    if (candidates.length < minSupport) return existing;

    // 均匀采样，避免标签只涵盖列表开头的收藏。
    const count = Math.min(120, candidates.length);
    const sample = Array.from({ length: count }, (_, index) => ({
      index,
      title: candidates[Math.floor(index * candidates.length / count)].title.slice(0, 60),
    }));
    const prompt = [
      '根据收藏笔记标题归纳主要用途标签，标签要便于用户以后重新找到同一类笔记。',
      '使用简短、具体的名称，例如「周末出游」或「面试准备」。这些仅为示例。合并近义用途，每篇只为一个标签提供依据。',
      '复用已有标签，只提出已有标签无法覆盖的新用途。跳过模糊标题。禁止使用过期、广告、干货保值等清理决策作为标签。',
      '输出 JSON {"labels":[{"name":"用途名","notes":[0,1]}]}。notes 是支持该标签的样本 index，每个标签至少需要指定数量的不同样本。没有建议时返回空数组。',
    ].join('\n');
    const config = normalizeConfig(cfg);
    const body = buildJsonRequest(config, [
      { role: 'system', content: prompt },
      { role: 'user', content: JSON.stringify({ existing, minSupport, notes: sample }) },
    ], 2048);
    const data = await requestJson(config, body);
    const parsed = parseAiJsonSafely(data?.choices?.[0]?.message?.content);
    if (!Array.isArray(parsed?.labels)) throw new Error('未收到有效的主标签列表，请重试');
    const proposed = parsed.labels.filter(item => {
      const refs = Array.isArray(item?.notes) ? item.notes : [];
      return new Set(refs.filter(index => Number.isInteger(index) && index >= 0 && index < count)).size >= minSupport;
    }).map(item => item.name);
    const additions = mergeLabels(existing, proposed).slice(existing.length, existing.length + (existing.length ? 4 : 12));
    if (!additions.length) return existing;
    if (typeof chrome === 'undefined' || !chrome.storage?.local) return mergeLabels(existing, additions);
    return withTagLock(async () => {
      const labels = mergeLabels(await loadLabels(), additions);
      await chrome.storage.local.set({ [STORAGE_KEY_LABELS]: labels });
      return labels;
    });
  }

  function localDateText(date) {
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
      .map(part => String(part).padStart(2, '0')).join('-');
  }

  function hasExpiredTitleEvidence(evidence, today) {
    if (/(?:已过期|已失效|已截止|已结束)/.test(evidence)) return true;

    const beforeDate = /(?:截止(?:日期|时间)?(?:到|至|为)?|有效期?至|(?:优惠券?|活动|报名|领取|兑换)截至)\s*[:：]?\s*$/;
    const afterDate = /^\s*(?:截止|到期|失效|结束)/;
    const dates = /(\d{4})(?:年\s*(\d{1,2})月(?:\s*(\d{1,2})[日号])?|[-/](\d{1,2})[-/](\d{1,2}))(?!\d)/g;
    for (const match of evidence.matchAll(dates)) {
      const before = evidence.slice(0, match.index);
      const after = evidence.slice(match.index + match[0].length);
      if (!beforeDate.test(before) && !afterDate.test(after)) continue;

      const year = Number(match[1]);
      const month = Number(match[2] || match[4]);
      const monthEnd = new Date(year, month, 0).getDate();
      const day = Number(match[3] || match[5] || monthEnd);
      if (year < 1000 || month < 1 || month > 12 || day < 1 || day > monthEnd) continue;
      if (localDateText(new Date(year, month - 1, day)) < today) return true;
    }
    return false;
  }

  function verifyTitleEvidence(tag, item, title, today) {
    const expired = tag.decision === '时效过期';
    if (!expired && tag.decision !== '营销广告') return;

    const evidence = typeof item?.evidence === 'string' ? item.evidence.trim() : '';
    const explicit = expired
      ? !/(?:是否|会不会|如果|假如|并非|[吗嘛]$|[?？])/.test(title) && hasExpiredTitleEvidence(evidence, today)
      : !/(?:不是|并非|非|无)(?:广告|商业合作|品牌合作|赞助)/.test(title)
        && /(?:商业合作|品牌合作|品牌赞助|赞助内容|付费推广|广告合作|广告投放|购买链接|点击.{0,6}(?:购买|下单)|私信.{0,6}(?:购买|下单)|下单(?:链接|返现)|推广佣金)/.test(evidence);
    if (explicit && title.includes(evidence)) {
      tag.evidence = evidence;
    } else {
      tag.decision = '证据不足';
      tag.reason = expired ? '标题缺少明确过期依据' : '标题缺少明确营销依据';
    }
  }

  function readClassificationResults(data, batch, today, labels) {
    const parsed = parseAiJsonSafely(data?.choices?.[0]?.message?.content, batch.map(note => note.id));
    const items = parsed?.items ?? parsed;
    const byId = Array.isArray(items)
      ? Object.fromEntries(items.filter(item => typeof item?.id === 'string' || typeof item?.id === 'number')
        .map(item => [String(item.id), item]))
      : items;
    const results = new Map();
    for (const { id, title } of batch) {
      if (!byId || !Object.hasOwn(byId, id)) continue;
      const item = byId[id];
      const label = item?.label === null ? null : findLabel(labels, item?.label);
      if (label === undefined) continue;
      const tag = {
        label,
        decision: typeof item?.decision === 'string' ? item.decision.trim() : '',
        reason: typeof item?.reason === 'string' ? item.reason.trim() : '',
      };
      if (tag.reason) verifyTitleEvidence(tag, item, title, today);
      if (C.isValidAiTag(tag)) results.set(id, tag);
    }
    return Object.fromEntries(results);
  }

  async function testConnection(cfg) {
    try {
      const config = normalizeConfig(cfg);
      const probe = { id: 'rn-test-note', title: '番茄炒蛋做法', author: '示例博主' };
      const labels = ['家常菜做法'];
      const today = localDateText(new Date());
      const body = buildClassificationRequest(config, [probe], 512, today, labels);
      const tags = readClassificationResults(await requestJson(config, body), [probe], today, labels);
      if (!Object.hasOwn(tags, probe.id)) {
        return { ok: false, error: '未返回有效的分类结果，请检查模型设置' };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  async function analyzeNotes(cfg, notes, onProgress, labels) {
    const config = normalizeConfig(cfg);
    if (!config.apiKey) throw new Error('未配置 ' + PROVIDERS[config.provider].name + ' API Key，请先在设置中填写');
    if (!Array.isArray(notes) || notes.length === 0) {
      return {};
    }

    const BATCH_SIZE = 20;
    const allResults = new Map();
    const total = notes.length;
    let completed = 0;

    const today = localDateText(new Date());
    const allowedLabels = labels ?? await prepareLabels(config, notes, []);

    for (let i = 0; i < notes.length; i += BATCH_SIZE) {
      const batch = notes.slice(i, i + BATCH_SIZE).map(n => ({
        id: String(n.id),
        title: (n.title || '').slice(0, 60),
        author: (n.author || '').slice(0, 30),
      }));

      const reqBody = buildClassificationRequest(config, batch, 2048, today, allowedLabels);

      let lastErr = null;
      let batchSuccess = false;

      // 单次批次允许 1 次瞬态网络重试，增强抗波动韧性
      for (let attempt = 0; attempt < 2 && !batchSuccess; attempt++) {
        try {
          const data = await requestJson(config, reqBody);
          const tags = readClassificationResults(data, batch, today, allowedLabels);
          const updatedAt = Date.now();
          for (const [id, tag] of Object.entries(tags)) {
            allResults.set(id, { ...tag, updatedAt });
          }

          batchSuccess = true;
        } catch (err) {
          lastErr = err;
          if (!err.retryable) throw err;
          if (attempt === 0) {
            await new Promise(r => setTimeout(r, 1200));
          }
        }
      }

      if (!batchSuccess) {
        throw (lastErr || new Error('AI 分析批次失败'));
      }

      completed += batch.length;
      if (typeof onProgress === 'function') {
        onProgress(Math.min(completed, total), total);
      }
    }

    return Object.fromEntries(allResults);
  }

  const ACTIVE_PROVIDER = 'rn:ai_provider';
  const profileKey = provider => provider === 'deepseek' ? STORAGE_KEY_CONFIG : 'rn:ai_config:' + provider;

  async function loadConfig(provider) {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) return normalizeConfig();
    const {local, session} = chrome.storage;
    provider ??= (await local.get([ACTIVE_PROVIDER]))[ACTIVE_PROVIDER] || 'deepseek';
    const key = profileKey(provider);
    const saved = (await local.get([key]))[key];
    if (!saved && provider !== 'deepseek') {
      return {provider, model: PROVIDERS[provider].models[0] || '', apiKey: '', baseUrl: PROVIDERS[provider].baseUrl || ''};
    }
    const config = normalizeConfig({...saved, provider});
    if (provider === 'deepseek') {
      if (saved?.model && saved.model !== config.model) {
        await local.set({[key]: config}).catch(() => {});
      }
    } else {
      const secret = (await session.get([key]))[key];
      config.apiKey = secret?.baseUrl === config.baseUrl && secret.model === config.model ? secret.apiKey : '';
    }
    return config;
  }

  async function saveConfig(cfg) {
    const config = normalizeConfig(cfg);
    const {provider, apiKey, baseUrl, model} = config;
    const key = profileKey(provider);
    const {local, session} = chrome.storage;
    if (provider === 'deepseek') {
      await local.set({[key]: config, [ACTIVE_PROVIDER]: provider});
    } else {
      delete config.apiKey;
      const previous = (await session.get([key]))[key];
      await session.set({[key]: {apiKey, baseUrl, model}});
      try {
        await local.set({[key]: config, [ACTIVE_PROVIDER]: provider});
      } catch (error) {
        if (previous) await session.set({[key]: previous});
        else await session.remove(key);
        throw error;
      }
    }
    return true;
  }

  async function clearKey(provider) {
    if (provider === 'deepseek') {
      const config = await loadConfig(provider);
      await chrome.storage.local.set({[STORAGE_KEY_CONFIG]: {...config, apiKey: ''}});
    } else {
      await chrome.storage.session.remove(profileKey(provider));
    }
  }

  /**
   * 从 chrome.storage.local 读取已缓存的 AI 标签
   */
  async function loadSavedTags() {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        const res = await chrome.storage.local.get([STORAGE_KEY_TAGS]);
        return validTags(res[STORAGE_KEY_TAGS]);
      }
    } catch (e) {}
    return {};
  }

  function validTags(tags) {
    return Object.fromEntries(Object.entries(tags || {}).filter(([, tag]) => C.isValidAiTag(tag))
      .map(([id, { category, ...tag }]) => [id, tag]));
  }

  /**
   * 增量合并保存笔记的 AI 标签
   */
  async function saveTags(newTags) {
    const validated = validTags(newTags);
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return validated;

    return withTagLock(async () => {
      const res = await chrome.storage.local.get([STORAGE_KEY_TAGS]);
      const previous = validTags(res[STORAGE_KEY_TAGS]);
      const merged = { ...previous, ...validated };
      for (const id of Object.keys(validated)) {
        if (previous[id]?.manual) {
          merged[id].label = previous[id].label;
          merged[id].manual = true;
        }
      }
      // 自动结果保留最近 1500 条，手动标签单独保留。
      const autoIds = Object.keys(merged).filter(id => !merged[id].manual);
      if (autoIds.length > 1500) {
        autoIds.sort((a, b) => (merged[a].updatedAt || 0) - (merged[b].updatedAt || 0));
        for (const id of autoIds.slice(0, autoIds.length - 1500)) delete merged[id];
      }
      await chrome.storage.local.set({ [STORAGE_KEY_TAGS]: merged });
      return merged;
    });
  }

  async function saveManualLabel(id, input) {
    const name = C.normalizeAiLabel(input);
    if (input.trim() && !name) throw new Error('请输入一个 24 字以内的用途标签。');
    return withTagLock(async () => {
      const res = await chrome.storage.local.get([STORAGE_KEY_TAGS]);
      const tags = validTags(res[STORAGE_KEY_TAGS]);
      const labels = await loadLabels();
      const label = findLabel(labels, name) || name || null;
      const updated = { ...tags, [id]: { ...tags[id], label, manual: true, updatedAt: Date.now() } };
      await chrome.storage.local.set({
        [STORAGE_KEY_TAGS]: updated,
        [STORAGE_KEY_LABELS]: mergeLabels(labels, [label]),
      });
      return updated;
    });
  }

  /**
   * 清空本地存储的 AI 标签
   */
  async function clearTags() {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        await withTagLock(() => chrome.storage.local.remove([STORAGE_KEY_TAGS, STORAGE_KEY_LABELS]));
        return true;
      }
    } catch (e) {}
    return false;
  }

  const RNAI = {
    PROVIDERS, normalizeConfig, resolveBaseUrl, hostPermission, clearKey,
    DEFAULT_CONFIG: DEFAULT_CONFIG,
    DECISION_META: C.AI_DECISION_META,
    cleanApiKey: cleanApiKey,
    cleanJsonText: cleanJsonText,
    parseAiJsonSafely: parseAiJsonSafely,
    testConnection: testConnection,
    analyzeNotes: analyzeNotes,
    prepareLabels: prepareLabels,
    loadLabels: loadLabels,
    saveManualLabel: saveManualLabel,
    loadConfig: loadConfig,
    saveConfig: saveConfig,
    loadSavedTags: loadSavedTags,
    saveTags: saveTags,
    clearTags: clearTags,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = RNAI;
  }
  globalThis.RNAI = RNAI;
})();
