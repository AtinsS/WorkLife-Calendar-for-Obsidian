# Notifications

## Delivery channels

| Channel | What it covers |
| :--- | :--- |
| **Local (browser)** | Reminders N minutes before a task, overdue tasks, exceeded time estimates, deadlines, and events from ICS subscriptions / “My events” (configurable N days/hours in advance and a separate hour for all-day events). |
| **Phone (`ntfy.sh`)** | Mirrors reminders and daily digests to your phone even when Obsidian is closed, with built-in history/diagnostics and test buttons in settings. |

## Setting up ntfy.sh

1. Install the [ntfy.sh](https://ntfy.sh/) app on your phone.
2. Enable **Send to ntfy.sh** in plugin settings and set a topic (you can enable automatic random UUID generation).
3. Subscribe to that topic in the ntfy app.

## Scheduled push & daily digest

- **Scheduled push:** queued up to 3 days ahead when Obsidian opens with `X-Sequence-ID` deduplication and arrive on time even when Obsidian is closed (can be disabled on secondary devices to avoid duplicates).
- **Daily digest:** sends a day summary (weather, habits, tasks) at the configured time — as a scheduled push or only while Obsidian is open. Publishing `digest` to your ntfy topic while Obsidian is open triggers an immediate ad-hoc summary.

> **Security & privacy:** use a unique random topic (UUID) so others cannot subscribe to your notifications. Reminders and digests transmit task titles, habit names, and the weather summary through the `ntfy.sh` server.
