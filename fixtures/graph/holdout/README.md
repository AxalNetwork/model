# Second graph inventory

`sample.json` holds 35 windows of StudioOS files at commit `cac104bc9730cf2c80942a48e9d924b1fb06a669`, chosen with
another seed than [`../inventory`](../inventory/README.md) after the indexer was written. Item 20 repeats item 16 and
is skipped. `gold.jsonl` has 821 labels for the other 34.

A model sub-session read the source by eye, without the indexer, its output or a parser. **No person has reviewed the
labels.** Only names, paths and line numbers are stored, never source text. Results are in
[`docs/graph/README.md`](../../../docs/graph/README.md).
