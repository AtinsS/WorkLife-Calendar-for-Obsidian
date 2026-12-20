# Sync & Integrations

## Vault storage (`calendar-data/`)

The plugin stores tasks, projects, habits, weight, finances, events, and AI chats as separate JSON files in the `calendar-data/` folder at the vault root (with checksums and automatic `*.sync-conflict-*` cleanup for Syncthing). Enabling **“Save data to vault”** makes this format work with **Obsidian Sync**, **Remotely Save**, and **Syncthing**.

> **Warning — financial data:** when syncing your vault to the cloud, income and expense data in `calendar-data/` is stored unencrypted. Use generic project names or exclude `calendar-data/` from cloud sync.

## Direct sync with the WorkLife app (LAN) (Need the app? Message @ravenlife on Telegram — currently Android-only and in Russian)

Optional local HTTP server on desktop (`/wl-sync/v1`) for direct sync between Obsidian and your phone over your local network or Tailscale with authentication.

## External calendars (Google Calendar, Apple Calendar, Outlook)

1. Create a [GitHub Personal Access Token](https://github.com/settings/tokens) (classic) with the `gist` scope.
2. Paste the token into *Settings → Sync & integrations* and click **“Sync”**.
3. The plugin creates a private Gist with an `.ics` file and provides a subscription URL to add to Google Calendar or any other calendar app by URL.
4. When auto-sync is enabled, the Gist updates automatically when tasks change.

## Calendar subscriptions (ICS) & “My events”

- **ICS subscriptions:** connect `.ics` feeds (holidays, birthdays, etc.) with color selection, individual or batch refresh, and offline caching. Includes a built-in “Russian holidays” preset.
- **“My events”:** create custom events directly in the plugin (title, all-day, date/range, time, color, description, location) via the “＋ Event” button in the schedule.
- **Event reminders:** separate settings for advance reminders (N days/hours before) and the notification hour for all-day events — see [Notifications](notifications.md).
