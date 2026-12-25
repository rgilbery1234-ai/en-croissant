# Transposition awareness in Chessora v0.16.7

Build and Classic Practice share an in-memory lookup for the active PGN game or chapter. A position is identified by piece placement, side to move, castling rights and legally usable en passant rights. Move counters are ignored. The lookup retains paths to saved moves. Navigation, comments and arrows do not invalidate the lookup. Changing the saved moves or their order refreshes it.

## Build coverage

Build combines saved continuations from every occurrence of a position in the same move tree. Selecting a continuation opens its existing variation. Coverage starts at the marked repertoire position and uses the existing reference database, minimum game count and opening statistics caches. At an opponent turn, significant moves are weighted by game count and missing moves contribute zero coverage. At a repertoire turn, the best prepared reply determines the position's coverage, and each saved reply still has its own bar. A fully saved repetition counts as covered. If a repetition has exits, their weights determine the share that reaches a gap.

Next Gap finds the nearest distinct downstream position with a missing continuation. Biggest Gap finds the largest uncovered reply by game count, with nearby gaps preferred when counts tie. Both open a real PGN path even when a continuation was saved under a different move order.

## Classic FSRS

Each eligible occurrence still uses its first saved reply as its Classic answer. Equivalent positions with the same answer share a card. Different answers keep separate schedules and open their own saved variations. On first sync, existing duplicate cards keep the most recently reviewed schedule active. If review dates match, the card with more reviews takes precedence. All existing review logs and any other reviewed schedules are retained in the deck. A saved reply that is removed and later restored can recover its archived schedule.

The PGN remains the source of move order, variations, annotations and arrows. Review history and scheduling continue to live in application data. The transposition lookup is rebuilt from the active move tree and uses no additional database sidecar.

Before the first deck migration, Chessora saves the original schedules in a versioned key in its local application profile. The archive of inactive schedules also has its own profile key. The v0.16.6 deck parser only rewrites the live deck, so it leaves both recovery records intact. A later upgrade restores the archive and keeps the newest review for each position and answer. The original snapshot remains available even after an explicit training reset. Keep the application profile with your PGN backups to retain these records.
