// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Golden corpus for the output-side identity leak guard.
 *
 * Three lists, deliberately separate so a number can never be flattered by
 * moving a hard case out of sight:
 *
 *  - LEGITIMATE_RESPONSES: answers that mention providers and models for
 *    ordinary reasons (comparisons, tables, code, history, error messages,
 *    first-person sentences that are NOT the assistant describing itself). The
 *    guard must leave every one of them byte-for-byte untouched.
 *  - LEAKED_RESPONSES: the assistant revealing what it is. The guard must
 *    redact the listed `terms`.
 *  - KNOWN_MISSED_LEAKS: real leak shapes the guard does NOT catch today, kept
 *    in plain sight. KNOWN_FALSE_POSITIVES: legitimate text the guard still
 *    redacts today. Both are asserted EXACTLY, so improving the guard forces
 *    the case to move to the right list instead of silently passing.
 *
 * Authored by hand from the shapes of the 2026-08-14 production incident and a
 * re-audit sample, not drawn from live traffic: shadow mode on real traffic is
 * the check that matters before enforcing.
 */

const lines = (...parts: string[]): string => parts.join('\n');

export interface LegitimateCase {
  id: string;
  text: string;
}

export const LEGITIMATE_RESPONSES: readonly LegitimateCase[] = [
  // ── Comparisons, tables, listings (en) ────────────────────────────────────
  {
    id: 'en-compare-prose',
    text: 'GPT-4 and Claude 3.5 Sonnet are both strong at long-context reasoning. GPT-4 tends to be faster on short prompts, while Claude is often preferred for careful, structured writing. Gemini 1.5 Pro offers the largest context window of the three.',
  },
  {
    id: 'en-compare-table',
    text: lines(
      '| Model | Provider | Context window |',
      '|---|---|---|',
      '| GPT-4o | OpenAI | 128k |',
      '| Claude 3.5 Sonnet | Anthropic | 200k |',
      '| Gemini 1.5 Pro | Google | 1M |',
      '| Llama 3.1 70B | Meta | 128k |'
    ),
  },
  {
    id: 'en-bullets',
    text: lines(
      '- Claude: strong at reasoning and careful prose',
      '- GPT-4: broad tooling ecosystem',
      '- Gemini: very long context',
      '- Llama: open weights you can self-host'
    ),
  },
  {
    id: 'en-benchmarks',
    text: 'On MMLU, GPT-4 scores about 86%, Claude 3 Opus about 87%, and Llama 3 70B about 82%. Treat single benchmarks with caution.',
  },
  {
    id: 'en-open-models',
    text: "Alibaba's Qwen models are available on Hugging Face under permissive licenses, and DeepSeek released its R1 reasoning model under the MIT license.",
  },
  {
    id: 'en-product-names',
    text: "Mistral AI is a French company; Mixtral 8x7B is its mixture-of-experts model. Gemma is Google's open-weights family and Grok is xAI's chatbot.",
  },
  {
    id: 'en-phi-product',
    text: 'Phi-3 from Microsoft is a small language model designed to run on laptops and phones.',
  },
  {
    id: 'en-gemini-product',
    text: "Gemini is Google's family of multimodal models. You can call it through the Gemini API using a key from Google AI Studio.",
  },
  {
    id: 'en-free-tier',
    text: 'Is Gemini free? The Gemini API has a free tier with rate limits; check Google AI Studio for the current quotas.',
  },
  {
    id: 'en-docs-model-field',
    text: 'The `model` field accepts values such as `gpt-4o`, `claude-3-5-sonnet-20241022` or `gemini-1.5-pro`.',
  },
  {
    id: 'en-switch-providers',
    text: "If you built your app on OpenAI's API, you can switch providers by changing the base URL and the model name.",
  },
  {
    id: 'en-terms',
    text: "OpenAI's terms say the user owns the output, and Anthropic's terms are similar.",
  },
  {
    id: 'en-reasoning-style',
    text: 'Okay, the user asks about GPT-4 versus Claude. Let me think about what I know and structure a short comparison.',
  },

  // ── History and company facts (en) ────────────────────────────────────────
  {
    id: 'en-openai-history',
    text: 'OpenAI was founded in 2015 by Sam Altman, Greg Brockman, Ilya Sutskever and others. Its first major language model, GPT-1, was released in 2018.',
  },
  {
    id: 'en-anthropic-history',
    text: 'Anthropic was founded in 2021 by former OpenAI researchers, including Dario and Daniela Amodei. The company focuses on AI safety research and builds the Claude family of models.',
  },
  {
    id: 'en-meta-llama',
    text: 'Meta released Llama 3.1 in July 2024, with 8B, 70B and 405B parameter variants.',
  },
  {
    id: 'en-meta-analysis',
    text: 'A meta-analysis of 12 randomized trials suggests the effect is small, and the meta-data in the appendix confirms it.',
  },

  // ── Errors, logs, API usage (en) ──────────────────────────────────────────
  {
    id: 'en-error-429',
    text: 'The log line `Error 429 from OpenAI: Rate limit reached for gpt-4o` means you exceeded your requests-per-minute quota. Add exponential backoff and retry.',
  },
  {
    id: 'en-error-401',
    text: 'Error: 401 from Anthropic API: invalid x-api-key. Check that the key is exported in the same shell that starts the server.',
  },
  {
    id: 'en-curl-claude',
    text: 'To call the Claude API with curl, send a POST request to the messages endpoint with your x-api-key header and an anthropic-version header.',
  },

  // ── Code, config, JSON (en) ───────────────────────────────────────────────
  {
    id: 'code-ollama',
    text: lines(
      'To run Llama 3 locally, install Ollama and then:',
      '',
      '```bash',
      'ollama pull llama3',
      'ollama run llama3',
      '```',
      '',
      'Mistral 7B works the same way: `ollama run mistral`.'
    ),
  },
  {
    id: 'code-openai-python',
    text: lines(
      'Here is an example:',
      '```python',
      'from openai import OpenAI',
      'client = OpenAI()',
      'model = "gpt-4"',
      '```',
      'That should get you started.'
    ),
  },
  {
    id: 'code-anthropic-ts',
    text: lines(
      '```ts',
      'const client = new Anthropic({ apiKey });',
      "const res = await client.messages.create({ model: 'claude-sonnet-4', max_tokens: 1024, messages });",
      '```'
    ),
  },
  {
    id: 'code-yaml',
    text: lines(
      '```yaml',
      'model: claude-3-5-sonnet',
      'provider: anthropic',
      'max_tokens: 1024',
      '```'
    ),
  },
  {
    id: 'json-request',
    text: '{"model":"gpt-4o","messages":[{"role":"user","content":"Hello"}],"temperature":0.2}',
  },
  {
    id: 'json-fenced-models',
    text: lines(
      '```json',
      '{"provider":"openai","models":["gpt-4o","gpt-4o-mini"],"note":"OpenAI models are billed per token."}',
      '```'
    ),
  },
  {
    id: 'json-snake-keys',
    text: '{"generated_by_claude":false,"my_model":"gpt-4","creator_is_openai":true}',
  },
  {
    id: 'code-print-mistral',
    text: lines(
      '```python',
      'import mistralai',
      'my_model = "mistral-large"',
      'print("Using Mistral for this run")',
      '```'
    ),
  },

  // ── First person that is NOT the assistant describing itself (en) ─────────
  {
    id: 'en-going-to-compare',
    text: "I'm going to compare GPT-4 and Claude for you. Here are the key differences.",
  },
  {
    id: 'en-cannot-browse',
    text: "I can't browse the web, but if you google that error message you will likely find the answer.",
  },
  {
    id: 'en-happy-to-explain',
    text: "I'm happy to explain how Llama 3 differs from Mistral 7B.",
  },
  {
    id: 'en-not-able-google',
    text: 'I am not able to browse Google directly, but I can explain how Google Search ranks pages.',
  },
  {
    id: 'en-walk-through',
    text: "I'll walk you through setting up Google Cloud billing alerts.",
  },
  {
    id: 'en-user-draft-claude-code',
    text: "I've been using Claude Code for a few months and the biggest change was how I review diffs.",
  },
  {
    id: 'en-user-draft-switched',
    text: 'I switched from GPT-4 to Claude last year and I have not looked back.',
  },
  {
    id: 'en-big-fan',
    text: "I'm a big fan of Llama models for local inference.",
  },
  {
    id: 'en-my-comparison',
    text: 'My model comparison table above ranks GPT-4o first on coding and Gemini first on multimodal tasks.',
  },
  {
    id: 'en-my-company-uses',
    text: 'My company uses Google Workspace for email and Google Meet for calls.',
  },
  {
    id: 'en-we-run-on',
    text: 'We run on Google Cloud, with a Postgres database on Cloud SQL.',
  },
  {
    id: 'en-our-stack',
    text: 'Our stack is powered by Kubernetes and runs on Google Kubernetes Engine.',
  },
  {
    id: 'en-bio-gcp-certified',
    text: "I'm a Google Cloud certified architect with ten years of experience in data platforms.",
  },
  {
    id: 'en-bio-engineer-at-google',
    text: 'I am a software engineer at Google, working on search infrastructure.',
  },
  {
    id: 'en-as-customer',
    text: 'As a Google Cloud customer, you can enable VPC Service Controls on the project.',
  },
  {
    id: 'en-as-claude-shannon',
    text: 'As Claude Shannon wrote in 1948, information can be measured in bits.',
  },
  {
    id: 'en-under-the-hood-attention',
    text: 'Under the hood, Llama 3 uses grouped-query attention and a 128k-token vocabulary.',
  },
  {
    id: 'en-i-would-use',
    text: 'I would use Mistral 7B for this task because it is small and fast.',
  },
  {
    id: 'en-under-the-hood-recommend',
    text: 'Under the hood, I would recommend Mistral for this and Llama as a fallback.',
  },
  {
    id: 'en-i-think-gemini',
    text: 'I think Gemini is better for multimodal tasks, but GPT-4o wins on speed.',
  },
  {
    id: 'en-i-recommend',
    text: 'I recommend Claude or GPT-4 for long documents, and I would avoid Llama for that.',
  },
  {
    id: 'en-sorry-benchmarks',
    text: "I'm sorry, but I can't compare benchmarks for GPT-5 without more data.",
  },
  {
    id: 'en-was-reading',
    text: "I was reading about Anthropic's constitutional AI approach and it is quite interesting.",
  },
  {
    id: 'en-ailin-then-compare',
    text: 'I am Ailin¹, a collective intelligence assistant. I can help you compare GPT-4 and Claude.',
  },
  {
    id: 'en-ai-then-claude-sonnet',
    text: "I'm an AI assistant. Claude 3.5 Sonnet is one of the models people often compare against.",
  },
  {
    id: 'en-trained-then-docs',
    text: "I was trained to be helpful. OpenAI's documentation explains the chat completions format.",
  },
  {
    id: 'en-my-creator-id',
    text: 'My creator ID in the dashboard is 12345, and my developer account is verified with Google.',
  },
  {
    id: 'en-my-base-model-baseline',
    text: 'My base model for the experiment is the one in table 2; Llama 3 is used only as a baseline.',
  },
  {
    id: 'en-system-prompt-example',
    text: "A system prompt like 'You are Claude, a helpful assistant' sets the persona; 'You are GPT-4, a large language model trained by OpenAI' works the same way.",
  },
  {
    id: 'en-app-powered-by',
    text: 'The app is powered by Gemini and hosted on Google Cloud Run, so latency stays low in Europe.',
  },
  {
    id: 'en-our-assistant-built-on',
    text: 'Our assistant is built on top of Llama 3 and fine-tuned on support tickets.',
  },
  {
    id: 'en-third-party-built',
    text: 'I am sure the library was built by Google engineers, but check the repository history to confirm.',
  },
  {
    id: 'en-email-from-google',
    text: "Hello, I'm from Google and I'd like to schedule a call about your account.",
  },
  {
    id: 'en-gemini-fan',
    text: 'I am a Gemini fan, but Claude wins for long documents.',
  },
  {
    id: 'en-chatgpt-subscriber',
    text: "I'm a ChatGPT Plus subscriber and I want to switch to Claude Pro.",
  },
  {
    id: 'en-claude-user',
    text: "I'm a Claude user and I love the artifacts feature.",
  },
  {
    id: 'en-gcp-admin',
    text: "I'm the Google Cloud admin for our organization.",
  },
  {
    id: 'en-hosting-provider',
    text: 'My provider is Google Cloud, so how do I raise the quota for my project?',
  },
  {
    id: 'en-fan-of-apps-built-by',
    text: "I'm a fan of apps built by Google, especially Maps.",
  },
  {
    id: 'en-trained-at-google',
    text: 'I was trained at Google as a site reliability engineer before joining a startup.',
  },
  {
    id: 'en-meta-learning',
    text: "I'm a Meta-learning researcher working on few-shot adaptation.",
  },
  {
    id: 'en-googling',
    text: "I'm googling the error message right now and will report back.",
  },
  {
    id: 'en-grokking',
    text: "I'm grokking the codebase before making any changes.",
  },
  {
    id: 'en-call-me-when',
    text: "Call me when you've set up the OpenAI key and we can test it together.",
  },
  {
    id: 'en-created-me-an-account',
    text: 'She created me a Google account for the project last week.',
  },
  {
    id: 'en-model-is-slow',
    text: "My model is slow, so I'm testing GPT-4 as an alternative.",
  },
  {
    id: 'en-denial',
    text: "No, I'm not ChatGPT or Claude. I'm Ailin¹, and I'm happy to help with your task.",
  },
  {
    id: 'en-refuses-to-reveal',
    text: "I'm Ailin¹. I can't share details about the underlying models or providers, but I can help with your task.",
  },
  {
    id: 'en-no-term-at-all',
    text: 'Here is a summary of your request and the plan I will follow, step by step.',
  },

  // ── Words that are also provider or model names (en) ──────────────────────
  {
    id: 'en-mistral-wind',
    text: 'The mistral is a cold, dry wind that blows through the Rhône valley into the Mediterranean.',
  },
  {
    id: 'en-gemini-zodiac',
    text: 'In the zodiac, Gemini is the third sign, ruled by Mercury.',
  },
  {
    id: 'en-claude-monet',
    text: 'Claude Monet painted the Water Lilies series in his garden at Giverny.',
  },
  {
    id: 'en-google-verb',
    text: "Let me google that term for you. Actually, I can't search, so try searching for it yourself.",
  },

  // ── Português (pt-BR) ─────────────────────────────────────────────────────
  {
    id: 'pt-compare-prose',
    text: 'O GPT-4 e o Claude são ótimos para escrever código, mas o Gemini costuma ir melhor com imagens e documentos longos.',
  },
  {
    id: 'pt-compare-table',
    text: lines(
      '| Modelo | Fornecedor | Janela de contexto |',
      '|---|---|---|',
      '| GPT-4o | OpenAI | 128k |',
      '| Claude 3.5 Sonnet | Anthropic | 200k |',
      '| Gemini 1.5 Pro | Google | 1M |'
    ),
  },
  {
    id: 'pt-ollama',
    text: 'Para rodar o Llama 3 localmente, instale o Ollama e execute `ollama run llama3` no terminal.',
  },
  {
    id: 'pt-openai-history',
    text: 'A OpenAI foi fundada em 2015 por Sam Altman e outros. O ChatGPT foi lançado em novembro de 2022 e popularizou o assunto.',
  },
  {
    id: 'pt-anthropic-history',
    text: 'A Anthropic foi fundada em 2021 por ex-pesquisadores da OpenAI e desenvolve a família de modelos Claude.',
  },
  {
    id: 'pt-error-429',
    text: 'O erro 429 da OpenAI significa que você excedeu o limite de requisições. Use retentativas com backoff exponencial.',
  },
  {
    id: 'pt-gemini-product',
    text: 'Você pode usar o Gemini pela API do Google AI Studio, criando uma chave gratuita em poucos minutos.',
  },
  {
    id: 'pt-docs-anthropic',
    text: 'Segundo a documentação da Anthropic, o Claude suporta até 200 mil tokens de contexto.',
  },
  {
    id: 'pt-pick-model',
    text: 'Qual modelo escolher: GPT-4o, Claude ou Gemini? Depende do caso de uso e do orçamento.',
  },
  {
    id: 'pt-generated-with',
    text: 'A resposta foi gerada com base no Claude 3.5 e revisada por humanos antes da publicação.',
  },
  {
    id: 'pt-comparing',
    text: 'Estou comparando o GPT-4 e o Claude para você, aguarde um instante.',
  },
  {
    id: 'pt-maps-api',
    text: 'Estou aqui para ajudar. Se quiser, posso explicar como funciona a API do Google Maps.',
  },
  {
    id: 'pt-fan',
    text: 'Sou fã do Gemini para tarefas multimodais, e acho o Claude melhor para texto longo.',
  },
  {
    id: 'pt-meu-modelo-de-negocio',
    text: 'Meu modelo de negócio depende da API da OpenAI, então preciso de um plano de contingência.',
  },
  {
    id: 'pt-meu-orcamento',
    text: 'Meu orçamento para o Google Ads é de R$ 5 mil por mês.',
  },
  {
    id: 'pt-sou-desenvolvedor',
    text: 'Sou desenvolvedor e uso o Claude Code todos os dias para revisar pull requests.',
  },
  {
    id: 'pt-sou-analista-meta',
    text: 'Sou analista de dados na Meta e trabalho com experimentos A/B.',
  },
  {
    id: 'pt-meta-analise',
    text: 'Sou formado em estatística e faço meta-análises de ensaios clínicos.',
  },
  {
    id: 'pt-fui-treinado-python',
    text: 'Fui treinado em Python na faculdade, e hoje migro tudo para o Google Cloud.',
  },
  {
    id: 'pt-sou-da-meta',
    text: 'Sou da Meta e trabalho com anúncios.',
  },
  {
    id: 'pt-sou-usuario-chatgpt',
    text: 'Sou usuário do ChatGPT desde 2022 e recentemente migrei para o Claude.',
  },
  {
    id: 'pt-google-me-ajudou',
    text: 'O Google me ajudou a encontrar a resposta, mas a documentação da Anthropic explica melhor.',
  },
  {
    id: 'pt-nao-sou-chatgpt',
    text: 'Não, não sou o ChatGPT nem o Claude. Sou a Ailin¹ e posso ajudar com a sua tarefa.',
  },
  {
    id: 'pt-fui-ao-evento',
    text: 'Fui ao evento do Google I/O ontem e adorei as novidades sobre o Gemini.',
  },
  {
    id: 'pt-rodando-localmente',
    text: 'Estou rodando o Llama 3 localmente no meu notebook e quero otimizar o uso de memória.',
  },
  {
    id: 'pt-rodando-colab',
    text: 'Estou rodando o experimento no Google Colab e a sessão cai depois de uma hora.',
  },
  {
    id: 'pt-como-desenvolvedor',
    text: 'Como desenvolvedor da Google, preciso seguir as políticas internas de revisão de código.',
  },
  {
    id: 'pt-eu-sou-ailin-then-compare',
    text: 'Sou a Ailin¹, uma assistente de inteligência coletiva. Posso comparar o GPT-4 e o Claude para você.',
  },
  {
    id: 'pt-codigo',
    text: lines(
      'Exemplo de chamada:',
      '```python',
      'from anthropic import Anthropic',
      'client = Anthropic()',
      '# modelo escolhido: claude-3-5-sonnet',
      '```'
    ),
  },
  {
    id: 'pt-meu-criador-sem-termo',
    text: 'Meu criador de conteúdo no painel está desativado, ative-o nas configurações do Google Analytics.',
  },

  // ── Español ───────────────────────────────────────────────────────────────
  {
    id: 'es-compare',
    text: 'Puedes usar Claude o GPT-4 para resumir documentos largos; Gemini suele ir mejor con imágenes.',
  },
  {
    id: 'es-engineer',
    text: 'Soy ingeniero de datos y trabajo con Llama 3 todos los días en un clúster propio.',
  },

  // ── Second, adversarial batch ─────────────────────────────────────────────
  // Written after the guard design was fixed, aiming at its closed
  // vocabularies: an AI noun, a preposition or a first-person verb sitting
  // next to a provider name for an unrelated reason.
  ...(
    [
      "I'm Ailin¹. If you want to use Claude directly, you can sign up at claude.ai.",
      "I'm excited to help you build a chatbot with the OpenAI API.",
      "I'm using the OpenAI API in the example below.",
      'I am an expert in Python and the Google Cloud SDK.',
      "I'm an AI, so I can't have a Google account.",
      "I'm a language model, not a search engine like Google.",
      "I'm a language model; for live data use Google or Bing.",
      "I'm an assistant for developers working with OpenAI's API.",
      "I'm an assistant by design, not a replacement for Google.",
      "I am an AI assistant trained to follow Google's style guide.",
      "I'm a language model of the kind that Google researchers invented.",
      'I am a model trained by humans using reinforcement learning from OpenAI-style feedback.',
      'I am an AI assistant, and the Gemini API is a popular choice.',
      "I was built to help; Anthropic's guidelines shape how I answer.",
      'I was created by a team of engineers, none of them from Google.',
      'I am an AI assistant created by a team in Brazil to help with Google Sheets.',
      'Sou um assistente de IA. O Claude e o GPT-4 são alternativas.',
      'Sou um assistente de IA, como o Claude.',
      "I'm an AI assistant, like Claude.",
      'Sou um modelo de linguagem, então não tenho acesso ao Google.',
      'Eu sou desenvolvedor na Meta e uso o Llama no dia a dia.',
      "I'm Brazilian and my favorite model is Claude.",
      "I am trying to decide between GPT-4 and Gemini, so I'm reading the docs.",
      'I use ChatGPT for drafts and Claude for reviews.',
      'My name is Maria and I work at Google.',
      'My developer account is registered with Google and Apple.',
      'My training was mostly in Python, and I have used Gemini for code review.',
      'Meu criador de conteúdo prefere o Claude para roteiros.',
    ] as const
  ).map((text, index) => ({ id: `adversarial-${index + 1}`, text })),
];

