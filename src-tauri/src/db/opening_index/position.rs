use shakmaty::{
    fen::Fen, san::SanPlus, uci::UciMove, ByColor, CastlingMode, Chess, Color, FromSetup, Move,
    Position, Role, Square,
};

use crate::db::{
    encoding::{decode_move, iter_mainline_move_bytes},
    get_material_count, get_pawn_home, MaterialCount,
};

pub(super) const KEY_SIZE: usize = 41;
pub(in crate::db) type PositionKey = [u8; KEY_SIZE];
pub(super) const END: u16 = u16::MAX;

// These bit planes are a lossless key for the fields that Chess::eq compares.
// The database compares all bytes. Hash collisions in the in-memory map cannot
// merge positions, and no Zobrist hash has to be persisted alongside the key.
pub(in crate::db) fn key(position: &Chess) -> PositionKey {
    let board = position.board();
    let planes = [
        board.pawns() | board.bishops() | board.queens(),
        board.knights() | board.bishops() | board.kings(),
        board.rooks() | board.queens() | board.kings(),
        board.black(),
        position.castles().castling_rights(),
    ];
    let mut result = [0; KEY_SIZE];
    for (plane, bytes) in planes.iter().zip(result.chunks_exact_mut(8)) {
        bytes.copy_from_slice(&plane.0.to_le_bytes());
    }
    result[40] = position.legal_ep_square().map_or(0, |ep| u8::from(ep) + 1)
        | if position.turn() == Color::Black {
            128
        } else {
            0
        };
    result
}

pub(in crate::db) fn key_hash(key: &PositionKey) -> u64 {
    let mut hash = 0x9e37_79b9_7f4a_7c15;
    for word in key.chunks_exact(8) {
        hash ^= u64::from_le_bytes(word.try_into().unwrap());
        hash = hash.rotate_left(25).wrapping_mul(0x9ddf_ea08_eb38_2d69);
    }
    super::mix(hash ^ u64::from(key[40]))
}

pub(super) fn pack(next: Option<&Move>) -> u16 {
    match next.map(|next| next.to_uci(CastlingMode::Chess960)) {
        Some(UciMove::Normal {
            from,
            to,
            promotion,
        }) => {
            u16::from(from) | (u16::from(to) << 6) | (promotion.map_or(0, |role| role as u16) << 12)
        }
        _ => END, // Chess produces normal UCI moves for castling and en passant too.
    }
}

pub(super) fn san(code: u16, position: &Chess) -> Option<String> {
    if code == END {
        return Some("*".into());
    }
    let promotion = match code >> 12 {
        0 => None,
        2 => Some(Role::Knight),
        3 => Some(Role::Bishop),
        4 => Some(Role::Rook),
        5 => Some(Role::Queen),
        _ => return None,
    };
    let next = UciMove::Normal {
        from: Square::new(u32::from(code & 63)),
        to: Square::new(u32::from((code >> 6) & 63)),
        promotion,
    }
    .to_move(position)
    .ok()?;
    Some(SanPlus::from_move(position.clone(), &next).to_string())
}

#[derive(Clone, Copy)]
pub(super) struct GameEnd {
    pub material: MaterialCount,
    pub pawn_home: u16,
}

#[derive(Clone, Copy)]
pub(super) struct Reachability {
    material: MaterialCount,
    pawn_home: u16,
}

impl Reachability {
    fn observe(&mut self, position: &Chess) {
        let material = get_material_count(position.board());
        self.material.white = self.material.white.min(material.white);
        self.material.black = self.material.black.min(material.black);
        self.pawn_home &= get_pawn_home(position.board());
    }

    pub(super) fn accepts(self, position: &Chess, end: GameEnd) -> bool {
        let material = get_material_count(position.board());
        let pawn_home = get_pawn_home(position.board());
        material.white <= self.material.white
            && material.black <= self.material.black
            && pawn_home & !self.pawn_home == 0
            && end.material.white <= material.white
            && end.material.black <= material.black
            && end.pawn_home & !pawn_home == 0
    }
}

// Match the existing mainline search, including its reachability checks before
// matching and its treatment of a saved game that ends at the position.
pub(super) fn replay(
    fen: Option<&str>,
    bytes: &[u8],
    mut visit: impl FnMut(usize, &Chess, Option<&Move>, Reachability) -> bool,
) {
    let standard_start = fen.is_none();
    let mut position = match fen {
        Some(fen) => {
            let Ok(fen) = fen.parse::<Fen>() else { return };
            let setup = fen.into_setup();
            let mode = CastlingMode::detect(&setup);
            let Ok(chess) = Chess::from_setup(setup, mode) else {
                return;
            };
            chess
        }
        None => Chess::default(),
    };
    let mut bounds = Reachability {
        material: ByColor {
            white: u8::MAX,
            black: u8::MAX,
        },
        pawn_home: u16::MAX,
    };
    let mut moves = iter_mainline_move_bytes(bytes);
    for ply in 0.. {
        let next = match moves.next() {
            Some(byte) => {
                let Some(next) = decode_move(byte, &position) else {
                    break;
                };
                Some(next)
            }
            None => None,
        };
        if !visit(ply, &position, next.as_ref(), bounds) {
            break;
        }
        let Some(next) = next else { break };
        let check = (standard_start && ply < 2) || next.is_capture() || next.role() == Role::Pawn;
        position.play_unchecked(&next);
        if check {
            bounds.observe(&position);
        }
    }
}
