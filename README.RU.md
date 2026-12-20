# WorkLife Calendar for Obsidian

> Умный календарь, трекер задач, Канбан и привычек, учёт времени, ИИ и финансовый планировщик — всё в одном связанном пространстве для Obsidian.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Obsidian](https://img.shields.io/badge/Obsidian-7C3AED?logo=obsidian&logoColor=white)](https://obsidian.md)
[![UI: Svelte](https://img.shields.io/badge/UI-Svelte-FF3E00?logo=svelte&logoColor=white)](https://svelte.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

[**Документация**](docs/ru/features.md) · [**English README**](README.md) · [**Сообщить об ошибке**](https://github.com/AtinsS/WorkLife-Calendar-for-Obsidian/issues)

---

## 💡 Зачем это

Задачи, календарь, учёт времени и финансы обычно живут в разных приложениях.
WorkLife Calendar связывает их в Obsidian: **задача → календарь → таймер → доход → аналитика и заметки**.

## 🚀 Кому подойдёт

Фрилансерам, разработчикам, студентам и всем, кто устал от десятка разрозненных приложений и хочет держать планы, время и финансы в одном окне Obsidian.

## ✨ Возможности

| Раздел | Что внутри |
| :--- | :--- |
| **📅 Расписание и погода** | День / неделя / месяц, Drag & Drop, умный ввод задач, 4 провайдера погоды, ICS-подписки и «Мои события» |
| **✅ Задачи и Канбан** | Дерево проектов, мини-канбан, настраиваемые Канбан-доски, повторы, живой таймер, умные свободные слоты |
| **⏱ Время и доход** | Живой таймер × часовая или дневная ставка (с переработками) → авторасчёт дохода и логи времени |
| **⚖️ Привычки и вес** | Привычки (день / неделя / месяц), цели, стрики, график веса |
| **💰 Финансы** | План бюджета, копилка, доходы и расходы, сводки за месяц/год в Markdown и Excel (.xls) |
| **📊 Аналитика** | 5 вкладок: вес, привычки + годовая тепловая карта, выполнение задач, время и проекты, финансы |
| **🔔 Уведомления** | Локальные напоминания на ПК + отложенные push и дайджесты дня на телефон через ntfy.sh |

Подробный обзор → [docs/ru/features.md](docs/ru/features.md)

## 🤖 ИИ  (Ollama / LM Studio / OpenAI)

По умолчанию работает локально (Ollama / LM Studio) или с OpenAI-совместимыми API, с поддержкой одной или двух моделей по ролям. Извлекает задачи, делает саммари заметок, выполняет команды в расписании, ведёт чат с веб-поиском и настраиваемыми инструментами, разбирает расходы, составляет планы тренировок и поддерживает встроенный **голосовой ввод** (Vosk / Whisper).

Провайдеры, тулколы, голосовой ввод и приватность → [docs/ru/ai.md](docs/ru/ai.md)

## 📦 Установка

**Из каталога Obsidian (рекомендуется):**
Откройте **Настройки → Сторонние плагины → Обзор**, найдите **WorkLife Calendar**, нажмите **Установить** и **Включить**.

Другие способы (BRAT, вручную) → [docs/ru/install.md](docs/ru/install.md).

> Требуется **Obsidian 1.13.0+**. Работает на десктопе и мобильных (ИИ — только на десктопе).


## 📚 Документация

- [Установка и настройка](docs/ru/install.md)
- [Подробный обзор возможностей](docs/ru/features.md)
- [ИИ (Ollama / LM Studio / OpenAI)](docs/ru/ai.md)
- [Синхронизация, Gist, LAN и ICS-календари](docs/ru/sync.md)
- [Уведомления и ntfy.sh](docs/ru/notifications.md)
- [Виджеты в заметках (`dashboard` / `hello`)](docs/ru/widgets.md)

> **Про облачную синхронизацию:** финансовые данные в `calendar-data/` хранятся в открытом виде — подробнее в [docs/ru/sync.md](docs/ru/sync.md).

---

## ☕ Поддержка

Если плагин экономит вам время, можно [угостить автора кофе на Boosty](https://boosty.to/atins/donate) или поставить ⭐ репозиторию.

## 🐛 Issues и баг-репорты

Нашли баг или есть идея? [Откройте issue на GitHub](https://github.com/AtinsS/WorkLife-Calendar-for-Obsidian/issues), указав версию Obsidian, версию плагина, шаги воспроизведения и ошибки консоли (`Ctrl+Shift+I`).

## 📄 Лицензия

MIT — в основе проекта лежит [obsidian-calendar-plugin](https://github.com/liamcain/obsidian-calendar-plugin) от Liam Cain. Сторонние лицензии перечислены в [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
