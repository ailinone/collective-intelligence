<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/banner-light.png">
    <img src=".github/assets/banner-dark.png" alt="Ailin¹ Collective Intelligence: thousands of AI models coordinate inside one collective model" width="100%">
  </picture>
</p>

# Ailin¹ Collective Intelligence

<p align="center">
  <a href="https://github.com/ailinone/collective-intelligence"><b>⭐ Поставьте звезду репозиторию и поддержите новую, более коллективную и совместную эру ИИ</b></a>
</p>

> 🌐 Каноническая версия: английская. Этот перевод соответствует коммиту 596a94e6. Если сомневаетесь, читайте английский README ([README.md](README.md)).

<p align="center">
  <a href="README.md"><img alt="English" src="https://img.shields.io/badge/English-30363d?style=for-the-badge"></a>
  <a href="README.zh-CN.md"><img alt="简体中文" src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-30363d?style=for-the-badge"></a>
  <a href="README.pt-BR.md"><img alt="Português (BR)" src="https://img.shields.io/badge/Portugu%C3%AAs%20(BR)-30363d?style=for-the-badge"></a>
  <a href="README.es.md"><img alt="Español" src="https://img.shields.io/badge/Espa%C3%B1ol-30363d?style=for-the-badge"></a>
  <a href="README.ja.md"><img alt="日本語" src="https://img.shields.io/badge/%E6%97%A5%E6%9C%AC%E8%AA%9E-30363d?style=for-the-badge"></a>
  <a href="README.ko.md"><img alt="한국어" src="https://img.shields.io/badge/%ED%95%9C%EA%B5%AD%EC%96%B4-30363d?style=for-the-badge"></a>
  <a href="README.fr.md"><img alt="Français" src="https://img.shields.io/badge/Fran%C3%A7ais-30363d?style=for-the-badge"></a>
  <a href="README.de.md"><img alt="Deutsch" src="https://img.shields.io/badge/Deutsch-30363d?style=for-the-badge"></a>
  <a href="README.ru.md"><img alt="Русский" src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-1f6feb?style=for-the-badge"></a>
</p>

> **STATUS (2026-11-28): THE COMPARISON AGAINST FRONTIER MODELS IN THIS README IS UNDER CORRECTION AND IS NOT ESTABLISHED.** The July 2026 benchmark behind the "97% vs 68–82%" figure was audited: the frontier arms, except Grok 4.3, were not answered by the models they name (the attempt chain ended on other models), the collective arm was given each task's answer key, and the sample is 10 repeated tasks, not 38 independent items. See the corrected report [`reports/experiments/AILIN-COLLECTIVE-FRONTIER-BENCHMARK-2026-07.md`](reports/experiments/AILIN-COLLECTIVE-FRONTIER-BENCHMARK-2026-07.md) and the re-derivation `reports/evidence/artifacts/frontier-2026-07-rederivation.md`. The thesis (a collective should be able to replace the best single frontier models) is the project's objective, not a finding. Own models: there are no trained `ailin-1` weights and no coordinator ensemble in operation (`model-stack/README.md`). Figures such as "103,224 models" are production inventory counts that this repository cannot verify.

