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

## Upgrading the Herdr mod

An existing `coordinate-status` mod is retired. Run `just install --replace` from `plugins/coordinate/herdr` to move it into the install's `.scratch/backups-*` directory; without `--replace`, installation refuses. Other unmanaged mods are left untouched.

## Herdr refresh behavior

The panel uses Coordinate's files backend directly between fallbacks. It watches the relevant backlog, capacity, watcher-state, ended-record, and current wiki folders under the configured state directory with `watchFolder`, rereads changed data through Herdr's in-process file reader, and recomputes fleet attention with the same dependency-free aggregation used by the CLI and Herdr's current `terminals()` data. The panel reads queue and outbox files directly; wiki lists remain CLI-owned and refresh on wiki changes or when a domain is first opened.

On the files backend, the panel rereads watched files and Herdr's in-process terminal data every 30 seconds, with a CLI snapshot at startup and as a five-minute fallback. An idle minute does not launch periodic Coordinate CLI reads. The `herdr-doc` backend retains its existing 30-second CLI snapshot refresh. These refresh paths do not change the `panel snapshot --json` output contract above.
