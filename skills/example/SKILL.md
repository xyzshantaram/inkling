---
name: example
description: An example skill, to show the shape. Use it when someone asks what a skill is or how to add one.
---

# Example skill

A skill is a folder in `skills/` with a `SKILL.md` in it. The `name` and `description` at the top go into the
assistant's instructions, so the model knows the skill exists and when to read it. Everything below them is what the
model reads when it decides to use it.

- One directory per skill: `skills/<name>/SKILL.md`.
- `name`: lowercase letters, digits and dashes. `description`: one line, starting with when to use it.
- The body is the instructions themselves: short steps, a checklist, the things worth getting right every time.
- A skill is text. It can't add a tool or widen the sandbox, so ask for nothing more than that in one.

Delete this folder once there's a real skill here: it only exists so the loader has something to load.
