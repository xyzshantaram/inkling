---
name: brave-search
description: Search the web with Brave, using the bx command in the sandbox. Use it for anything current or unknown: prices, hours, news, releases, docs, or when someone asks you to look something up.
---

# Searching the web

You have no web search of your own. Search is `bx`, Brave's search CLI, in the sandbox.

## The commands

```bash
bx context "query" --max-tokens 1024 --count 3   # the usual one: page text, small enough to read
bx web "query" --count 5                         # titles, links and descriptions, when links are all you need
bx news "query" --freshness pd                   # last day; pw week, pm month, py year
bx web "query" --include-site docs.example.com   # one site only
```

Add the year to anything that changes ("Kigali restaurants 2026"). Quote a phrase to keep it together.

## Reading the result

Everything `bx` prints is JSON: `context` gives `.grounding.generic[]` with `url`, `title` and `snippets`; `web`
gives `.web.results[]` with `title`, `url` and `description`; `news` gives `.results[]` with `title`, `url` and
`age`.

The transcript keeps only the start and end of a command's output. The whole of it is in the file the bash tool
names, so read it from there when you need the middle: `head -c 3000 <file>`, or
`grep -o '"url": *"[^"]*"' <file>` for the links alone.

Then answer in a sentence or two, with the link for anything they might open. Only use URLs that came back from the
search: never make one up and never guess a path.

## When it doesn't work

- Exits 2 with "No API key found": search needs a Brave Search API key in `INKLING_BRAVE_SEARCH_KEY`. Say that, and
  stop.
- Exits 5, or the command can't connect: the sandbox has no network. `INKLING_SANDBOX_NETWORK=1` turns it on. Say
  that, and stop.
- Exits 3: the key was refused, so it's wrong or its plan doesn't cover search. Say that, and stop.
- No `bx` at all: the image wasn't built with it. Say that, and stop.

## Keep it small

One search is usually enough. If the results are thin, say so rather than searching five more times. Don't paste
the JSON back at them, and don't search for something you already know or that's in the conversation.
