# Installed package completion contract

For the default offline, no-executable server, a source buffer may see a pinned
first-party declaration catalogue only for a direct `.Blood` dependency of the
owning package. Its lock entry must identify the same official release as the
catalogue. Merely being installed, present in another root/member, transitive,
listed in a grant, or in the global catalogue does not imply visibility.

The editor's package membership is read-only evidence. Do not fetch, run Blood,
read a project-specified cache path, change capability grants, or extend rename
eligibility. Keep std and local shadowing unchanged. If a manifest or lock
is missing, ambiguous, unsupported, or changed without a matching graph, omit
the affected package. The same request with and without the selected dependency
must differ only by symbols owned by that dependency. The rendered completion
must still replace just the token under the cursor and preserve filters/limits.

Observable reproduction: on a disposable Blood 0.0.30 project, first confirm
`blood pkg info http --json` reports the pinned HTTP package. Start the real
server with Neovim in that root, open a normal source buffer, and request both
`std.` and `http.` completions. Assert a specific public HTTP type and a member
beneath it. Dropping the direct dependency must remove them without restarting
the server.

Each request may inspect at most 32 ancestor directories inside the selected
editor root, only by fixed metadata names. The nearest genuine workspace owns a
selected member's lock; an unselected nested package must use its own lock.
Ordinary source modules named `workspace.blood` do not create ownership.
Lock and manifest changes must be observable to a watchless client on the next
request, without enumerating directories. Unchanged ordinary metadata is cached
by file identity/size/change times; unsaved divergent overlay bytes suppress
dependency evidence. Do not read the installed cache or execute the compiler.
