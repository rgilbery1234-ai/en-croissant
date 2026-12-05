# Chessora source and attribution

Chessora is based on En Croissant by Francisco Salgueiro and contributors under GPL-3.0. The edition starts from upstream En Croissant v0.15.1 at `a5105d8dcb742e8924cedaac324010a0c6ec683c`. The corresponding Chessora source includes the build scripts and lockfiles.

- [Chessground 10.1.1](https://github.com/lichess-org/chessground/tree/v10.1.1) by Thibault Duplessis and contributors is GPL-3.0. The locked dependency and `patches/chessground-10.1.1.patch` provide the animation source and changes. [Registry source archive](https://registry.npmjs.org/@lichess-org/chessground/-/chessground-10.1.1.tgz)
- [DuckDB 2.0.0](https://github.com/duckdb/duckdb/tree/v2.0.0) is MIT licensed. The Windows installer includes the pinned upstream CLI and its license. [Corresponding source](https://github.com/duckdb/duckdb/archive/refs/tags/v2.0.0.tar.gz)
- [Aix dev-3951342](https://github.com/franciscoBSalgueiro/aix/tree/dev-3951342) by Francisco Salgueiro and contributors is GPL-3.0. Chessora includes the pinned DuckDB extension binary and its license. The upstream source contains the extension build scripts and its referenced submodules. [Source and release assets](https://github.com/franciscoBSalgueiro/aix/releases/tag/dev-3951342)
