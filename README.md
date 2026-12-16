# Sift

Context is a budget, and terminal output spends it like it's someone else's money. Sift keeps the receipts.

A single agent loop drives six tools (`read_file`, `write_file`, `edit_file`, `glob`, `grep`, and `bash`, which runs through a local process-group executor) against any OpenAI-compatible chat completions endpoint. The goal is fewer tokens per solved task, not fewer solved tasks.
