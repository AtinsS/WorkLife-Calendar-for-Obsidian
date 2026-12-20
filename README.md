# WorkLife Calendar for Obsidian

> Smart calendar, task, Kanban & habit tracker, time tracking, local AI, and finance planner — all in one connected workspace for Obsidian.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Obsidian](https://img.shields.io/badge/Obsidian-7C3AED?logo=obsidian&logoColor=white)](https://obsidian.md)
[![UI: Svelte](https://img.shields.io/badge/UI-Svelte-FF3E00?logo=svelte&logoColor=white)](https://svelte.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

[**Docs**](docs/features.md) · [**Русский README**](README.RU.md) · [**Report an Issue**](https://github.com/AtinsS/WorkLife-Calendar-for-Obsidian/issues)

---

## 💡 Why this exists

Tasks, calendar, time tracking, and finances usually live in separate apps.
WorkLife Calendar connects them in Obsidian: **task → calendar → timer → income → analytics and notes**.

## 🚀 Who it's for

Freelancers, developers, students, and anyone tired of juggling a dozen separate apps who wants to keep plans, time, and finances in one Obsidian window.

## ✨ Features

| Area | What's included |
| :--- | :--- |
| **📅 Schedule & Weather** | Day / week / month, drag & drop, smart quick add, 4 weather providers, ICS subscriptions & "My events" |
| **✅ Tasks & Kanban** | Project tree, mini-kanban, custom Kanban boards, recurring tasks, live timer, smart free slots |
| **⏱ Time & Income** | Live timer × hourly or daily rate (with overtime) → automatic earnings & time logs |
| **⚖️ Habits & Weight** | Habits (daily / weekly / monthly), goals, streaks, weight chart |
| **💰 Finances** | Budget plan, piggy bank, income & expenses, monthly/yearly summaries in Markdown and Excel (.xls) |
| **📊 Analytics** | 5 tabs: weight, habits + year heatmap, task completion, time & projects, finance |
| **🔔 Notifications** | Local desktop reminders + scheduled phone push & daily digests via ntfy.sh |

Full feature overview → [docs/features.md](docs/features.md)

## 🤖 AI (Ollama / LM Studio / OpenAI)

Runs locally by default (Ollama / LM Studio) or with OpenAI-compatible APIs, supporting one or two role-based models. Extracts tasks, summarizes notes, executes schedule commands, chats with web search and configurable tools, parses expenses, builds workout plans, and includes built-in **voice input** (Vosk / Whisper).

Providers, tool calls, voice input, and privacy → [docs/ai.md](docs/ai.md)

## 📦 Installation

**From the Obsidian catalog (recommended):**
Open **Settings → Community plugins → Browse**, search for **WorkLife Calendar**, click **Install** and **Enable**.

Other methods (BRAT, manual) → [docs/install.md](docs/install.md).

> Requires **Obsidian 1.13.0+**. Works on desktop and mobile (AI is desktop-only).

## 📚 Documentation

- [Installation & setup](docs/install.md)
- [Full features overview](docs/features.md)
- [AI (Ollama / LM Studio / OpenAI)](docs/ai.md)
- [Sync, Gist, LAN & ICS calendars](docs/sync.md)
- [Notifications & ntfy.sh](docs/notifications.md)
- [Note widgets (`dashboard` / `hello`)](docs/widgets.md)

> **Cloud sync note:** financial data in `calendar-data/` is stored unencrypted — see [docs/sync.md](docs/sync.md) for details.

---

## ☕ Support

If the plugin saves you time, you can [buy the author a coffee on Boosty](https://boosty.to/atins/donate) or give the repo a ⭐.

## 🐛 Issues & bug reports

Found a bug or have an idea? [Open an issue on GitHub](https://github.com/AtinsS/WorkLife-Calendar-for-Obsidian/issues) with your Obsidian version, plugin version, steps to reproduce, and any console errors (`Ctrl+Shift+I`).

## 📄 License

MIT — based on [obsidian-calendar-plugin](https://github.com/liamcain/obsidian-calendar-plugin) by Liam Cain. Third-party licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
