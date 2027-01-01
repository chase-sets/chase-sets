# Evidence pictures

Draws a picture that somebody sends to show what happened to an order anew, so that nothing of its file is kept but
what it shows. It follows [`evidence-canonicalization.ts`](../evidence-canonicalization.ts). Platform Operations uses
it for support requests and Fulfillment for the parcels a facility takes in.

1. `container.rs` looks at a file before anything of it is decoded: whether it is what its sender says, and whether it
   holds another picture. A photo's gain map or smaller preview may be left behind, and nothing else.
2. The [picture maker](../../../../../../infrastructure/platform-runtime/native-picture-maker) decodes and draws it, in
   a process of its own.
3. `Pictures::is_certified` has the five pictures in `certified/` drawn once and compares them with what the
   TypeScript API certifies itself with. A host where one comes out differently takes nobody's picture. The files are
   copies of those in `../__fixtures__/evidence`, and a test holds them to these.
4. At most eleven pictures of a process are being drawn or waiting for it. Another is refused as `busy`.

5. The program may take 1.5 GiB of memory for such a picture. One of 24 megapixels of which nothing may be lost takes
   about 800 MB. A process has one picture drawn at a time, whichever context asks, so a container needs that much
   room once, beside what the host itself takes.

`bucket` and `pictures` make what a host needs of its settings, whose names are in `place.rs`.

What is drawn is the same as in the TypeScript API, byte for byte, because a digest of it is in its name and in what is
stored of it. `encoder()` says so in what is stored.

It differs in one way: a picture that takes longer than 40 seconds is refused as `canonicalizer-unavailable`.
