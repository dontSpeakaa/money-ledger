/*
 * 设置页「选服务商」小窗口里的清单。
 *
 * 每一项都必须是 OpenAI 兼容接口、并且支持 function calling（工具调用）——
 * 不支持工具调用的模型记不了账。免费额度、模型名由服务商随时调整，
 * 改了这里就行，或者让用户在设置页手动改「模型」那一栏。
 */

export const AI_PROVIDERS = {
  free: [
    {
      name: '智谱 GLM-4.7-Flash',
      base_url: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-4.7-flash',
      note: '完全免费，中文最顺手，200K 上下文',
      key_url: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    },
    {
      name: 'Google Gemini 3.8 Flash',
      base_url: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      model: 'gemini-3.8-flash',
      note: '免费额度，聪明，中文也不错',
      key_url: 'https://aistudio.google.com/apikey',
    },
    {
      name: 'Groq（Llama 3.3 70B）',
      base_url: 'https://api.groq.com/openai/v1',
      model: 'llama-3.3-70b-versatile',
      note: '免费额度，出字最快，中文一般',
      key_url: 'https://console.groq.com/keys',
    },
    {
      name: 'OpenRouter 免费模型',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openrouter/free',
      note: '一个 Key 试用多家免费模型',
      key_url: 'https://openrouter.ai/keys',
    },
  ],
  paid: [
    {
      name: 'DeepSeek',
      base_url: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      note: '便宜，中文好，记账够用',
      key_url: 'https://platform.deepseek.com/api_keys',
    },
    {
      name: '通义千问',
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      note: '阿里云，国内直连',
      key_url: 'https://bailian.console.aliyun.com/',
    },
    {
      name: '智谱 GLM-4.7',
      base_url: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-4.7',
      note: '比免费版更聪明',
      key_url: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    },
    {
      name: 'Moonshot',
      base_url: 'https://api.moonshot.cn/v1',
      model: 'moonshot-v1-8k',
      note: '国内直连',
      key_url: 'https://platform.moonshot.cn/console/api-keys',
    },
    {
      name: 'OpenAI',
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      note: '要海外网络和信用卡',
      key_url: 'https://platform.openai.com/api-keys',
    },
  ],
};
