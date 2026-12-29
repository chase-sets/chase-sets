# Identity account state

The Rust port of `evolveAccount` in `../domain.ts`, for the native reactions
that decide over an account's stream, the profile redaction and the founder
claim, and for the native API, which tells of an account whose row is not there
yet. `fold` keeps only the members those read, and makes every check the
incumbent's fold throws on. Badges are in the order of their bytes, which is
`localeCompare`'s for the three there are.

A history the incumbent's fold throws on is `Refused::Throws`, which each
runner turns into its own quarantine. A badge that is not text is
`Refused::Unported`: the incumbent sorts badges by `localeCompare`, which throws
on some such values and never sees others. No producer writes one, so a runner
stalls on it.

A caller must first refuse a payload that is not an object, as the event
store's read does. Its tests pin the incumbent's text, so a change there fails
here until it is mirrored. It has no database client and no runtime of its own.
