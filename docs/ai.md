# AI (Ollama / LM Studio / OpenAI)

AI features work on desktop (hidden on mobile). Local backends process data entirely on your computer; cloud providers are opt-in.

## Supported providers

| Provider | Default endpoint | API key |
| :--- | :--- | :--- |
| **Ollama** | `http://localhost:11434` | Not required |
| **LM Studio** | `http://localhost:1234/v1` | Optional (OpenAI-compatible) |
| **OpenAI / compatible** | `https://api.openai.com/v1` | Required (`Bearer`) |

- **One or two models:** use a single model for everything or split roles — a main model (chat, summaries, workouts) and a fast lightweight model for structured JSON parsing (tasks, quick add, subtasks, expenses).
- **Chat settings:** `temperature`, `top_p`, token limit, Ollama context size (`num_ctx`), custom system prompt, and reasoning (thinking) display for supported models.

## What AI can do

- **Tasks:** extract tasks from notes (right-click a `.md` → *AI Tools*), split into subtasks, generate descriptions, multi-task input with preview, and smart free-slot selection on request.
- **Notes:** summarize a folder or selected notes in 5 styles — **Brief / Detailed / Bullets / Executive / Custom** (produces a unified summary preserving names, dates, and numbers).
- **Schedule (AI actions):** period summaries, workload assessment with preview-and-confirm (**Apply recommendations**), and natural-language commands (“move ‘Home’ project tasks by one day”). Any changes are shown in advance as an operation plan.
- **AI chat (Ask AI):** conversation in the context of a note or folder with chat history, 3 styles (*Open / Brainstorm / Advisor*), token counter (prompt/reply), and selection toolbar (*Explain* / *Make task*).
- **Finances & workouts:** expense parsing from text, budget forecasting, tips in MD/Excel summaries, and workout plan generation (accounting for equipment and static hold duration).

## Chat tools & web search

- **Web search (`🌐 Web`):** optional plugin-side search (DuckDuckGo → Wikipedia) and `fetch_page` text extraction (protected against SSRF and internal network requests). Full note texts are never sent to search engines.
- **Tools (`🔧 Tools`):** the model can manage tasks and Kanban boards, create/append/edit/rename/delete notes and frontmatter, work with checklists, summarize notes, browse calendar events, and open daily notes. Each tool can be enabled or disabled individually in the **Tools** modal.

## Voice input (Experimental)

Built-in microphone button in the AI chat with three engines:

1. **Vosk (WASM):** fully offline speech recognition (`ru` / `en`) with model caching after the first download.
2. **Local `whisper-server` (desktop):** OpenAI-compatible local `whisper.cpp` server. Includes optional one-click installation on Windows with SHA-256 verification of the official archive.
3. **Built-in WASM Whisper (optional):** offline engine powered by `transformers.js` with caching after the first download.

## Privacy & security

- Requests go to the endpoint you configure (default `http://localhost:11434`).
- Only the content needed for the current action is sent to the model; secrets from settings (GitHub token, weather/AI API keys, LAN token) are never included in prompts.
- When using a cloud or remote server, note, task, and chat contents are processed on the provider's side — keep a local server for private data.

**Settings:** *Settings → AI (Ollama)*.
