# Picture maker

Has one picture made by `chase-sets-catalog-picture-maker`, the program in
[Catalog's seeding folder](../../../bounded-contexts/catalog/features/source-observations/api/seeding/picture-maker),
for a host that keeps pictures. `Maker::ask` starts the program, gives it one line of JSON and the picture, and
ends it when its time is up. `said` parts what it answers into its line and its bytes. What the lines mean is
between the program and each caller.

One picture of a process is worked on at a time, whichever context asks and in the order they asked. The time a
caller allows begins with its turn. The wait for a turn has no limit here: a caller that wants one limits how many
of its own may wait.
