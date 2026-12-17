> **Status: pre-1.0, under active development.** The core runtime works today and is
> usable for real tasks; interfaces and config may still change before 1.0.

## What works today

- Streaming agent loop over raw HTTP/SSE (no SDK), supporting OpenAI-compatible
  Chat Completions endpoints and the Responses API
- Six tools: `read_file`, `write_file`, `edit_file`, `glob`, `grep` (ripgrep), and `bash`
  (process-group executor; aborts kill the whole group)
- Sign in with ChatGPT (`sift login`, OAuth + PKCE) to use plan quota instead of an API key
- Interactive TUI with `/model` and `/effort` pickers

## Roadmap to 1.0

- Output digest and cache-aware observation masking to cut tokens read per task
- Script mode for multi-step tool use
- Public, reproducible Docker eval harness measuring tokens per solved task
- Auto mode: a tiered approval gate for tool calls (deterministic rules → classifier → LLM judge)
- ACP support for use inside Zed and other editors
- `npm i @atwarp/sift` release

## Running from source

Requires [Bun](https://bun.sh).

```sh
bun install
bun run fetch-rg       # downloads the bundled ripgrep binary
./src/cli/main.ts      # or: bun src/cli/main.ts
```
