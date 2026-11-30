# Full line repertoire trainer

Open a repertoire and select **Practice → Line Training**. Start from the board's current node or the chapter root. From notation, right-click a move and choose **Train from here** to select that exact node before starting. Set the training side, response policy, mistake policy, session size, and opponent delay.

The trainer follows saved child nodes. It uses the current node's FEN to determine whose turn it is, checks the user's legal move against the configured responses, and chooses uniformly among the eligible saved opponent moves. The optional recent-line setting avoids the previous path at a branching decision the trainer controls. Any Repertoire Move mode still follows the user's choice. Uniform choices at individual branches can give complete lines different probabilities.

Training uses a disposable board state. Practice moves, hints, and skips leave the original tree, PGN, SQLite database, and position-training deck intact. A restart reuses the recorded opponent choices along the same path. The original board position and tools return when training ends. With answers hidden, the move pane shows the played sequence and the board hides annotations and evaluation. With answers visible, the practice panel lists saved responses. Live engines and the opening explorer are suspended during the line.

The results distinguish first-attempt correct responses, legal moves outside the repertoire, hint-assisted responses, and skips. Legal alternatives in Main Line Only and Assigned Variation receive separate feedback. The preferences and latest 500 line results are stored in Chessora's local profile. Masters and Lichess frequency weighting, custom weights, and adaptive selection are deferred.

A sample PGN with nested Najdorf lines is included at `src/features/lineTraining/najdorf.pgn`. The test installer uses the existing Chessora v0.15.1 installation identity and should be treated as an upgrade of Chessora. Run it only if you want to test this branch. The upstream En Croissant installation remains isolated. [Baseline and installation notes](BASELINE.md)

![Line Training at 760 × 800 with a revealed hint](screenshots/line-training-760x800.png)