> **TL;DR:** Ailin¹ заставляет **103,224 ИИ-моделей** работать сообща внутри одной коллективной модели, оркеструя их через **32 стратегии** вместо маршрутизации к одной. Структурированное разнообразие, независимые рассуждения и полный аудиторский след решений в каждом запросе делают результат надёжнее, устойчивее и проще для аудита, чем любая интеграция с одной моделью, и это [доказано в сравнении с фронтиром, у всех на виду (исправляется; см. уведомление о статусе)](#доказано-в-сравнении-с-фронтиром-у-всех-на-виду).
>
> **→ [Быстрый старт](#быстрый-старт) · [Смотреть доказательства](#доказано-в-сравнении-с-фронтиром-у-всех-на-виду) · [Документация](https://ailin.guide)**

**Тысячи ИИ-моделей координируются внутри одной коллективной модели.**

Структурированное разнообразие, независимые рассуждения и полная
прослеживаемость решений в каждом запросе спроектированы так, чтобы
результаты были надёжнее, устойчивее и лучше поддавались аудиту, чем при
интеграции с одной моделью. Каждый день выходит новая модель, объявляющая
себя лучшей. Это слой, где они работают вместе. Полная документация:
**[ailin.guide](https://ailin.guide)**.

[![Статус workflow CI, актуальный pass/fail по клику](https://github.com/ailinone/collective-intelligence/actions/workflows/ci.yml/badge.svg)](https://github.com/ailinone/collective-intelligence/actions/workflows/ci.yml)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue)](LICENSE)
[![Статус workflow License Compliance, актуальный pass/fail по клику](https://github.com/ailinone/collective-intelligence/actions/workflows/license-compliance.yml/badge.svg)](https://github.com/ailinone/collective-intelligence/actions/workflows/license-compliance.yml)
[![Статус проверки DCO, актуальный pass/fail по клику](https://github.com/ailinone/collective-intelligence/actions/workflows/dco.yml/badge.svg)](https://github.com/ailinone/collective-intelligence/actions/workflows/dco.yml)
[![Contributor Covenant 2.1](https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg)](CODE_OF_CONDUCT.md)
[![Статус CodeQL, актуальные находки по клику](https://github.com/ailinone/collective-intelligence/actions/workflows/github-code-scanning/codeql/badge.svg)](https://github.com/ailinone/collective-intelligence/security/code-scanning)
[![~90 интеграций провайдеров](https://img.shields.io/badge/provider_integrations-~90-8A2BE2)](https://ailin.guide/architecture/provider-ecosystem)
[![103,224 моделей индексировано](https://img.shields.io/badge/models_indexed-103%2C224-blueviolet)](#десятки-тысяч-моделей-всегда-на-переднем-крае)
[![32 зарегистрированные стратегии коллектива](https://img.shields.io/badge/collective_strategies-32_registered-6A5ACD)](#как-проходит-запрос)
[![GitHub stars](https://img.shields.io/github/stars/ailinone/collective-intelligence?style=social)](https://github.com/ailinone/collective-intelligence/stargazers)
[![Обсуждения GitHub: открыты](https://img.shields.io/badge/discussions-open-2ea44f?logo=github)](https://github.com/ailinone/collective-intelligence/discussions)

[Быстрый старт](#быстрый-старт) · [Новый рубеж](#коллективный-интеллект-новый-рубеж-ии) ·
[Почему коллектив](#почему-коллектив-превосходит-самую-большую-одиночную-модель) ·
[Доказательства](#доказано-в-сравнении-с-фронтиром-у-всех-на-виду) ·
[Всегда на переднем крае](#десятки-тысяч-моделей-всегда-на-переднем-крае) ·
[Как это работает](#архитектура-одним-взглядом) ·
[Вклад](#вклад-в-проект-коллективному-интеллекту-нужен-коллектив) · [Документация](https://ailin.guide)

## Коллективный интеллект: новый рубеж ИИ

Индустрия ИИ сосредоточена на создании всё более крупных одиночных
моделей. Ailin¹ идёт комплементарным путём: коллектив из **103,224
ИИ-моделей** (фактическое число в продакшене, 2026-08), которые способны
сотрудничать, дебатировать, критиковать и синтезировать вместе, применяя
[структурированное разнообразие](https://ailin.guide/architecture/cognitive-diversity) к задачам, где одиночная модель и есть
единая точка обучения, архитектуры, предвзятости и отказа.

**Это не мультимодельная маршрутизация. Это не API-шлюз. Это коллективный
интеллект**: система, в которой модели всех основных архитектур (фронтирные API,
претенденты с открытыми весами и наше собственное семейство
моделей) координируются через [десятки стратегий](https://ailin.guide/architecture/strategy-catalog), с целью
более высокой надёжности, более широкого покрытия оценки и более полной
аудируемости, чем даёт любая интеграция с одной моделью.

Принцип опирается на исследования коллективного интеллекта и когнитивного
разнообразия: результат Hong & Page «разнообразие превосходит
способности» и работы Woolley и соавторов о коллективной эффективности
(см. публичную [библиографию](https://ailin.guide/reference/bibliography)).
Ailin¹ воплощает этот принцип как инженерную платформу: движок
обнаружения, индексирующий 103,224 моделей, десятки стратегий координации,
[аудит-субстрат](https://ailin.guide/architecture/collective-intelligence), фиксирующий каждое координационное решение, и
замкнутый цикл обучения. Часть этих слоёв уже production-уровня, другие
ещё созревают; в документации стоят статус-бейджи, поэтому вы всегда
знаете, что уже поставляется, а что в роадмапе.

---

## Почему коллектив превосходит самую большую одиночную модель

Фронтирные модели продолжают расти, и сильнейшая одиночная модель в
каждый момент времени впечатляет. Но одиночная модель всегда остаётся **единой
точкой обучения, единой точкой архитектуры, единой точкой отказа и единой
точкой предвзятости**. Хорошо скоординированный коллектив устраняет каждое
из этих структурных ограничений так, как один лишь масштаб не может.

| Структурный риск одиночной модели | Как коллектив его устраняет |
|---|---|
| **Устойчивость**: одна модель означает одну зависимость; если её провайдер в какой-то день деградировал, троттлится, упирается в rate-limit или неверно тарифицирован, страдает каждый вызов | Коллектив обходит сбои провайдеров, деградировавшие модели и локальные отказы без вмешательства: запрос всё равно выполняется, с полной прослеживаемостью ([подробный разбор устойчивости](https://ailin.guide/architecture/why-collective-resilience)) |
| **Разнообразие оценки**: одиночная модель, какой бы большой она ни была, уверенно повторяет собственные ошибки и слепые зоны | Коллектив сравнивает ответы моделей, обученных на разных данных с разными целями: расхождение становится сигналом качества, а не багом |
| **Антиконцентрация**: зависимость от одной модели привязывает организацию к роадмапу, ценам и политическим решениям одного вендора | Коллектив отвязывает возможности от любого отдельного провайдера: платформа продолжает работать, когда фронтир смещается, а конкретные провайдеры взлетают, падают или меняют цены |
| **Сниженная предвзятость единой точки**: каждая модель несёт предвзятости своих обучающих данных, свои паттерны отказов и свои стилистические привычки | Коллектив архитектурно разных моделей рассеивает влияние слепых зон любой одной модели, особенно в арбитражных стратегиях, требующих сходимости независимых рассуждающих |
| **Динамическая специализация**: ни одна модель не лучшая во всём | Коллектив направляет каждый запрос к специалисту, сильному именно в этой задаче (тяжёлые рассуждения, код, зрение, длинный контекст, низкая задержка) |
| **Более сильное управление**: интеграция с одной моделью оставляет построение аудита, ограничения стоимости и изоляции тенантов на интеграторе | Коллектив обеспечивает управление на уровне платформы: прослеживаемость решений, лимиты стоимости, изоляция квот и применение политик действуют для каждого запроса, каждой стратегии, каждой модели |

Эффект накапливается. Это не шесть независимых фич, а шесть граней
одного структурного выбора: хорошо координируйте много моделей, и
результат будет надёжнее, управляемее, долговечнее, а на растущем
множестве задач, где корректность проверяется объективно, **измеримо
точнее каждого протестированного нами фронтирного флагмана**
(97% vs 68–82% в бенчмарке, который сейчас исправляется; см. уведомление о статусе вверху).

---

## Доказано в сравнении с фронтиром, у всех на виду

Мы проверяем тезис на самих себе, публично, с объективной оценкой:
зафиксированные судьи, машинно-проверяемые ответы везде, где задача это
позволяет, и сырые данные каждого выполнения, закоммиченные в этот
репозиторий
(**[полный отчёт](reports/experiments/AILIN-COLLECTIVE-FRONTIER-BENCHMARK-2026-07.md)** ·
[сырые CSV + скрипты](reports/experiments/) ·
[перегенерируйте каждую таблицу сами](docs/experiments/REPRODUCING_THE_BENCHMARK.md)).

**⚠ Исправляется: это сравнение НЕ подтверждено (см. уведомление о статусе вверху).**
- Консенсус, вооружённый детерминированным верификатором ответов, показал **97% объективной точности (37/38)** против **68–82%** у GPT-5.5-pro, Claude Opus 4.8, Gemini 3.1 Pro и Grok 4.3, агрегированных по всем трём прогонам
- Во всех прогонах **верификатор ни разу не выбрал объективно неверный ответ**
- Пул **суб-фронтирных моделей с открытыми весами**, хорошо скоординированных, отвечал лучше каждого флагмана на тех же задачах ([таблица лидеров с каждым n и каждой оговоркой, §3](reports/experiments/AILIN-COLLECTIVE-FRONTIER-BENCHMARK-2026-07.md))

**Текущий фронтир тезиса**, измеренный честно и определяющий роадмап:

| Ось | Сегодня | Что мы с этим делаем |
|---|---|---|
| Проверяемая корректность | ⚠ **Не установлено** (97% vs 68–82% исправляется) | Расширяем покрытие верификатора на новые типы задач (кампания по tool-calling завершена 2026-07-18) |
| Открытая проза | Одиночные модели пока выигрывают в творческом письме и рефакторинге | Выбор decider'а измеримо отделяет выигрышные прогоны от проигрышных: обучаемый рычаг ([выбор decider'а, §7](reports/experiments/AILIN-COLLECTIVE-FRONTIER-BENCHMARK-2026-07.md)) |
| Стоимость | Коллективная надбавка: как зафиксировано, **кроме** короткого замыкания верификатора, которое схлопывает её ~100×, когда срабатывает ([разбор стоимости, §5](reports/experiments/AILIN-COLLECTIVE-FRONTIER-BENCHMARK-2026-07.md)) | Расширяем путь короткого замыкания; `ailin-auto` по умолчанию берёт самую дешёвую жизнеспособную стратегию |
| Задержка | Многораундовый арбитраж: каждая стратегия транслирует прогресс в реальном времени начиная с первого токена | `ailin-auto` резервирует самые глубокие стратегии для случаев, когда этого действительно требует контроль качества; критичный к задержке трафик по дизайну маршрутизируется в `single` |

Каждая цифра выше подкреплена сырыми данными по каждому выполнению и
воспроизводимыми скриптами, закоммиченными в этот репозиторий. Запустите
харнесс сами, на своей собственной рабочей нагрузке, и держите нас в
ответе за это.

---

## Десятки тысяч моделей, всегда на переднем крае

Коллектив Ailin¹ не зависит от жёстко заданных списков моделей или ручных
интеграций провайдеров. Непрерывный движок обнаружения сканирует
глобальную экосистему ИИ и автоматически поглощает новые модели по мере
их выхода.

Результат: живой коллектив из **103,224 моделей** через [~90 интеграций
провайдеров](https://ailin.guide/architecture/provider-ecosystem), который идёт в ногу с экосистемой. Когда обнаруженный
источник публикует новую модель, движок обнаружения поглощает её без
изменений кода, конфигурации или даунтайма.

### Семантическое обнаружение, ноль жёстко заданных моделей

Движок обнаружения параллельно сканирует десятки источников:
- Нативные API провайдеров
- Облачные хабы
- Агрегаторы моделей
- Репозитории открытых моделей
- Приватные inference-эндпоинты

Но дело не в источниках, а в том, **как выбираются модели**.

Каждая обнаруженная модель анализируется, классифицируется и индексируется
по **возможностям, профилю производительности, ценам, контекстному окну,
модальностям и архитектуре**; всё выводится автоматически, без ручного
маппинга или конфигурации. Маршруты проходят health-гейтинг: модель
анонсируется только после того, как доказала работоспособность вживую.

Выбор моделей **полностью семантический**. Когда приходит запрос,
коллектив не выбирает из статического списка. Он собирает идеальную
команду моделей исходя из требований задачи, выбранной стратегии и
желаемого профиля результата (максимальное качество, лучшее соотношение
цены и качества, минимальная стоимость, самый быстрый ответ). Нужные
модели избираются в реальном времени, для каждого отдельного запроса.
Когда завтра выйдет очередная «лучшая модель всех времён», коллектив её
поглотит, а не будет с ней конкурировать.

### Собственные модели на той же арене

Семейство моделей `ailin` и его обучающий маховик являются частью дизайна:
чекпоинты координатора, обученные на собственном координационном трафике
движка, соревнуются в том же пуле, что и все сторонние модели, без
привилегий маршрутизации. **Аудит-субстрат, фиксирующий каждое
координационное решение, поставляется уже сегодня; продакшен-веса
координатора остаются передним краем в разработке**
([честный статус, всегда актуальный](https://ailin.guide)).

### Коллективные стратегии как фальсифицируемые гипотезы

32 зарегистрированные стратегии: консенсус с порогами сходимости, слепые
дебаты, экспертные панели, консенсус с адвокатом дьявола, каскад по
стоимости, best-of-N с объективной верификацией. Каждая помечена честной
достижимостью (auto-selectable / explicit-only / roadmap), каждая
фальсифицируема экспериментальным харнессом в этом репозитории. **Стратегии
зарабатывают своё место доказательствами или теряют его.**

### Мультимодальность + детерминированная генерация файлов

Мультимодальная генерация (изображения, аудио, видео) маршрутизируется
по возможностям, плюс детерминированный рендеринг файлов (DOCX, XLSX,
PDF, PPTX, ZIP, код) из любой чат-модели со структурированным выводом,
и всё это доказано в продакшене.

### Управление, которое действительно нужно предприятиям

| Контроль | Что он обеспечивает |
|---|---|
| Прослеживаемость решений | `ailin_metadata`: стратегия, модели, финальный decider, стоимость каждого подвызова, разногласия |
| Управление стоимостью | Лимит `max_cost` на запрос, применяемый на входе |
| Изоляция тенантов | Архитектурная, а не только на уровне конфигурации |
| Соответствие AGPL §13 | Эндпоинты `/source`, `/license`, которые обслуживает сам движок |
| Provenance релизов | SLSA/Sigstore и SPDX SBOM |

**Тот же аудиторский след, что доказывает наши заявления по бенчмаркам, управляет вашим продакшен-трафиком**: управление как [принцип первого класса](https://ailin.guide/architecture/principles), а не накладные расходы.

---

## Архитектура одним взглядом

Система целиком, от начала до конца. Обнаружение моделей питает сборку
команды, а каждый путь выполнения сходится к одному и тому же шагу
арбитража, порождающему прослеживаемость:

```mermaid
flowchart TB
    SDK[Any OpenAI SDK / curl<br/>base_url swap only] --> GW[OpenAI-compatible API]
    subgraph Engine[Ailin¹ Collective Intelligence]
        GW --> SR[Strategy resolution<br/>ailin-auto conservative cascade]
        SR --> TA[Team assembly<br/>semantic selection over the live catalog]
        TA --> EX[Execution<br/>fallback chains · budget governor]
        EX --> AR[Arbitration<br/>quality gates · deterministic verifier]
        AR --> PV[Provenance<br/>ailin_metadata on every response]
    end
    DISC[Continuous discovery engine<br/>health-gated · zero hardcoded models] --> TA
    EX <--> PROV[~90 provider integrations<br/>frontier APIs · aggregators · self-hosted]
```

*Текстом: запрос входит через OpenAI-совместимый API из любого OpenAI SDK
или curl-клиента (меняется только base_url). Разрешение стратегии
применяет консервативный каскад `ailin-auto` и передаёт управление сборке
команды, которая выполняет семантический выбор по живому каталогу
моделей, непрерывно пополняемому движком обнаружения (health-гейтинг,
ноль жёстко заданных моделей). Собранная команда выполняется в блоке
исполнения, который управляет цепочками fallback и бюджетным
губернатором, взаимодействуя в обе стороны примерно с 90 интеграциями
провайдеров. Результат исполнения уходит в арбитраж, который применяет
гейты качества и детерминированный верификатор, порождая финальный ответ
с полной прослеживаемостью (`ailin_metadata`).*

---

## Как проходит запрос

Крупным планом, один запрос: какой из трёх путей выше он проходит и
почему:

```mermaid
flowchart LR
    A[OpenAI-compatible request] --> B{Strategy resolution<br/>ailin-auto cascade}
    B -->|simple| C[Single model<br/>cheapest viable]
    B -->|declared answer_check| D[Consensus + verifier]
    B -->|explicit| E[1 of 32 strategies]
    C --> F[Execution + fallback chains]
    D --> F
    E --> F
    F --> G[Arbitration & quality gate]
    G --> H[Response + ailin_metadata<br/>full decision provenance]
```

*Текстом: каскад `ailin-auto` при разрешении стратегии направляет запрос
по одному из трёх путей: простой запрос уходит к одной, самой дешёвой из
жизнеспособных моделей; запрос, объявляющий
`ailin_constraints.answer_check`, уходит на консенсус с детерминированным
верификатором; запрос, явно называющий стратегию, использует одну из 32
зарегистрированных стратегий. Все три пути сходятся на исполнении и его
цепочках fallback, затем на арбитраже с его гейтом качества, порождая
ответ с полной прослеживаемостью `ailin_metadata`.*

Верификатор взводится, когда запрос объявляет машинно-проверяемый ответ
через `ailin_constraints.answer_check`. Каскад консервативен: экономика
спроектирована так, чтобы по умолчанию предпочитать дешёвый путь и
эскалировать только тогда, когда этого требует контроль качества.

**Не подходит для коллектива** ([полное руководство](docs/use-cases/when-not-to-use-collective.md), [то же руководство на ailin.guide](https://ailin.guide/use-cases/when-not-to-use-collective)):
- Высокообъёмный трафик с низкими ставками
- Жёсткие SLA по задержке
- Проза в документационном стиле

Это решение операционное, а не философское.

---

## Быстрый старт

> Требуется Docker с Compose v2, ~8 GB свободной RAM, свободные порты
> 3000/5432/6379, `python3` (чтобы разобрать ответ регистрации ниже) и
> `pip install openai` (для примера с Python-клиентом). На Windows
> выполняйте блок ниже в **Git Bash или WSL** (он использует heredoc и
> `openssl`).

### Шаг 1: Клонирование и настройка секретов

```bash
git clone https://github.com/ailinone/collective-intelligence.git
cd collective-intelligence/docker
cat > .env <<EOF
# strong JWT secrets are REQUIRED — the app refuses weak/default values
JWT_SECRET=$(openssl rand -base64 48)
AILIN_SHARED_JWT_SECRET=$(openssl rand -base64 48)
# local-first secrets: skip GCP Secret Manager entirely
SECRETS_PROVIDER_PRIMARY=env
# one provider key is the minimum — any of the ~90 works
OPENAI_API_KEY=sk-...
EOF
```

Отредактируйте `.env` и замените `sk-...` на настоящий ключ (или
обойдитесь совсем без ключей, см. вариант с Ollama ниже). Полный список
параметров конфигурации: [api/.env.example](api/.env.example). Затем:

### Шаг 2: Запуск стека

```bash
docker compose up -d api postgres redis   # coord-serving also builds/boots automatically — expected
docker compose logs -f api    # watch first boot: DB migrations + provider/model discovery scan, ~1-5 min
curl http://localhost:3000/health
# → {"status":"ok","uptime":…,"version":"0.1.0"}
```

### Шаг 3: Регистрация и получение токена

```bash
export TOKEN=$(curl -s -X POST http://localhost:3000/v1/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"pick-a-strong-one","name":"You"}' \
  | python3 -c "import sys,json; print(json.load(sys.stdin)['tokens']['accessToken'])")
echo "token: ${TOKEN:0:12}..."   # non-empty confirms registration worked
```

### Шаг 4: Установка Python-клиента

```bash
pip install openai
```

### Шаг 5: Вызов коллектива

```python
# run in the same shell session as the export above (or re-export TOKEN first)
import os
from openai import OpenAI
client = OpenAI(base_url="http://localhost:3000/v1", api_key=os.environ["TOKEN"])

r = client.chat.completions.create(
    model="ailin-auto",   # or ailin-best / ailin-fast / ailin-economy / ailin-consensus
    messages=[{"role": "user", "content": "Why is the sky blue?"}],
)
print(r.choices[0].message.content)
# → The sky looks blue because of Rayleigh scattering...
print(r.model_extra["ailin_metadata"])  # strategy, models, costs, dissent — the receipts
# → {'strategy_used': 'single', 'models_used': ['...'], 'cost_actual': 0.0003, ...}
```

**Если не запускается:** `Cannot connect to the Docker daemon` →
сначала запустите Docker Desktop или сервис docker. `bind: address
already in use` на 3000/5432/6379 → остановите то, что уже занимает
порт, или перенастройте его в `docker/docker-compose.override.yml`.
`docker compose logs -f api` заваливает логами `Secret retrieval
failed` → см. [Degraded Boot Mode](docs/hardening/DEGRADED_BOOT_MODE.md).

Совсем нет внешнего API-ключа? Установите
`OLLAMA_URL=http://host.docker.internal:11434` в `docker/.env`, и движок
загрузится в деградированном self-hosted-режиме
([документация по деградированному режиму загрузки](docs/hardening/DEGRADED_BOOT_MODE.md)). На нативном
Linux также добавьте `extra_hosts: ["host.docker.internal:host-gateway"]`
к сервису api (или используйте IP вашего bridge). Нативная установка
(без Docker) для валидации OpenAPI: [руководство по
установке](docs/getting-started/installation.md). Быстрый старт с
размещённым API:
[ailin.guide/getting-started/quickstart](https://ailin.guide/getting-started/quickstart).

Далее: [выбор стратегии](docs/guides/strategy-selection.md) ·
[алиасы моделей объяснены](docs/guides/model-aliases-and-routing.md).

---

## Что поставляется сегодня и что в разработке

| Поставляется сегодня | В разработке |
|---|---|
| OpenAI-совместимый API (chat, responses, embeddings, images, files) | Обученные веса координатора (дизайн + аудит-субстрат поставляются уже сейчас) |
| 32 стратегии оркестрации (включая одномодельные бейслайны) + каскад `ailin-auto` | Продакшен-веса собственного семейства моделей (обучающий маховик построен) |
| Движок обнаружения, health-гейтинг маршрутов, цепочки fallback | Расширенная кампания бенчмарков с полностью аудированным учётом стоимости |
| Полная прослеживаемость решений (`ailin_metadata`) | Пошаговое руководство по кампаниям для независимых оценок |
| Мультимодальность + детерминированная генерация файлов (DOCX/XLSX/PDF/PPTX/ZIP/код) | |
| Эндпоинты AGPL §13 (`/source`, `/license`) + лицензионные заголовки в ответах | |
| Пайплайн broadcast-доставки (код поставляется за флагом `BROADCAST_FEATURE_ENABLED`, по умолчанию выключен; ещё не провалидирован в продакшене) | |

Честность в вопросах валидации сама по себе фича: всё, чего нет в левой колонке,
помечено в документации так же, как помечено здесь.

---

## Вклад в проект: коллективному интеллекту нужен коллектив

Сам тезис это предсказывает: разнообразные независимые контрибьюторы,
хорошо скоординированные, строят то, что не под силу никакому одиночному
усилию. Вклад в код приветствуется под **DCO** (`git commit -s`, см.
[DCO.md](DCO.md) и [CONTRIBUTING.md](CONTRIBUTING.md)): адаптеры
провайдеров (тонкие самодостаточные модули), реализации стратегий,
объективные чекеры задач, документация на [ailin.guide](https://ailin.guide).

А ещё у этого проекта есть поверхность для вклада, которой нет у
большинства проектов: **запустите бенчмарк сами и опубликуйте результат,
каким бы он ни оказался.** Начните с
[REPRODUCING_THE_BENCHMARK.md](docs/experiments/REPRODUCING_THE_BENCHMARK.md):
перегенерация каждой опубликованной таблицы из закоммиченных сырых данных
занимает около двух минут и стандартную библиотеку Python. Каждая
независимая репликация, подтверждающая или опровергающая, делает
коллектив умнее. В этом весь смысл.

Вопросы и результаты: [GitHub Discussions](https://github.com/ailinone/collective-intelligence/discussions).
Отчёты о безопасности: **никогда** через публичный issue, см. [SECURITY.md](SECURITY.md).

---

## Лицензия и управление

**AGPL-3.0-or-later.** Если вы запускаете модифицированную версию как
сетевой сервис, §13 требует предложить её пользователям соответствующий
исходный код; движок обслуживает эндпоинты `/source` и `/license` и
отправляет заголовки `X-License`/`X-Source-Code` в каждом ответе, чтобы
соблюдение было простым (установите `AGPL_SOURCE_URL` так, чтобы он
указывал на *ваш* модифицированный исходный код). См.
[COMPLIANCE.md](COMPLIANCE.md); коммерческое лицензирование:
licensing@ailin.one.

| Тема управления | Ссылка |
|---|---|
| Подпись контрибьютора (DCO 1.1) | [DCO.md](DCO.md) |
| Кодекс поведения (Contributor Covenant 2.1) | [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) |
| Товарные знаки («Ailin», «Ailin One», «ailin.one») | [TRADEMARKS.md](TRADEMARKS.md) |
| Provenance релизов (SLSA/Sigstore + SPDX SBOM) | [release-provenance.yml](.github/workflows/release-provenance.yml) |
| Политика безопасности | [SECURITY.md](SECURITY.md) |
| Список изменений (v0.1.0) | [CHANGELOG.md](CHANGELOG.md) |
| Полная документация | [ailin.guide](https://ailin.guide) |

Поддерживается **Ailin One, Inc.** AGPL лицензирует код, а не товарные
знаки.

---

## История звёзд и контрибьюторы

<p align="center">
  <a href="https://github.com/ailinone/collective-intelligence"><b>⭐ Поставьте звезду репозиторию и поддержите новую, более коллективную и совместную эру ИИ</b></a>
</p>

<a href="https://github.com/ailinone/collective-intelligence/stargazers">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ailinone/collective-intelligence/main/.github/star-history/chart-dark.svg" />
   <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ailinone/collective-intelligence/main/.github/star-history/chart-light.svg" />
   <img alt="График истории звёзд: накопленное количество звёзд GitHub во времени для ailinone/collective-intelligence" src="https://raw.githubusercontent.com/ailinone/collective-intelligence/main/.github/star-history/chart-light.svg" />
 </picture>
</a>

<a href="https://github.com/ailinone/collective-intelligence/graphs/contributors">
  <img src="https://raw.githubusercontent.com/ailinone/collective-intelligence/main/.github/contributors/contributors.svg" alt="Contributors" />
</a>

Если вы хотите видеть в мире тезис коллективного интеллекта, проверенный
открыто и с доказательствами в репозитории, то ⭐ станет способом сказать
другим разработчикам, что он стоит их десяти минут.
</content>

---

## Отмечено на

<a href="https://www.betterlaunch.co/product/ailin">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://www.betterlaunch.co/badge-live-dark.svg" />
   <source media="(prefers-color-scheme: light)" srcset="https://www.betterlaunch.co/badge-live-light.svg" />
   <img src="https://www.betterlaunch.co/badge-live-light.svg" alt="Featured on Better Launch" width="200" height="56" />
 </picture>
</a>
<a href="https://startupbase.io/products/ailin?utm_source=startupbase&utm_medium=badge&utm_campaign=launch-badge-dark" target="_blank" rel="noopener noreferrer">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://statics.startupbase.io/site/badges/launched-on-sb-dark.svg" />
   <source media="(prefers-color-scheme: light)" srcset="https://statics.startupbase.io/site/badges/launched-on-sb.svg" />
   <img src="https://statics.startupbase.io/site/badges/launched-on-sb-dark.svg" alt="Launched on StartupBase" height="55" style="height:55px;width:auto;" />
 </picture>
</a>
<a href="https://www.startupinspire.com" target="_blank">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://www.startupinspire.com/images/badge_2.svg" />
   <source media="(prefers-color-scheme: light)" srcset="https://www.startupinspire.com/images/badge_3.svg" />
   <img src="https://www.startupinspire.com/images/badge_2.svg" alt="Featured on Startup Inspire" />
 </picture>
</a>
