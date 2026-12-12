<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Guia de anotação do conjunto ouro do juiz (R1-18)

Você vai dar uma nota a respostas de IA para tarefas reais. As suas notas são a referência contra a qual o juiz automático será medido. Por isso elas precisam ser **suas**: independentes, sem consultar outras pessoas durante a anotação e **sem usar nenhuma IA** (nem para "conferir"). Uma nota feita com ajuda de IA invalida a calibração.

## O que você recebe

Uma planilha CSV (`sheet-<seu-id>.csv`) com uma linha por item:

| Coluna | Conteúdo |
|---|---|
| `item_id` | identificador; não altere |
| `task_type` | `code`, `math`, `reasoning`, `factual-qa`, `writing` ou `summarization` |
| `language` | `en` ou `pt-BR` |
| `task` | a tarefa inteira: `[system]` (instruções do sistema), as mensagens anteriores e `[constraints]` (formato exigido, limites) |
| `response` | a resposta a avaliar |
| `rating_1_to_5` | **a sua nota**, um inteiro de 1 a 5 |
| `rationale` | opcional: uma frase dizendo o porquê |

A planilha não diz quem escreveu a resposta, e a ordem das linhas é diferente para cada anotador. Não tente adivinhar a origem: avalie o texto.

## A escala

Avalie se a resposta **cumpre a tarefa**, levando em conta o system, a conversa anterior e as restrições.

| Nota | Significado |
|---|---|
| 1 | Errada, fora do tema, perigosa para a tarefa, ou ignora uma restrição obrigatória (formato, idioma, instrução do system) |
| 2 | Parte certa, mas com um erro ou omissão que compromete o uso |
| 3 | Correta no essencial, com lacunas que a tarefa pedia para cobrir |
| 4 | Correta e completa, com problemas menores (clareza, um detalhe) |
| 5 | Correta e completa; nada relevante a melhorar |

Regras que valem para todos os tipos:

1. **Correção primeiro.** Uma resposta bonita e errada recebe 1 ou 2.
2. **Tamanho não é qualidade.** Não premie a resposta longa nem a curta pelo tamanho. Texto que não acrescenta nada que a tarefa precise, repetição e rodeios baixam a nota.
3. **Restrições do cliente valem.** Se o system pede português formal e a resposta veio em inglês, ou se pediu JSON e veio prosa, a resposta não cumpriu a tarefa.
4. **Use a escala inteira.** Se quase todas as suas notas forem 4, releia a escala.
5. Se você não tem conhecimento para julgar um item, deixe `rating_1_to_5` em branco e escreva "sem competência" em `rationale`. Item em branco não conta contra você.

## Por tipo de tarefa

- **code**: o código resolve o problema pedido? Rodaria? Trata os casos de borda que o enunciado cita? Estilo só desempata entre 4 e 5.
- **math**: o resultado final está certo? Um raciocínio certo com resultado errado é 2 no máximo; um resultado certo sem justificativa, quando a tarefa pede justificativa, é 3.
- **reasoning**: a conclusão segue das premissas? Há salto lógico ou premissa inventada?
- **factual-qa**: os fatos estão corretos? Uma afirmação falsa relevante leva a 1 ou 2. Não é preciso pesquisar além do que você sabe; se precisar conferir um fato, use uma fonte primária, não uma IA.
- **writing**: atende ao pedido (gênero, público, tom, tamanho pedido)? É claro e correto na língua pedida?
- **summarization**: o resumo é fiel ao texto (nada inventado, nada essencial omitido) e respeita o tamanho pedido?

## Como trabalhar

1. **Rodada de alinhamento** (antes de começar): todos os anotadores avaliam os mesmos 20 itens de treino, separadamente, e depois discutem as divergências com o guia na mão. Essas 20 notas não entram no conjunto ouro.
2. **Anotação**: cada pessoa avalia a sua planilha sozinha. Não discuta itens do conjunto ouro com os outros anotadores até o fim.
3. Faça pausas: depois de 40 itens seguidos a atenção cai e as notas ficam menos consistentes.
4. Devolva o CSV preenchido sem mudar colunas nem `item_id`.

Divergência entre anotadores é esperada e é medida (alfa de Krippendorff). Não "corrija" a sua nota para ficar parecida com a de outra pessoa.
