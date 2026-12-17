# Sift

Context is a budget, and terminal output spends it like it's someone else's money. Sift keeps the receipts.

A single agent loop drives six tools (`read_file`, `write_file`, `edit_file`, `glob`, `grep`, and `bash`, which runs through a local process-group executor) against any OpenAI-compatible chat completions endpoint. The goal is fewer tokens per solved task, not fewer solved tasks.

## Configuring providers

Create `~/.config/sift/config.json` (or `$XDG_CONFIG_HOME/sift/config.json` when the variable is an absolute path). Use `--config` to choose another file.

```json
{
  "provider": "deepseek",
  "model": "deepseek-flash",
  "providers": {
    "deepseek": {
      "baseUrl": "https://api.deepseek.com/v1",
      "apiKeyEnv": "DEEPSEEK_API_KEY"
    },
    "openai": {
      "baseUrl": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY"
    }
  }
}
```

Set the selected provider's key in the named environment variable. Other keys can be absent. To migrate an old flat config, move `baseUrl` and `apiKeyEnv` into a named entry under `providers`, set `provider` to that name and keep `model` at the top level. Names start with a lowercase letter or digit and may also contain underscores and hyphens. Use HTTPS except for loopback servers.

Run `sift login` on Linux or macOS to sign in with ChatGPT. Signing in leaves the config unchanged. To use plan usage, set `provider` to the reserved name `chatgpt` and choose a supported model. A plan-only config can omit `providers`.

```json
{ "provider": "chatgpt", "model": "gpt-6.3-astra" }
```

`--model` overrides the model within the selected provider. Interactive `/model <name>` changes it for the session. Sift makes no model-list requests at startup or in one-shot mode.

Sift removes configured key variables from the environment passed to bash. Commands still run with your permissions and can read credentials stored in accessible files.
