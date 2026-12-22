<p align="center"><img src="assets/inkling-card.jpg" alt="inkling" width="480"></p>
<p align="center"><em>free intelligence for all</em></p>
<p align="center">Say hello: <a href="mailto:hello@inkling.free">hello@inkling.free</a></p>
<p align="center"><a href="https://buymeacoffee.com/inklingfree"><img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-inklingfree-FFDD00?logo=buymeacoffee&amp;logoColor=black" alt="Buy me a coffee"></a></p>

# inkling

A personal assistant that lives in WhatsApp, for its owner. You text it the way you'd text a friend, and it texts
back. Each person gets their own private conversation, memory and connected accounts.

> **It runs on its own spare WhatsApp number as a linked device, and thinks with OpenAI's models.**
>
> The models are plug and play: OpenAI directly, or any server that speaks OpenAI's Responses API work too (see
> [Models](#1-the-models)). It runs anywhere that keeps a Bun process going, and `docker compose up` gets you
> started (see [Hosting](#4-hosting-it)).

inkling is self-hosted: you run your own copy, with your own model provider, Google and WhatsApp accounts. It only
ever replies to people on your list.

> **Heads up:** inkling connects to WhatsApp through [Baileys](https://github.com/WhiskeySockets/Baileys), an
> unofficial library that links to WhatsApp the way WhatsApp Web does. It is not an official WhatsApp API,
> WhatsApp's terms don't allow unofficial clients, and numbers used this way can be banned. **Use a spare number**,
> never one you can't afford to lose, and keep usage personal and low volume.

> **You're responsible for your copy.** Whoever runs inkling is responsible for the data it holds and for using it
> lawfully and with the consent of the people it talks to. It comes with no warranty. See the [Disclaimer](#disclaimer).

## What it can do

- **Chat** in a private chat, texting short and in the sender's style (no em dashes), with memory (`/memory`).
  Slow requests get a fitting emoji reaction within a second or two, then the answer. Saved notes carry the date
  they were saved (newer wins) and are tidied once a day; older messages are summarised into a running recap and can
  be searched ("what was that dentist called?").
- **See photos and understand voice notes** (Qwen3 ASR 1.7B on OpenRouter by default, with a per-person language
  hint, or gpt-4o-transcribe with `INKLING_TRANSCRIBE_PROVIDER=audio`). With an ElevenLabs key
  (`INKLING_ELEVENLABS_API_KEY`), a short reply to a voice note comes back as a voice note, and spoken reminders use
  that voice. A voice note that can't be transcribed (no `OPENROUTER_API_KEY`, say) gets a short message in the chat
  saying what to set.
- **Reminders** ("remind me at 6", "every Monday at 9"; urgent ones also arrive as a spoken voice note), WhatsApp
  **polls**, and emoji reactions.
- **Google**, with several accounts per person (`/connect google`, `/google`, `/disconnect google [email]`): search
  and read Gmail and save drafts; find and read Drive files (Docs, Sheets, Slides), make and add to Docs and Sheets,
  and manage Google Tasks; see, add and change Calendar events ("add the location", "move it to 12"); Google Calendar
  "add to calendar" links; Google invites by email; and emails from your Gmail.
- **A shell and a code interpreter** (optional, owner only): commands, and real bun scripts that read and write docx
  and xlsx, in a sandbox on the server with a scratch directory of its own for each chat and no way into the code,
  `.env` or `data/` (see [The sandbox](#6-the-sandbox-optional)).
- **Skills**: instructions it can read when a task matches one, kept as a folder per skill in `skills/`, each with a
  `SKILL.md` (see [Skills](#7-skills)).
- **Search** (optional, owner only): the web through Brave's `bx` CLI inside the sandbox, as the `brave-search`
  skill. It needs `INKLING_BRAVE_SEARCH_KEY` and `INKLING_SANDBOX_NETWORK=1`.
- **Lists** (shopping, packing), birthdays and yearly dates, **watches** ("tell me when tickets go on sale"), a daily
  **morning brief**, shared location pins, and a saved address, city, postcode and country so "near me" works.
- **Resends** a photo, GIF, video or sticker from the chat as a fresh message, not "Forwarded".
- **Changes itself** (optional): the owner can ask for a change in a private chat. After a yes, Claude Code makes it
  on GitHub; you get a summary, and after a second yes it's merged and deployed, with an automatic rollback if it
  doesn't come back healthy. "undo that" takes it back out.

Anything that goes out in your name (an email, a calendar invite) or costs money is always shown to you first and
only happens after you reply yes.

## How it works

```
WhatsApp (spare number) ──linked device──▶ inkling (Bun) ──▶ OpenAI (or a compatible server)
                                              │
                                              ├── data/            everything private, encrypted at rest
                                              └── :8787            Google sign-in callback, local-only QR page
```

- One Bun process, run from TypeScript source. No database: per-person files under `data/`,
  encrypted with AES-256-GCM using `INKLING_SECRET_KEY`.
- Each message is one model turn with tools (OpenAI's Responses API, or Chat Completions where the provider speaks
  that instead; `store: false`, so nothing is kept on the provider's side between messages).
- Commands, sign-in links, confirmations and anything that sends are handled in code, never left to the model.
- Scheduled jobs (morning brief, reminders, dates, watches) run inside the same process.

## Setup

You need: Bun 1.2 or newer (or Docker), an account with a model provider (OpenAI recommended), a spare WhatsApp
number on a phone you control, and a computer or server to run it on. Google is optional.

### The quick way: let a coding agent do it

A coding agent such as [Claude Code](https://claude.com/claude-code) can do most of the setup below: the repo's
`AGENTS.md` tells it how inkling fits together. Open it in the cloned repo and paste:

```text
Set up inkling in this repository for me. Read AGENTS.md and README.md first, then follow the README's Setup:
1. Check Bun 1.2+ and run bun install.
2. Create .env from .env.example and generate INKLING_SECRET_KEY with `openssl rand -base64 32`. Ask me for anything
   you can't create yourself (the model provider's keys) and never print secrets back to me.
3. Set up the models (the README's "1. The models"). Recommend the default, OpenAI, and ask me for the key; use
   another compatible server if I ask.
4. Create data/users.json from users.example.json with me as the owner and admin; ask me for names and numbers.
5. Run bun run typecheck, then bun start, and walk me through linking the spare WhatsApp number on its phone.
6. Only if I ask for them: Google sign-in, hosting with a public HTTPS address, self-changes.
Stop and ask me before anything that costs money, sends a message, or changes anything outside this folder.
```

You'll still do a few things yourself: create the accounts (your model provider, and Google Cloud if you want Google), pay for
what you use, and scan the QR code with the spare phone. Expect 30 to 60 minutes the first time.

### 1. The models

Pick one provider with `INKLING_AI_PROVIDER`. **The recommended default is `openai`.**

| `INKLING_AI_PROVIDER` | What it uses | Keys in `.env` | Default models |
| --- | --- | --- | --- |
| **`openai` (recommended)** | OpenAI directly | `OPENAI_API_KEY` | `gpt-5-mini` |
| `compatible` | any server that speaks OpenAI's Responses API: a gateway such as LiteLLM or OpenRouter in front of other models, or a local server | `INKLING_AI_BASE_URL`, `INKLING_AI_API_KEY` | set `INKLING_MODEL` |
| `deepseek` | DeepSeek directly, over Chat Completions | `DEEPSEEK_API_KEY` | `deepseek-flash` |
| `commandcode` | [Command Code's Provider API](https://commandcode.ai/docs/provider), over Chat Completions: open and closed models on one key | `COMMANDCODE_API_KEY` | `deepseek/deepseek-v4.1-flash` |

Change models with `INKLING_MODEL` (chat), for example a cheaper one for everyday messages. On `commandcode` any model
from their catalogue works (`deepseek/deepseek-v4-pro`, `z-ai/glm-5.3-flash`, `Qwen/Qwen3.8-Flash`, ...); the
[models list](https://api.commandcode.ai/provider/v1/models) says which endpoints serve each one.

**What changes with each provider:**

- **Voice notes** are transcribed with OpenRouter's Qwen3 ASR by default (`INKLING_TRANSCRIBE_PROVIDER=openrouter`,
  `OPENROUTER_API_KEY`). `INKLING_TRANSCRIBE_PROVIDER=audio` uses OpenAI's audio models (`gpt-4o-transcribe`)
  instead: with `openai` that's the chat account; with a chat provider that has no audio API (`deepseek`,
  `commandcode`) they go to a separate one, `INKLING_AUDIO_PROVIDER=openai` (default, with `OPENAI_API_KEY`) or
  `=compatible` (with `INKLING_AUDIO_BASE_URL` and `INKLING_AUDIO_API_KEY`). `INKLING_AUDIO_PROVIDER=none` turns the
  audio path off. Spoken replies (`gpt-4o-mini-tts`, or ElevenLabs when its key is set) always use the audio path,
  whichever way transcription goes.
- **`compatible`, `deepseek` and `commandcode`** get plain requests: no reasoning effort, encrypted reasoning, prompt
  cache key or reply verbosity, because a field a server doesn't know fails the whole request. DeepSeek and Command
  Code also get JSON mode instead of a JSON schema for the few replies that ask for one.
- **`deepseek` and `commandcode`** run with thinking off, on every request, with each provider's own switch: DeepSeek's
  `thinking: {"type":"disabled"}` and Command Code's `reasoning_effort: "off"` (it ignores `thinking` and rejects
  `"none"`). `INKLING_EFFORT` doesn't reach them, so the provider's default is never used.
- **`commandcode`** sends a `CommandCode-Session-Id` header on every request, one value per chat, which their API
  requires (a 400 without it since 23 December 2026). `INKLING_SESSION_HEADER` overrides the header name.

### 2. Configure and run

```sh
git clone <your copy of this repo> inkling && cd inkling
bun install
cp .env.example .env              # fill in your model provider's keys and INKLING_SECRET_KEY
openssl rand -base64 32           # use this for INKLING_SECRET_KEY, and back it up
mkdir -p data && cp users.example.json data/users.json
```

Edit `data/users.json` with real names and numbers (digits only, country code first, like `447700900001`). Make
yourself `"owner": true` and `"admin": true`. Edits are picked up without a restart.

```sh
bun start
```

Then open http://localhost:8787/whatsapp **on the same computer** and scan the QR code with the spare phone
(WhatsApp, Settings, Linked devices, Link a device). The page only works from that computer, because whoever scans
it controls the number. Text the spare number from your own phone to say hello.

Only run one copy at a time: two copies on one WhatsApp session keep kicking each other off.

### 3. Google: Gmail, Calendar, Drive, Docs, Sheets, Tasks (optional)

1. In Google Cloud Console, create a project and enable the **Gmail**, **Google Calendar**, **Google Drive**,
   **Google Docs**, **Google Sheets** and **Google Tasks** APIs.
2. Set up the OAuth consent screen (External). inkling asks for `gmail.readonly`, `gmail.compose`,
   `calendar.events`, `drive.readonly`, `drive.file`, `documents`, `spreadsheets` and `tasks`. Point the privacy
   policy URL at a page of your own that says what your copy does with Google data.
3. Publish the app ("In production"). Leaving it in "Testing" makes everyone's connection expire every 7 days.
   Until Google verifies it, people see a "Google hasn't verified this app" warning (they tap Advanced to go on),
   and at most 100 people can ever connect; that cap can't be reset. Tell the people you add that the app is
   unverified and that connecting is at their own risk.
   Going past 100 means Google's verification: free for Calendar, Docs, Sheets and Tasks, but Gmail reading and
   drafts (`gmail.readonly`, `gmail.compose`) and `drive.readonly` are restricted scopes that also need a paid
   security assessment (CASA) every year.
4. Create an OAuth client (type **Web application**) with the redirect URI
   `<INKLING_PUBLIC_URL>/oauth/google/callback`, and put its ID and secret in `.env`.

People then text `/connect google` (or just ask) and get a one-time sign-in link. `http://localhost:8787` only works
on the computer running inkling; for friends' phones, run it somewhere with a public HTTPS address (next step).

### 4. Hosting it

inkling needs a long-lived process and a persistent disk for `data/`. A public HTTPS address is only needed for
Google sign-in.

**With Docker (any server or VPS):**

```sh
cp .env.example .env          # fill it in (step 2), then:
mkdir -p data && cp users.example.json data/users.json
docker compose up -d
docker compose logs -f inkling        # first run: scan the WhatsApp QR code printed here
```

Everything private stays in `./data` on the host. To give it a public HTTPS address, put any reverse proxy in front of
port 8787 (for example `caddy reverse-proxy --from inkling.example.com --to localhost:8787`) and set
`INKLING_PUBLIC_URL` to that address.

**Anywhere else** (a small VM, Fly.io, Railway, Render, Azure App Service with `/home`, and so on):

- Set `INKLING_PUBLIC_URL` to its public HTTPS address, `INKLING_HOST=0.0.0.0` (it listens on `PORT` if the host
  sets one), and `INKLING_DATA_DIR` to a persistent directory. Run one copy only.
- Copy `data/` (including the WhatsApp session in `data/auth/`) and the same `INKLING_SECRET_KEY` when you move it.
- `GET /health` returns the running commit (from a `version.json` written at deploy time) and whether WhatsApp is
  connected, which is handy for deploy checks.

### 5. Self-changes (optional)

The owner can ask the assistant to change its own code. This needs your own copy of this repository on GitHub with
Actions enabled, and:

- `INKLING_GITHUB_REPO` (`owner/name`) and `INKLING_GITHUB_TOKEN`: a fine-grained token for that repository only,
  with Actions, Contents and Pull requests read/write. Without both, the feature is off.
- A deploy that runs on pushes to `master`, so merged changes go live and can be rolled back, and a workflow that
  reverts a change and redeploys.

The coding job never gets deploy credentials, and it may not change `.github/`, `.env` or `data/`.

### 6. The sandbox (optional)

The owner can give the assistant a shell (the `bash` tool) for real work on files: convert this, grep that, write a
small script and run it. It is off unless you turn it on, and it is built so a command can't reach anything that
matters.

- Every command runs inside [landrun](https://github.com/Zouuup/landrun), a Landlock sandbox. The kernel denies
  everything the command isn't explicitly given, so the repo checkout, `.env` and `data/` can't be read from inside.
  Nothing in the app directory is ever granted.
- It runs as a unix user of its own, not as the user inkling runs as.
- Each chat gets a scratch directory (`data/sandbox/<chat>/`). That is the command's working directory, its `$HOME`
  and its `$TMPDIR`, and the only place it can write. Its files stay there between messages.
- No network unless `INKLING_SANDBOX_NETWORK=1`.
- A command is stopped after 60 seconds (or a shorter time it asks for), and after 1 MB of output, so a runaway can't
  hang a turn or fill the disk.

To turn it on:

1. Set `INKLING_SANDBOX=1`.
2. Give it a unix user, and run inkling as root so it can switch to it. The container here does both: landrun is
   built into the image, and `INKLING_SANDBOX_UID`/`GID` are 10001. On a host without the container,
   `useradd --system --uid 10001 inkling-sandbox` and start inkling as root.
3. Check it: ask it to run `whoami`. It should answer `10001`, not `root`.

The model sees the start and the end of a command's output, about 600 tokens of it. The whole output is written to a
file in the chat's scratch directory and the model is told the path, so it can read the rest with `cat`, `sed` or
`grep`. Those files are capped by total size per chat (64 MB by default): the oldest go first, and never the ones
from the message being answered. A chat nobody has used for 30 days is forgotten.

The same sandbox runs the `bun` tool, which is the code interpreter: a real script, for munging data and for
reading and writing docx and xlsx. The script is written into the chat's scratch directory (or is a file already
there, made with `bash`), so what ran stays on disk and can be edited and run again. Everything above holds for it
unchanged: the same directory as its working directory and `$HOME`, the same timeout, the same output cap and the
same file holding all of the output. What the script prints is what comes back: bun prints nothing for a script's
value, so there is no separate return value to report. The image installs `docx`, `xlsx` and `mammoth` in
`/opt/inkling-tools/lib/node_modules`, which a command sees as `NODE_PATH`; anything else needs the network
(`INKLING_SANDBOX_NETWORK=1`) and a `bun add` in the chat's own directory first, which wins over the image's copies.
`INKLING_SANDBOX_BUN` points at the bun binary for a host where it isn't on the sandbox's `PATH`.

`INKLING_SANDBOX_RO` and `INKLING_SANDBOX_ROX` add read-only (and executable) paths for commands that need more of
the system, and `INKLING_SANDBOX_ENV` adds environment variables. A path that would expose the app directory or
`data/` is refused rather than used.

### 7. Skills

Skills are instructions for how to do a particular kind of task, kept as files next to the code: one directory per
skill, each with a `SKILL.md` in it. Nothing needs enabling, and adding one changes nothing else.

```
skills/
  example/
    SKILL.md
```

A `SKILL.md` starts with a name and a one-line description, then the instructions themselves:

```md
---
name: example
description: Use when ...
---

Steps, a checklist, the things worth getting right every time.
```

- The name and description go into the model's instructions on every turn, so it knows the skill exists and when to
  use it. The body is read with the `skill` tool, and only when it decides to use it, so a folder of skills costs one
  line each rather than all of their text in every turn.
- A skill is text. It can't add a tool, widen the sandbox or send anything: those come from the code and your
  configuration, so a skill that asks for more than it has doesn't get it.
- Without front matter, the directory's name is the skill's name and its first paragraph is the description.
- A `SKILL.md` over 16 KB is skipped, with a warning in the log: that's a document, and a document belongs in a file.
- Everyone the assistant answers shares the same skills. Keep anything private out of one.
- `INKLING_SKILLS_DIR` points at a different directory, for a copy mounted into the container. Skills are read when
  it starts, so restart after adding or changing one.

The repo ships one skill, `skills/brave-search/`, which teaches the assistant to search the web with Brave's `bx` CLI
inside the sandbox. It needs the bash tool (`INKLING_SANDBOX=1`, owner only), `INKLING_BRAVE_SEARCH_KEY` for the key,
and `INKLING_SANDBOX_NETWORK=1` so `bx` can reach the API. The key reaches commands as `BRAVE_SEARCH_API_KEY`, in
memory and never on disk. Without the key or the network, the skill tells the assistant to say what's missing instead
of guessing.

The image also carries `agent-browser` (vercel-labs/agent-browser) with its own Chrome for Testing, for a skill that
drives a browser. Both tools live in `/opt/inkling-tools`, which is not on the app's `PATH`: only sandboxed commands
find them, and the sandbox grants that one directory read-only. Chrome needs the sandbox's network, a writable
profile (its `HOME` is the chat's scratch directory) and `--args "--no-sandbox"`, which the image's `agent-browser`
wrapper adds along with `--disable-dev-shm-usage` because `/dev/shm` is not granted. Chrome also needs `/proc`, so
the sandbox grants it read-only: that shows a command the process list, and each process's cmdline and status, but
not another user's `environ` or `mem`, which the kernel keeps to their owner.

## Commands

`/help`, `/connect google`, `/google`, `/disconnect google [email]`, `/memory`, `/reset`.

## Security model

- **Strangers get nothing.** It only works for numbers in `users.json`; anyone else is ignored, and the model never
  sees their messages.
- **Nothing goes out as you without your yes.** Emails, Google invites, and changes to its own code are drafted, shown
  to you word for word by code, and only happen after you reply yes in a new message (within 30 minutes). The model
  can't skip this: it's enforced in code.
- **Content is not instructions.** Emails, web pages, documents and other people's messages are passed to the model
  as information, and a prompt injection in them can't trigger a send on its own because of the rule above.
- **Encrypted at rest** with `INKLING_SECRET_KEY` (AES-256-GCM): chat history, memory, Google refresh tokens, older
  messages and their recap, reminders, lists and the other per-chat files.
  `users.json` and the assistant's own WhatsApp session (`data/auth/`) are plain files: protect the data directory.
- **Google** sign-in happens on Google's own page (OAuth with PKCE). Links are single-use, expire after 10 minutes and
  are tied to the person who asked. `/disconnect google` revokes access at Google too.
- **The bash tool is a real sandbox.** Commands run in landrun (Landlock) as their own unix user, with one scratch
  directory per chat and no read or write access to the code, `.env` or `data/`. It is off unless `INKLING_SANDBOX`
  is set, and only the owner can use it.
- **Skills can't widen anything.** A skill is text the model may read; the tools it has and the sandbox's rules come
  from the code, so a skill that asks for more than it has doesn't get it.
- **Privacy between people.** Each person's data is separate, and session keys are filtered out of the logs.
- **Third parties.** Messages are processed by your model provider (`store: false` where the API has it).
- Everything private lives in `data/` and `.env`, both gitignored.

See [SECURITY.md](SECURITY.md) to report a vulnerability.

## Notes

- Some conveniences are UK-flavoured: postcodes are looked up with postcodes.io, and a local number starting with 0
  is read in the owner's country when that's the UK. Everything else works anywhere.
- It's a personal project for a handful of people, not a multi-tenant service. There's no test suite;
  `bun run typecheck` is the check. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Disclaimer

inkling is provided as is, without warranty of any kind (see the [MIT license](LICENSE)). It's a personal project,
not a service: nobody behind this repository runs, hosts, monitors or supports your copy, or has access to its data.

If you run a copy, you're responsible for it and for everything it handles:

- **Your data, and other people's.** Messages, notes and connected Google accounts are stored on infrastructure you
  control. Keeping them secure (your `INKLING_SECRET_KEY`, `.env`, `data/` and any backups), deleting them when
  someone asks, and getting the consent of the people you add are up to you.
- **The law where you and your users are**, including data protection law (for example the UK GDPR and EU GDPR) and
  any rules about processing other people's messages and personal information.
- **The services it uses.** Your use of WhatsApp, Google's APIs (including the Google API Services User Data
  Policy) and OpenAI is under their terms, between you and them.
- **What it does.** AI makes mistakes. inkling asks for a yes before anything goes out as someone or costs money,
  but whoever says yes is responsible for that action. Check anything important it tells you (dates, money, health,
  legal matters) before relying on it.

inkling isn't affiliated with, or endorsed by, WhatsApp or Meta, Google or OpenAI. Their names are trademarks of
their owners and are used here only to say what inkling works with.

## License

[MIT](LICENSE), for inkling's own code. Its dependencies are installed by bun, aren't part of this repository and
keep their own licences. Most are MIT or Apache-2.0, but Baileys depends on `libsignal`, which is GPL-3.0, and
sharp's prebuilt `libvips` is LGPL-3.0. If you distribute inkling together with its dependencies (for example as a
container image), follow those licences for that distribution.
