# Canvas data

Copy the [template](er-canvas.html) to the output path and replace the JSON inside `<script type="application/json" id="schema-data">`. Its three-table example is a starting point, not a layout requirement. Preserve the controls and schema data contract when tailoring card placement, edge routing, or visual emphasis in the output.

| Key               | Shape and meaning                                                                                                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `title`, `source` | Human-readable title and source/version label. Include the commit or migration revision and authoritative paths when known.                                                                                                                                                          |
| `groups`          | Ordered `{id, title, subtitle?}` objects. Group by domain. The canvas measures and lays out cards automatically.                                                                                                                                                                     |
| `tables`          | `{id, group, summary?, columns}`. `id` uniquely identifies the table and is displayed as its name; qualify it with the database schema when necessary. `group` refers to a group ID.                                                                                                 |
| `columns`         | Ordered `[name, sqlType, primaryKeyPosition, nullable, tombstone?]` tuples. Use `0` for non-PK fields, start composite key positions at `1`, and mark tombstones only if the implementation uses them that way.                                                                      |
| `relationships`   | `{from, fromFields, to, toFields, kind, label, note?}`. The table IDs and all field names must exist. The first field on each end anchors the line; the inspector lists every field. Use one entry for a compound relationship and a self-edge when a field refers to its own table. |

Use `foreign-key` only for a declared database constraint; `logical` for a direct reference enforced or resolved in code; `encoded` for references inside serialized values or scoped identities; and `implicit` for rules such as fallback. The line runs from the referring or dependent table to the target. Explain optional or composite relationships, conditions, and cardinality in `note` when known. Do not invent a field as an anchor. If an important dependency has no real field endpoint, document it separately rather than drawing a misleading edge.

When embedding the serialized JSON, escape `<` as `\u003c` in the string returned by `JSON.stringify`, so a source value cannot close the script tag. Rendered schema labels are text, not HTML. For example, a file-based substitution can use:

```js
const serialized = JSON.stringify(manifest, null, 2).replaceAll("<", "\\u003c");
const html = template.replace(
  /(<script type="application\/json" id="schema-data">)[\s\S]*?(<\/script>)/,
  (_, start, end) => `${start}\n${serialized}\n${end}`,
);
```

## Layout and routing

For a dense schema, place related cards face-to-face or in compact domain groups, with space for lanes between them. Give shared targets like `user` or `organization` room for lines to approach from both sides. Use distinct lanes for parallel links and route around cards and group headings. Differentiate primary relationships from long or repetitive links; muting those links or revealing their labels on focus can improve the overview without dropping any relationship or inspector detail. If the user supplies a reference, use its layout and routing as the visual benchmark.

## Verification

- Review an actual browser render or headless screenshot at the starting view, Fit, and reading zoom. At Fit, identify domain groups and trace representative local and cross-group lines through the gutters. At reading zoom, follow the lines to their exact rows and check label legibility. If cards fit but crossing, overlapping, or crowded lines obscure the main relationships, rework placement or routing and review again.
- Compare `.card` table IDs, their `tbody` rows (`data-column`), and `.edge` endpoints with the authoritative schema and manifest. Check a PK, a regular payload field, and a nullable field for clipping; inspect a compound reference and confirm disconnected cards are present when applicable.
- Drag a card and confirm its connected SVG path changes while unrelated cards stay put. Pan the background, zoom, use Fit, and use Reset. Check offline loading and no external requests. Use a local headless browser to avoid interrupting the desktop.
- If a malformed manifest shows **Invalid schema data**, fix the group, table, or column named in the error and regenerate. If an edge is uncertain, verify its semantics against source rather than weakening validation or inventing a relationship.
