# Independent graph inventory

`sample.json` is a seeded, stratified sample of 55 StudioOS files at commit
`cac104bc9730cf2c80942a48e9d924b1fb06a669`, drawn before the indexer existed. Files longer than 200
lines contribute one 130-line window at a hashed position.

`gold.jsonl` holds what each window defines and depends on, one record per line. Two model-run
annotators read the source by eye. They had no access to the indexer and used no parser. **No person
has reviewed these labels.** #8 needs that review before its coverage numbers count as accepted.

Only names, paths and line numbers are stored, never source text.
