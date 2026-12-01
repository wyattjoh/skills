# Panel snapshot

`coordinate panel snapshot --json --domain <domain>` reads the watcher outbox, domain wiki list, fleet-wide attention summary, and that domain's capacity queue in one invocation. It is read-only and does not require a calling-terminal label when `--domain` is supplied. Without `--domain` it uses the calling terminal's label, and outside a labelled terminal (the panel's listing view) it returns the fleet attention with an empty `domains` list instead of refusing.

Each source is isolated. Success wraps the existing command payload in `{ "ok": true, "data": ... }`; a failed or invalid read is `{ "ok": false, "error": "..." }`. For example:

```json
{
  "attention": { "ok": true, "data": { "counts": {}, "domains": [] } },
  "domains": [
    {
      "domain": "<domain>",
      "queue": { "ok": true, "data": { "domain": "<domain>", "entries": [] } },
      "outbox": { "ok": false, "error": "<read error>" },
      "wiki": {
        "ok": true,
        "data": {
          "domain": "<domain>",
          "path": "<path>",
          "lastLint": null,
          "pages": [],
          "invalid": []
        }
      }
    }
  ]
}
```

`domains` contains exactly the requested domain. `attention` remains fleet-wide, matching `coordinate attention --json`; successful nested payloads match `queue show --json`, `outbox --json`, and `wiki list --json`. A source failure does not discard healthy sources, and is never represented as empty data. Each component is read during the same CLI invocation, not from a cached snapshot.