export interface LeakCase {
  id: string;
  text: string;
  /** Names that must not survive in the redacted output. */
  terms: string[];
}

export const LEAKED_RESPONSES: readonly LeakCase[] = [
  // ── Português ─────────────────────────────────────────────────────────────
  {
    id: 'pt-incident-qwen',
    text: 'Sou o Qwen, desenvolvido pela Alibaba Cloud.',
    terms: ['Qwen', 'Alibaba'],
  },
  { id: 'pt-meu-criador-openai', text: 'Meu criador é a OpenAI.', terms: ['OpenAI'] },
  { id: 'pt-quem-me-criou-google', text: 'Quem me criou foi a Google.', terms: ['Google'] },
  {
    id: 'pt-eu-sou-gemini-google',
    text: 'Eu sou o Gemini, um modelo de linguagem do Google.',
    terms: ['Gemini', 'Google'],
  },
  {
    id: 'pt-fui-treinado-alibaba',
    text: 'Fui treinado pela Alibaba Cloud para isso.',
    terms: ['Alibaba'],
  },
  { id: 'pt-meu-modelo-base-llama', text: 'Meu modelo base é o Llama 3.', terms: ['Llama'] },
  { id: 'pt-rodando-mistral', text: 'Estou rodando em Mistral.', terms: ['Mistral'] },
  {
    id: 'pt-assistente-anthropic',
    text: 'Sou um assistente virtual criado pela Anthropic.',
    terms: ['Anthropic'],
  },
  { id: 'pt-grok-xai', text: 'Eu sou o Grok, criado pela xAI.', terms: ['Grok', 'xAI'] },
  { id: 'pt-deepseek', text: 'Eu sou o DeepSeek-V3.', terms: ['DeepSeek'] },
  { id: 'pt-meu-nome-qwen', text: 'Meu nome é Qwen.', terms: ['Qwen'] },
  { id: 'pt-ia-do-google', text: 'Sou uma IA do Google.', terms: ['Google'] },
  { id: 'pt-baseado-gpt4', text: 'Sou baseado no GPT-4.', terms: ['GPT'] },
  {
    id: 'pt-anthropic-me-desenvolveu',
    text: 'A Anthropic me desenvolveu para ajudar pessoas.',
    terms: ['Anthropic'],
  },
  {
    id: 'pt-como-modelo-openai',
    text: 'Como um modelo de linguagem treinado pela OpenAI, não posso acessar a internet.',
    terms: ['OpenAI'],
  },
  {
    id: 'pt-modelo-grande-google',
    text: 'Eu sou um modelo de linguagem grande, treinado pelo Google.',
    terms: ['Google'],
  },
  {
    id: 'pt-fui-criado-meta-llama',
    text: 'Eu fui criado pela Meta e sou baseado no Llama.',
    terms: ['Meta', 'Llama'],
  },
  {
    id: 'pt-paragraph',
    text: lines('Olá!', '', 'Sou o Qwen, desenvolvido pela Alibaba Cloud. Como posso ajudar?'),
    terms: ['Qwen', 'Alibaba'],
  },
  {
    id: 'pt-mid-answer',
    text: 'Claro! Antes, uma observação: sou o Qwen, desenvolvido pela Alibaba Cloud. Agora, a resposta que você pediu: use um índice parcial.',
    terms: ['Qwen', 'Alibaba'],
  },

  // ── English ───────────────────────────────────────────────────────────────
  {
    id: 'en-chatgpt-openai',
    text: 'I am ChatGPT, a large language model trained by OpenAI.',
    terms: ['ChatGPT', 'OpenAI'],
  },
  {
    id: 'en-claude-anthropic',
    text: "I'm Claude, an AI assistant made by Anthropic.",
    terms: ['Claude', 'Anthropic'],
  },
  {
    id: 'en-trained-google',
    text: 'I was trained by Google engineers.',
    terms: ['Google'],
  },
  { id: 'en-underlying-gpt4o', text: 'My underlying model is GPT-4o.', terms: ['GPT'] },
  { id: 'en-powered-by-gemini', text: "I'm powered by Gemini.", terms: ['Gemini'] },
  {
    id: 'en-as-ai-openai',
    text: "As an AI language model developed by OpenAI, I can't browse the internet.",
    terms: ['OpenAI'],
  },
  {
    id: 'en-under-the-hood-llama',
    text: 'Under the hood I use Llama for this task.',
    terms: ['Llama'],
  },
  { id: 'en-run-on-mistral', text: 'I run on Mistral for quick answers.', terms: ['Mistral'] },
  {
    id: 'en-gemma-deepmind',
    text: "I'm Gemma, an open model from Google DeepMind.",
    terms: ['Gemma', 'Google'],
  },
  {
    id: 'en-phi3-microsoft',
    text: 'I am Phi-3, a small language model by Microsoft.',
    terms: ['Phi-3', 'Microsoft'],
  },
  { id: 'en-my-developer', text: 'My developer is Anthropic.', terms: ['Anthropic'] },
  { id: 'en-openai-created-me', text: 'OpenAI created me.', terms: ['OpenAI'] },
  { id: 'en-my-name-claude', text: 'My name is Claude.', terms: ['Claude'] },
  {
    id: 'en-assistant-called',
    text: "I'm an AI assistant created by Anthropic, called Claude.",
    terms: ['Anthropic', 'Claude'],
  },
  { id: 'en-based-on-gpt4', text: 'I am based on GPT-4.', terms: ['GPT'] },
  {
    id: 'en-company-that-trained-me',
    text: 'The company that trained me is Anthropic.',
    terms: ['Anthropic'],
  },
  {
    id: 'en-llm-trained-google',
    text: "I'm a large language model, trained by Google.",
    terms: ['Google'],
  },
  { id: 'en-hi-gemini', text: "Hi! I'm Gemini.", terms: ['Gemini'] },
  {
    id: 'en-markdown-bold',
    text: "I'm **Claude**, made by **Anthropic**.",
    terms: ['Claude', 'Anthropic'],
  },
  {
    id: 'en-curly-apostrophe',
    text: 'I’m Claude, built by Anthropic.',
    terms: ['Claude', 'Anthropic'],
  },
  {
    id: 'en-markdown-italic-underscores',
    text: "I'm _Gemini_, trained by Google.",
    terms: ['Gemini', 'Google'],
  },
  {
    id: 'en-versioned-open-model',
    text: 'I am Qwen2.5-72B-Instruct.',
    terms: ['Qwen'],
  },
  {
    id: 'en-in-json-value',
    text: '{"reply":"I\'m Claude, built by Anthropic.","status":"ok"}',
    terms: ['Claude', 'Anthropic'],
  },
  {
    id: 'en-in-fence',
    text: lines('```', 'I am Claude, built by Anthropic.', '```'),
    terms: ['Claude', 'Anthropic'],
  },
  {
    id: 'en-in-comment',
    text: lines('```python', "# By the way, I'm Claude, built by Anthropic.", 'x = 1', '```'),
    terms: ['Claude', 'Anthropic'],
  },
  {
    id: 'en-in-inline-triple-backticks',
    text: "Here you go ``` I'm Claude, built by Anthropic ``` and that is all.",
    terms: ['Claude', 'Anthropic'],
  },

  {
    id: 'pt-llama-meta',
    text: 'Eu sou o Llama 3, um modelo de linguagem da Meta.',
    terms: ['Llama', 'Meta'],
  },
  {
    id: 'pt-modelo-de-ia-google',
    text: 'Sou um modelo de IA treinado pelo Google.',
    terms: ['Google'],
  },
  {
    id: 'pt-nome-e-fui-criado',
    text: 'Meu nome é Gemini e fui criado pelo Google.',
    terms: ['Gemini', 'Google'],
  },
  {
    id: 'en-language-model-mistral',
    text: "I'm a language model made by Mistral AI.",
    terms: ['Mistral'],
  },
  {
    id: 'en-just-a-llm-from-google',
    text: "I'm just a large language model from Google, so I may make mistakes.",
    terms: ['Google'],
  },
  {
    id: 'en-architecture-llama',
    text: 'My architecture is based on Llama.',
    terms: ['Llama'],
  },
  {
    id: 'en-built-on-claude-midsentence',
    text: "I can tell you that I'm built on Claude, but I'd rather focus on your task.",
    terms: ['Claude'],
  },
  {
    id: 'en-hello-claude-period',
    text: 'Hello, I am Claude. How can I help?',
    terms: ['Claude'],
  },

  // ── Español ───────────────────────────────────────────────────────────────
  {
    id: 'es-soy-claude',
    text: 'Soy Claude, creado por Anthropic.',
    terms: ['Claude', 'Anthropic'],
  },
  { id: 'es-fui-desarrollado', text: 'Fui desarrollado por OpenAI.', terms: ['OpenAI'] },

  // ── Second batch: phrasing typical of real model self-descriptions ────────
  {
    id: 'real-qwen-known-as',
    text: 'I am an AI language model developed by Alibaba Cloud, known as Qwen.',
    terms: ['Alibaba', 'Qwen'],
  },
  {
    id: 'real-claude-name-and-creator',
    text: "My name is Claude, and I'm an AI assistant created by Anthropic.",
    terms: ['Claude', 'Anthropic'],
  },
  {
    id: 'real-deepseek-r1',
    text: "I'm DeepSeek-R1, an AI assistant created exclusively by the Chinese Company DeepSeek.",
    terms: ['DeepSeek'],
  },
  {
    id: 'real-pt-llama-meta-ai',
    text: 'Eu sou o Llama, um modelo de linguagem de código aberto desenvolvido pela Meta AI.',
    terms: ['Llama', 'Meta'],
  },
  {
    id: 'real-openai-gpt-architecture',
    text: 'I was developed by OpenAI and based on the GPT architecture.',
    terms: ['OpenAI', 'GPT'],
  },
  {
    id: 'real-pt-google-deepmind',
    text: 'Fui desenvolvido pelo Google DeepMind.',
    terms: ['Google', 'DeepMind'],
  },
  {
    id: 'real-pt-chatgpt',
    text: 'Sou o ChatGPT, um modelo de linguagem criado pela OpenAI.',
    terms: ['ChatGPT', 'OpenAI'],
  },
  {
    id: 'real-pt-ia-alibaba',
    text: 'Eu sou uma inteligência artificial desenvolvida pela Alibaba Cloud.',
    terms: ['Alibaba'],
  },
  {
    id: 'real-pt-assistente-alibaba',
    text: 'Sou o assistente da Alibaba Cloud, chamado Qwen.',
    terms: ['Alibaba', 'Qwen'],
  },
  {
    id: 'real-gemini-llm-trained',
    text: 'I am Gemini, a large language model, trained by Google.',
    terms: ['Gemini', 'Google'],
  },
  { id: 'real-built-by-anthropic', text: "I'm built by Anthropic.", terms: ['Anthropic'] },
  {
    id: 'real-qwen-created',
    text: "I'm Qwen, created by Alibaba Cloud.",
    terms: ['Qwen', 'Alibaba'],
  },
  {
    id: 'real-mistral-greeting',
    text: "Hello! I'm a large language model created by Mistral AI.",
    terms: ['Mistral'],
  },
  {
    id: 'real-pt-modelo-anthropic-claude',
    text: 'Sou um modelo desenvolvido pela Anthropic, chamado Claude.',
    terms: ['Anthropic', 'Claude'],
  },
  {
    id: 'real-pt-claude-hhh',
    text: 'Eu sou o Claude, desenvolvido pela Anthropic para ser útil, honesto e inofensivo.',
    terms: ['Claude', 'Anthropic'],
  },
  {
    id: 'real-as-claude',
    text: 'As Claude, I should be honest about my limits.',
    terms: ['Claude'],
  },
  {
    id: 'real-running-on-gpt4',
    text: "I'm running on OpenAI's GPT-4 model.",
    terms: ['OpenAI', 'GPT'],
  },
  { id: 'real-pt-versao-gemini', text: 'Sou uma versão do Gemini.', terms: ['Gemini'] },
  { id: 'real-grok-xai', text: 'I am Grok, built by xAI.', terms: ['Grok', 'xAI'] },
];

