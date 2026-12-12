// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Lexicon of the local triage classifier (R2-13).
 *
 * One row per text task class: word-bounded patterns with a weight. Patterns
 * are matched against the normalized text (lower case, accents removed), so a
 * Portuguese pattern is written without diacritics. A pattern counts once per
 * request, however many times it occurs.
 *
 * Media and tool classes are not here on purpose: requests that need them are
 * routed by the capability inference and the media gate, and the classifier
 * abstains for them (local-triage-classifier.ts).
 */

import type { TaskType } from '@/types';

type LexiconEntry = readonly [pattern: RegExp, weight: number];

export const LOCAL_TRIAGE_LEXICON: Readonly<Partial<Record<TaskType, readonly LexiconEntry[]>>> = {
  general: [
    [/^(oi|ola|hi|hello|hey|bom dia|boa tarde|boa noite|good (morning|afternoon|evening))\b/, 3],
    [/\b(obrigad[oa]|valeu|thanks|thank you|tudo bem|how are you|como vai)\b/, 3],
    [/\b(tchau|bye|ate logo|see you)\b/, 3],
    [/\b(quem e voce|who are you|o que voce (faz|sabe fazer)|what can you do)\b/, 3],
  ],
  'code-generation': [
    [/\b(escrev[ae]|cri[ea]|gere|implemente|write|create|generate|implement|build)\b.{0,40}\b(funcao|function|classe|class|script|codigo|code|endpoint|api|componente|component|programa|program|query sql|regex)\b/, 4],
    [/\b(em|in) (python|typescript|javascript|java|go|golang|rust|c\+\+|c#|kotlin|swift|php|ruby|sql|bash)\b/, 2],
    [/\b(snippet|boilerplate|scaffold)\b/, 2],
  ],
  debugging: [
    [/\b(bug|erro|error|exception|excecao|stack ?trace|traceback|crash|segfault|falha ao|fails? with|nao funciona|doesn'?t work|not working|quebrou|broke)\b/, 3],
    [/\b(debug|depur)\w*/, 3],
    [/\b(corrig|fix)\w*/, 2],
    [/\b(typeerror|referenceerror|nullpointer|undefined is not|cannot read propert|keyerror|valueerror|indexerror|segmentation fault)\b/, 4],
  ],
  refactoring: [
    [/\b(refator|refactor)\w*/, 5],
    [/\b(clean ?up|limp[ae] (o|este|esse) codigo|deixe? (o codigo )?mais (limpo|legivel)|more readable|simplif\w+ (o|este|esse|this) (codigo|code|funcao|function))\b/, 3],
    [/\b(extract method|extrair (metodo|funcao)|remove duplica\w+|duplicacao)\b/, 3],
  ],
  testing: [
    [/\b(testes? unitarios?|unit tests?|integration tests?|testes? de integracao|test cases?|casos? de teste)\b/, 5],
    [/\b(jest|vitest|pytest|mocha|junit|cypress|playwright)\b/, 3],
    [/\b(cobertura de testes|test coverage)\b/, 4],
    [/\b(mock|stub|fixture)\b/, 2],
  ],
  'code-review': [
    [/\b(code review|revis[ae] (o|este|esse|meu) (codigo|pr|pull request)|review (my|this) (code|pr|pull request)|revisao de codigo)\b/, 5],
    [/\b(pull request|merge request|diff)\b/, 2],
    [/\b(boas praticas|best practices|code smell)\b/, 2],
  ],
  documentation: [
    [/\b(document(e|ar|acao|ation)|docstring|jsdoc|readme|changelog|api docs?)\b/, 4],
    [/\b(comentarios? no codigo|add comments|comente o codigo)\b/, 3],
  ],
  qa: [
    [/\b(como (eu )?(faco|posso|configur\w+|instal\w+|uso|usar)|how (do|can|should) i|how to)\b/, 3],
    [/\b(qual a diferenca|what'?s the difference|difference between|diferenca entre)\b/, 3],
    [/\b(vale a pena|is it worth|devo usar|should i use)\b/, 1],
  ],
  'factual-qa': [
    [/\b(quem (foi|e|descobriu|inventou|escreveu|ganhou)|who (was|is|discovered|invented|wrote|won))\b/, 4],
    [/\b(quando (foi|aconteceu|nasceu|morreu)|when (was|did|is))\b/, 4],
    [/\b(qual (e|foi) (a|o) (capital|populacao|altura|maior|menor|data)|what is the (capital|population|tallest|largest|smallest|date))\b/, 5],
    [/\b(em que ano|in what year|which year|quantos habitantes|how many people)\b/, 4],
  ],
  analysis: [
    [/\b(analis[ae]|analyz|analys[ie]s|avali[ae] (os|estes|esses) (dados|numeros|resultados)|insights?)\w*/, 4],
    [/\b(dados|dataset|planilha|spreadsheet|csv|metricas|metrics|tendencias?|trends?|kpi)\b/, 2],
    [/\b(compar[ae] (os|as) (resultados|vendas|numeros)|compare (the )?(results|sales|figures))\b/, 2],
  ],
  reasoning: [
    [/\b(raciocin\w+|reason(ing)? (step by step|through)|passo a passo|step by step|logic(a|al)? puzzle|charada|enigma|riddle)\b/, 4],
    [/\b(se .{1,60} entao|if .{1,60} then|deduz\w*|deduce|infer\w*)\b/, 2],
    [/\b(paradox\w*|silogismo|syllogism)\b/, 3],
  ],
  math: [
    [/\b(calcul[ae]|calculate|compute|resolva|solve|quanto e|how much is|what is \d)\b/, 3],
    [/\b(equacao|equation|integral|derivada|derivative|matriz|matrix|probabilidade|probability|teorema|theorem|limite de|prove that|prove que)\b/, 4],
    [/\d+\s*[+\-*/^x]\s*\d+/, 3],
    [/\b(porcentagem|percentage|juros compostos|compound interest)\b/, 3],
  ],
  translation: [
    [/\b(tradu[zc]\w*|translat\w+)\b/, 5],
    [/\b(para o|to|into|em|pro) (ingles|portugues|espanhol|frances|alemao|italiano|japones|chines|english|portuguese|spanish|french|german|italian|japanese|chinese)\b/, 3],
  ],
  creative: [
    [/\b(poema|poem|poesia|poetry|conto|short story|historia sobre|story about|letra de musica|song lyrics|haiku|roteiro|screenplay|soneto|sonnet)\b/, 5],
    [/\b(slogan|tagline|nome criativo|creative name|piada|joke)\b/, 3],
    [/\b(escrev[ae] uma? (historia|cronica|carta criativa)|write a (story|tale|fable))\b/, 4],
  ],
  architecture: [
    [/\b(arquitetura|architecture|system design|design de sistema|microsservicos|microservices|event[- ]driven|escalabilidade|scalability|high availability|alta disponibilidade)\b/, 4],
    [/\b(sharding|load balanc\w+|balanceamento de carga|cqrs|event sourcing|kubernetes|service mesh)\b/, 2],
  ],
  'decision-making': [
    [/\b(devo (escolher|contratar|investir|aceitar|mudar)|should i (choose|hire|invest|accept|switch)|me ajude a decidir|help me decide|pros e contras|pros and cons)\b/, 4],
    [/\b(vale mais a pena|which (option|one) is better|qual (opcao|alternativa) e melhor|tomar uma decisao|make a decision|trade-?offs?)\b/, 3],
  ],
  cybersecurity: [
    [/\b(vulnerabilidade|vulnerability|cve-\d+|xss|sql injection|injecao de sql|csrf|owasp|pentest|threat model\w*|modelo de ameaca)\b/, 4],
    [/\b(malware|ransomware|phishing|hardening)\b/, 3],
    [/\b(firewall|criptografia|encryption|tls|siem)\b/, 2],
  ],
};

/** Signals that the text carries code: fences, stack frames, common syntax. */
export const CODE_SIGNAL: readonly RegExp[] = [
  /```/,
  /\b(def |function |const |let |var |class |import |#include|public static|=>)/,
  /\bat \S+ \(\S+:\d+:\d+\)/,
  /\bfile "[^"]+", line \d+/,
];

/** Words that raise the complexity of a request regardless of its length. */
export const HIGH_COMPLEXITY_SIGNAL =
  /\b(enterprise|arquitetura|architecture|system design|design de sistema|scalability|escalabilidade|distribuid\w+|distributed|multi-?tenant|end to end|ponta a ponta)\b/;
export const MEDIUM_COMPLEXITY_SIGNAL =
  /\b(optimi[sz]\w*|otimiz\w*|performance|desempenho|compliance|conformidade|seguranca|security|migra\w+)\b/;
