# WorkLife Calendar Features

## 📅 Schedule & Weather

- **Day / Week / Month** calendar with Drag & Drop — move tasks between days and adjust time ranges.
- Natural-language quick task add (`Quick Add`): *“! tomorrow 14:00 submit project @Work”* automatically sets the date, time, project, and priority.
- Subscribed **ICS calendars** (holidays, birthdays) and **“My events”** right in the schedule with custom colors.
- Flexible card display (time, status, priority, work/linked-note badges, deadline, overdue, description, current time indicator).
- **Weather** in the calendar grid and detail view — 4 providers (**Open-Meteo** keyless, **OpenWeatherMap**, **WeatherAPI**, **Visual Crossing**), plus date/weather in the status bar.

## ✅ Tasks, Projects & Kanban

- **Tasks section:** collapsible, resizable **projects panel** with a nested tree (drag & drop to reorder and nest), progress bar, instant search, **All tasks** / **By time ↔ By priority** modes, and compact cards with project, priority (`P1`/`P2`/`P3`), date, linked note, checklist, description, and actions menu.
- **Mini-kanban** with status tabs (`All / To Do / In Progress / Paused / Done / Not done`), check-to-complete, and click-to-undo via the checkmark.
- **Custom Kanban boards:** project-bound boards with custom columns (status-mapped or free-form), per-column auto-start timer rules, search, date filter, and drag & drop between columns.
- **Live work timer:** start, pause, and resume from a task card; survives Obsidian restarts and compares estimated vs. actual time.
- **Recurring tasks:** daily, weekly (with selectable days), and monthly; when editing or deleting a series, you can choose only this occurrence or the entire series (deleted occurrences are tombstoned and won't be recreated).
- **Overdue task carry-over** to the next day (can be disabled in settings).
- **Work tasks with an hourly or daily rate** (with overtime threshold and multiplier) and a **“Time logs”** journal (`Today / Yesterday / All`).

### Smart free slots (AI mode)

Tasks without a time stay untimed by default. If you explicitly ask to pick a slot (for example, *“Buy milk next Thursday, pick a free slot, 1 hour”*), the plugin places the task in the first conflict-free window (09:00–21:00, 30-minute steps) and previews the time before confirmation.

## ⚖️ Habits & Weight

- **Habits:** daily, weekly (with selectable days), and monthly habits, daily goals (`X/Y`), streaks, daily progress bar, click-to-complete and undo via the checkmark, and support for an auto-completed workout streak habit.
- **Weight tracker:** daily entries, goal progress, chart of raw values and moving averages (MA 7 / MA 30), plus quick logging from the greeting widget.

## 💰 Finances

Unified section with four tabs (planned and actual figures kept separate):

| Tab | What's included |
| :--- | :--- |
| **Budget** | Monthly plan (estimates only): planned income, allocation, rules. **Does not affect actuals** |
| **Piggy bank** | Savings goals, contributions, and rollover |
| **Income** | Earnings from tasks (hours × rate / daily rate + overtime), additional income sources, and categories |
| **Expenses** | Actual spending, categories, text-based expense parsing (manual or AI-assisted), and piggy bank contributions |

- **Currency:** `₽`, `$`, `€`, `£`, `₸`, `₴`, `₺`, `¥`, `₮`, `₾`, `₿`, or custom text.
- **Monthly and yearly summaries:** export to **Markdown** (a note) or **Excel (.xls)** for a **month** or **year** (7 sheets: summary, income, expenses, by category, by day, piggy bank, budget plan + a “Tips” sheet when AI is enabled).

> **Important note on cloud sync:** financial data in `calendar-data/` is stored unencrypted. See [docs/sync.md](sync.md) for details.

## 📊 Analytics

Five analytics tabs:
- **Weight:** weight trends and moving averages.
- **Habits:** monthly history, **year heatmap**, and per-habit cards.
- **Tasks:** completion rate (`Done / In Progress / Not done`) and task completion history.
- **Time:** weekday productivity, project breakdown, and time logs.
- **Finance:** income vs. expenses, category breakdown, and trends.
