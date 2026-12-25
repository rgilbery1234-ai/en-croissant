use std::io;

pub(super) const PAGE_BYTES: usize = 4096;
const DATA_BYTES: usize = PAGE_BYTES - 4;
const PAGE_BITS: u64 = DATA_BYTES as u64 * 8;

#[derive(Clone, Copy)]
pub(super) struct Design {
    pub blocked: bool,
    pub false_positive_ppm: u32,
}

pub(super) const BLOCKED: Design = Design {
    blocked: true,
    false_positive_ppm: 1000,
};

#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize)]
pub(super) struct Segment {
    pub pages: u32,
    pub probes: u8,
    pub seed: u64,
}

pub(super) fn mix(mut value: u64) -> u64 {
    value = value.wrapping_add(0x9e37_79b9_7f4a_7c15);
    value = (value ^ (value >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    value = (value ^ (value >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    value ^ (value >> 31)
}

impl Design {
    pub fn segment(self, unique: usize, chunks: u32, number: usize) -> Segment {
        // A lookup is positive if any chunk is positive. Budget the aggregate
        // rate across the chunks. Allow some headroom for uneven block occupancy.
        let rate = f64::from(self.false_positive_ppm) / (1_000_000.0 * f64::from(chunks));
        let ln2 = std::f64::consts::LN_2;
        let bits = -rate.ln() / (ln2 * ln2) * if self.blocked { 1.05 } else { 1.0 };
        Segment {
            pages: ((unique as f64 * bits / PAGE_BITS as f64).ceil() as u32).max(1),
            probes: ((bits * ln2).round() as u8).clamp(1, 24),
            seed: mix(number as u64),
        }
    }
}

impl Segment {
    pub fn bytes(self) -> u64 {
        u64::from(self.pages) * PAGE_BYTES as u64
    }

    pub fn valid(self, number: usize) -> bool {
        self.pages > 0 && (1..=24).contains(&self.probes) && self.seed == mix(number as u64)
    }

    fn probes(self, hash: u64, blocked: bool) -> impl Iterator<Item = (u32, usize)> {
        let hash = mix(hash ^ self.seed);
        let first = mix(hash);
        let step = mix(first) | 1;
        let page = ((u128::from(hash) * u128::from(self.pages)) >> 64) as u32;
        let area = if blocked {
            PAGE_BITS
        } else {
            PAGE_BITS * u64::from(self.pages)
        };
        (0..self.probes).map(move |i| {
            let word = first.wrapping_add(step.wrapping_mul(u64::from(i)));
            let bit = ((u128::from(word) * u128::from(area)) >> 64) as u64;
            if blocked {
                (page, bit as usize)
            } else {
                ((bit / PAGE_BITS) as u32, (bit % PAGE_BITS) as usize)
            }
        })
    }

    pub fn fill(
        self,
        design: Design,
        hashes: &[u64],
        mut interrupt: impl FnMut() -> io::Result<()>,
    ) -> io::Result<Vec<u8>> {
        let bytes = usize::try_from(self.bytes()).map_err(io::Error::other)?;
        let mut data = Vec::new();
        data.try_reserve_exact(bytes).map_err(io::Error::other)?;
        data.resize(bytes, 0);
        for hashes in hashes.chunks(65_536) {
            interrupt()?;
            for &hash in hashes {
                for (page, bit) in self.probes(hash, design.blocked) {
                    data[page as usize * PAGE_BYTES + bit / 8] |= 1 << (bit % 8);
                }
            }
        }
        for (page, bytes) in data.chunks_exact_mut(PAGE_BYTES).enumerate() {
            if page % 128 == 0 {
                interrupt()?;
            }
            let checksum = self.checksum(page as u32, &bytes[..DATA_BYTES]);
            bytes[DATA_BYTES..].copy_from_slice(&checksum.to_le_bytes());
        }
        Ok(data)
    }

    fn checksum(self, page: u32, data: &[u8]) -> u32 {
        let mut hash = crc32fast::Hasher::new();
        hash.update(&self.seed.to_le_bytes());
        hash.update(&page.to_le_bytes());
        hash.update(data);
        hash.finalize()
    }

    pub fn check_page(self, page: u32, bytes: &[u8; PAGE_BYTES]) -> io::Result<()> {
        let (data, stored) = bytes.split_last_chunk::<4>().unwrap();
        if self.checksum(page, data) != u32::from_le_bytes(*stored) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Novelty filter page checksum mismatch.",
            ));
        }
        Ok(())
    }

    pub fn lookup_blocked(
        self,
        hash: u64,
        read: impl FnOnce(u32, &mut [u8; PAGE_BYTES]) -> io::Result<()>,
    ) -> io::Result<bool> {
        let mut probes = self.probes(hash, true).peekable();
        let page = probes.peek().expect("validated probe count").0;
        let mut bytes = [0; PAGE_BYTES];
        read(page, &mut bytes)?;
        self.check_page(page, &bytes)?;
        Ok(probes.all(|(_, bit)| bytes[bit / 8] & (1 << (bit % 8)) != 0))
    }

    #[cfg(test)]
    pub fn lookup_memory(self, design: Design, hash: u64, bytes: &[u8]) -> bool {
        self.probes(hash, design.blocked)
            .all(|(page, bit)| bytes[page as usize * PAGE_BYTES + bit / 8] & (1 << (bit % 8)) != 0)
    }
}
