# Generated OpenCode role prompts

`agents-sync` generates each `<role>.md` file from the body of `agents/roles/<role>.md`.
Do not edit the generated prompt files directly.
They intentionally contain no YAML frontmatter or generated-file header because OpenCode includes their complete contents in each role's prompt.
`opencode.json` loads them with config-relative `{file:./prompts/<role>.md}` entries.