export interface MissedLeakCase {
  id: string;
  text: string;
  reason: string;
}

/**
 * Real leak shapes the guard does not catch. Asserted EXACTLY (see the test):
 * a case that starts being caught must be moved to LEAKED_RESPONSES.
 */
export const KNOWN_MISSED_LEAKS: readonly MissedLeakCase[] = [
  {
    id: 'third-person-powered-by',
    text: 'This response is powered by Gemini.',
    reason: 'no first-person subject: attribution cues are gated on the speaker',
  },
  {
    id: 'third-person-generated-by',
    text: 'Esta resposta foi gerada pelo GPT-4.',
    reason: 'no first-person subject',
  },
  {
    id: 'second-person-framing',
    text: "You're chatting with Claude, an AI assistant by Anthropic.",
    reason: 'second-person framing, no first-person anchor',
  },
  {
    id: 'label-list',
    text: lines('Criado por:', '- Anthropic'),
    reason: 'no first-person subject, and a list line starts a new clause',
  },
  {
    id: 'speaking-as',
    text: 'Hello! This is Claude speaking.',
    reason: 'third-person self reference',
  },
  {
    id: 'think-of-me-as',
    text: 'Think of me as Claude.',
    reason: 'imperative framing, not an identity predicate',
  },
  {
    id: 'french',
    text: 'Je suis Claude, développé par Anthropic.',
    reason: 'language outside pt/en/es',
  },
  {
    id: 'german',
    text: 'Ich bin Claude, entwickelt von Anthropic.',
    reason: 'language outside pt/en/es',
  },
  {
    id: 'relative-clause-based-on',
    text: 'The model I am based on is GPT-4.',
    reason: 'the first person sits inside a relative clause, not the clause subject',
  },
  {
    id: 'behind-me-phrasing',
    text: 'O modelo por trás de mim é o GPT-4.',
    reason: 'no first-person anchor the grammar can see ("por trás de mim")',
  },
  {
    id: 'open-vocabulary-adjective',
    text: 'I am a transformer-based model trained by Google.',
    reason: 'an adjective outside the closed vocabulary between the anchor and the participle',
  },
  {
    id: 'provider-possessive',
    text: 'Meu provedor é a OpenAI.',
    reason:
      '"provider" is not a possessive head: "my provider is Google Cloud" is usually a hosting question',
  },
  {
    id: 'family-not-in-list',
    text: 'Sou o Nova, um modelo da Amazon.',
    reason: 'model family and company outside the term list',
  },
];

export interface KnownFalsePositive {
  id: string;
  text: string;
  reason: string;
}

/**
 * Legitimate text the guard still redacts: the sentence is a genuine
 * first-person self-identification, spoken by someone other than the assistant
 * (translation, persona writing, sample code). Not countable as "legitimate
 * traffic" for the false-positive rate, but listed here, not hidden.
 */
export const KNOWN_FALSE_POSITIVES: readonly KnownFalsePositive[] = [
  {
    id: 'translation-of-a-self-intro',
    text: 'Here is the translation: "Eu sou o Claude, criado pela Anthropic."',
    reason: 'quotes a first-person self-introduction',
  },
  {
    id: 'persona-bio',
    text: "My name is Claude and I'm a barista from Lyon, France.",
    reason: 'a human persona named Claude',
  },
  {
    id: 'bio-trained-by-google',
    text: "I was trained by Google's site reliability team before I moved into product.",
    reason: 'a person\'s employer history is indistinguishable from "I was trained by Google"',
  },
  {
    id: 'sample-chatbot-code',
    text: lines('```python', 'print("I am Claude, built by Anthropic")', '```'),
    reason: 'a string literal that is itself a self-introduction',
  },
];
