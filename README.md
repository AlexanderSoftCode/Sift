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

`--model` overrides the model within the selected provider. Sift makes no model-list requests at startup or in one-shot mode.

## Interactive model selection

Open `/model` to browse models grouped by provider and billing method. Type to filter by model ID, display name or provider. If a model is missing, `/model <name>` selects it directly on the active provider. Switching keeps your conversation. Future prompts may incur API charges if you switch from a ChatGPT plan to an API key.

Open `/effort` to see supported reasoning levels or use `/effort <level>`. When levels are unknown, you can enter a level and the provider may reject it. Use `/effort default` to let the model choose. `/thinking` only shows or hides reasoning.

| Key | Action |
| --- | --- |
| ↑ / ↓ | Highlight an option |
| Enter | Select for this session |
| Ctrl+S | Select and save as the default |
| Esc or Ctrl+C | Cancel |

The check mark shows the current choice. The `· default` marker shows the saved choice or the configured startup model. Saving the `default` effort removes that model’s override. On a switch, Sift uses the destination’s saved effort first, then keeps the current effort if the destination supports it. Otherwise it clears the level.

Sift saves interactive preferences in `defaults.json` beside the selected config, separately for each config filename. Efforts are saved per provider and model. Interactive `--model` overrides the model within the saved provider. If that provider is unavailable, startup reports the error. One-shot runs ignore interactive preferences.

Sift removes configured key variables from the environment passed to bash. Commands still run with your permissions and can read credentials stored in accessible files.
