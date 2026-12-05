# FLAUDE model manager

The model manager of the FLAUDE harness, loaded as a Claude Code plugin by the `flaude` launcher.

- `/models` opens the picker: one row per registered model with its provider, protocol, grade,
  context window and where the window's number comes from. Move with `j` and `k` or the arrows,
  read what the switch costs (the tokens the new vendor reprocesses, and whether the session fits
  its window), then press Enter. The next request of the running session goes to the new vendor;
  no restart. The line under the prompt names the active model and its window.
- `/models <model>` switches straight to that model.
- `/models add` opens the import pane: give a provider's base URL and its models, choose how it
  authenticates (none, a key, or a lease from the secret broker), then press Discover to list what
  the endpoint serves, Save to register it, and Test to certify the model for agentic coding.
  Each step reports pass or fail with what to do next. A key is used for its one request and is
  never stored by the pane.

The pane talks to this session's router on loopback and reads its address and control token from
`<state>/sessions/<session>/router.json` on every call. It needs no runtime beyond Claude Code.

A question this session already answered is answered again from the session's decision ledger
instead of being asked twice. A question only the user can decide (payment, publication, deletion,
authorisation, personal preference) always reaches the user. A project opts out with
`.flaude/steward.json` containing `{"interviewRefusal": false}`.
