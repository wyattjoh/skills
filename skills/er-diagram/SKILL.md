---
name: er-diagram
description: Creates a self-contained interactive HTML entity-relationship diagram from a database schema or repository. Use when asked for an ER diagram, a draggable schema canvas, or a browser view of tables, columns, and their relationships.
---

# Interactive ER diagrams

Produce an offline HTML canvas that makes the database structure legible at a glance and every field and relationship inspectable up close. Start from the [canvas template](references/er-canvas.html); use the [data contract and verification guide](references/canvas-data.md) to populate it and adapt the layout or routing when the rendered overview is hard to trace.

- **Ground the diagram in source.** Establish the schema scope and revision. Reconcile the authoritative table registry, DDL or migration chain, and implementation lookups. A matching column name is not evidence of a relationship. Ask only if materially different scopes are plausible and the request does not resolve them.
- **Put the full schema on the canvas.** Include every in-scope table, even disconnected ones. Put every column directly on its card, one row per field, with type, nullability, and primary-key position. Include ordinary payload fields. Draw labeled lines to their field rows, and distinguish declared foreign keys from logical lookups, encoded references, and implicit rules. Record cardinality and caveats only where supported.
- **Compose a readable overview.** Place related tables to make the main relationships easy to trace. Route lines through clear space between cards and group headings; keep high-fan-out hubs from dominating the view. Preserve field-level endpoints and make secondary links easy to inspect on focus.
- **Verify the rendered canvas.** Inspect the default view, Fit, and reading zoom in a browser. Follow representative lines end to end; if the main relationships are hard to trace, revise the layout or routing before delivery. Check rendered fields and endpoints against source, and test drag with live edges, pan, zoom, Fit, and Reset.
- **Deliver a local artifact.** Put scratch output in the target checkout’s `.scratch/` unless asked otherwise. Use schema metadata, not live row data or external assets. Open the verified local HTML in the browser if requested; leave the browser alone otherwise. Report the artifact path, schema revision, and any coverage or relationship caveats.

If delegated, give the implementer the exact output path and source revision. Ask it to verify without foregrounding a browser; open the result from the coordinating session when requested.
