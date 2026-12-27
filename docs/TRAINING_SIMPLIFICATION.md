# Training Simplification

Chessora v0.16.14 starts from Stable v0.16.13. Lines now shares the Positions trainer's progress bar, Practised, Due and Unseen cards, blue Start button, feedback panels and FSRS rating buttons. Positions retains its original presentation and behavior. The shared Mantine interactions replace the former Lines-specific prompt animation. Line training still has its own schedules, opening label, review navigation, summary and Review missed lines action.

Stop discards the current queue. Explorer scope selection can start a fresh queue directly, and completed cards and reviews remain in the existing IndexedDB stores. The first open removes only records in the reserved `line-session-checkpoints-v1` scope. This operation keeps the schema version and leaves saved preferences, cards, reviews and reset archives available to other versions.

## Complete variations

PGN variations can repeat an identical move sequence in separate subtrees. A short subtree could end where a longer one continued, and the automatic trainer could skip the longer subtree by treating its repeated first move as a different answer. Transposed occurrences at a marked or current start could produce the same overlap.

Practice keeps all subtrees that use the same intended move. It skips a shorter exercise when a longer eligible line already covers the same sequence or equivalent decisions through that endpoint. The test uses normalized position identity and the existing transposition rules. Separate repertoire choices and independent saved leaves stay available. A PGN comment containing `[%lineend]` explicitly keeps a shorter endpoint as a separate exercise, even when that node has continuations. The trainer does not rewrite PGNs or remove historical line records.

Explorer training counts use the same eligibility and starting-position rules as practice queues. A saved scope resolves its full move sequence across any repeated PGN branches. Chessora also remembers the selected occurrence when several paths share that sequence. The saved notation and Explorer still let you study the original move orders and explicitly practise shorter saved lines. Different trainee answers remain accessible by choosing their variation or branch.

## Verification

All 119 automated tests passed. The native Windows run used an annotated PGN with repeated move sequences under an 8 GiB Windows Job Object cap. It verified that only two complete exercises entered the queue, that legacy session records were removed without touching the seeded schedules, histories or reset archive, and that starting a new scope after a normal restart immediately used that branch. It checked retry, FSRS ratings, completed-line navigation, Review missed lines, scoped reset and preservation of the Classic deck and PGN bytes. Peak committed process-tree memory was 332 MiB on this small fixture. The test captured the Lines menu and rating panel at 1920 × 1080 and 1366 × 768. [Windows run](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/52039699570) · [Screenshots and results](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/52039699570/artifacts/17948470143)
